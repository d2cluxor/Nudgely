import { CLICK_DEDUPE_SECONDS, assertCan, clickTokenFrom, type WorkspaceRole } from '@nudgely/core';
import { withRole, withWorkspace, type Pool } from './with-workspace';

/**
 * Clicks and attribution (doc 14 §4–5, FR-ANL-001..009).
 *
 * The redirect (ingress `/l/<code>`) only appends a raw `link_clicks` row. `processLinkClicks`
 * turns non-bot clicks into `message_events` (clicked) and `attribution_touches` (click),
 * counting repeat clicks on one message within 30 s once. `attributeOrder` credits an order to
 * the latest eligible click before it, within the click window (default 24 h): a click token in
 * the order's landing URL finds the touch even when the contact is unknown.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** Doc 14 §6 defaults, used when a workspace has no attribution_settings row. */
export const ATTRIBUTION_DEFAULTS = {
  clickWindowSeconds: 86_400,
  maxMessageAgeSeconds: 604_800,
  countMultipleOrders: true,
  revenueMeasure: 'order_total' as 'order_total' | 'subtotal' | 'net_of_refunds',
};

/** Process up to `limit` raw clicks of one workspace. Returns how many were handled. */
export async function processLinkClicks(pool: Pool, workspaceId: string, limit = 500): Promise<{ processed: number; touches: number }> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ processed: number; touches: number }>(
      `with k as (
         select lc.id, lc.occurred_at, lc.bot_suspected, l.id as link_id, l.message_id, l.message_created_at
           from link_clicks lc join short_links l on l.id = lc.short_link_id
          where lc.processed_at is null
          order by lc.occurred_at
          limit $1
          for update of lc skip locked),
       mk as (
         update link_clicks c set processed_at = now() from k where c.id = k.id returning c.id),
       j as (
         select k.occurred_at, k.link_id, m.id as message_id, m.created_at as message_created_at, m.contact_id,
                m.campaign_id, m.journey_id, m.channel, lag(k.occurred_at) over (partition by m.id order by k.occurred_at) as prev
           from k join messages m on m.id = k.message_id and m.created_at = k.message_created_at
          where not k.bot_suspected and m.contact_id is not null),
       fresh as (
         select j.* from j
          where (j.prev is null or j.occurred_at - j.prev > make_interval(secs => $3))
            and not exists (
              select 1 from attribution_touches t
               where t.contact_id = j.contact_id and t.message_id = j.message_id and t.touch_type = 'click'
                 and t.occurred_at > j.occurred_at - make_interval(secs => $3) and t.occurred_at <= j.occurred_at)),
       ev as (
         insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type)
         select $2, occurred_at, message_id, message_created_at, 'clicked' from fresh),
       tc as (
         insert into attribution_touches (workspace_id, contact_id, channel, touch_type, message_id, message_created_at,
                                          campaign_id, journey_id, short_link_id, occurred_at)
         select $2, contact_id, channel, 'click', message_id, message_created_at, campaign_id, journey_id, link_id, occurred_at from fresh
         returning 1)
       select (select count(*) from mk)::int as processed, (select count(*) from tc)::int as touches`,
      [Math.min(Math.max(limit, 1), 5000), workspaceId, CLICK_DEDUPE_SECONDS],
    );
    return r.rows[0]!;
  });
}

export type AttributionResult = 'attributed' | 'unattributed' | 'reversed' | 'missing';

/** (Re)compute the conversion row of one order. Idempotent. */
export async function attributeOrder(pool: Pool, workspaceId: string, orderId: string): Promise<AttributionResult> {
  if (!isUuid(orderId)) return 'missing';
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    // Test orders are kept for the merchant but never attributed (doc 03 F-03 edge cases).
    const o = await db.query<{ cancelled: boolean; landing_site: string | null }>(
      `select cancelled_at is not null or is_test as cancelled, landing_site from orders where id = $1`,
      [orderId],
    );
    const order = o.rows[0];
    if (!order) return 'missing';
    if (order.cancelled) {
      await db.query(`delete from conversions where order_id = $1`, [orderId]);
      return 'reversed';
    }
    const s = await db.query<{ click_window_seconds: number; max_message_age_seconds: number; count_multiple_orders: boolean; revenue_measure: string }>(
      `select click_window_seconds, max_message_age_seconds, count_multiple_orders, revenue_measure from attribution_settings limit 1`,
    );
    const set = s.rows[0];
    const windowS = set?.click_window_seconds ?? ATTRIBUTION_DEFAULTS.clickWindowSeconds;
    const maxAgeS = set?.max_message_age_seconds ?? ATTRIBUTION_DEFAULTS.maxMessageAgeSeconds;
    const multiple = set?.count_multiple_orders ?? ATTRIBUTION_DEFAULTS.countMultipleOrders;
    const measure = set?.revenue_measure ?? ATTRIBUTION_DEFAULTS.revenueMeasure;
    const token = clickTokenFrom(order.landing_site);

    // Latest eligible click before the order (last touch). Marketing messages only: transactional
    // messages are never attributed (doc 14 §5.1). Clicks after the order never count.
    const r = await db.query<{ status: string }>(
      `with o as (select * from orders where id = $1),
       t as (
         select t.id, t.channel, t.campaign_id, t.journey_id, (sl.code is not distinct from $2::text) as by_token
           from o
           join attribution_touches t on t.touch_type = 'click'
                and t.occurred_at <= o.placed_at and t.occurred_at > o.placed_at - make_interval(secs => $3)
           join messages m on m.id = t.message_id and m.created_at = t.message_created_at and m.purpose = 'marketing'
                and t.occurred_at <= coalesce(m.sent_at, m.created_at) + make_interval(secs => $4)
           left join short_links sl on sl.id = t.short_link_id
          where (t.contact_id = o.contact_id or ($2::text is not null and sl.code = $2::text))
            and ($5 or not exists (select 1 from conversions c2 where c2.attributed_touch_id = t.id and c2.order_id <> o.id))
          order by t.occurred_at desc
          limit 1)
       insert into conversions (workspace_id, order_id, contact_id, model, window_hours, attributed_touch_id, channel,
                                campaign_id, journey_id, revenue, currency, converted_at, computed_at, match_method)
       select o.workspace_id, o.id, o.contact_id, 'last_click', greatest(1, ceil($3 / 3600.0))::int, t.id, t.channel,
              t.campaign_id, t.journey_id,
              case when $6 = 'subtotal' then coalesce(o.subtotal - o.discount_total, o.total) else o.total end,
              o.currency, o.placed_at, now(),
              case when t.id is null then null when t.by_token then 'click_token' else 'identity_window' end
         from o left join t on true
       on conflict (workspace_id, order_id, model) do update set
         contact_id = excluded.contact_id, window_hours = excluded.window_hours,
         attributed_touch_id = excluded.attributed_touch_id, channel = excluded.channel,
         campaign_id = excluded.campaign_id, journey_id = excluded.journey_id, revenue = excluded.revenue,
         currency = excluded.currency, converted_at = excluded.converted_at, computed_at = now(),
         match_method = excluded.match_method
       returning case when attributed_touch_id is null then 'unattributed' else 'attributed' end as status`,
      [orderId, token, windowS, maxAgeS, multiple, measure],
    );
    return (r.rows[0]?.status as AttributionResult) ?? 'missing';
  });
}

/** Orders new or changed recently that need (re)attribution, across workspaces. */
export async function ordersNeedingAttribution(pool: Pool, limit = 500): Promise<{ workspaceId: string; orderId: string }[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string; out_order_id: string }>('select * from app.orders_needing_attribution($1)', [limit]);
    return r.rows.map((x) => ({ workspaceId: x.out_workspace_id, orderId: x.out_order_id }));
  });
}

export async function workspacesWithPendingClicks(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>('select * from app.workspaces_with_pending_clicks($1)', [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

export interface CampaignResults {
  clicks: number;
  uniqueClickers: number;
  orders: number;
  revenue: number;
  currency: string;
  windowHours: number;
}

/** Clicks and attributed revenue of one campaign (doc 14 §7). Last click; not proof of cause. */
export async function campaignResults(pool: Pool, actor: Actor, campaignId: string): Promise<CampaignResults | null> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(campaignId)) return null;
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const r = await db.query<{ clicks: number; clickers: number; orders: number; revenue: string | null; window_s: number | null }>(
      `select (select count(*) from attribution_touches where campaign_id = $1 and touch_type = 'click')::int as clicks,
              (select count(distinct contact_id) from attribution_touches where campaign_id = $1 and touch_type = 'click')::int as clickers,
              (select count(*) from conversions where campaign_id = $1)::int as orders,
              (select sum(revenue) from conversions where campaign_id = $1) as revenue,
              (select click_window_seconds from attribution_settings limit 1) as window_s`,
      [campaignId],
    );
    const x = r.rows[0]!;
    return {
      clicks: x.clicks,
      uniqueClickers: x.clickers,
      orders: x.orders,
      revenue: Number(x.revenue ?? 0),
      currency: 'INR',
      windowHours: Math.round((x.window_s ?? ATTRIBUTION_DEFAULTS.clickWindowSeconds) / 3600),
    };
  });
}

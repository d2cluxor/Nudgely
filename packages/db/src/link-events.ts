import { assertCan, linkFunnel, pickTimeMatch, LINK_TIME_MATCH_MS, type LinkFunnel, type WorkspaceRole } from '@nudgely/core';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Link-open tracking (A6): Meta's Marketing Messages API click and landing_page_view events,
 * stored once each (mm_link_events, unique dedupe key) and tied to our message, short link,
 * campaign and template by Meta's click id (seen on our short link redirect), a shared tracking
 * token, or, failing both, the only nearby open of a short link from the same WhatsApp number.
 * See packages/core/src/link-events.ts.
 */

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export interface LinkActionInput {
  action: 'click' | 'landing_page_view';
  occurredAt: Date;
  dedupeKey: string;
  trackingToken?: string;
  clickId?: string;
  clickComponent?: string;
  productId?: string;
}

/** Store one event (inside the webhook transaction). False when it was a duplicate. */
export async function recordLinkActionIn(db: Queryable, workspaceId: string, channelAccountId: string | null, ev: LinkActionInput): Promise<boolean> {
  const r = await db.query(
    `insert into mm_link_events (workspace_id, channel_account_id, action, dedupe_key, tracking_token, click_id, click_component, product_id, occurred_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict (workspace_id, dedupe_key) do nothing`,
    [workspaceId, channelAccountId, ev.action, ev.dedupeKey.slice(0, 300), ev.trackingToken?.slice(0, 500) ?? null, ev.clickId?.slice(0, 200) ?? null,
     ev.clickComponent?.slice(0, 20) ?? null, ev.productId?.slice(0, 100) ?? null, ev.occurredAt],
  );
  return (r.rowCount ?? 0) > 0;
}

export interface LinkMapSummary {
  byClickId: number;
  byToken: number;
  byTime: number;
}

const SET_FROM = `message_id = s.message_id, message_created_at = s.message_created_at, short_link_id = s.short_link_id,
  campaign_id = s.campaign_id, template_id = s.template_id, matched_at = now()`;

/** Tie unmatched events (last 7 days) to our messages. Idempotent; safe to run often. */
export async function mapLinkEventsIn(db: Queryable, limit = 500): Promise<LinkMapSummary> {
  const sum: LinkMapSummary = { byClickId: 0, byToken: 0, byTime: 0 };
  // 1. Meta's click id, seen on our short link when the customer opened it.
  const a = await db.query(
    `with s as (
       select distinct on (e.id) e.id, l.id as short_link_id, m.id as message_id, m.created_at as message_created_at, m.campaign_id, m.template_id
         from mm_link_events e
         join link_clicks lc on lc.meta_click_id = e.click_id
         join short_links l on l.id = lc.short_link_id
         join messages m on m.id = l.message_id and m.created_at = l.message_created_at
        where e.message_id is null and e.click_id is not null and e.occurred_at > now() - interval '7 days'
        order by e.id, lc.occurred_at
        limit $1)
     update mm_link_events e set ${SET_FROM}, match_method = 'click_id' from s where e.id = s.id`,
    [limit],
  );
  sum.byClickId = a.rowCount ?? 0;
  sum.byToken += await propagate(db, limit);
  // 3. Time window, clicks only: the single unmatched human open of a short link from the same
  //    number within a minute.
  const open = await db.query<{ id: string; channel_account_id: string; occurred_at: Date }>(
    `select id, channel_account_id, occurred_at from mm_link_events
      where message_id is null and action = 'click' and channel_account_id is not null and occurred_at > now() - interval '7 days'
      order by occurred_at limit $1`,
    [Math.min(limit, 200)],
  );
  const windowSecs = Math.round(LINK_TIME_MATCH_MS / 1000);
  for (const e of open.rows) {
    const c = await db.query<{ short_link_id: string; message_id: string; message_created_at: Date; campaign_id: string | null; template_id: string | null; at: Date }>(
      `select l.id as short_link_id, m.id as message_id, m.created_at as message_created_at, m.campaign_id, m.template_id, lc.occurred_at as at
         from link_clicks lc
         join short_links l on l.id = lc.short_link_id
         join messages m on m.id = l.message_id and m.created_at = l.message_created_at
        where not lc.bot_suspected and lc.meta_click_id is null and m.channel_account_id = $1
          and lc.occurred_at between $2::timestamptz - make_interval(secs => $3) and $2::timestamptz + make_interval(secs => $3)
          and not exists (select 1 from mm_link_events x where x.short_link_id = l.id and x.action = 'click' and x.message_id is not null
                            and abs(extract(epoch from (x.occurred_at - lc.occurred_at))) <= $3)
        limit 5`,
      [e.channel_account_id, e.occurred_at, windowSecs],
    );
    const hit = pickTimeMatch(c.rows, e.occurred_at);
    if (!hit) continue;
    const u = await db.query(
      `update mm_link_events set message_id = $2, message_created_at = $3, short_link_id = $4, campaign_id = $5, template_id = $6,
              match_method = 'time_window', matched_at = now()
        where id = $1 and message_id is null`,
      [e.id, hit.message_id, hit.message_created_at, hit.short_link_id, hit.campaign_id, hit.template_id],
    );
    sum.byTime += u.rowCount ?? 0;
  }
  if (sum.byTime) sum.byToken += await propagate(db, limit);
  return sum;
}

/** 2. An event sharing a tracking token (or click id) with an already-mapped one. */
async function propagate(db: Queryable, limit: number): Promise<number> {
  const r = await db.query(
    `with s as (
       select distinct on (e.id) e.id, k.message_id, k.message_created_at, k.short_link_id, k.campaign_id, k.template_id,
              case when e.tracking_token is not null and e.tracking_token = k.tracking_token then 'tracking_token' else k.match_method end as how
         from mm_link_events e
         join mm_link_events k on k.message_id is not null and k.id <> e.id
          and ((e.tracking_token is not null and k.tracking_token = e.tracking_token) or (e.click_id is not null and k.click_id = e.click_id))
        where e.message_id is null and e.occurred_at > now() - interval '7 days'
        order by e.id, k.matched_at
        limit $1)
     update mm_link_events e set ${SET_FROM}, match_method = s.how from s where e.id = s.id`,
    [limit],
  );
  return r.rowCount ?? 0;
}

/** The worker's pass for one workspace (after webhooks and after short-link clicks). */
export async function mapLinkEvents(pool: Pool, workspaceId: string): Promise<LinkMapSummary> {
  return withWorkspace(pool, sys(workspaceId), (db) => mapLinkEventsIn(db));
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

export interface LinkOpenReport extends LinkFunnel {
  /** Meta's events we could not tie to a message (shown so the numbers add up). */
  unmatchedViews: number;
}

async function viewsAvailableIn(db: Queryable): Promise<boolean> {
  const r = await db.query(`select 1 from mm_link_events where action = 'landing_page_view' and occurred_at > now() - interval '30 days' limit 1`);
  return (r.rowCount ?? 0) > 0;
}

/**
 * "Link clicks" and "Page views" for a campaign or a template: clicks are messages with a click
 * (our redirect or Meta's click event); page views are messages whose page finished opening
 * (Meta's landing_page_view, which can arrive without a click). Each message counts once.
 */
export async function linkOpenReport(pool: Pool, actor: Actor, by: { campaignId: string } | { templateId: string; days?: number }): Promise<LinkOpenReport | null> {
  assertCan(actor.role, 'analytics.read');
  const isCampaign = 'campaignId' in by;
  const id = isCampaign ? by.campaignId : by.templateId;
  if (!isUuid(id)) return null;
  const days = isCampaign ? 3650 : Math.min(Math.max(by.days ?? 30, 1), 365);
  const col = isCampaign ? 'campaign_id' : 'template_id';
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ delivered: number; clicks: number; views: number; unmatched: number }>(
      `with msgs as (
         select m.id, m.delivered_at, m.first_clicked_at from messages m
          where m.${col} = $1 and m.channel = 'whatsapp' and m.created_at > now() - make_interval(days => $2)),
       ev as (
         select e.message_id, bool_or(e.action = 'click') as clicked, bool_or(e.action = 'landing_page_view') as viewed
           from mm_link_events e where e.${col} = $1 and e.message_id is not null group by e.message_id)
       select count(*) filter (where msgs.delivered_at is not null)::int as delivered,
              count(*) filter (where msgs.first_clicked_at is not null or coalesce(ev.clicked, false))::int as clicks,
              count(*) filter (where coalesce(ev.viewed, false))::int as views,
              0 as unmatched
         from msgs left join ev on ev.message_id = msgs.id`,
      [id, days],
    );
    const x = r.rows[0] ?? { delivered: 0, clicks: 0, views: 0, unmatched: 0 };
    const unmatched = await db.query<{ n: number }>(
      `select count(*)::int as n from mm_link_events where message_id is null and action = 'landing_page_view' and occurred_at > now() - interval '7 days'`,
    );
    return {
      ...linkFunnel({ delivered: x.delivered, clicks: x.clicks, pageViews: x.views, viewsAvailable: await viewsAvailableIn(db) }),
      unmatchedViews: unmatched.rows[0]?.n ?? 0,
    };
  });
}

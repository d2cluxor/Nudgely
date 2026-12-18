import { assertCan, can, maskPhone, type WorkspaceRole } from '@nudgely/core';
import { ATTRIBUTION_DEFAULTS } from './attribution';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Attribution report (doc 09 §12.2 N2, doc 14 §7): marketing messages, clicks and the orders
 * credited to them, by source, template or channel. Read straight from messages and
 * conversions (no daily rollups yet), so ranges stop at 90 days like the raw drill-downs in
 * doc 14 §10.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const userCtx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export const REPORT_RANGES = [7, 30, 90] as const;
export type ReportRange = (typeof REPORT_RANGES)[number];
export const REPORT_GROUPS = ['source', 'template', 'channel'] as const;
export type ReportGroup = (typeof REPORT_GROUPS)[number];

export interface AttributionRule {
  clickWindowDays: number;
  revenueMeasure: 'order_total' | 'subtotal';
  /** Orders of the last 90 days still waiting for a recalculation after a rule change. */
  recomputePending: number;
}

export interface ReportRow {
  /** "campaign:<id>", "journey:<id>", "template:<id>" or "channel:whatsapp". */
  key: string;
  kind: 'campaign' | 'journey' | 'template' | 'channel';
  name: string;
  sent: number;
  delivered: number;
  clicked: number;
  orders: number;
  revenue: number;
}

export interface AttributionReport {
  days: ReportRange;
  group: ReportGroup;
  rule: AttributionRule;
  rows: ReportRow[];
  totals: { sent: number; delivered: number; clicked: number; orders: number; revenue: number };
  /** All online orders of the range (test and cancelled left out), for the unattributed share. */
  store: { orders: number; revenue: number };
  generatedAt: Date;
}

export function parseRange(v: unknown): ReportRange {
  const n = Number(v);
  return (REPORT_RANGES as readonly number[]).includes(n) ? (n as ReportRange) : 30;
}
export function parseGroup(v: unknown): ReportGroup {
  return (REPORT_GROUPS as readonly string[]).includes(String(v)) ? (v as ReportGroup) : 'source';
}

async function ruleOf(db: Queryable): Promise<AttributionRule> {
  const r = await db.query<{ click_window_seconds: number; revenue_measure: string; updated_at: Date }>(
    `select click_window_seconds, revenue_measure, updated_at from attribution_settings limit 1`,
  );
  const s = r.rows[0];
  let pending = 0;
  if (s) {
    const p = await db.query<{ n: number }>(
      `select count(*)::int as n from orders o left join conversions c on c.order_id = o.id
        where o.placed_at > now() - interval '90 days' and o.cancelled_at is null and not o.is_test
          and (c.order_id is null or c.computed_at < $1)`,
      [s.updated_at],
    );
    pending = p.rows[0]!.n;
  }
  return {
    clickWindowDays: Math.round((s?.click_window_seconds ?? ATTRIBUTION_DEFAULTS.clickWindowSeconds) / 86_400),
    revenueMeasure: s?.revenue_measure === 'subtotal' ? 'subtotal' : 'order_total',
    recomputePending: pending,
  };
}

/** SQL for the group key of a message row `m` (and the template of a credited click). */
const KEY: Record<ReportGroup, string> = {
  source: `case when m.campaign_id is not null then 'campaign:' || m.campaign_id
                when m.journey_id is not null then 'journey:' || m.journey_id
                else 'other:api' end`,
  template: `coalesce('template:' || m.template_id, 'other:session')`,
  channel: `'channel:' || m.channel`,
};

export async function attributionReport(
  pool: Pool,
  actor: Actor,
  opts: { days?: unknown; group?: unknown } = {},
): Promise<AttributionReport> {
  assertCan(actor.role, 'analytics.read');
  const days = parseRange(opts.days);
  const group = parseGroup(opts.group);
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const rule = await ruleOf(db);
    // Messages are counted by when they were sent; orders by when they were placed. Credit goes
    // to the message whose click won the order, so an order can belong to a message sent just
    // before the range.
    const r = await db.query<{ key: string; name: string | null; sent: number; delivered: number; clicked: number; orders: number; revenue: string | null }>(
      `with msgs as (
         select ${KEY[group]} as key,
                count(*) filter (where m.status in ('sent', 'delivered', 'read'))::int as sent,
                count(*) filter (where m.delivered_at is not null or m.read_at is not null)::int as delivered,
                count(*) filter (where m.first_clicked_at is not null)::int as clicked
           from messages m
          where m.purpose = 'marketing' and m.created_at > now() - make_interval(days => $1)
          group by 1),
       convs as (
         select ${KEY[group]} as key, count(*)::int as orders, sum(c.revenue) as revenue
           from conversions c
           join attribution_touches t on t.id = c.attributed_touch_id
           join messages m on m.id = t.message_id and m.created_at = t.message_created_at
          where c.converted_at > now() - make_interval(days => $1)
          group by 1),
       k as (select key from msgs union select key from convs)
       select k.key,
              case split_part(k.key, ':', 1)
                when 'campaign' then (select name from campaigns where id::text = split_part(k.key, ':', 2))
                when 'journey' then (select name from journeys where id::text = split_part(k.key, ':', 2))
                when 'template' then (select name from templates where id::text = split_part(k.key, ':', 2))
              end as name,
              coalesce(msgs.sent, 0) as sent, coalesce(msgs.delivered, 0) as delivered, coalesce(msgs.clicked, 0) as clicked,
              coalesce(convs.orders, 0) as orders, convs.revenue::text as revenue
         from k left join msgs using (key) left join convs using (key)
        order by coalesce(convs.revenue, 0) desc, coalesce(msgs.sent, 0) desc, k.key`,
      [days],
    );
    const rows: ReportRow[] = r.rows.map((x) => {
      const [kind, id] = [x.key.split(':')[0]!, x.key.slice(x.key.indexOf(':') + 1)];
      const name =
        kind === 'channel'
          ? id === 'whatsapp'
            ? 'WhatsApp'
            : id === 'email'
              ? 'Email'
              : id.toUpperCase()
          : kind === 'other'
            ? id === 'session'
              ? 'Chat replies (no template)'
              : 'Other'
            : (x.name ?? 'Deleted');
      return {
        key: x.key,
        kind: (kind === 'other' ? 'channel' : kind) as ReportRow['kind'],
        name,
        sent: x.sent,
        delivered: x.delivered,
        clicked: x.clicked,
        orders: x.orders,
        revenue: Number(x.revenue ?? 0),
      };
    });
    const sum = (f: (x: ReportRow) => number) => rows.reduce((a, x) => a + f(x), 0);
    const s = await db.query<{ orders: number; revenue: string | null }>(
      `select count(*)::int as orders,
              sum(case when $2 = 'subtotal' then coalesce(subtotal, total) else total end)::text as revenue
         from orders where placed_at > now() - make_interval(days => $1) and cancelled_at is null and not is_test`,
      [days, rule.revenueMeasure],
    );
    return {
      days,
      group,
      rule,
      rows,
      totals: {
        sent: sum((x) => x.sent),
        delivered: sum((x) => x.delivered),
        clicked: sum((x) => x.clicked),
        orders: sum((x) => x.orders),
        revenue: Math.round(sum((x) => x.revenue) * 100) / 100,
      },
      store: { orders: s.rows[0]!.orders, revenue: Number(s.rows[0]!.revenue ?? 0) },
      generatedAt: new Date(),
    };
  });
}

export interface CreditedOrder {
  orderId: string;
  orderNumber: string | null;
  placedAt: Date;
  revenue: number;
  contactId: string | null;
  contact: string;
  source: string;
  template: string | null;
  clickedAt: Date;
  /** How the click was matched: a click token in the landing URL, or the contact's last click. */
  matchMethod: 'click_token' | 'identity_window' | null;
  /** Minutes from the click to the order. */
  minutesToOrder: number;
}

/** The orders credited to one row of the report, newest first (at most 100). */
export async function creditedOrders(
  pool: Pool,
  actor: Actor,
  opts: { days?: unknown; key: string },
): Promise<{ name: string; orders: CreditedOrder[] } | null> {
  assertCan(actor.role, 'analytics.read');
  const days = parseRange(opts.days);
  const [kind, id] = [opts.key.split(':')[0], opts.key.slice(opts.key.indexOf(':') + 1)];
  const filter =
    kind === 'campaign' && isUuid(id)
      ? 'm.campaign_id = $2::uuid'
      : kind === 'journey' && isUuid(id)
        ? 'm.journey_id = $2::uuid'
        : kind === 'template' && isUuid(id)
          ? 'm.template_id = $2::uuid'
          : kind === 'channel' && /^[a-z]{2,10}$/.test(id ?? '')
            ? 'm.channel::text = $2'
            : null;
  if (!filter) return null;
  const pii = can(actor.role, 'contacts.read_pii');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const name =
      kind === 'campaign'
        ? (await db.query<{ name: string }>(`select name from campaigns where id = $1`, [id])).rows[0]?.name
        : kind === 'journey'
          ? (await db.query<{ name: string }>(`select name from journeys where id = $1`, [id])).rows[0]?.name
          : kind === 'template'
            ? (await db.query<{ name: string }>(`select name from templates where id = $1`, [id])).rows[0]?.name
            : id === 'whatsapp'
              ? 'WhatsApp'
              : id === 'email'
                ? 'Email'
                : id;
    if (!name) return null;
    const r = await db.query<{ order_id: string; order_number: string | null; placed_at: Date; revenue: string; contact_id: string | null; first_name: string | null; phone_e164: string | null; campaign: string | null; journey: string | null; template: string | null; clicked_at: Date; match_method: string | null }>(
      `select o.id as order_id, o.order_number, o.placed_at, c.revenue::text, c.contact_id, ct.first_name, ct.phone_e164,
              cp.name as campaign, j.name as journey, tp.name as template, t.occurred_at as clicked_at, c.match_method
         from conversions c
         join orders o on o.id = c.order_id
         join attribution_touches t on t.id = c.attributed_touch_id
         join messages m on m.id = t.message_id and m.created_at = t.message_created_at
         left join contacts ct on ct.id = c.contact_id
         left join campaigns cp on cp.id = m.campaign_id
         left join journeys j on j.id = m.journey_id
         left join templates tp on tp.id = m.template_id
        where c.converted_at > now() - make_interval(days => $1) and ${filter}
        order by o.placed_at desc
        limit 100`,
      [days, id],
    );
    return {
      name,
      orders: r.rows.map((x) => ({
        orderId: x.order_id,
        orderNumber: x.order_number,
        placedAt: x.placed_at,
        revenue: Number(x.revenue),
        contactId: x.contact_id,
        contact:
          [x.first_name, x.phone_e164 ? (pii ? x.phone_e164 : maskPhone(x.phone_e164)) : null].filter(Boolean).join(' · ') ||
          'Unknown buyer',
        source: x.campaign ? `Campaign: ${x.campaign}` : x.journey ? `Journey: ${x.journey}` : 'Other',
        template: x.template,
        clickedAt: x.clicked_at,
        matchMethod: x.match_method === 'click_token' || x.match_method === 'identity_window' ? x.match_method : null,
        minutesToOrder: Math.max(0, Math.round((x.placed_at.getTime() - x.clicked_at.getTime()) / 60_000)),
      })),
    };
  });
}

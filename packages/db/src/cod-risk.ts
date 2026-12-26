import {
  ADDRESS_ISSUE_INFO,
  COD_RISK_BAND_INFO,
  DEFAULT_COD_RISK_SETTINGS,
  DEFAULT_RTO_TAGS,
  addressAskText,
  assertCan,
  checkAddress,
  scoreCodRisk,
  validateCodRiskSettings,
  type AddressCheck,
  type AddressIssue,
  type CodRiskBand,
  type CodRiskReason,
  type CodRiskResult,
  type ShippingAddress,
  type WorkspaceRole,
} from '@nudgely/core';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * COD address check and RTO risk (BUILD-PLAN C7, migration 074).
 *
 * Every COD order gets an address check when it syncs (history included, so per-pincode
 * outcomes are known from day one); new live COD orders also get a risk score from the brand's
 * own history. The score is rule-based and every point has a reason the merchant can read.
 * "Returned" (RTO) = a fulfilment that ended in failure, or one of the brand's RTO tags;
 * "delivered" = a delivered fulfilment.
 */
export class CodRiskError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'CodRiskError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });

/** Tag written to high-risk orders in Shopify. */
export const HIGH_RISK_ORDER_TAG = 'nudgely-high-rto-risk';

/** How far back history counts (customer, pincode and store rates). */
const HISTORY_DAYS = 365;
const MEDIAN_DAYS = 90;

/** How long the store-wide numbers (RTO rate, usual COD value) are reused before they are worked out again. */
const STATS_MAX_AGE_MINUTES = 60;

/**
 * SQL for an order's known outcome; $rto is a lower-cased text[] of the brand's RTO tags. Returned:
 * the courier reported RTO (Shiprocket, kept in returned_at) or the order carries an RTO tag (the
 * merchant's Shopify tags or ours). Shopify's own fulfilment "failure" is not used: it also means a
 * bad tracking number or a cancelled label, not a returned parcel.
 */
export function outcomeSql(alias: string, rtoParam: string): string {
  return `case
    when ${alias}.returned_at is not null
      or exists (select 1 from unnest(${alias}.tags || ${alias}.shop_tags) t where lower(btrim(t)) = any(${rtoParam})) then 'rto'
    when exists (select 1 from fulfillments f where f.order_id = ${alias}.id and f.shipment_status = 'delivered') then 'delivered'
    else null end`;
}

export interface CodRiskSettingsView {
  enabled: boolean;
  mediumAt: number;
  highAt: number;
  rtoTags: string[];
  shopifyTags: boolean;
}

async function readSettings(db: Queryable): Promise<CodRiskSettingsView> {
  const r = await db.query<{ cod_risk_enabled: boolean; cod_risk_medium_at: number; cod_risk_high_at: number; cod_rto_tags: string[]; shopify_risk_tags: boolean }>(
    `select cod_risk_enabled, cod_risk_medium_at, cod_risk_high_at, cod_rto_tags, shopify_risk_tags from workspace_settings limit 1`,
  );
  const s = r.rows[0];
  return s
    ? { enabled: s.cod_risk_enabled, mediumAt: s.cod_risk_medium_at, highAt: s.cod_risk_high_at, rtoTags: s.cod_rto_tags, shopifyTags: s.shopify_risk_tags }
    : { enabled: true, ...DEFAULT_COD_RISK_SETTINGS, rtoTags: [...DEFAULT_RTO_TAGS], shopifyTags: true };
}
const lowerTags = (t: string[]) => t.map((x) => x.trim().toLowerCase()).filter(Boolean);

export interface ScoredOrder {
  address: AddressCheck;
  risk: CodRiskResult | null;
}

/**
 * Called by Shopify sync for COD orders (inside its transaction). Stores the address check;
 * with `score`, also works out and stores the risk score. Returns what it found, or null when
 * the brand switched the feature off.
 */
export async function assessCodOrder(
  db: Queryable,
  orderId: string,
  address: ShippingAddress | null,
  opts: { score: boolean },
): Promise<ScoredOrder | null> {
  const settings = await readSettings(db);
  if (!settings.enabled) return null;
  // No shipping address at all: store pickup or a digital product, nothing to check.
  const check: AddressCheck = address ? checkAddress(address) : { quality: 'good', issues: [], pincode: null, city: null, state: null };
  await db.query(
    `update orders set ship_pincode = $2, ship_city = $3, ship_state = $4, address_quality = $5, address_issues = $6 where id = $1`,
    [orderId, check.pincode, check.city?.slice(0, 80) ?? null, check.state?.slice(0, 60) ?? null, address ? check.quality : null, check.issues.slice(0, 12)],
  );
  if (!opts.score) return { address: check, risk: null };

  const rto = lowerTags(settings.rtoTags);
  const o = (
    await db.query<{ contact_id: string | null; phone_e164: string | null; email: string | null; total: string; placed_at: Date; hour: number }>(
      `select contact_id, phone_e164, email::text, total::text, placed_at, extract(hour from placed_at at time zone 'Asia/Kolkata')::int as hour from orders where id = $1`,
      [orderId],
    )
  ).rows[0];
  if (!o) return { address: check, risk: null };

  const prior = o.contact_id
    ? (
        await db.query<{ orders: number; cod: number; prepaid: number; cancelled_cod: number; rto: number; delivered: number }>(
          `select count(*)::int orders,
                  count(*) filter (where p.payment_method = 'cod')::int cod,
                  count(*) filter (where p.payment_method = 'prepaid')::int prepaid,
                  count(*) filter (where p.payment_method = 'cod' and (p.cancelled_at is not null or p.cod_status = 'cancelled'))::int cancelled_cod,
                  count(*) filter (where p.outcome = 'rto' and p.payment_method = 'cod')::int rto,
                  count(*) filter (where p.outcome = 'delivered')::int delivered
             from (select o2.*, ${outcomeSql('o2', '$3')} as outcome from orders o2
                    where o2.contact_id = $1 and o2.id <> $2 and not o2.is_test and o2.placed_at > now() - make_interval(days => ${HISTORY_DAYS})) p`,
          [o.contact_id, orderId, rto],
        )
      ).rows[0]!
    : { orders: 0, cod: 0, prepaid: 0, cancelled_cod: 0, rto: 0, delivered: 0 };

  const samePhone = o.phone_e164
    ? (
        await db.query<{ n: number }>(
          `select count(*)::int n from orders where phone_e164 = $1 and id <> $2 and not is_test and placed_at between $3::timestamptz - interval '24 hours' and $3::timestamptz + interval '1 hour'`,
          [o.phone_e164, orderId, o.placed_at],
        )
      ).rows[0]!.n
    : 0;

  const stats = await storeStats(db, rto);
  const pin = check.pincode
    ? (
        await db.query<{ pin_n: number; pin_rto: number }>(
          `select count(*) filter (where outcome is not null)::int pin_n, count(*) filter (where outcome = 'rto')::int pin_rto
             from (select ${outcomeSql('o2', '$3')} as outcome from orders o2
                    where o2.ship_pincode = $2 and o2.payment_method = 'cod' and not o2.is_test and o2.id <> $1
                      and o2.placed_at > now() - make_interval(days => ${HISTORY_DAYS})) x`,
          [orderId, check.pincode, rto],
        )
      ).rows[0]!
    : { pin_n: 0, pin_rto: 0 };

  const risk = scoreCodRisk(
    {
      address: check,
      priorOrders: prior.orders,
      priorCodOrders: prior.cod,
      priorRto: prior.rto,
      priorCancelledCod: prior.cancelled_cod,
      priorDelivered: prior.delivered,
      priorPrepaid: prior.prepaid,
      samePhoneOrders24h: samePhone,
      orderValue: Number(o.total),
      storeMedianCodValue: stats.median_n >= 20 && stats.median_cod != null ? Number(stats.median_cod) : null,
      pincodeOutcomes: pin.pin_n,
      pincodeRto: pin.pin_rto,
      storeRtoRate: stats.known >= 30 ? stats.rto / stats.known : null,
      placedHourIst: o.hour,
      hasPhone: Boolean(o.phone_e164),
      hasEmail: Boolean(o.email),
    },
    { mediumAt: settings.mediumAt, highAt: settings.highAt },
  );
  await db.query(
    `update orders set rto_risk_score = $2, rto_risk_band = $3, rto_risk_reasons = $4, risk_scored_at = now(), risk_tag_written = false where id = $1`,
    [orderId, risk.score, risk.band, JSON.stringify(risk.reasons.slice(0, 12))],
  );
  return { address: check, risk };
}

/**
 * Store-wide RTO rate and usual COD order value, cached per workspace for up to an hour so a busy sale
 * does not rescan a year of orders for every new one. Runs inside the caller's workspace context.
 */
async function storeStats(db: Queryable, rto: string[]): Promise<{ known: number; rto: number; median_n: number; median_cod: string | null }> {
  const cached = (
    await db.query<{ known: number; rto: number; median_n: number; median_cod: string | null }>(
      `select known, rto, median_n, median_cod::text from cod_risk_stats
        where workspace_id = app.current_workspace_id() and computed_at > now() - make_interval(mins => ${STATS_MAX_AGE_MINUTES})`,
    )
  ).rows[0];
  if (cached) return cached;
  const r = (
    await db.query<{ known: number; rto: number; median_n: number; median_cod: string | null }>(
      `with x as (
         select ${outcomeSql('o2', '$1')} as outcome from orders o2
          where o2.payment_method = 'cod' and not o2.is_test and o2.placed_at > now() - make_interval(days => ${HISTORY_DAYS})
       ), m as (
         select count(*)::int n, (percentile_cont(0.5) within group (order by total))::numeric(14,2)::text median from orders
          where payment_method = 'cod' and not is_test and placed_at > now() - make_interval(days => ${MEDIAN_DAYS})
       )
       select (select count(*) filter (where outcome is not null) from x)::int known,
              (select count(*) filter (where outcome = 'rto') from x)::int rto,
              m.n median_n, m.median median_cod
         from m`,
      [rto],
    )
  ).rows[0]!;
  await db.query(
    `insert into cod_risk_stats (workspace_id, computed_at, known, rto, median_n, median_cod) values (app.current_workspace_id(), now(), $1, $2, $3, $4)
     on conflict (workspace_id) do update set computed_at = now(), known = excluded.known, rto = excluded.rto, median_n = excluded.median_n, median_cod = excluded.median_cod`,
    [r.known, r.rto, r.median_n, r.median_cod],
  );
  return r;
}

/** Payload values added to the order's domain events (journey filters and messages). */
export function riskEventPayload(r: ScoredOrder): Record<string, unknown> {
  return {
    address_quality: r.address.quality,
    address_issues: r.address.issues,
    address_ask: r.address.issues.length ? addressAskText(r.address.issues) : null,
    ...(r.risk ? { rto_risk: r.risk.band, rto_risk_score: r.risk.score } : {}),
  };
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
export async function getCodRiskSettings(pool: Pool, actor: Actor): Promise<CodRiskSettingsView> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), readSettings);
}

export async function updateCodRiskSettings(
  pool: Pool,
  actor: Actor,
  input: { enabled: boolean; mediumAt: number; highAt: number; rtoTags: string[]; shopifyTags: boolean },
): Promise<CodRiskSettingsView> {
  assertCan(actor.role, 'workspace.settings.edit');
  let t: { mediumAt: number; highAt: number };
  try {
    t = validateCodRiskSettings({ mediumAt: input.mediumAt, highAt: input.highAt });
  } catch (e) {
    throw new CodRiskError('invalid', e instanceof Error ? e.message : 'Check the thresholds.');
  }
  const tags = [...new Set((input.rtoTags ?? []).map((x) => String(x).trim()).filter(Boolean))];
  if (tags.length > 10) throw new CodRiskError('invalid', 'Use at most 10 RTO tags.');
  if (tags.some((x) => x.length > 40)) throw new CodRiskError('invalid', 'Keep each RTO tag under 40 characters.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const before = await readSettings(db);
    await db.query(
      `insert into workspace_settings (workspace_id, cod_risk_enabled, cod_risk_medium_at, cod_risk_high_at, cod_rto_tags, shopify_risk_tags, updated_by)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (workspace_id) do update set cod_risk_enabled = excluded.cod_risk_enabled, cod_risk_medium_at = excluded.cod_risk_medium_at,
         cod_risk_high_at = excluded.cod_risk_high_at, cod_rto_tags = excluded.cod_rto_tags, shopify_risk_tags = excluded.shopify_risk_tags,
         updated_by = $7, updated_at = now()`,
      [actor.workspaceId, Boolean(input.enabled), t.mediumAt, t.highAt, tags, Boolean(input.shopifyTags), actor.userId],
    );
    // RTO tags decide which orders count as returned: work the store rate out again on the next order.
    await db.query(`update cod_risk_stats set computed_at = 'epoch' where workspace_id = $1`, [actor.workspaceId]);
    const after = await readSettings(db);
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, before, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'settings.cod_risk_updated', 'workspace_settings', $1, $3, $4)`,
      [actor.workspaceId, actor.userId, before, after],
    );
    return after;
  });
}

// ---------------------------------------------------------------------------
// Report: does the score match what actually happened?
// ---------------------------------------------------------------------------
export interface RiskOutcomeRow {
  key: string;
  orders: number;
  /** Orders whose outcome is known (delivered or returned). */
  known: number;
  rto: number;
  /** rto / known, null when nothing is known yet. */
  rtoRate: number | null;
  value: number;
}
export interface CodRiskReport {
  days: number;
  settings: CodRiskSettingsView;
  scored: number;
  byBand: Record<CodRiskBand, RiskOutcomeRow>;
  byAddress: Record<'good' | 'check' | 'poor', RiskOutcomeRow>;
  /** Pincodes with at least 5 known outcomes, highest RTO rate first. */
  pincodes: RiskOutcomeRow[];
  /** Most common address issues among COD orders. */
  issues: Array<{ issue: AddressIssue; label: string; orders: number }>;
  overall: RiskOutcomeRow;
}

export async function codRiskReport(pool: Pool, actor: Actor, days = 90): Promise<CodRiskReport> {
  assertCan(actor.role, 'cod.read');
  const d = Math.min(Math.max(Math.round(days) || 90, 7), 365);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const settings = await readSettings(db);
    const rto = lowerTags(settings.rtoTags);
    const base = `select o.*, ${outcomeSql('o', '$1')} as outcome from orders o
                   where o.payment_method = 'cod' and not o.is_test and o.placed_at > now() - make_interval(days => $2)`;
    const agg = `count(*)::int orders, count(*) filter (where outcome is not null)::int known,
                 count(*) filter (where outcome = 'rto')::int rto, coalesce(sum(total), 0)::text value`;
    type Raw = { key: string | null; orders: number; known: number; rto: number; value: string };
    const row = (x: Raw | undefined, key: string): RiskOutcomeRow => ({
      key,
      orders: x?.orders ?? 0,
      known: x?.known ?? 0,
      rto: x?.rto ?? 0,
      rtoRate: x && x.known ? x.rto / x.known : null,
      value: x ? Number(x.value) : 0,
    });
    const [band, addr, pins, issues, all] = await Promise.all([
      db.query<Raw>(`with b as (${base}) select rto_risk_band as key, ${agg} from b where rto_risk_band is not null group by 1`, [rto, d]),
      db.query<Raw>(`with b as (${base}) select address_quality as key, ${agg} from b where address_quality is not null group by 1`, [rto, d]),
      db.query<Raw>(
        `with b as (${base}) select ship_pincode as key, ${agg} from b where ship_pincode is not null group by 1
          having count(*) filter (where outcome is not null) >= 5
          order by count(*) filter (where outcome = 'rto')::float / count(*) filter (where outcome is not null) desc, count(*) desc limit 15`,
        [rto, d],
      ),
      db.query<{ issue: AddressIssue; orders: number }>(
        `with b as (${base}) select i as issue, count(*)::int orders from b, unnest(b.address_issues) i group by 1 order by 2 desc limit 11`,
        [rto, d],
      ),
      db.query<Raw & { scored: number }>(`with b as (${base}) select 'all' as key, ${agg}, count(*) filter (where rto_risk_band is not null)::int scored from b`, [rto, d]),
    ]);
    const find = (rows: Raw[], k: string) => rows.find((x) => x.key === k);
    return {
      days: d,
      settings,
      scored: all.rows[0]?.scored ?? 0,
      byBand: { low: row(find(band.rows, 'low'), 'low'), medium: row(find(band.rows, 'medium'), 'medium'), high: row(find(band.rows, 'high'), 'high') },
      byAddress: { good: row(find(addr.rows, 'good'), 'good'), check: row(find(addr.rows, 'check'), 'check'), poor: row(find(addr.rows, 'poor'), 'poor') },
      pincodes: pins.rows.map((x) => row(x, x.key ?? '')),
      issues: issues.rows.filter((x) => x.issue in ADDRESS_ISSUE_INFO).map((x) => ({ issue: x.issue, label: ADDRESS_ISSUE_INFO[x.issue].label, orders: x.orders })),
      overall: row(all.rows[0], 'all'),
    };
  });
}

// ---------------------------------------------------------------------------
// One order (COD queue detail, order pages)
// ---------------------------------------------------------------------------
export interface OrderRisk {
  orderId: string;
  score: number | null;
  band: CodRiskBand | null;
  bandLabel: string | null;
  reasons: CodRiskReason[];
  addressQuality: 'good' | 'check' | 'poor' | null;
  addressIssues: Array<{ issue: AddressIssue; label: string }>;
  pincode: string | null;
  city: string | null;
  state: string | null;
  scoredAt: Date | null;
}

export async function orderRisk(pool: Pool, actor: Actor, orderId: string): Promise<OrderRisk> {
  assertCan(actor.role, 'cod.read');
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) throw new CodRiskError('not_found', 'Order not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string;
      rto_risk_score: number | null;
      rto_risk_band: CodRiskBand | null;
      rto_risk_reasons: CodRiskReason[] | null;
      address_quality: OrderRisk['addressQuality'];
      address_issues: string[];
      ship_pincode: string | null;
      ship_city: string | null;
      ship_state: string | null;
      risk_scored_at: Date | null;
    }>(
      `select id, rto_risk_score, rto_risk_band, rto_risk_reasons, address_quality, address_issues, ship_pincode, ship_city, ship_state, risk_scored_at
         from orders where id = $1`,
      [orderId],
    );
    const o = r.rows[0];
    if (!o) throw new CodRiskError('not_found', 'Order not found.');
    return {
      orderId: o.id,
      score: o.rto_risk_score,
      band: o.rto_risk_band,
      bandLabel: o.rto_risk_band ? COD_RISK_BAND_INFO[o.rto_risk_band].label : null,
      reasons: o.rto_risk_reasons ?? [],
      addressQuality: o.address_quality,
      addressIssues: o.address_issues
        .filter((i): i is AddressIssue => i in ADDRESS_ISSUE_INFO)
        .map((issue) => ({ issue, label: ADDRESS_ISSUE_INFO[issue].label })),
      pincode: o.ship_pincode,
      city: o.ship_city,
      state: o.ship_state,
      scoredAt: o.risk_scored_at,
    };
  });
}

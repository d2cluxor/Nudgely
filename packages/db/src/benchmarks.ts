import {
  BENCHMARK_METRICS,
  assertCan,
  benchmarkTip,
  brandMetricValue,
  isBenchmarkCategory,
  isBenchmarkMetric,
  peerPosition,
  pickCohort,
  sizeBandFor,
  type BenchmarkCategory,
  type BenchmarkMetric,
  type Cohort,
  type PeerPosition,
  type SizeBand,
  type WorkspaceRole,
} from '@nudgely/core';
import { withRole, withUser, withWorkspace, type Pool } from './with-workspace';

/**
 * Indian benchmarks (H4, migration 107). Maths and words live in @nudgely/core (benchmarks.ts).
 *
 * Nightly: each contributing brand's last-30-day numbers are worked out inside the brand
 * (computeBrandBenchmarks, RLS as usual) into benchmark_brand_metrics, then
 * app.benchmarks_publish (SECURITY DEFINER) groups them into benchmark_cohorts with only the
 * brand count and rounded quartiles, for groups of at least 10 brands. A brand never reads
 * another brand's row; the console reads only the cohorts.
 */

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const userCtx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export class BenchmarkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BenchmarkError';
  }
}

export interface BenchmarkSettingsView {
  category: BenchmarkCategory | null;
  contribute: boolean;
  updatedAt: Date | null;
}

export async function getBenchmarkSettings(pool: Pool, actor: Actor): Promise<BenchmarkSettingsView> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ category: string | null; contribute: boolean; updated_at: Date }>(
      `select category, contribute, updated_at from benchmark_settings limit 1`,
    );
    const s = r.rows[0];
    return {
      category: s?.category && isBenchmarkCategory(s.category) ? s.category : null,
      contribute: s?.contribute ?? true,
      updatedAt: s?.updated_at ?? null,
    };
  });
}

/** Category and opt-out (owner, admin). The audit trigger on benchmark_settings logs the change. */
export async function saveBenchmarkSettings(
  pool: Pool,
  actor: Actor,
  input: { category?: string | null; contribute: boolean },
): Promise<void> {
  assertCan(actor.role, 'workspace.settings.edit');
  const category = input.category ? String(input.category) : null;
  if (category !== null && !isBenchmarkCategory(category)) throw new BenchmarkError('Choose a category from the list.');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    await db.query(
      `insert into benchmark_settings (workspace_id, category, contribute, updated_by, updated_at)
       values ($1, $2, $3, $4, now())
       on conflict (workspace_id) do update set category = excluded.category, contribute = excluded.contribute,
         updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, category, !!input.contribute, actor.userId],
    );
    // Opting out also removes the brand's own numbers right away (they are not published again).
    if (!input.contribute) await db.query(`delete from benchmark_brand_metrics`);
  });
}

/** Yesterday in India time: the last day of the 30-day period. */
export function benchmarkPeriodEnd(now = new Date()): string {
  return new Date(now.getTime() + 330 * 60_000 - 86_400_000).toISOString().slice(0, 10);
}

export interface BrandBenchmarkRow {
  metric: BenchmarkMetric;
  value: number | null;
  numerator: number;
  denominator: number;
}

/**
 * The brand's own numbers for the 30 days ending `periodEnd` (IST), saved for the nightly
 * publish. Skips brands that opted out. Returns what was saved.
 */
export async function computeBrandBenchmarks(
  pool: Pool,
  workspaceId: string,
  periodEnd: string,
): Promise<{ sizeBand: SizeBand; rows: BrandBenchmarkRow[] } | null> {
  if (!UUID_RE.test(workspaceId) || !DATE_RE.test(periodEnd)) return null;
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const s = (await db.query<{ category: string | null; contribute: boolean }>(`select category, contribute from benchmark_settings limit 1`)).rows[0];
    if (s && !s.contribute) return null;
    // [start, end) in IST
    const range: unknown[] = [`${periodEnd}T00:00:00+05:30`, 29];
    const q = await db.query<{
      orders: number;
      wa_delivered: number;
      wa_read: number;
      delivered: number;
      clicked: number;
      replied: number;
      sent: number;
      messaged_contacts: number;
      opted_out: number;
      carts: number;
      recovered: number;
      cod_offered: number;
      cod_paid: number;
      revenue: string | null;
    }>(
      `with w as (select ($1::timestamptz - make_interval(days => $2)) as s, ($1::timestamptz + interval '1 day') as e),
       m as (
         select m.channel, m.contact_id, m.sent_at, m.delivered_at, m.read_at, m.first_clicked_at, m.status
           from messages m, w
          where m.purpose = 'marketing' and m.created_at >= w.s - interval '2 days' and m.created_at < w.e
            and m.sent_at >= w.s and m.sent_at < w.e)
       select
         (select count(*)::int from orders o, w where o.placed_at >= w.s and o.placed_at < w.e and o.cancelled_at is null and not o.is_test) as orders,
         (select count(*)::int from m where channel = 'whatsapp' and (delivered_at is not null or read_at is not null)) as wa_delivered,
         (select count(*)::int from m where channel = 'whatsapp' and read_at is not null) as wa_read,
         (select count(*)::int from m where delivered_at is not null or read_at is not null) as delivered,
         (select count(*)::int from m where (delivered_at is not null or read_at is not null) and first_clicked_at is not null) as clicked,
         (select count(*)::int from m where (delivered_at is not null or read_at is not null) and m.contact_id is not null
             and exists (select 1 from inbound_messages i where i.contact_id = m.contact_id and i.intent <> 'stop'
                           and i.received_at > m.sent_at and i.received_at <= m.sent_at + interval '24 hours')) as replied,
         (select count(*)::int from m where status in ('sent', 'delivered', 'read')) as sent,
         (select count(distinct contact_id)::int from m where contact_id is not null) as messaged_contacts,
         (select count(distinct ce.contact_id)::int from consent_events ce, w
           where ce.action = 'withdraw' and ce.purpose = 'marketing' and ce.occurred_at >= w.s and ce.occurred_at < w.e
             and ce.contact_id in (select contact_id from m where contact_id is not null)) as opted_out,
         (select count(*)::int from checkouts c, w where c.abandoned_at >= w.s and c.abandoned_at < w.e
             and exists (select 1 from journey_enrollments e where e.trigger_ref_type = 'checkout' and e.trigger_ref_id = c.id)) as carts,
         (select count(*)::int from checkouts c, w where c.abandoned_at >= w.s and c.abandoned_at < w.e and c.status = 'recovered'
             and exists (select 1 from journey_enrollments e where e.trigger_ref_type = 'checkout' and e.trigger_ref_id = c.id)) as recovered,
         (select count(distinct p.order_id)::int from payment_links p, w where p.created_at >= w.s and p.created_at < w.e) as cod_offered,
         (select count(distinct p.order_id)::int from payment_links p, w where p.created_at >= w.s and p.created_at < w.e and p.status = 'paid') as cod_paid,
         (select sum(c.revenue)::text from conversions c, w where c.attributed_touch_id is not null and c.converted_at >= w.s and c.converted_at < w.e) as revenue`,
      range,
    );
    const x = q.rows[0]!;
    const pairs: Record<BenchmarkMetric, [number, number]> = {
      read_rate: [x.wa_read, x.wa_delivered],
      click_rate: [x.clicked, x.delivered],
      reply_rate: [x.replied, x.delivered],
      optout_rate: [x.opted_out, x.messaged_contacts],
      cart_recovery_rate: [x.recovered, x.carts],
      cod_prepaid_rate: [x.cod_paid, x.cod_offered],
      revenue_per_message: [Number(x.revenue ?? 0), x.sent],
    };
    const sizeBand = sizeBandFor(x.orders);
    const category = s?.category && isBenchmarkCategory(s.category) ? s.category : null;
    const rows: BrandBenchmarkRow[] = BENCHMARK_METRICS.map((metric) => {
      const [n, d] = pairs[metric];
      return { metric, value: brandMetricValue(metric, n, d), numerator: n, denominator: d };
    });
    for (const r of rows)
      await db.query(
        `insert into benchmark_brand_metrics (workspace_id, period_end, metric, value, numerator, denominator, category, size_band, computed_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, now())
         on conflict (workspace_id, period_end, metric) do update set value = excluded.value, numerator = excluded.numerator,
           denominator = excluded.denominator, category = excluded.category, size_band = excluded.size_band, computed_at = now()`,
        [workspaceId, periodEnd, r.metric, r.value, r.numerator, r.denominator, category, sizeBand],
      );
    await db.query(`delete from benchmark_brand_metrics where period_end < $1::date - 60`, [periodEnd]);
    return { sizeBand, rows };
  });
}

/** Live brands that contribute. */
export async function benchmarkBrandsDue(pool: Pool, limit = 5000): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>('select out_workspace_id from app.benchmark_brands_due($1)', [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

/** Builds the cohorts for a period (k ≥ 10 enforced in SQL). Returns the number of groups. */
export async function publishBenchmarks(pool: Pool, periodEnd: string, minBrands = 10): Promise<number> {
  if (!DATE_RE.test(periodEnd)) throw new BenchmarkError('bad period');
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ n: number }>('select app.benchmarks_publish($1::date, $2) as n', [periodEnd, minBrands]);
    return r.rows[0]!.n;
  });
}

const toCohort = (x: { metric: string; category: string; size_band: string; brands: number; p25: string; p50: string; p75: string }): Cohort | null =>
  isBenchmarkMetric(x.metric)
    ? { metric: x.metric, category: x.category, sizeBand: x.size_band, brands: x.brands, p25: Number(x.p25), p50: Number(x.p50), p75: Number(x.p75) }
    : null;

export interface BenchmarkLine {
  metric: BenchmarkMetric;
  /** The brand's value, or null when its volume was too low. */
  value: number | null;
  volume: number;
  cohort: Cohort | null;
  position: PeerPosition | null;
  tip: string | null;
}

export type BenchmarkView =
  | { optedOut: true; settings: BenchmarkSettingsView }
  | {
      optedOut: false;
      settings: BenchmarkSettingsView;
      periodEnd: string | null;
      sizeBand: SizeBand | null;
      lines: BenchmarkLine[];
    };

/** "You vs similar brands" for the analytics page. Opted-out brands see nothing. */
export async function benchmarkView(pool: Pool, actor: Actor): Promise<BenchmarkView> {
  assertCan(actor.role, 'analytics.read');
  const settings = await getBenchmarkSettings(pool, actor);
  if (!settings.contribute) return { optedOut: true, settings };
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const mine = await db.query<{ period_end: string; metric: string; value: string | null; denominator: string; size_band: SizeBand }>(
      `select period_end::text, metric, value::text, denominator::text, size_band from benchmark_brand_metrics
        where period_end = (select max(period_end) from benchmark_brand_metrics)`,
    );
    const periodEnd = mine.rows[0]?.period_end ?? (await db.query<{ p: string | null }>(`select max(period_end)::text as p from benchmark_cohorts`)).rows[0]!.p;
    const sizeBand = mine.rows[0]?.size_band ?? null;
    const cohorts = periodEnd
      ? (
          await db.query<{ metric: string; category: string; size_band: string; brands: number; p25: string; p50: string; p75: string }>(
            `select metric, category, size_band, brands, p25::text, p50::text, p75::text from benchmark_cohorts
              where period_end = (select max(period_end) from benchmark_cohorts where period_end <= $1::date)`,
            [periodEnd],
          )
        ).rows
          .map(toCohort)
          .filter((c): c is Cohort => !!c)
      : [];
    const lines = BENCHMARK_METRICS.map((metric): BenchmarkLine => {
      const m = mine.rows.find((r) => r.metric === metric);
      const value = m?.value != null ? Number(m.value) : null;
      const cohort = pickCohort(cohorts, metric, settings.category, sizeBand);
      const position = value !== null && cohort ? peerPosition(metric, value, cohort) : null;
      return { metric, value, volume: Number(m?.denominator ?? 0), cohort, position, tip: position ? benchmarkTip(metric, position) : null };
    });
    return { optedOut: false, settings, periodEnd, sizeBand, lines };
  });
}

export interface StaffBenchmarks {
  periodEnd: string | null;
  cohorts: Cohort[];
}

/** Console: the latest cohorts only (aggregate; every staff level). */
export async function staffBenchmarks(pool: Pool, userId: string): Promise<StaffBenchmarks> {
  const v = await withUser(pool, userId, async (db) => {
    const r = await db.query<{ v: { periodEnd: string | null; cohorts: Array<{ metric: string; category: string; sizeBand: string; brands: number; p25: number; p50: number; p75: number }> } }>(
      'select app.bm_console($1) as v',
      [userId],
    );
    return r.rows[0]!.v;
  });
  return {
    periodEnd: v.periodEnd,
    cohorts: v.cohorts
      .filter((c) => isBenchmarkMetric(c.metric))
      .map((c) => ({ ...c, metric: c.metric as BenchmarkMetric, p25: Number(c.p25), p50: Number(c.p50), p75: Number(c.p75) })),
  };
}


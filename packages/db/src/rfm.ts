import { assertCan, RFM_COHORTS, RFM_GRID, RFM_MIN_CUSTOMERS, RFM_WINDOW_DAYS, type RfmCohort, type WorkspaceRole } from '@nudgely/core';
import { rfmSegmentIds, refreshSegmentAsSystem } from './segments';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Nightly RFM scoring (FR-SEG-004, doc 03 F-08) and order-stat reconciliation.
 *
 * One transaction per workspace, run as actor_type 'system':
 * 1. contacts.total_orders / total_spent / first_order_at / last_order_at are recomputed from
 *    `orders` (cancelled and test orders excluded). The normaliser keeps them current as orders arrive;
 *    this repairs drift.
 * 2. R, F and M are scored 1–5 by percent rank over orders in the trailing window, and the
 *    cohort is looked up in RFM_GRID (@nudgely/core). Rows are only written when a value changes.
 * 3. A snapshot of cohort counts and revenue is stored for the RFM page.
 * Afterwards, dynamic segments with an RFM rule are refreshed.
 */
export class RfmError extends Error {
  constructor(
    public readonly code: 'too_soon',
    message: string,
  ) {
    super(message);
    this.name = 'RfmError';
  }
}

export interface RfmCohortStat {
  contacts: number;
  revenue: number;
}

export interface RfmSnapshot {
  computedAt: Date;
  windowDays: number;
  customers: number;
  revenue: number;
  cohorts: Record<RfmCohort, RfmCohortStat>;
  trigger: 'schedule' | 'manual';
  durationMs: number | null;
  lowConfidence: boolean;
}

export interface RfmRunResult {
  snapshot: RfmSnapshot;
  contactsChanged: number;
  statsChanged: number;
  segmentsRefreshed: number;
}

const BASE = 'c.deleted_at is null and c.pseudonymised_at is null';
const MANUAL_MIN_GAP_MINUTES = 5;
const KEEP_SNAPSHOTS = 90;

/** CASE expression mapping integer columns r and fm to the cohort, generated from RFM_GRID. */
function cohortCase(r: string, fm: string): string {
  const whens: string[] = [];
  RFM_GRID.forEach((row, ri) =>
    row.forEach((cohort, fi) => {
      if (!(RFM_COHORTS as readonly string[]).includes(cohort) || !/^[a-z_]+$/.test(cohort)) throw new Error('bad cohort');
      whens.push(`when ${(ri + 1) * 10 + fi + 1} then '${cohort}'`);
    }),
  );
  return `(case ${r} * 10 + ${fm} ${whens.join(' ')} end)`;
}

const SCORE = (col: string) => `(1 + least(4, floor(percent_rank() over (order by ${col}) * 5)))::smallint`;

async function score(db: Queryable, windowDays: number, now: Date): Promise<{ contactsChanged: number; statsChanged: number }> {
  // Whole-workspace set updates: hash/merge joins are always right here, and a nested loop
  // chosen from stale statistics (e.g. right after a store backfill) took minutes in testing.
  await db.query('set local enable_nestloop = off');
  const stats = await db.query(
    `update contacts c set total_orders = a.n, total_spent = a.s, first_order_at = a.f, last_order_at = a.l
       from (select contact_id, count(*)::int n, coalesce(sum(total), 0) s, min(placed_at) f, max(placed_at) l
               from orders where contact_id is not null and cancelled_at is null and not is_test group by contact_id) a
      where c.id = a.contact_id and ${BASE}
        and (c.total_orders, c.total_spent, c.first_order_at, c.last_order_at) is distinct from (a.n, a.s, a.f, a.l)`,
  );
  const cleared = await db.query(
    `update contacts c set total_orders = 0, total_spent = 0, first_order_at = null, last_order_at = null
      where ${BASE} and (c.total_orders <> 0 or c.total_spent <> 0 or c.last_order_at is not null)
        and not exists (select 1 from orders o where o.contact_id = c.id and o.cancelled_at is null and not o.is_test)`,
  );
  const inWindow = `o.contact_id is not null and o.cancelled_at is null and not o.is_test
        and o.placed_at >= $1::timestamptz - make_interval(days => $2) and o.placed_at <= $1::timestamptz`;
  const scored = await db.query(
    `with w as (
       select o.contact_id, max(o.placed_at) last_at, count(*) n, sum(o.total) amt
         from orders o join contacts c on c.id = o.contact_id and ${BASE}
        where ${inWindow}
        group by o.contact_id
     ), s as (
       select contact_id, ${SCORE('last_at')} r, ${SCORE('n')} f, ${SCORE('amt')} m from w
     ), l as (
       select s.*, ${cohortCase('s.r', 'least(5, greatest(1, round((s.f + s.m) / 2.0)))::int')} cohort from s
     )
     update contacts c set rfm_recency = l.r, rfm_frequency = l.f, rfm_monetary = l.m, rfm_segment = l.cohort
       from l where c.id = l.contact_id
        and (c.rfm_recency, c.rfm_frequency, c.rfm_monetary, c.rfm_segment) is distinct from (l.r, l.f, l.m, l.cohort)`,
    [now, windowDays],
  );
  // Customers whose orders are all older than the window: lowest scores ("lost").
  const lost = await db.query(
    `update contacts c set rfm_recency = 1, rfm_frequency = 1, rfm_monetary = 1, rfm_segment = 'lost'
      where ${BASE} and c.total_orders > 0
        and (c.rfm_recency, c.rfm_frequency, c.rfm_monetary, c.rfm_segment) is distinct from (1::smallint, 1::smallint, 1::smallint, 'lost')
        and not exists (select 1 from orders o where o.contact_id = c.id and ${inWindow})`,
    [now, windowDays],
  );
  // No orders at all (or only cancelled ones): no RFM.
  const none = await db.query(
    `update contacts c set rfm_recency = null, rfm_frequency = null, rfm_monetary = null, rfm_segment = null
      where ${BASE} and c.total_orders = 0
        and (c.rfm_segment is not null or c.rfm_recency is not null or c.rfm_frequency is not null or c.rfm_monetary is not null)`,
  );
  return {
    contactsChanged: (scored.rowCount ?? 0) + (lost.rowCount ?? 0) + (none.rowCount ?? 0),
    statsChanged: (stats.rowCount ?? 0) + (cleared.rowCount ?? 0),
  };
}

async function summarise(db: Queryable, windowDays: number, now: Date) {
  const r = await db.query<{ cohort: RfmCohort; contacts: number; revenue: string }>(
    `select c.rfm_segment cohort, count(*)::int contacts, coalesce(sum(w.amt), 0) revenue
       from contacts c
       left join (select contact_id, sum(total) amt from orders
                   where contact_id is not null and cancelled_at is null and not is_test
                     and placed_at >= $1::timestamptz - make_interval(days => $2) and placed_at <= $1::timestamptz
                   group by contact_id) w on w.contact_id = c.id
      where ${BASE} and c.rfm_segment is not null
      group by 1`,
    [now, windowDays],
  );
  const cohorts = Object.fromEntries(RFM_COHORTS.map((c) => [c, { contacts: 0, revenue: 0 }])) as Record<RfmCohort, RfmCohortStat>;
  let revenue = 0;
  for (const row of r.rows) {
    cohorts[row.cohort] = { contacts: row.contacts, revenue: Number(row.revenue) };
    revenue += Number(row.revenue);
  }
  const customers = await db.query<{ n: number }>(
    `select count(*)::int n from contacts c where ${BASE} and c.rfm_frequency is not null
        and exists (select 1 from orders o where o.contact_id = c.id and o.cancelled_at is null and not o.is_test
                     and o.placed_at >= $1::timestamptz - make_interval(days => $2) and o.placed_at <= $1::timestamptz)`,
    [now, windowDays],
  );
  return { cohorts, revenue: Math.round(revenue * 100) / 100, customers: customers.rows[0]!.n };
}

async function run(
  pool: Pool,
  workspaceId: string,
  trigger: 'schedule' | 'manual',
  opts: { now?: Date; windowDays?: number; userId?: string },
): Promise<RfmRunResult> {
  const now = opts.now ?? new Date();
  const windowDays = opts.windowDays ?? RFM_WINDOW_DAYS;
  const started = Date.now();
  const ctx = opts.userId
    ? { workspaceId, userId: opts.userId, actorType: 'user' as const }
    : { workspaceId, actorType: 'system' as const };
  const out = await withWorkspace(pool, ctx, async (db) => {
    // One run per workspace at a time: a second concurrent run waits, then sees fresh data.
    await db.query(`select pg_advisory_xact_lock(hashtext('rfm'), hashtext($1))`, [workspaceId]);
    if (trigger === 'manual') {
      const last = await db.query(`select 1 from rfm_snapshots where computed_at > now() - make_interval(mins => $1) limit 1`, [MANUAL_MIN_GAP_MINUTES]);
      if (last.rowCount) throw new RfmError('too_soon', `RFM was worked out less than ${MANUAL_MIN_GAP_MINUTES} minutes ago. Try again shortly.`);
    }
    const changed = await score(db, windowDays, now);
    const sum = await summarise(db, windowDays, now);
    const durationMs = Date.now() - started;
    const ins = await db.query<{ computed_at: Date }>(
      `insert into rfm_snapshots (workspace_id, window_days, customers, revenue, cohorts, duration_ms, trigger)
       values ($1, $2, $3, $4, $5, $6, $7) returning computed_at`,
      [workspaceId, windowDays, sum.customers, sum.revenue, sum.cohorts, durationMs, trigger],
    );
    await db.query(
      `delete from rfm_snapshots where id in (select id from rfm_snapshots order by computed_at desc offset $1)`,
      [KEEP_SNAPSHOTS],
    );
    const segments = await rfmSegmentIds(db);
    const snapshot: RfmSnapshot = {
      computedAt: ins.rows[0]!.computed_at,
      windowDays,
      customers: sum.customers,
      revenue: sum.revenue,
      cohorts: sum.cohorts,
      trigger,
      durationMs,
      lowConfidence: sum.customers < RFM_MIN_CUSTOMERS,
    };
    return { snapshot, ...changed, segments };
  });
  let segmentsRefreshed = 0;
  for (const id of out.segments) if ((await refreshSegmentAsSystem(pool, workspaceId, id)) !== null) segmentsRefreshed++;
  return { snapshot: out.snapshot, contactsChanged: out.contactsChanged, statsChanged: out.statsChanged, segmentsRefreshed };
}

/** Worker entry point (`rfm-compute` task). */
export async function computeRfm(pool: Pool, workspaceId: string, opts: { now?: Date; windowDays?: number } = {}): Promise<RfmRunResult> {
  return run(pool, workspaceId, 'schedule', opts);
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

/** "Recalculate now" on the RFM page. Limited to one run every few minutes per workspace. */
export async function recalculateRfm(pool: Pool, actor: Actor): Promise<RfmRunResult> {
  assertCan(actor.role, 'segments.write');
  return run(pool, actor.workspaceId, 'manual', { userId: actor.userId });
}

export interface RfmOverview {
  latest: RfmSnapshot | null;
  orderingContacts: number;
}

export async function getRfmOverview(pool: Pool, actor: Actor): Promise<RfmOverview> {
  assertCan(actor.role, 'segments.read');
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const r = await db.query<{
      computed_at: Date;
      window_days: number;
      customers: number;
      revenue: string;
      cohorts: Record<RfmCohort, RfmCohortStat>;
      trigger: 'schedule' | 'manual';
      duration_ms: number | null;
    }>(`select computed_at, window_days, customers, revenue, cohorts, trigger, duration_ms from rfm_snapshots order by computed_at desc limit 1`);
    const n = await db.query<{ n: number }>(`select count(distinct contact_id)::int n from orders where contact_id is not null and cancelled_at is null and not is_test`);
    const s = r.rows[0];
    return {
      orderingContacts: n.rows[0]!.n,
      latest: s
        ? {
            computedAt: s.computed_at,
            windowDays: s.window_days,
            customers: s.customers,
            revenue: Number(s.revenue),
            cohorts: { ...Object.fromEntries(RFM_COHORTS.map((c) => [c, { contacts: 0, revenue: 0 }])), ...s.cohorts } as Record<RfmCohort, RfmCohortStat>,
            trigger: s.trigger,
            durationMs: s.duration_ms,
            lowConfidence: s.customers < RFM_MIN_CUSTOMERS,
          }
        : null,
    };
  });
}

import {
  PREDICTION_MIN,
  assertCan,
  backtestPredictions,
  predictCustomers,
  type ChurnRisk,
  type CustomerHistory,
  type CustomerPrediction,
  type WorkspaceRole,
} from '@nudgely/core';
import { predictionSegmentIds, refreshSegmentAsSystem } from './segments';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Customer predictions (BUILD-PLAN C6; migration 073), run nightly after RFM and on demand.
 *
 * 1. Read every live contact's orders (cancelled and test orders excluded).
 * 2. Fit the model in @nudgely/core (BG/NBD + Gamma-Gamma, or a simple heuristic for small
 *    stores) and predict per customer: chance they are still a customer, churn risk, expected
 *    orders, value over the next year and the next order date. A holdout check (fit on all
 *    but the last 90 days, compare with what happened) is stored with the run.
 * 3. Write the values on contacts (only rows that change), clear them for contacts with no
 *    orders, and raise journey events:
 *    - prediction.churn_risk_high when a customer moves from low/medium into high risk (not on
 *      the first run, which would flag a backlog of long-gone customers at once);
 *    - prediction.order_due when the stored next order date has arrived (the new prediction is
 *      then pushed past today by the model, so each date fires once).
 * 4. Store a run summary and refresh dynamic segments that use prediction fields.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export class PredictionError extends Error {
  constructor(
    readonly code: 'too_soon',
    message: string,
  ) {
    super(message);
    this.name = 'PredictionError';
  }
}

export interface PredictionRiskBand {
  contacts: number;
  value: number;
}
export interface PredictionRun {
  id: string;
  computedAt: Date;
  model: 'bgnbd' | 'heuristic';
  reason: string | null;
  horizonDays: number;
  customers: number;
  repeatCustomers: number;
  medianGapDays: number | null;
  predictedValue: number;
  byRisk: Record<ChurnRisk, PredictionRiskBand>;
  dueNext30Days: number;
  backtest: {
    model: string;
    customers: number;
    predictedOrders: number;
    actualOrders: number;
    mae: number;
    rankCorrelation: number | null;
    topDecileCapture: number | null;
  } | null;
  trigger: 'schedule' | 'manual';
  durationMs: number | null;
}

export interface PredictionRunResult {
  run: PredictionRun;
  contactsChanged: number;
  churnEvents: number;
  dueEvents: number;
  segmentsRefreshed: number;
}

const BASE = 'c.deleted_at is null and c.pseudonymised_at is null';
const HORIZON_DAYS = 365;
const BACKTEST_DAYS = 90;
const MANUAL_MIN_GAP_MINUTES = 5;
const KEEP_RUNS = 90;
const CHUNK = 5000;
const DUE_WINDOW_DAYS = 7;
const RECENT_ORDER_DAYS = 14;
const RISKS: ChurnRisk[] = ['low', 'medium', 'high'];

/** India date (YYYY-MM-DD) of an instant: due dates are calendar days for Indian stores. */
const istDay = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
const round2 = (n: number) => Math.round(n * 100) / 100;

async function readHistories(db: Queryable): Promise<CustomerHistory[]> {
  await db.query('set local enable_nestloop = off');
  const r = await db.query<{ contact_id: string; dates: Date[]; totals: string[] }>(
    `select o.contact_id, array_agg(o.placed_at order by o.placed_at) dates, array_agg(coalesce(o.total, 0)::text order by o.placed_at) totals
       from orders o join contacts c on c.id = o.contact_id and ${BASE}
      where o.cancelled_at is null and not o.is_test and o.placed_at is not null
      group by o.contact_id`,
  );
  return r.rows.map((x) => ({ contactId: x.contact_id, orderDates: x.dates.map((d) => new Date(d)), orderValues: x.totals.map(Number) }));
}

function toRun(row: {
  id: string;
  computed_at: Date;
  model: 'bgnbd' | 'heuristic';
  reason: string | null;
  horizon_days: number;
  customers: number;
  repeat_customers: number;
  median_gap_days: string | null;
  totals: { predicted_value?: number; by_risk?: Record<ChurnRisk, PredictionRiskBand>; due_30d?: number };
  backtest: PredictionRun['backtest'];
  trigger: 'schedule' | 'manual';
  duration_ms: number | null;
}): PredictionRun {
  const empty = Object.fromEntries(RISKS.map((k) => [k, { contacts: 0, value: 0 }])) as Record<ChurnRisk, PredictionRiskBand>;
  return {
    id: row.id,
    computedAt: row.computed_at,
    model: row.model,
    reason: row.reason,
    horizonDays: row.horizon_days,
    customers: row.customers,
    repeatCustomers: row.repeat_customers,
    medianGapDays: row.median_gap_days == null ? null : Number(row.median_gap_days),
    predictedValue: row.totals.predicted_value ?? 0,
    byRisk: { ...empty, ...(row.totals.by_risk ?? {}) },
    dueNext30Days: row.totals.due_30d ?? 0,
    backtest: row.backtest,
    trigger: row.trigger,
    durationMs: row.duration_ms,
  };
}
const RUN_COLS = `id, computed_at, model, reason, horizon_days, customers, repeat_customers, median_gap_days::text, totals, backtest, trigger, duration_ms`;

async function run(pool: Pool, workspaceId: string, trigger: 'schedule' | 'manual', opts: { now?: Date; userId?: string }): Promise<PredictionRunResult> {
  const now = opts.now ?? new Date();
  const started = Date.now();
  const ctx = opts.userId ? { workspaceId, userId: opts.userId, actorType: 'user' as const } : { workspaceId, actorType: 'system' as const };
  const out = await withWorkspace(pool, ctx, async (db) => {
    await db.query(`select pg_advisory_xact_lock(hashtext('predictions'), hashtext($1))`, [workspaceId]);
    if (trigger === 'manual') {
      const last = await db.query(`select 1 from prediction_runs where computed_at > now() - make_interval(mins => $1) limit 1`, [MANUAL_MIN_GAP_MINUTES]);
      if (last.rowCount) throw new PredictionError('too_soon', `Predictions were worked out less than ${MANUAL_MIN_GAP_MINUTES} minutes ago. Try again shortly.`);
    }
    const histories = await readHistories(db);
    const { info, predictions } = predictCustomers(histories, { now, horizonDays: HORIZON_DAYS });
    const enough = info.customers >= PREDICTION_MIN.customers;
    const backtest = enough ? backtestPredictions(histories, new Date(now.getTime() - BACKTEST_DAYS * 86_400_000), BACKTEST_DAYS) : null;

    const prev = await db.query<{ model: string }>(`select model from prediction_runs order by computed_at desc limit 1`);
    // No churn events on the first run (it would flag the whole backlog at once) or when the model
    // changed since the last run (the two models band customers differently: a switch is not news).
    const quietChurn = !prev.rowCount || prev.rows[0]!.model !== info.model;
    const lastOrder = new Map(histories.map((h) => [h.contactId, Math.max(...h.orderDates.map((d) => d.getTime()))]));
    const dueFloor = istDay(new Date(now.getTime() - DUE_WINDOW_DAYS * 86_400_000));
    const today = istDay(now);
    let contactsChanged = 0;
    let churnEvents = 0;
    let dueEvents = 0;
    for (let i = 0; i < predictions.length; i += CHUNK) {
      const part = predictions.slice(i, i + CHUNK);
      const col = <T>(f: (p: CustomerPrediction) => T) => part.map(f);
      const r = await db.query<{ id: string; old_risk: ChurnRisk | null; new_risk: ChurnRisk; notified_at: Date | null; changed: boolean }>(
        `with v as (
           select * from unnest($1::uuid[], $2::numeric[], $3::numeric[], $4::text[], $5::numeric[], $6::date[])
             as t(id, value, p_alive, risk, exp90, due)
         ), old as (
           select c.id, c.churn_risk, c.due_notified_at from contacts c join v on v.id = c.id where ${BASE} for update of c
         ), upd as (
           update contacts c set predicted_value = v.value, p_alive = v.p_alive, churn_risk = v.risk, expected_orders_90d = v.exp90,
                  next_order_on = v.due, predicted_at = $7
             from v where c.id = v.id and ${BASE}
              and (c.predicted_value, c.p_alive, c.churn_risk, c.expected_orders_90d, c.next_order_on)
                  is distinct from (v.value, v.p_alive, v.risk, v.exp90, v.due)
           returning c.id
         )
         select old.id, old.churn_risk old_risk, v.risk new_risk, old.due_notified_at notified_at, (upd.id is not null) changed
           from old join v on v.id = old.id left join upd on upd.id = old.id`,
        [
          col((p) => p.contactId),
          col((p) => round2(p.predictedValueHorizon)),
          col((p) => Math.round(p.pAlive * 10_000) / 10_000),
          col((p) => p.churnRisk),
          col((p) => Math.round(p.expectedOrders90d * 1000) / 1000),
          col((p) => (p.nextOrderOn ? p.nextOrderOn.toISOString().slice(0, 10) : null)),
          now,
        ],
      );
      const byId = new Map(part.map((p) => [p.contactId, p]));
      const events: Array<[string, string, Record<string, unknown>]> = [];
      const notified: string[] = [];
      for (const row of r.rows) {
        if (row.changed) contactsChanged++;
        const p = byId.get(row.id)!;
        const payload = { churn_risk: p.churnRisk, p_alive: Math.round(p.pAlive * 100) / 100, predicted_value: round2(p.predictedValueHorizon) };
        const last = lastOrder.get(row.id) ?? 0;
        const recentOrder = now.getTime() - last < RECENT_ORDER_DAYS * 86_400_000;
        if (!quietChurn && !recentOrder && row.new_risk === 'high' && (row.old_risk === 'low' || row.old_risk === 'medium')) {
          events.push([row.id, 'prediction.churn_risk_high', { ...payload, period: today.slice(0, 7) }]);
          churnEvents++;
        }
        // Their predicted date arrived (recently: long-overdue customers are not "due", they are
        // slipping) and they are still likely to buy. Once per buying cycle: not again until they
        // order, however the date shifts. The date itself stays put between orders (core).
        const due = p.nextOrderOn ? p.nextOrderOn.toISOString().slice(0, 10) : null;
        const notifiedThisCycle = row.notified_at !== null && row.notified_at.getTime() > last;
        if (due && due <= today && due >= dueFloor && p.churnRisk !== 'high' && !notifiedThisCycle) {
          events.push([row.id, 'prediction.order_due', { ...payload, due_on: due }]);
          notified.push(row.id);
          dueEvents++;
        }
      }
      if (notified.length) await db.query(`update contacts c set due_notified_at = $2 where c.id = any($1::uuid[]) and ${BASE}`, [notified, now]);
      if (events.length)
        await db.query(
          `insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload)
           select $1, t.type, 'prediction', t.id, t.id, t.payload from unnest($2::uuid[], $3::text[], $4::jsonb[]) as t(id, type, payload)`,
          [workspaceId, events.map((e) => e[0]), events.map((e) => e[1]), events.map((e) => JSON.stringify(e[2]))],
        );
    }
    // Contacts with no (remaining) orders: no predictions.
    const cleared = await db.query(
      `update contacts c set predicted_value = null, p_alive = null, churn_risk = null, expected_orders_90d = null, next_order_on = null, predicted_at = null
        where ${BASE} and (c.churn_risk is not null or c.predicted_value is not null or c.next_order_on is not null)
          and not (c.id = any($1::uuid[]))`,
      [predictions.map((p) => p.contactId)],
    );
    contactsChanged += cleared.rowCount ?? 0;

    const byRisk = Object.fromEntries(RISKS.map((k) => [k, { contacts: 0, value: 0 }])) as Record<ChurnRisk, PredictionRiskBand>;
    let total = 0;
    let due30 = 0;
    const in30 = new Date(now.getTime() + 30 * 86_400_000);
    for (const p of predictions) {
      byRisk[p.churnRisk].contacts++;
      byRisk[p.churnRisk].value += p.predictedValueHorizon;
      total += p.predictedValueHorizon;
      if (p.nextOrderOn && p.nextOrderOn <= in30) due30++;
    }
    for (const k of RISKS) byRisk[k].value = round2(byRisk[k].value);
    const durationMs = Date.now() - started;
    const ins = await db.query<Parameters<typeof toRun>[0]>(
      `insert into prediction_runs (workspace_id, model, reason, params, horizon_days, customers, repeat_customers, median_gap_days, totals, backtest, duration_ms, trigger)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning ${RUN_COLS}`,
      [
        workspaceId,
        info.model,
        info.reason?.slice(0, 60) ?? null,
        Object.fromEntries(Object.entries(info.params).filter(([, v]) => Number.isFinite(v))),
        HORIZON_DAYS,
        info.customers,
        info.repeatCustomers,
        info.medianGapDays == null ? null : Math.round(info.medianGapDays * 10) / 10,
        { predicted_value: round2(total), by_risk: byRisk, due_30d: due30 },
        backtest,
        durationMs,
        trigger,
      ],
    );
    await db.query(`delete from prediction_runs where id in (select id from prediction_runs order by computed_at desc offset $1)`, [KEEP_RUNS]);
    const segments = await predictionSegmentIds(db);
    return { run: toRun(ins.rows[0]!), contactsChanged, churnEvents, dueEvents, segments };
  });
  let segmentsRefreshed = 0;
  for (const id of out.segments) if ((await refreshSegmentAsSystem(pool, workspaceId, id)) !== null) segmentsRefreshed++;
  return { run: out.run, contactsChanged: out.contactsChanged, churnEvents: out.churnEvents, dueEvents: out.dueEvents, segmentsRefreshed };
}

/** Worker entry point (`predictions-compute`). */
export async function computePredictions(pool: Pool, workspaceId: string, opts: { now?: Date } = {}): Promise<PredictionRunResult> {
  return run(pool, workspaceId, 'schedule', opts);
}

/** "Work out again" on the Predictions page (at most every 5 minutes). */
export async function recalculatePredictions(pool: Pool, actor: Actor): Promise<PredictionRunResult> {
  assertCan(actor.role, 'segments.write');
  return run(pool, actor.workspaceId, 'manual', { userId: actor.userId });
}

export interface PredictedCustomer {
  contactId: string;
  name: string | null;
  totalSpent: number;
  totalOrders: number;
  lastOrderAt: Date | null;
  predictedValue: number | null;
  pAlive: number | null;
  churnRisk: ChurnRisk | null;
  nextOrderOn: string | null;
}

export interface PredictionsOverview {
  latest: PredictionRun | null;
  history: Array<Pick<PredictionRun, 'computedAt' | 'predictedValue' | 'customers' | 'byRisk'>>;
  /** High-value customers at high churn risk (most valuable first). */
  atRisk: PredictedCustomer[];
  /** Customers whose next order is predicted in the next 14 days (soonest first). */
  dueSoon: PredictedCustomer[];
  /** Most valuable customers over the next year. */
  topValue: PredictedCustomer[];
}

const CUSTOMER_COLS = `c.id, nullif(trim(concat_ws(' ', c.first_name, c.last_name)), '') as name, c.total_spent::text, c.total_orders, c.last_order_at,
  c.predicted_value::text, c.p_alive::text, c.churn_risk, c.next_order_on::text`;
type CustomerRow = {
  id: string;
  name: string | null;
  total_spent: string | null;
  total_orders: number;
  last_order_at: Date | null;
  predicted_value: string | null;
  p_alive: string | null;
  churn_risk: ChurnRisk | null;
  next_order_on: string | null;
};
const toCustomer = (x: CustomerRow): PredictedCustomer => ({
  contactId: x.id,
  name: x.name,
  totalSpent: Number(x.total_spent ?? 0),
  totalOrders: x.total_orders,
  lastOrderAt: x.last_order_at,
  predictedValue: x.predicted_value == null ? null : Number(x.predicted_value),
  pAlive: x.p_alive == null ? null : Number(x.p_alive),
  churnRisk: x.churn_risk,
  nextOrderOn: x.next_order_on,
});

export async function getPredictionsOverview(pool: Pool, actor: Actor, limit = 10): Promise<PredictionsOverview> {
  assertCan(actor.role, 'segments.read');
  const n = Math.min(Math.max(limit, 1), 50);
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const runs = await db.query<Parameters<typeof toRun>[0]>(`select ${RUN_COLS} from prediction_runs order by computed_at desc limit 30`);
    const all = runs.rows.map(toRun);
    const atRisk = await db.query<CustomerRow>(
      `select ${CUSTOMER_COLS} from contacts c where ${BASE} and c.churn_risk = 'high' order by c.total_spent desc nulls last, c.id limit $1`,
      [n],
    );
    const dueSoon = await db.query<CustomerRow>(
      `select ${CUSTOMER_COLS} from contacts c where ${BASE} and c.next_order_on <= (now() at time zone 'Asia/Kolkata')::date + 14 and c.churn_risk <> 'high'
        order by c.next_order_on, c.predicted_value desc nulls last, c.id limit $1`,
      [n],
    );
    const topValue = await db.query<CustomerRow>(
      `select ${CUSTOMER_COLS} from contacts c where ${BASE} and c.predicted_value is not null order by c.predicted_value desc, c.id limit $1`,
      [n],
    );
    return {
      latest: all[0] ?? null,
      history: all
        .slice()
        .reverse()
        .map((r) => ({ computedAt: r.computedAt, predictedValue: r.predictedValue, customers: r.customers, byRisk: r.byRisk })),
      atRisk: atRisk.rows.map(toCustomer),
      dueSoon: dueSoon.rows.map(toCustomer),
      topValue: topValue.rows.map(toCustomer),
    };
  });
}

/** Predictions for one contact (contact page), or null if none yet. */
export async function contactPrediction(
  pool: Pool,
  actor: Actor,
  contactId: string,
): Promise<{ predictedValue: number; pAlive: number; churnRisk: ChurnRisk; expectedOrders90d: number; nextOrderOn: string | null; predictedAt: Date } | null> {
  assertCan(actor.role, 'timeline.read');
  if (!/^[0-9a-f-]{36}$/i.test(contactId)) return null;
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const r = await db.query<{ predicted_value: string; p_alive: string; churn_risk: ChurnRisk; expected_orders_90d: string; next_order_on: string | null; predicted_at: Date }>(
      `select predicted_value::text, p_alive::text, churn_risk, expected_orders_90d::text, next_order_on::text, predicted_at
         from contacts c where c.id = $1 and ${BASE} and c.churn_risk is not null`,
      [contactId],
    );
    const x = r.rows[0];
    if (!x) return null;
    return {
      predictedValue: Number(x.predicted_value),
      pAlive: Number(x.p_alive),
      churnRisk: x.churn_risk,
      expectedOrders90d: Number(x.expected_orders_90d),
      nextOrderOn: x.next_order_on,
      predictedAt: x.predicted_at,
    };
  });
}

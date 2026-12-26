import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  computePredictions,
  contactPrediction,
  createPool,
  createSegment,
  createWorkspace,
  getPredictionsOverview,
  getSegment,
  recalculatePredictions,
  upsertContact,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;
const DAY = 86_400_000;

describe.skipIf(!url)('customer predictions against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `p-owner-${run}@example.test` };
  let ws: Membership;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const c: Record<string, string> = {};
  const now = new Date('2026-12-26T06:00:00Z');
  let segmentId = '';

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Predict', slug: `pred-${run}` });
    let phone = 9700000000;
    for (const k of ['regular', 'lapsed', 'once', 'none', 'cancelled'])
      c[k] = (await upsertContact(pool, hasher, as(), { firstName: k, phone: String(phone++), source: 'manual' })).contactId;
    const store = (
      await pool.query<{ id: string }>(`insert into stores (workspace_id, platform, external_shop_id, shop_domain) values ($1, 'shopify', $2, $3) returning id`, [
        ws.workspaceId,
        `shop-${run}`,
        `${run}.myshopify.com`,
      ])
    ).rows[0]!.id;
    let n = 0;
    const order = (contact: string, daysAgo: number, total: number, cancelled = false) =>
      pool.query(
        `insert into orders (workspace_id, store_id, external_id, contact_id, total, placed_at, cancelled_at) values ($1, $2, $3, $4, $5, $6, case when $7 then now() end)`,
        [ws.workspaceId, store, `${run}-${n++}`, contact, total, new Date(now.getTime() - daysAgo * DAY), cancelled],
      );
    // A regular every ~30 days, last 10 days ago; a lapsed one who bought monthly a year ago.
    for (const d of [10, 40, 70, 100, 130, 160]) await order(c.regular!, d, 1200);
    for (const d of [330, 360, 390, 420]) await order(c.lapsed!, d, 900);
    await order(c.once!, 20, 499);
    await order(c.cancelled!, 5, 4000, true);
    // Items for the "last product" value.
    await pool.query(`insert into order_items (workspace_id, order_id, quantity, unit_price, title)
      select workspace_id, id, 1, total, 'Masala Chai 250g' from orders where contact_id = $1`, [c.regular]);
    // Stale values the run must clear (contact without orders).
    await pool.query(`update contacts set churn_risk = 'low', predicted_value = 10 where id = $1`, [c.none]);
    segmentId = (
      await createSegment(pool, as(), {
        name: 'High churn risk',
        kind: 'dynamic',
        definition: { match: 'all', rules: [{ field: 'churn_risk', op: 'is', value: 'high' }] },
      })
    ).id;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('works out value, churn risk and next order date per customer; small stores use the simple model', async () => {
    const r = await computePredictions(pool, ws.workspaceId, { now });
    expect(r.run.model).toBe('heuristic');
    expect(r.run.customers).toBe(3);
    expect(r.run.repeatCustomers).toBe(2);
    expect(r.run.backtest).toBeNull();
    expect(r.churnEvents).toBe(0); // first run never flags
    const get = (k: string) => contactPrediction(pool, as(), c[k]!);
    const regular = (await get('regular'))!;
    const lapsed = (await get('lapsed'))!;
    expect(regular.churnRisk).toBe('low');
    expect(lapsed.churnRisk).toBe('high');
    expect(regular.pAlive).toBeGreaterThan(lapsed.pAlive);
    expect(regular.predictedValue).toBeGreaterThan(lapsed.predictedValue);
    expect(regular.nextOrderOn! > '2026-12-26').toBe(true);
    expect(await get('none')).toBeNull();
    expect(await get('cancelled')).toBeNull();
    expect((await pool.query(`select predicted_value from contacts where id = $1`, [c.none])).rows[0].predicted_value).toBeNull();
    const ov = await getPredictionsOverview(pool, as());
    expect(ov.latest?.byRisk.high.contacts).toBeGreaterThanOrEqual(1);
    expect(ov.atRisk.map((x) => x.contactId)).toContain(c.lapsed);
    expect(ov.topValue[0]!.contactId).toBe(c.regular);
    // The segment with a prediction rule was refreshed after the run.
    expect(r.segmentsRefreshed).toBe(1);
    const seg = await getSegment(pool, as(), segmentId);
    expect(seg?.memberCount).toBeGreaterThanOrEqual(1);
  });

  it('raises churn-risk and order-due events on later runs, each once', async () => {
    // The regular's predicted date arrives; then, months later with no order, they slip into high risk.
    const due = (await contactPrediction(pool, as(), c.regular!))!.nextOrderOn!;
    const onDue = new Date(`${due}T06:00:00Z`);
    const r1 = await computePredictions(pool, ws.workspaceId, { now: onDue });
    expect(r1.dueEvents).toBeGreaterThanOrEqual(1);
    const ev = await pool.query(`select payload from domain_events where workspace_id = $1 and event_type = 'prediction.order_due' and contact_id = $2`, [ws.workspaceId, c.regular]);
    expect(ev.rows[0].payload.due_on).toBe(due);
    const again = await computePredictions(pool, ws.workspaceId, { now: onDue });
    expect(again.dueEvents).toBe(0);
    // The date stays put while they are silent, and one reminder per buying cycle: not the next days either.
    for (const d of [1, 2, 3]) {
      const next = await computePredictions(pool, ws.workspaceId, { now: new Date(onDue.getTime() + d * DAY) });
      expect(next.dueEvents).toBe(0);
    }
    expect((await contactPrediction(pool, as(), c.regular!))!.nextOrderOn).toBe(due);
    const later = await computePredictions(pool, ws.workspaceId, { now: new Date(now.getTime() + 240 * DAY) });
    expect(later.churnEvents).toBeGreaterThanOrEqual(1);
    const churn = await pool.query(`select contact_id from domain_events where workspace_id = $1 and event_type = 'prediction.churn_risk_high'`, [ws.workspaceId]);
    expect(churn.rows.map((x) => x.contact_id)).toContain(c.regular);
    expect(churn.rows.map((x) => x.contact_id)).not.toContain(c.lapsed); // already high
  });

  it('manual recalculation is rate limited and needs segment rights', async () => {
    await expect(recalculatePredictions(pool, as('support'))).rejects.toBeTruthy();
    await expect(recalculatePredictions(pool, as())).rejects.toMatchObject({ code: 'too_soon' });
  });
});

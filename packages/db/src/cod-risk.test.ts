import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { sampleOrderPayload } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  codQueue,
  codRiskReport,
  connectTestStore,
  createPool,
  createWorkspace,
  getCodRiskSettings,
  orderRisk,
  pendingOrderActions,
  processShopifyEvents,
  updateCodRiskSettings,
  withRole,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('COD address check and RTO risk against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `risk-owner-${run}@example.test` };
  let ws: Membership;
  let shop = '';
  let storeId = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  let seq = Number.parseInt(run.slice(0, 6), 16) * 100;
  const nextId = () => ++seq;

  const deliver = (payload: unknown) =>
    withRole(pool, 'app_ingress', async (db) => {
      await db.query(`select app.ingest_inbound_event('shopify', $1, 'orders/create', $2, true, '{}'::jsonb, $3::jsonb)`, [shop, randomUUID(), JSON.stringify(payload)]);
    });
  const order = async (ext: number) =>
    (
      await pool.query<{ id: string; ship_pincode: string | null; ship_city: string | null; ship_state: string | null; address_quality: string | null; address_issues: string[]; rto_risk_band: string | null; rto_risk_score: number | null; contact_id: string | null }>(
        `select id, ship_pincode, ship_city, ship_state, address_quality, address_issues, rto_risk_band, rto_risk_score, contact_id from orders where workspace_id = $1 and external_id = $2`,
        [ws.workspaceId, String(ext)],
      )
    ).rows[0]!;
  const events = async (type: string, orderId: string) =>
    (await pool.query<{ payload: Record<string, unknown> }>(`select payload from domain_events where workspace_id = $1 and event_type = $2 and aggregate_id = $3`, [ws.workspaceId, type, orderId])).rows;

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Risk Co', slug: `risk-${run}` });
    const store = await connectTestStore(pool, as());
    shop = store.shopDomain;
    storeId = (await pool.query<{ id: string }>(`select id from stores where workspace_id = $1`, [ws.workspaceId])).rows[0]!.id;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('checks the address and scores a new COD order; a clean first order is low risk', async () => {
    const id = nextId();
    await deliver(sampleOrderPayload({ id, cod: true, phone: '9811100001', email: 'a@example.test', firstName: 'Asha', total: 899, customerId: id }));
    await processShopifyEvents(pool, hasher, ws.workspaceId);
    const o = await order(id);
    expect(o).toMatchObject({ ship_pincode: '411045', ship_city: 'Pune', ship_state: 'Maharashtra', address_quality: 'good', address_issues: [], rto_risk_band: 'low' });
    const created = await events('order.cod_created', o.id);
    expect(created[0]!.payload).toMatchObject({ rto_risk: 'low', address_quality: 'good' });
    expect(created[0]!.payload).not.toHaveProperty('ship_pincode');
    expect(await events('order.address_check_needed', o.id)).toHaveLength(0);
    expect(await events('order.cod_high_risk', o.id)).toHaveLength(0);
    const r = await orderRisk(pool, as(), o.id);
    expect(r.reasons.some((x) => /first order/i.test(x.label))).toBe(true);
  });

  it('uses the order phone when the shipping address has none', async () => {
    const id = nextId();
    const p = sampleOrderPayload({ id, cod: true, phone: '9811100009', firstName: 'Neha', total: 700, customerId: id }) as Record<string, unknown>;
    p.shipping_address = { ...(p.shipping_address as Record<string, unknown>), phone: null };
    await deliver(p);
    await processShopifyEvents(pool, hasher, ws.workspaceId);
    expect(await order(id)).toMatchObject({ address_quality: 'good', address_issues: [] });
  });

  it('flags a dummy address and a customer who returned COD orders before as high risk', async () => {
    // Earlier COD order from the same customer that came back (RTO tag).
    const first = nextId();
    await deliver(sampleOrderPayload({ id: first, cod: true, phone: '9811100002', firstName: 'Ravi', total: 999, customerId: first }));
    await processShopifyEvents(pool, hasher, ws.workspaceId);
    // The merchant tags the returned parcel "RTO" in Shopify (orders/updated).
    const updated = { ...sampleOrderPayload({ id: first, cod: true, phone: '9811100002', firstName: 'Ravi', total: 999, customerId: first }), tags: 'Diwali, RTO' };
    await withRole(pool, 'app_ingress', (db) =>
      db.query(`select app.ingest_inbound_event('shopify', $1, 'orders/updated', $2, true, '{}'::jsonb, $3::jsonb)`, [shop, randomUUID(), JSON.stringify(updated)]),
    );
    await processShopifyEvents(pool, hasher, ws.workspaceId);
    expect((await pool.query(`select shop_tags from orders where workspace_id = $1 and external_id = $2`, [ws.workspaceId, String(first)])).rows[0].shop_tags).toEqual(['Diwali', 'RTO']);
    await pool.query(`update orders set placed_at = now() - interval '20 days' where workspace_id = $1 and external_id = $2`, [ws.workspaceId, String(first)]);
    const second = nextId();
    await deliver(
      sampleOrderPayload({
        id: second,
        cod: true,
        phone: '9811100002',
        firstName: 'Ravi',
        total: 4999,
        customerId: first,
        address: { address1: 'test', city: 'asdf', provinceCode: 'KA', zip: '4110' },
      }),
    );
    await processShopifyEvents(pool, hasher, ws.workspaceId);
    const o = await order(second);
    expect(o.address_quality).toBe('poor');
    expect(o.address_issues).toEqual(expect.arrayContaining(['placeholder_text', 'invalid_pincode']));
    expect(o.ship_pincode).toBeNull();
    expect(o.rto_risk_band).toBe('high');
    const r = await orderRisk(pool, as(), o.id);
    expect(r.reasons.map((x) => x.label).join(' | ')).toMatch(/Returned 1 earlier COD order/);
    const need = await events('order.address_check_needed', o.id);
    expect(need[0]!.payload.address_ask).toMatch(/pincode/);
    expect(await events('order.cod_high_risk', o.id)).toHaveLength(1);

    // The queue shows it first under "high", with reasons.
    const q = await codQueue(pool, as(), 'waiting', 50, 'high');
    expect(q.orders.map((x) => x.id)).toEqual([o.id]);
    expect(q.orders[0]!.riskReasons.length).toBeGreaterThan(1);
    expect((await codQueue(pool, as(), 'waiting', 50, 'address')).orders.map((x) => x.id)).toContain(o.id);
    // Shopify write-back: one risk tag for it.
    const actions = await pendingOrderActions(pool, ws.workspaceId, storeId);
    expect(actions.filter((a) => a.kind === 'risk_tag').map((a) => a.id)).toEqual([o.id]);
  });

  it('reports outcomes by band and honours settings', async () => {
    const rep = await codRiskReport(pool, as(), 90);
    expect(rep.overall.orders).toBe(4);
    expect(rep.overall.rto).toBe(1);
    expect(rep.byAddress.good.orders).toBe(3);
    expect(rep.issues.map((x) => x.issue)).toContain('placeholder_text');

    await expect(updateCodRiskSettings(pool, as(), { enabled: true, mediumAt: 70, highAt: 40, rtoTags: ['RTO'], shopifyTags: true })).rejects.toMatchObject({ code: 'invalid' });
    await expect(updateCodRiskSettings(pool, as('analyst'), { enabled: true, mediumAt: 30, highAt: 60, rtoTags: [], shopifyTags: true })).rejects.toThrow();
    const s = await updateCodRiskSettings(pool, as(), { enabled: false, mediumAt: 25, highAt: 50, rtoTags: [' RTO ', 'returned', 'RTO'], shopifyTags: false });
    expect(s).toEqual({ enabled: false, mediumAt: 25, highAt: 50, rtoTags: ['RTO', 'returned'], shopifyTags: false });
    expect(await getCodRiskSettings(pool, as('analyst'))).toEqual(s);
    // Switched off: new COD orders are not checked or scored, and no risk tags are written.
    const id = nextId();
    await deliver(sampleOrderPayload({ id, cod: true, phone: '9811100003', total: 500, customerId: id }));
    await processShopifyEvents(pool, hasher, ws.workspaceId);
    expect(await order(id)).toMatchObject({ address_quality: null, rto_risk_band: null });
    expect((await pendingOrderActions(pool, ws.workspaceId, storeId)).filter((a) => a.kind === 'risk_tag')).toHaveLength(0);
  });
});

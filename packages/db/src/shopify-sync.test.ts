import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { sampleCheckoutPayload, sampleOrderPayload } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  abandonCheckouts,
  addSandboxWhatsApp,
  connectTestStore,
  createCampaign,
  createPool,
  createWorkspace,
  disconnectTestStore,
  getStore,
  getStoreSettings,
  listContactOrders,
  listRecentOrders,
  processShopifyEvents,
  recentSyncProblems,
  sendTestStoreEvent,
  storeSyncHealth,
  updateCodGateways,
  withRole,
  workspacesWithCheckoutsToAbandon,
  workspacesWithPendingShopify,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('Shopify normaliser against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `shop-owner-${run}@example.test` };
  let ws: Membership;
  let shop = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  let seq = Number.parseInt(run.slice(0, 6), 16) * 100;
  const nextId = () => ++seq;

  /** Deliver a webhook the way ingress does (app_ingress → app.ingest_inbound_event). */
  const deliver = (topic: string, payload: unknown, key: string = randomUUID()) =>
    withRole(pool, 'app_ingress', async (db) => {
      const r = await db.query<{ outcome: string }>(
        `select outcome from app.ingest_inbound_event('shopify', $1, $2, $3, true, '{}'::jsonb, $4::jsonb)`,
        [shop, topic, key, JSON.stringify(payload)],
      );
      return r.rows[0]!.outcome;
    });
  const process = () => processShopifyEvents(pool, hasher, ws.workspaceId);
  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await pool.query<T>(sql, [ws.workspaceId, ...params])).rows;
  const events = async (type: string) =>
    (await q<{ n: number }>(`select count(*)::int n from domain_events where workspace_id = $1 and event_type = $2`, [type]))[0]!.n;
  const orderByExt = async (ext: number) =>
    (await q<{ id: string; contact_id: string | null; payment_method: string; cod_status: string; cancelled_at: Date | null; is_test: boolean; utm: Record<string, string> }>(
      `select id, contact_id, payment_method::text, cod_status::text, cancelled_at, is_test, utm from orders where workspace_id = $1 and external_id = $2`,
      [String(ext)],
    ))[0];

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Co', slug: `shop-${run}` });
    const store = await connectTestStore(pool, as());
    shop = store.shopDomain;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('connects one test store per workspace and guards roles', async () => {
    await expect(connectTestStore(pool, as())).rejects.toMatchObject({ code: 'exists' });
    const s = await getStore(pool, as('analyst'));
    expect(s).toMatchObject({ test: true, status: 'active', shopDomain: shop });
    await expect(sendTestStoreEvent(pool, as('analyst'), { kind: 'order', phone: '9876543210' })).rejects.toThrow();
    await expect(sendTestStoreEvent(pool, as(), { kind: 'order' })).rejects.toMatchObject({ code: 'invalid' });
    expect(await workspacesWithPendingShopify(pool, 1000)).not.toContain(ws.workspaceId);
  });

  it('turns an order into an order, a contact, consent and events', async () => {
    const id = nextId();
    const payload = sampleOrderPayload({
      id,
      phone: '98765 43210',
      email: 'Asha@Example.com',
      firstName: 'Asha',
      total: 1499,
      customerId: 7001,
      emailMarketing: true,
      landingSite: '/collections/diwali?utm_source=whatsapp&utm_campaign=diwali',
    });
    expect(await deliver('orders/create', payload, `k-${id}`)).toBe('accepted');
    expect(await deliver('orders/create', payload, `k-${id}`)).toBe('duplicate');
    expect(await workspacesWithPendingShopify(pool, 1000)).toContain(ws.workspaceId);
    expect(await process()).toEqual({ processed: 1, ignored: 0, failed: 0 });

    const o = (await orderByExt(id))!;
    expect(o).toMatchObject({ payment_method: 'prepaid', cod_status: 'not_applicable', is_test: false, utm: { source: 'whatsapp', campaign: 'diwali' } });
    const [contact] = await q<{ first_name: string; phone_e164: string; email: string; total_orders: number; total_spent: string; source: string }>(
      `select first_name, phone_e164, email::text, total_orders, total_spent::text, source from contacts where workspace_id = $1 and id = $2`,
      [o.contact_id],
    );
    expect(contact).toEqual({ first_name: 'Asha', phone_e164: '+919876543210', email: 'asha@example.com', total_orders: 1, total_spent: '1499.00', source: 'shopify' });
    const ids = await q<{ type: string }>(`select type::text from contact_identities where workspace_id = $1 and contact_id = $2 order by type`, [o.contact_id]);
    expect(ids.map((x) => x.type)).toEqual(['phone', 'email', 'shopify_customer_id'].sort());
    const consents = await q<{ channel: string; status: string; source: string }>(
      `select channel::text, status::text, source from consents where workspace_id = $1 and contact_id = $2`,
      [o.contact_id],
    );
    // Email marketing from Shopify; never WhatsApp (doc 07 §8.2 DEFAULT); no transactional (flag off).
    expect(consents).toEqual([{ channel: 'email', status: 'granted', source: 'shopify_customer_accepts_marketing' }]);
    expect(await events('order.created')).toBe(1);
    expect(await events('customer.created')).toBe(1);
    expect(await events('consent.marketing_granted')).toBe(1);

    // Same customer again → same contact, totals add up, no second consent event.
    const id2 = nextId();
    await deliver('orders/create', sampleOrderPayload({ id: id2, phone: '+919876543210', total: 501, customerId: 7001, emailMarketing: true }));
    await process();
    expect((await orderByExt(id2))!.contact_id).toBe(o.contact_id);
    expect((await q<{ n: number; s: string }>(`select total_orders n, total_spent::text s from contacts where id = $2 and workspace_id = $1`, [o.contact_id]))[0]).toEqual({ n: 2, s: '2000.00' });
    expect(await events('consent.marketing_granted')).toBe(1);

    // An older version is ignored; a newer cancelled one reverses the totals.
    const old = { ...sampleOrderPayload({ id: id2, phone: '+919876543210', total: 1, customerId: 7001 }), updated_at: '2026-01-01T00:00:00Z' };
    await deliver('orders/updated', old);
    expect(await process()).toEqual({ processed: 0, ignored: 1, failed: 0 });
    const later = new Date(Date.now() + 60_000).toISOString();
    await deliver('orders/cancelled', { ...sampleOrderPayload({ id: id2, phone: '+919876543210', total: 501, customerId: 7001 }), updated_at: later, cancelled_at: later });
    await process();
    expect((await orderByExt(id2))!.cancelled_at).not.toBeNull();
    expect(await events('order.cancelled')).toBe(1);
    expect((await q<{ n: number }>(`select total_orders n from contacts where id = $2 and workspace_id = $1`, [o.contact_id]))[0]!.n).toBe(1);

    const mine = await listContactOrders(pool, as('analyst'), o.contact_id!);
    expect(mine).toHaveLength(2);
    expect(mine.every((x) => x.contactPhone?.includes('•') || x.contactPhone?.includes('*'))).toBe(true);
  });

  it('detects COD by gateway name, with the merchant list', async () => {
    const id = nextId();
    await deliver('orders/create', sampleOrderPayload({ id, phone: '9876500001', total: 799, cod: true }));
    await process();
    expect(await orderByExt(id)).toMatchObject({ payment_method: 'cod', cod_status: 'pending_confirmation' });
    expect(await events('order.cod_created')).toBe(1);

    await expect(updateCodGateways(pool, as(), '  ')).rejects.toMatchObject({ code: 'invalid' });
    expect(await updateCodGateways(pool, as(), 'Pay on delivery\nCOD, COD')).toEqual(['Pay on delivery', 'COD']);
    expect((await getStoreSettings(pool, as())).codGatewayNames).toEqual(['Pay on delivery', 'COD']);
    const id2 = nextId();
    await deliver('orders/create', { ...sampleOrderPayload({ id: id2, phone: '9876500002', total: 299 }), payment_gateway_names: ['pay on  delivery'] });
    await process();
    expect((await orderByExt(id2))!.payment_method).toBe('cod');

    // A later Shopify update never resets our COD confirmation state.
    await pool.query(`update orders set cod_status = 'confirmed' where workspace_id = $1 and external_id = $2`, [ws.workspaceId, String(id)]);
    await deliver('orders/updated', { ...sampleOrderPayload({ id, phone: '9876500001', total: 799, cod: true }), updated_at: new Date(Date.now() + 120_000).toISOString() });
    await process();
    expect((await orderByExt(id))!.cod_status).toBe('confirmed');
  });

  it('abandons quiet checkouts, and recovers them when the order comes', async () => {
    const quiet = new Date(Date.now() - 45 * 60_000);
    const k1 = nextId();
    await deliver('checkouts/create', sampleCheckoutPayload({ id: k1, token: `tok-${k1}`, phone: '9876500010', total: 650, updatedAt: quiet }));
    const k2 = nextId();
    await deliver('checkouts/create', sampleCheckoutPayload({ id: k2, token: `tok-${k2}`, total: 100, updatedAt: quiet }));
    const k3 = nextId();
    await deliver('checkouts/create', sampleCheckoutPayload({ id: k3, token: `tok-${k3}`, phone: '9876500011', total: 100 }));
    await process();
    expect(await workspacesWithCheckoutsToAbandon(pool, 30, 1000)).toContain(ws.workspaceId);
    expect(await abandonCheckouts(pool, ws.workspaceId, 30)).toEqual({ abandoned: 2, completed: 0 });
    // Only the one with someone to remind produces an event.
    expect(await events('checkout.abandoned')).toBe(1);
    const status = async (k: number) =>
      (await q<{ status: string }>(`select status from checkouts where workspace_id = $1 and external_id = $2`, [String(k)]))[0]!.status;
    expect([await status(k1), await status(k2), await status(k3)]).toEqual(['abandoned', 'abandoned', 'open']);

    const id = nextId();
    await deliver('orders/create', sampleOrderPayload({ id, phone: '9876500010', total: 650, checkoutToken: `tok-${k1}` }));
    await process();
    expect(await status(k1)).toBe('recovered');
    expect(await events('checkout.recovered')).toBe(1);

    // k3's customer orders through another path → the checkout closes as completed, not abandoned.
    await deliver('orders/create', sampleOrderPayload({ id: nextId(), phone: '9876500011', total: 100 }));
    await process();
    await pool.query(`update checkouts set external_updated_at = now() - interval '2 hours' where workspace_id = $1 and external_id = $2`, [ws.workspaceId, String(k3)]);
    expect(await abandonCheckouts(pool, ws.workspaceId, 30)).toEqual({ abandoned: 0, completed: 1 });
    expect(await status(k3)).toBe('completed');
  });

  it('retries a fulfilment that arrives before its order, and links products', async () => {
    await deliver('products/create', {
      id: 9101,
      title: 'Masala chai',
      status: 'active',
      updated_at: new Date().toISOString(),
      variants: [{ id: 9102, price: '299.00', sku: 'MC-1' }, { id: 9103, price: '499.00' }],
    });
    const id = nextId();
    await deliver('fulfillments/create', { id: 81, order_id: id, status: 'success', tracking_number: 'AWB1', updated_at: new Date().toISOString() });
    expect(await process()).toEqual({ processed: 1, ignored: 0, failed: 1 });
    const [problem] = await recentSyncProblems(pool, as());
    expect(problem).toMatchObject({ topic: 'fulfillments/create', error: 'order not synced yet', attempts: 1, willRetry: true });

    await deliver('orders/create', sampleOrderPayload({ id, phone: '9876500020', total: 299, product: { id: 9101, variantId: 9102, title: 'Masala chai' } }));
    await process();
    // Not retried before its pause is over…
    expect(await process()).toEqual({ processed: 0, ignored: 0, failed: 0 });
    await pool.query(`update inbound_events set processed_at = now() - interval '2 minutes' where workspace_id = $1 and status = 'failed'`, [ws.workspaceId]);
    expect(await process()).toEqual({ processed: 1, ignored: 0, failed: 0 });
    expect(await events('fulfillment.created')).toBe(1);
    expect(await events('fulfillment.status_changed')).toBe(1); // shipped: counts as in transit
    await deliver('fulfillments/update', { id: 81, order_id: id, status: 'success', shipment_status: 'delivered', updated_at: new Date(Date.now() + 1000).toISOString() });
    await process();
    expect(await events('fulfillment.status_changed')).toBe(2);
    const [f] = await q<{ delivered: boolean }>(`select delivered_at is not null as delivered from fulfillments where workspace_id = $1`);
    expect(f!.delivered).toBe(true);
    const [li] = await q<{ product: boolean; variant: boolean }>(
      `select product_id is not null as product, variant_id is not null as variant from order_items i join orders o on o.id = i.order_id
        where o.workspace_id = $1 and o.external_id = $2`,
      [String(id)],
    );
    expect(li).toEqual({ product: true, variant: true });
  });

  it('marks unreadable payloads failed for good and ignores unknown topics', async () => {
    await deliver('orders/create', { id: 'nope' });
    await deliver('orders/edited', { id: 1 });
    expect(await process()).toEqual({ processed: 0, ignored: 1, failed: 1 });
    const h = await storeSyncHealth(pool, as('analyst'));
    expect(h.stuck).toBe(1);
    expect(h.backlog).toBe(0);
    expect(h.orders).toBeGreaterThanOrEqual(6);
    expect(h.products).toBe(1);
    expect(h.abandonedCheckouts).toBe(1);
  });

  it('keeps test orders out of totals and events', async () => {
    const before = await events('order.created');
    const id = nextId();
    await deliver('orders/create', { ...sampleOrderPayload({ id, phone: '9876500030', total: 10, cod: true }), test: true });
    await process();
    expect(await orderByExt(id)).toMatchObject({ is_test: true, cod_status: 'not_applicable' });
    expect(await events('order.created')).toBe(before);
    expect((await listRecentOrders(pool, as())).find((o) => o.test)).toBeTruthy();
  });

  it('derives transactional consent only when turned on and a notice is published', async () => {
    await pool.query(`insert into workspace_settings (workspace_id, derive_transactional_consent) values ($1, true)
                      on conflict (workspace_id) do update set derive_transactional_consent = true`, [ws.workspaceId]);
    const id = nextId();
    await deliver('orders/create', sampleOrderPayload({ id, phone: '9876500040', total: 100 }));
    await process();
    const c1 = (await orderByExt(id))!.contact_id;
    expect(await q(`select 1 from consents where workspace_id = $1 and contact_id = $2`, [c1])).toHaveLength(0);

    await pool.query(
      `insert into consent_notices (workspace_id, version, channel, purpose, text, published_at) values ($1, 3, 'whatsapp', 'transactional', 'Order updates on WhatsApp', now())`,
      [ws.workspaceId],
    );
    const id2 = nextId();
    await deliver('orders/create', sampleOrderPayload({ id: id2, phone: '9876500041', total: 100 }));
    await process();
    const c2 = (await orderByExt(id2))!.contact_id;
    expect(await q(`select channel::text, purpose::text, source, notice_version from consents where workspace_id = $1 and contact_id = $2`, [c2])).toEqual([
      { channel: 'whatsapp', purpose: 'transactional', source: 'order_placed_with_phone', notice_version: '3' },
    ]);
  });

  it('turns privacy webhooks into erasure requests and notifications', async () => {
    await deliver('customers/redact', { shop_domain: shop, customer: { id: 7001, email: 'asha@example.com' }, orders_to_redact: [1, 2] });
    await deliver('customers/redact', { shop_domain: shop, customer: { id: 7001 } });
    await deliver('customers/data_request', { shop_domain: shop, customer: { id: 7001 }, data_request: { id: 55 } });
    await deliver('shop/redact', { shop_domain: shop });
    expect(await process()).toEqual({ processed: 3, ignored: 1, failed: 0 });
    const reqs = await q<{ origin: string; has_contact: boolean; status: string; days: number }>(
      `select origin, contact_id is not null as has_contact, status, round(extract(epoch from due_at - requested_at) / 86400)::int as days
         from erasure_requests where workspace_id = $1 order by origin`,
    );
    expect(reqs).toEqual([
      { origin: 'shopify_customers_redact', has_contact: true, status: 'received', days: 30 },
      { origin: 'shopify_shop_redact', has_contact: false, status: 'received', days: 30 },
    ]);
    const notes = await q<{ type: string }>(`select type from notifications where workspace_id = $1 order by type`);
    expect(notes.map((n) => n.type)).toEqual(['erasure_requested', 'erasure_requested', 'shopify_data_request']);
  });

  it('stops sending when the app is uninstalled', async () => {
    const scheduled = await createCampaign(pool, as(), { name: `Scheduled ${run}` });
    const running = await createCampaign(pool, as(), { name: `Running ${run}` });
    const account = (await addSandboxWhatsApp(pool, as())).id;
    await pool.query(`update campaigns set status = 'scheduled', channel_account_id = $2 where id = $1`, [scheduled, account]);
    await pool.query(`update campaigns set status = 'running', channel_account_id = $2 where id = $1`, [running, account]);
    const r = await sendTestStoreEvent(pool, as(), { kind: 'uninstall' });
    expect(r.topic).toBe('app/uninstalled');
    await process();
    expect((await getStore(pool, as()))!.status).toBe('uninstalled');
    const st = await q<{ status: string; status_reason: string }>(`select status, status_reason from campaigns where workspace_id = $1 order by name`);
    expect(st).toEqual([
      { status: 'paused', status_reason: 'Stopped because the Shopify app was uninstalled.' },
      { status: 'draft', status_reason: 'Stopped because the Shopify app was uninstalled.' },
    ]);
    expect(await q(`select 1 from notifications where workspace_id = $1 and type = 'store_uninstalled'`)).toHaveLength(1);

    // Later events are kept but not applied; privacy webhooks still are.
    await deliver('orders/create', sampleOrderPayload({ id: nextId(), phone: '9876500050', total: 5 }));
    expect(await process()).toEqual({ processed: 0, ignored: 1, failed: 0 });
    await expect(sendTestStoreEvent(pool, as(), { kind: 'order', phone: '9876500051' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(disconnectTestStore(pool, as())).rejects.toMatchObject({ code: 'not_found' });

    // A new test store can be connected afterwards.
    const again = await connectTestStore(pool, as());
    expect(again.shopDomain).not.toBe(shop);
  });

  it('refuses test events for a workspace without a test store', async () => {
    const other = { id: randomUUID(), email: `shop-other-${run}@example.test` };
    await pool.query('insert into users (id, email) values ($1, $2)', [other.id, other.email]);
    const ws2 = await createWorkspace(pool, other.id, { name: 'Other', slug: `shop2-${run}` });
    await expect(
      sendTestStoreEvent(pool, { workspaceId: ws2.workspaceId, userId: other.id, role: 'owner' }, { kind: 'order', phone: '9876500060' }),
    ).rejects.toMatchObject({ code: 'not_found' });
    // Even calling the database function directly, a workspace can only reach its own test store.
    await expect(
      pool.query(`select set_config('app.workspace_id', $1, false); set role app_user; select app.ingest_test_store_event('orders/create', '{}'::jsonb)`, [ws2.workspaceId]),
    ).rejects.toThrow();
    await pool.query('reset role');
  });
});

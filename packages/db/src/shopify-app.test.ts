import { randomBytes, randomUUID } from 'node:crypto';
import { orderToRest, productToRest } from '@nudgely/core';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  IdentityHasher,
  StoreError,
  advanceBackfill,
  claimShopifySync,
  completeOrderAction,
  connectShopifyStore,
  connectTestStore,
  createPool,
  createWorkspace,
  disconnectShopifyStore,
  getStore,
  ingestSyncRecords,
  nextBackfillResource,
  pendingOrderActions,
  processShopifyEvents,
  readSyncState,
  requestShopifySync,
  saveShopifySync,
  shopifyStoresWithWork,
  shopifySyncStatus,
  withWorkspace,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('Shopify app stores against Postgres', () => {
  const pool = createPool(url ?? '');
  const keys = new LocalKeyProvider(randomBytes(32).toString('base64'));
  const hasher = new IdentityHasher(keys);
  const vault = new CredentialVault(keys);
  const run = randomUUID().slice(0, 8);
  const shop = `brand-${run}.myshopify.com`;
  const owner = { id: randomUUID(), email: `shop-owner-${run}@example.test` };
  let ws: Membership;
  let other: Membership;
  let storeId = '';
  const as = (m: Membership = ws) => ({ workspaceId: m.workspaceId, userId: owner.id, role: 'owner' as const });
  const input = { shop, accessToken: `shpat_${run}_one`, scopes: ['read_orders', 'write_orders'], externalShopId: 'gid://shopify/Shop/1', name: 'Brand', currency: 'INR', timezone: 'Asia/Kolkata' };

  const order = (n: number, placed: Date, gateway = 'Cash on Delivery (COD)') =>
    orderToRest({
      id: `gid://shopify/Order/${5_000_000 + n}`,
      name: `#${1000 + n}`,
      email: `buyer${n}-${run}@example.test`,
      phone: `+9198765${String(n).padStart(5, '0')}`,
      createdAt: placed.toISOString(),
      processedAt: placed.toISOString(),
      updatedAt: placed.toISOString(),
      currencyCode: 'INR',
      displayFinancialStatus: 'PENDING',
      paymentGatewayNames: [gateway],
      totalPriceSet: { shopMoney: { amount: '999.00' } },
      lineItems: { nodes: [] },
    });

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Shop Co', slug: `shop-${run}` });
    other = await createWorkspace(pool, owner.id, { name: 'Other Co', slug: `shop2-${run}` });
  });
  afterAll(async () => {
    await pool.end();
  });

  it('connects a real store in place of the test store, keeps the token in the vault', async () => {
    await connectTestStore(pool, as());
    const s = await connectShopifyStore(pool, vault, as(), input);
    storeId = s.id;
    expect(s).toMatchObject({ shopDomain: shop, status: 'active', test: false });
    const live = await getStore(pool, as());
    expect(live?.id).toBe(storeId);
    const row = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      db.query<{ n: number; cred: string | null }>(`select count(*) filter (where uninstalled_at is null)::int as n, max(credential_id::text) as cred from stores`),
    );
    expect(row.rows[0]!.n).toBe(1);
    expect(row.rows[0]!.cred).toBeTruthy();
  });

  it('refuses the same shop in another workspace', async () => {
    await expect(connectShopifyStore(pool, vault, as(other), { ...input, accessToken: 'shpat_other' })).rejects.toBeInstanceOf(StoreError);
  });

  it('lists the store for the backfill, leases it and hands out the token', async () => {
    const work = await shopifyStoresWithWork(pool, 1000);
    expect(work).toContainEqual({ workspaceId: ws.workspaceId, storeId });
    const acct = await claimShopifySync(pool, vault, ws.workspaceId, storeId);
    expect(acct).toMatchObject({ shop, token: input.accessToken });
    expect(acct!.state.phase).toBe('backfill');
    expect(nextBackfillResource(acct!.state)).toBe('products');
    // Leased: neither listed nor claimable a second time.
    expect(await claimShopifySync(pool, vault, ws.workspaceId, storeId)).toBeNull();
    expect((await shopifyStoresWithWork(pool, 1000)).some((w) => w.storeId === storeId)).toBe(false);
    await saveShopifySync(pool, ws.workspaceId, storeId, acct!.state, { release: true });
  });

  it('imports records through the normaliser; history is quiet, recent orders start journeys', async () => {
    const product = productToRest({
      id: `gid://shopify/Product/${run.replace(/\D/g, '1').slice(0, 6) || '42'}`,
      title: 'Kurta',
      handle: 'kurta',
      status: 'ACTIVE',
      updatedAt: new Date().toISOString(),
      variants: { nodes: [] },
    });
    const old = order(1, new Date(Date.now() - 40 * 86_400_000));
    const recent = order(2, new Date(Date.now() - 10 * 60_000));
    expect(await ingestSyncRecords(pool, ws.workspaceId, 'products', [product])).toEqual({ accepted: 1, duplicate: 0 });
    expect(await ingestSyncRecords(pool, ws.workspaceId, 'orders', [old, recent])).toEqual({ accepted: 2, duplicate: 0 });
    // The same records read again (reconcile) are duplicates.
    expect(await ingestSyncRecords(pool, ws.workspaceId, 'orders', [old])).toEqual({ accepted: 0, duplicate: 1 });
    const sum = await processShopifyEvents(pool, hasher, ws.workspaceId);
    expect(sum.failed).toBe(0);
    expect(sum.processed).toBe(3);
    const r = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      db.query<{ order_number: string; cod_status: string; events: string[] | null }>(
        `select o.order_number, o.cod_status::text, (select array_agg(e.event_type order by e.event_type) from domain_events e where e.aggregate_id = o.id) as events
           from orders o where o.store_id = $1 order by o.order_number`,
        [storeId],
      ),
    );
    expect(r.rows).toEqual([
      { order_number: '#1001', cod_status: 'not_applicable', events: null },
      { order_number: '#1002', cod_status: 'pending_confirmation', events: ['order.cod_created', 'order.created'] },
    ]);
  });

  it('moves from backfill to live and back to due on "Sync now"', async () => {
    let s = readSyncState({});
    s = advanceBackfill(s, 'products', { count: 1, next: null });
    s = advanceBackfill(s, 'customers', { count: 0, next: null });
    expect(s.phase).toBe('backfill');
    s = advanceBackfill(s, 'orders', { count: 20, next: 'cursor-2' });
    expect(s.resources.orders).toEqual({ cursor: 'cursor-2', done: false, count: 20 });
    s = advanceBackfill(s, 'orders', { count: 2, next: null });
    expect(s.phase).toBe('live');
    expect(s.resources.orders.count).toBe(22);
    expect(Date.parse(s.nextReconcileAt!)).toBeGreaterThan(Date.now());
    await saveShopifySync(pool, ws.workspaceId, storeId, s, { release: true, synced: true });
    expect((await shopifyStoresWithWork(pool, 1000)).some((w) => w.storeId === storeId)).toBe(false);
    const status = await shopifySyncStatus(pool, as());
    expect(status).toMatchObject({ phase: 'live', resources: { orders: { count: 22, done: true, stored: 2 } } });
    await requestShopifySync(pool, as());
    expect((await shopifyStoresWithWork(pool, 1000)).some((w) => w.storeId === storeId)).toBe(true);
  });

  it('queues an order tag when a COD order is confirmed, once per state', async () => {
    await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      db.query(
        `insert into cod_confirmations (workspace_id, order_id, state, state_changed_at)
         select workspace_id, id, 'confirmed', now() from orders where store_id = $1 and order_number = '#1002'`,
        [storeId],
      ),
    );
    const actions = await pendingOrderActions(pool, ws.workspaceId, storeId);
    expect(actions).toEqual([expect.objectContaining({ kind: 'tag', orderExternalId: '5000002', tag: 'nudgely-cod-confirmed', state: 'confirmed' })]);
    await completeOrderAction(pool, ws.workspaceId, actions[0]!);
    expect(await pendingOrderActions(pool, ws.workspaceId, storeId)).toEqual([]);
    // A later change (cancel requested) needs a new tag.
    await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      db.query(`update cod_confirmations set state = 'cancel_requested', state_changed_at = now() where id = $1`, [actions[0]!.id]),
    );
    expect((await pendingOrderActions(pool, ws.workspaceId, storeId))[0]).toMatchObject({ tag: 'nudgely-cod-cancel-requested' });
  });

  it('disconnects: token revoked, store no longer synced', async () => {
    await disconnectShopifyStore(pool, vault, as());
    expect((await shopifyStoresWithWork(pool, 1000)).some((w) => w.storeId === storeId)).toBe(false);
    expect(await shopifySyncStatus(pool, as())).toBeNull();
    await expect(disconnectShopifyStore(pool, vault, as())).rejects.toBeInstanceOf(StoreError);
    // The shop is free for another workspace now.
    const s = await connectShopifyStore(pool, vault, as(other), { ...input, accessToken: 'shpat_other' });
    expect(s.shopDomain).toBe(shop);
  });
});

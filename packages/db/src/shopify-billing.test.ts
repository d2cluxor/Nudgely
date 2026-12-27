import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import type { ShopifyAppSubscription } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BillingError,
  CredentialVault,
  billingOverview,
  cancelShopifyBilling,
  confirmShopifyBilling,
  connectShopifyStore,
  createPool,
  createWorkspace,
  noteShopifySubscriptionUpdate,
  shopifyBillingState,
  shopifyEmbeddedSummary,
  shopifyShopLink,
  startShopifyBilling,
  withWorkspace,
  workspacesWithShopifyBillingDue,
  type Membership,
  type ShopifyBillingApi,
} from './index';

const url = process.env.DATABASE_URL_TEST;

/** A stand-in for Shopify's Billing API: remembers calls, answers what the test sets. */
function fakeShopify() {
  let n = 9000 + Math.floor(Math.random() * 1000);
  const calls: Array<{ op: string; args: unknown[] }> = [];
  const state = { live: [] as ShopifyAppSubscription[], fail: false };
  const api: ShopifyBillingApi = {
    async createAppSubscription(shop, token, input) {
      calls.push({ op: 'create', args: [shop, token, input] });
      if (state.fail) throw Object.assign(new Error('bad_request'), { providerCode: 'Currency not supported' });
      const id = `gid://shopify/AppSubscription/${++n}`;
      return { id, status: 'PENDING', confirmationUrl: `https://${shop}/admin/charges/${n}/confirm` };
    },
    async cancelAppSubscription(shop, token, id) {
      calls.push({ op: 'cancel', args: [shop, token, id] });
      state.live = state.live.filter((s) => s.id !== id);
      return { id, status: 'CANCELLED' };
    },
    async activeAppSubscriptions(shop, token) {
      calls.push({ op: 'active', args: [shop, token] });
      return state.live;
    },
  };
  return { api, calls, state };
}

describe.skipIf(!url)('Shopify Billing against Postgres', () => {
  const pool = createPool(url ?? '');
  const keys = new LocalKeyProvider(randomBytes(32).toString('base64'));
  const vault = new CredentialVault(keys);
  const run = randomUUID().slice(0, 8);
  const shop = `bill-${run}.myshopify.com`;
  const owner = { id: randomUUID(), email: `bill-owner-${run}@example.test` };
  let ws: Membership;
  let unlinked: Membership;
  const as = (m: Membership = ws, role: 'owner' | 'admin' | 'marketer' = 'owner') => ({ workspaceId: m.workspaceId, userId: owner.id, role });
  const fake = fakeShopify();
  const deps = { api: fake.api, returnUrl: (id: string) => `https://app.example.com/w/x/settings/billing/shopify-return?charge=${id}`, test: true };
  const sys = (fn: (db: { query: typeof pool.query }) => Promise<unknown>) =>
    withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, fn as never);
  let chargeId = '';
  let gid = '';

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Bill Co', slug: `bill-${run}` });
    unlinked = await createWorkspace(pool, owner.id, { name: 'No Shop Co', slug: `bill2-${run}` });
    await connectShopifyStore(pool, vault, as(), {
      shop,
      accessToken: `shpat_${run}`,
      scopes: ['read_orders'],
      externalShopId: `gid://shopify/Shop/${run}`,
      name: 'Bill Co',
      currency: 'INR',
      timezone: 'Asia/Kolkata',
    });
  });
  afterAll(async () => {
    await pool.end();
  });

  it('offers Shopify billing only to a workspace linked to a shop', async () => {
    const st = await shopifyBillingState(pool, as());
    expect(st).toMatchObject({ shop, channel: 'direct', active: null, pending: null });
    expect(st.prices).toMatchObject({ starter: 2499, growth: 5999, scale: 14999 });
    expect((await shopifyBillingState(pool, as(unlinked))).shop).toBeNull();
    await expect(startShopifyBilling(pool, vault, as(unlinked), { plan: 'growth' }, deps)).rejects.toBeInstanceOf(BillingError);
  });

  it('only the owner can start a charge', async () => {
    await expect(startShopifyBilling(pool, vault, as(ws, 'marketer'), { plan: 'growth' }, deps)).rejects.toThrow();
    await expect(startShopifyBilling(pool, vault, as(ws, 'admin'), { plan: 'growth' }, deps)).rejects.toThrow();
  });

  it('creates a 30-day INR charge and sends the merchant to Shopify to approve it', async () => {
    const r = await startShopifyBilling(pool, vault, as(), { plan: 'growth' }, deps);
    chargeId = r.chargeId;
    expect(r.url).toMatch(new RegExp(`^https://${shop}/admin/charges/\\d+/confirm$`));
    const create = fake.calls.find((c) => c.op === 'create')!;
    expect(create.args[0]).toBe(shop);
    expect(create.args[1]).toBe(`shpat_${run}`);
    expect(create.args[2]).toEqual({
      name: 'Nudgely Growth plan',
      amount: '5999.00',
      currency: 'INR',
      returnUrl: `https://app.example.com/w/x/settings/billing/shopify-return?charge=${chargeId}`,
      test: true,
    });
    const st = await shopifyBillingState(pool, as());
    expect(st.pending).toMatchObject({ id: chargeId, planCode: 'growth', amountMinor: 599900, test: true, status: 'pending' });
    gid = ((await sys((db) => db.query(`select subscription_gid from shopify_billing_charges where id = $1`, [chargeId]))) as { rows: Array<{ subscription_gid: string }> }).rows[0]!.subscription_gid;
    expect(gid).toMatch(/^gid:\/\/shopify\/AppSubscription\/\d+$/);
  });

  it('stays pending until Shopify says the charge is active', async () => {
    expect(await confirmShopifyBilling(pool, vault, ws.workspaceId, fake.api, { chargeId })).toBe('pending');
    expect((await billingOverview(pool, as())).channel).toBe('direct');
  });

  it('activates the plan through Shopify: channel, plan and period follow the charge', async () => {
    const periodEnd = new Date(Date.now() + 30 * 86_400_000);
    fake.state.live = [{ id: gid, name: 'Nudgely Growth plan', status: 'ACTIVE', test: true, createdAt: null, currentPeriodEnd: periodEnd.toISOString() }];
    expect(await confirmShopifyBilling(pool, vault, ws.workspaceId, fake.api, { chargeId })).toBe('active');
    const o = await billingOverview(pool, as());
    expect(o).toMatchObject({ channel: 'shopify', status: 'active', plan: { code: 'growth' }, interval: 'month', hold: 'none' });
    expect(o.periodEnd?.getTime()).toBe(periodEnd.getTime());
    expect(o.limits.mmh).toBe(75000);
    const st = await shopifyBillingState(pool, as());
    expect(st).toMatchObject({ channel: 'shopify', pending: null, active: { id: chargeId, status: 'active' } });
    const w = await pool.query<{ billing_channel: string; status: string }>(`select billing_channel::text, status::text from workspaces where id = $1`, [ws.workspaceId]);
    expect(w.rows[0]).toEqual({ billing_channel: 'shopify', status: 'active' });
    // Asking again changes nothing.
    expect(await confirmShopifyBilling(pool, vault, ws.workspaceId, fake.api, { chargeId })).toBe('active');
    await expect(startShopifyBilling(pool, vault, as(), { plan: 'growth' }, deps)).rejects.toThrow(/already pay/);
  });

  it('a webhook queues a check for the worker', async () => {
    await sys((db) => db.query(`update shopify_billing_charges set next_check_at = now() + interval '1 day'`));
    expect(await workspacesWithShopifyBillingDue(pool, 1000)).not.toContain(ws.workspaceId);
    const hit = await sys((db) => noteShopifySubscriptionUpdate(db as never, { app_subscription: { admin_graphql_api_id: gid, status: 'ACTIVE' } }));
    expect(hit).toBe(true);
    expect(await workspacesWithShopifyBillingDue(pool, 1000)).toContain(ws.workspaceId);
    expect(await sys((db) => noteShopifySubscriptionUpdate(db as never, { app_subscription: { admin_graphql_api_id: 'gid://shopify/AppSubscription/1' } }))).toBe(false);
  });

  it('moves the period on when Shopify renews', async () => {
    const before = await billingOverview(pool, as());
    const nextEnd = new Date(before.periodEnd!.getTime() + 30 * 86_400_000);
    fake.state.live = [{ ...fake.state.live[0]!, currentPeriodEnd: nextEnd.toISOString() }];
    await confirmShopifyBilling(pool, vault, ws.workspaceId, fake.api);
    const after = await billingOverview(pool, as());
    expect(after.periodEnd?.getTime()).toBe(nextEnd.getTime());
    expect(after.periodStart?.getTime()).toBe(before.periodEnd!.getTime());
  });

  it('the embedded app finds the brand from the shop', async () => {
    expect(await shopifyShopLink(pool, 'nobody-here.myshopify.com')).toBeNull();
    const s = await shopifyEmbeddedSummary(pool, shop.toUpperCase());
    expect(s).toMatchObject({ workspaceId: ws.workspaceId, name: 'Bill Co', slug: `bill-${run}`, billingChannel: 'shopify', plan: { name: 'Growth', status: 'active' } });
    expect(s!.stats).toEqual({ messagesSent: 0, revenue: 0, ordersCredited: 0, codConfirmed: 0 });
  });

  it('cancelling stops the Shopify charge; the plan works to the period end', async () => {
    await cancelShopifyBilling(pool, vault, as(), fake.api);
    expect(fake.calls.filter((c) => c.op === 'cancel').map((c) => c.args[2])).toEqual([gid]);
    const o = await billingOverview(pool, as());
    expect(o).toMatchObject({ channel: 'shopify', cancelAtPeriodEnd: true, status: 'active' });
    const st = await shopifyBillingState(pool, as());
    expect(st.active).toBeNull();
    const w = await pool.query<{ billing_channel: string }>(`select billing_channel::text from workspaces where id = $1`, [ws.workspaceId]);
    expect(w.rows[0]!.billing_channel).toBe('direct');
    await expect(cancelShopifyBilling(pool, vault, as(), fake.api)).rejects.toThrow(/do not pay/);
  });

  it('drops a charge the merchant never approves after two days', async () => {
    const r = await startShopifyBilling(pool, vault, as(), { plan: 'starter' }, deps);
    fake.state.live = [];
    const later = new Date(Date.now() + 3 * 86_400_000);
    expect(await confirmShopifyBilling(pool, vault, ws.workspaceId, fake.api, { chargeId: r.chargeId, now: later })).toBe('ended');
    expect((await shopifyBillingState(pool, as())).pending).toBeNull();
  });

  it('records a failed charge request and says so', async () => {
    fake.state.fail = true;
    await expect(startShopifyBilling(pool, vault, as(), { plan: 'scale' }, deps)).rejects.toThrow(/Currency not supported/);
    fake.state.fail = false;
    const rows = (await sys((db) => db.query(`select status from shopify_billing_charges order by created_at desc limit 1`))) as { rows: Array<{ status: string }> };
    expect(rows.rows[0]!.status).toBe('declined');
  });
});

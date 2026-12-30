import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import type { ShopifyAppSubscription } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BillingError,
  CredentialVault,
  billingOverview,
  confirmShopifyBilling,
  connectShopifyStore,
  createPool,
  createWorkspace,
  noteShopifySubscriptionUpdate,
  shopifyBillingState,
  shopifyManagedPricingTarget,
  withWorkspace,
  workspacesWithShopifyBillingDue,
  type Membership,
  type ShopifyBillingApi,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('Shopify App Pricing (managed pricing) against Postgres', () => {
  const pool = createPool(url ?? '');
  const vault = new CredentialVault(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const shop = `managed-${run}.myshopify.com`;
  const owner = { id: randomUUID(), email: `managed-${run}@example.test` };
  const n = 700_000 + Math.floor(Math.random() * 100_000);
  const gidGrowth = `gid://shopify/AppSubscription/${n}`;
  const gidScale = `gid://shopify/AppSubscription/${n + 1}`;
  let ws: Membership;
  let unlinked: Membership;
  const as = (m: Membership = ws, role: 'owner' | 'admin' | 'marketer' = 'owner') => ({ workspaceId: m.workspaceId, userId: owner.id, role });
  const live: { subs: ShopifyAppSubscription[] } = { subs: [] };
  const api: ShopifyBillingApi = {
    createAppSubscription: async () => {
      throw new Error('managed pricing never creates charges');
    },
    cancelAppSubscription: async (_s, _t, id) => ({ id, status: 'CANCELLED' }),
    activeAppSubscriptions: async () => live.subs,
  };
  const sys = <T>(fn: (db: { query: typeof pool.query }) => Promise<T>) =>
    withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, fn as never) as Promise<T>;
  const planMap = { pro: 'scale' };
  const webhook = (gid: string, name: string, extra: Record<string, unknown> = {}) => ({
    app_subscription: { admin_graphql_api_id: gid, name, status: 'ACTIVE', ...extra },
  });

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Managed Co', slug: `managed-${run}` });
    unlinked = await createWorkspace(pool, owner.id, { name: 'No Shop', slug: `managed2-${run}` });
    await connectShopifyStore(pool, vault, as(), {
      shop,
      accessToken: `shpat_${run}`,
      scopes: ['read_orders'],
      externalShopId: `gid://shopify/Shop/m${run}`,
      name: 'Managed Co',
      currency: 'INR',
      timezone: 'Asia/Kolkata',
    });
  });
  afterAll(() => pool.end());

  it("sends the owner to Shopify's hosted plan page", async () => {
    expect(await shopifyManagedPricingTarget(pool, as(), 'nudgely')).toBe(
      `https://admin.shopify.com/store/managed-${run}/charges/nudgely/pricing_plans`,
    );
    await expect(shopifyManagedPricingTarget(pool, as(ws, 'marketer'), 'nudgely')).rejects.toMatchObject({ name: 'ForbiddenError' });
    await expect(shopifyManagedPricingTarget(pool, as(unlinked), 'nudgely')).rejects.toBeInstanceOf(BillingError);
  });

  it('ignores an unknown subscription webhook in billing_api mode', async () => {
    expect(await sys((db) => noteShopifySubscriptionUpdate(db as never, webhook(gidGrowth, 'Growth'), { mode: 'billing_api', workspaceId: ws.workspaceId }))).toBe(false);
    expect(await sys((db) => noteShopifySubscriptionUpdate(db as never, webhook(gidGrowth, 'Growth')))).toBe(false);
  });

  it('in managed mode, a webhook for a plan chosen on Shopify becomes a pending charge to check', async () => {
    // A name that maps to no plan changes nothing.
    expect(
      await sys((db) => noteShopifySubscriptionUpdate(db as never, webhook(gidGrowth, 'Enterprise'), { mode: 'managed', workspaceId: ws.workspaceId, planMap })),
    ).toBe(false);
    // Not active yet: nothing to record.
    expect(
      await sys((db) =>
        noteShopifySubscriptionUpdate(db as never, webhook(gidGrowth, 'Growth', { status: 'PENDING' }), { mode: 'managed', workspaceId: ws.workspaceId, planMap }),
      ),
    ).toBe(false);
    expect(
      await sys((db) =>
        noteShopifySubscriptionUpdate(db as never, webhook(gidGrowth, 'Growth', { price: '49.00', currency: 'USD' }), { mode: 'managed', workspaceId: ws.workspaceId, planMap }),
      ),
    ).toBe(true);
    const row = await sys((db) => db.query(`select status, currency, amount::text from shopify_billing_charges where subscription_gid = $1`, [gidGrowth]));
    expect(row.rows[0]).toEqual({ status: 'pending', currency: 'USD', amount: '49.00' });
    expect(await workspacesWithShopifyBillingDue(pool, 1000)).toContain(ws.workspaceId);
    // The plan is not live until Shopify's API says so.
    expect((await billingOverview(pool, as())).channel).toBe('direct');
  });

  it("activates the plan once Shopify's API confirms it", async () => {
    live.subs = [
      { id: gidGrowth, name: 'Growth', status: 'ACTIVE', test: true, createdAt: null, currentPeriodEnd: new Date(Date.now() + 20 * 86_400_000).toISOString(), price: { amount: 49, currency: 'USD' } },
    ];
    expect(await confirmShopifyBilling(pool, vault, ws.workspaceId, api, { managed: { planMap } })).toBe('active');
    const st = await shopifyBillingState(pool, as());
    expect(st.active).toMatchObject({ planCode: 'growth', currency: 'USD', amountMinor: 4900, test: true });
    expect((await billingOverview(pool, as())).channel).toBe('shopify');
  });

  it('picks up a plan change made on Shopify when we check (no webhook needed)', async () => {
    live.subs = [{ id: gidScale, name: 'Pro', status: 'ACTIVE', test: true, createdAt: null, currentPeriodEnd: null }];
    // Billing API mode does not adopt subscriptions it did not create.
    await confirmShopifyBilling(pool, vault, ws.workspaceId, api);
    expect((await shopifyBillingState(pool, as())).active).toBeNull();
    expect(await confirmShopifyBilling(pool, vault, ws.workspaceId, api, { managed: { planMap } })).toBe('active');
    const st = await shopifyBillingState(pool, as());
    // No Shopify price sent: our INR list price is recorded.
    expect(st.active).toMatchObject({ planCode: 'scale', currency: 'INR' });
    const growth = await sys((db) => db.query(`select status from shopify_billing_charges where subscription_gid = $1`, [gidGrowth]));
    expect(growth.rows[0]!.status).toBe('cancelled');
    const audit = await pool.query(`select count(*)::int as n from audit_logs where workspace_id = $1 and action = 'billing.shopify_managed_plan_seen'`, [ws.workspaceId]);
    expect(audit.rows[0].n).toBe(2);
  });
});

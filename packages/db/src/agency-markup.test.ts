import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import type { ShopifyAppSubscription } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  addAgencyMember,
  agencyEarnings,
  agencyMarkupEarnings,
  agencyPricing,
  billingOverview,
  clearBrandMarkup,
  confirmShopifyBilling,
  connectShopifyStore,
  createAgency,
  createPool,
  createWorkspace,
  linkAgency,
  listPartnerMarkups,
  markMarkupPaid,
  paySandboxPayment,
  quotePlan,
  refreshPartnerCommissions,
  saveBillingProfile,
  setAgencyMarkup,
  shopifyBillingState,
  startCheckout,
  startShopifyBilling,
  withUser,
  withWorkspace,
  type CheckoutDeps,
  type Membership,
  type ShopifyBillingApi,
  type Supplier,
} from './index';

const url = process.env.DATABASE_URL_TEST;

const supplier: Supplier = {
  legalName: 'Nudgely Test Pvt Ltd',
  address: '1 Test Road, Bengaluru 560001',
  gstin: '29ABCDE1234F1Z5',
  stateCode: '29',
  email: 'billing@example.test',
  sac: '998314',
  invoicePrefix: 'TST',
};

describe.skipIf(!url)('agency markup against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 6).toUpperCase();
  const keys = ['agencyOwner', 'agencyStaff', 'brand', 'shopBrand', 'otherOwner', 'otherBrand', 'staffOwner'] as const;
  const u = Object.fromEntries(
    keys.map((k) => [k, { id: randomUUID(), email: `mk-${k.toLowerCase()}-${run.toLowerCase()}@example.test` }]),
  ) as Record<(typeof keys)[number], { id: string; email: string }>;
  let brand: Membership;
  let shopBrand: Membership;
  let otherBrand: Membership;
  const owner = (m: Membership, userId: string) => ({ workspaceId: m.workspaceId, userId, role: 'owner' as const });
  const sandbox: CheckoutDeps = {
    gateway: null,
    sandbox: true,
    supplier,
    returnUrl: (id) => `https://app.example.test/w/x/settings/billing/return?payment=${id}`,
  };
  const vault = new CredentialVault(new LocalKeyProvider(randomBytes(32).toString('base64')));
  let gidN = 70000 + Math.floor(Math.random() * 1000);
  const live: ShopifyAppSubscription[] = [];
  const created: Array<{ amount: string }> = [];
  const shopify: ShopifyBillingApi = {
    async createAppSubscription(shop, _token, input) {
      created.push({ amount: input.amount });
      return { id: `gid://shopify/AppSubscription/${++gidN}`, status: 'PENDING', confirmationUrl: `https://${shop}/admin/charges/${gidN}/confirm` };
    },
    async cancelAppSubscription(_shop, _token, id) {
      return { id, status: 'CANCELLED' };
    },
    async activeAppSubscriptions() {
      return live;
    },
  };

  beforeAll(async () => {
    for (const x of Object.values(u))
      await pool.query('insert into users (id, email, email_verified) values ($1, $2, true)', [x.id, x.email]);
    await pool.query(`insert into admin_users (user_id, level) values ($1, 'owner')`, [u.staffOwner.id]);
    await createAgency(pool, u.agencyOwner.id, { name: `Markup ${run}`, code: `MK${run}` });
    await addAgencyMember(pool, u.agencyOwner.id, u.agencyStaff.email);
    await createAgency(pool, u.otherOwner.id, { name: `Other ${run}`, code: `OT${run}` });
    brand = await createWorkspace(pool, u.brand.id, { name: `Kurta ${run}`, slug: `kurta-${run.toLowerCase()}` });
    shopBrand = await createWorkspace(pool, u.shopBrand.id, { name: `Shop ${run}`, slug: `shopmk-${run.toLowerCase()}` });
    otherBrand = await createWorkspace(pool, u.otherBrand.id, { name: `Other brand ${run}`, slug: `othermk-${run.toLowerCase()}` });
    await linkAgency(pool, u.brand.id, brand.workspaceId, `MK${run}`, 'none');
    await linkAgency(pool, u.shopBrand.id, shopBrand.workspaceId, `MK${run}`, 'none');
    await linkAgency(pool, u.otherBrand.id, otherBrand.workspaceId, `OT${run}`, 'none');
  });
  afterAll(() => pool.end());

  it('only the agency owner sets markup, within the caps, for its own brands', async () => {
    const before = await agencyPricing(pool, u.agencyStaff.id);
    expect(before.canEdit).toBe(false);
    expect(before.defaults).toMatchObject({ planPercent: 0, messagePercent: 0, monthlyFeeInr: 0 });
    expect(before.brands.map((b) => b.name)).toEqual([`Kurta ${run}`, `Shop ${run}`]);
    expect(before.plans.find((p) => p.code === 'starter')).toMatchObject({ monthlyMinor: 249_900, annualMinor: 2_499_000 });

    const terms = { planPercent: '20', messagePercent: '10', monthlyFeeInr: '500' };
    await expect(setAgencyMarkup(pool, u.agencyStaff.id, null, terms)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(setAgencyMarkup(pool, u.agencyOwner.id, null, { ...terms, planPercent: '301' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(setAgencyMarkup(pool, u.agencyOwner.id, null, { ...terms, monthlyFeeInr: '50001' })).rejects.toMatchObject({ code: 'invalid' });
    await setAgencyMarkup(pool, u.agencyOwner.id, null, terms);
    await setAgencyMarkup(pool, u.agencyOwner.id, brand.workspaceId, { planPercent: 25, messagePercent: 20, monthlyFeeInr: 1000 });
    // Another agency cannot touch a brand that is not its own.
    await expect(setAgencyMarkup(pool, u.otherOwner.id, brand.workspaceId, terms)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(clearBrandMarkup(pool, u.otherOwner.id, brand.workspaceId)).rejects.toMatchObject({ code: 'forbidden' });
    expect((await agencyPricing(pool, u.otherOwner.id)).brands.map((b) => b.name)).toEqual([`Other brand ${run}`]);

    const p = await agencyPricing(pool, u.agencyOwner.id);
    expect(p.canEdit).toBe(true);
    expect(p.defaults).toMatchObject({ planPercent: 20, messagePercent: 10, monthlyFeeInr: 500 });
    const kurta = p.brands.find((b) => b.id === brand.workspaceId)!;
    const shop = p.brands.find((b) => b.id === shopBrand.workspaceId)!;
    expect(kurta.effective).toEqual({ planPercent: 25, messagePercent: 20, monthlyFeeInr: 1000 });
    expect(shop.override).toBeNull();
    expect(shop.effective).toEqual({ planPercent: 20, messagePercent: 10, monthlyFeeInr: 500 });
    expect(p.log.map((l) => l.action)).toEqual(['markup.brand', 'markup.default']);
  });

  it('the database enforces the caps too', async () => {
    await expect(
      pool.query(`update partners set markup_plan_percent = 301 where code = $1`, [`MK${run}`]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      withUser(pool, u.agencyOwner.id, (db) => db.query('select app.agency_markup_set($1, null, 10, 400, 0, false)', [u.agencyOwner.id])),
    ).rejects.toMatchObject({ code: '22023' });
    await expect(
      withUser(pool, u.agencyOwner.id, (db) => db.query('select app.agency_markup_set($1, null, 10.005, 0, 0, false)', [u.agencyOwner.id])),
    ).rejects.toMatchObject({ code: '22023' });
  });

  it('brands never read markup rows or columns, and only ask for their own terms', async () => {
    const ctx = { workspaceId: brand.workspaceId, userId: u.brand.id, actorType: 'user' as const };
    for (const sql of [
      'select * from agency_brand_markups',
      'select * from agency_markup_charges',
      'select * from agency_markup_log',
      'select markup_plan_percent from partners',
    ])
      await expect(withWorkspace(pool, ctx, (db) => db.query(sql))).rejects.toMatchObject({ code: '42501' });
    await expect(
      withWorkspace(pool, ctx, (db) => db.query('select app.brand_markup_terms($1)', [otherBrand.workspaceId])),
    ).rejects.toMatchObject({ code: '42501' });
    // Their own audit log has no trace of the markup.
    const audit = await pool.query(`select 1 from audit_logs where workspace_id = $1 and action like 'markup%'`, [brand.workspaceId]);
    expect(audit.rowCount).toBe(0);
  });

  it('the brand sees and pays the marked-up price; the markup is owed to the agency, commission is on the base', async () => {
    const o = await billingOverview(pool, owner(brand, u.brand.id));
    // Starter ₹2,499 + 25% + ₹1,000 fee; yearly ₹24,990 + 25% + 12 × ₹1,000.
    expect(o.plans.find((p) => p.code === 'starter')).toMatchObject({ monthlyMinor: 412_375, annualMinor: 4_323_750 });
    expect(o.spend.messagingIncludesAgency).toBe(true);
    const q = await quotePlan(pool, owner(brand, u.brand.id), 'starter', 'month', supplier);
    expect(q.tax.taxableMinor).toBe(412_375);

    await saveBillingProfile(pool, owner(brand, u.brand.id), {
      legalName: `Kurta ${run} Pvt Ltd`, addressLine1: '1 Linking Road', city: 'Bengaluru', stateCode: '29', pincode: '560001',
    });
    const r = await startCheckout(pool, owner(brand, u.brand.id), { kind: 'plan', plan: 'starter', interval: 'month' }, sandbox);
    if (r.kind !== 'redirect') throw new Error('expected a payment');
    // Quoted, not owed yet.
    expect((await agencyMarkupEarnings(pool, u.agencyOwner.id)).rows).toEqual([]);
    expect(await paySandboxPayment(pool, owner(brand, u.brand.id), r.paymentId, supplier)).toBe('paid');
    const inv = await pool.query<{ subtotal: string }>(`select subtotal::text from invoices where payment_transaction_id = $1`, [r.paymentId]);
    expect(inv.rows[0]!.subtotal).toBe('4123.75');

    await refreshPartnerCommissions(pool);
    await refreshPartnerCommissions(pool); // idempotent
    const e = await agencyMarkupEarnings(pool, u.agencyStaff.id);
    expect(e.rows.map((x) => [x.brand, x.base, x.amount, x.status])).toEqual([[`Kurta ${run}`, 2499, 1624.75, 'pending']]);
    expect(e.pendingMinor).toBe(162_475);
    expect(e.months.find((m) => m.brandId === brand.workspaceId)).toMatchObject({ collectedMinor: 162_475, pendingMinor: 162_475 });
    // Nudgely's commission is on its own price, not on the agency's markup.
    expect((await agencyEarnings(pool, u.agencyOwner.id)).rows.map((x) => [x.base, x.amount])).toEqual([[2499, 374.85]]);
    // Another agency sees none of it.
    expect((await agencyMarkupEarnings(pool, u.otherOwner.id)).rows).toEqual([]);
  });

  it('Shopify Billing charges the marked-up price and earns markup once per 30-day period', async () => {
    const shop = `mk-${run.toLowerCase()}.myshopify.com`;
    const actor = owner(shopBrand, u.shopBrand.id);
    await connectShopifyStore(pool, vault, actor, {
      shop, accessToken: `shpat_${run}`, scopes: ['read_orders'], externalShopId: `gid://shopify/Shop/mk${run}`,
      name: 'Shop', currency: 'INR', timezone: 'Asia/Kolkata',
    });
    // Growth ₹5,999 + 20% + ₹500.
    expect((await shopifyBillingState(pool, actor)).prices.growth).toBe(7698.8);
    const deps = { api: shopify, returnUrl: (id: string) => `https://app.example.test/r?charge=${id}`, test: false };
    const { chargeId } = await startShopifyBilling(pool, vault, actor, { plan: 'growth' }, deps);
    expect(created.at(-1)?.amount).toBe('7698.80');
    const gid = (await withWorkspace(pool, { workspaceId: shopBrand.workspaceId, actorType: 'system' }, (db) =>
      db.query<{ g: string }>('select subscription_gid as g from shopify_billing_charges where id = $1', [chargeId]),
    )).rows[0]!.g;
    live.push({ id: gid, name: 'Nudgely Growth plan', status: 'ACTIVE', test: false, createdAt: null, currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString() });
    expect(await confirmShopifyBilling(pool, vault, shopBrand.workspaceId, shopify, { chargeId })).toBe('active');
    expect(await confirmShopifyBilling(pool, vault, shopBrand.workspaceId, shopify, { chargeId })).toBe('active');
    const rows = (await agencyMarkupEarnings(pool, u.agencyOwner.id)).rows.filter((x) => x.source === 'shopify');
    expect(rows.map((x) => [x.brand, x.base, x.amount, x.status])).toEqual([[`Shop ${run}`, 5999, 1699.8, 'pending']]);
  });

  it('staff see markup and payouts and mark them paid with a reference', async () => {
    await expect(listPartnerMarkups(pool, u.agencyOwner.id)).rejects.toMatchObject({ code: 'forbidden' });
    const row = (await listPartnerMarkups(pool, u.staffOwner.id)).find((p) => p.code === `MK${run}`)!;
    expect(row.defaults).toEqual({ planPercent: 20, messagePercent: 10, monthlyFeeInr: 500 });
    expect(row.overrides).toEqual([{ brand: `Kurta ${run}`, planPercent: 25, messagePercent: 20, monthlyFeeInr: 1000 }]);
    expect(row.pending).toBe(3324.55);
    expect(row.rows.find((x) => x.source === 'invoice')).toMatchObject({ base: 2499, amount: 1624.75, total: 4123.75 });

    await expect(markMarkupPaid(pool, u.agencyOwner.id, row.partnerId, 'UTR 1')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(markMarkupPaid(pool, u.staffOwner.id, row.partnerId, 'x')).rejects.toMatchObject({ code: 'reason_required' });
    expect(await markMarkupPaid(pool, u.staffOwner.id, row.partnerId, 'UTR 998877')).toEqual({ rows: 2, amount: 3324.55 });
    const e = await agencyMarkupEarnings(pool, u.agencyOwner.id);
    expect([e.pendingMinor, e.paidMinor, e.rows[0]?.reference]).toEqual([0, 332_455, 'UTR 998877']);

    // Clearing an override falls back to the default; every change is logged for the agency.
    await clearBrandMarkup(pool, u.agencyOwner.id, brand.workspaceId);
    const p = await agencyPricing(pool, u.agencyOwner.id);
    expect(p.brands.find((b) => b.id === brand.workspaceId)?.override).toBeNull();
    expect(p.log.map((l) => l.action)).toEqual(['markup.brand_cleared', 'markup.payout', 'markup.brand', 'markup.default']);
    const staffLog = await pool.query(`select 1 from platform_audit_logs where action = 'partner.markup_payout' and target_id = $1`, [row.partnerId]);
    expect(staffLog.rowCount).toBe(1);
  });
});

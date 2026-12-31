import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import type { ShopifyAppSubscription, ShopifySubscriptionNode } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  confirmShopifyBilling,
  confirmShopifyOutcome,
  connectShopifyStore,
  createPool,
  createWorkspace,
  creditOutcomeDisputes,
  decideOutcomeDispute,
  endShopifyBillingOnUninstall,
  optInOutcome,
  optOutOutcome,
  outcomeOverview,
  outcomeStatement,
  raiseOutcomeDispute,
  runOutcomeBilling,
  saveOutcomeTerms,
  startShopifyBilling,
  startShopifyOutcome,
  withWorkspace,
  type Membership,
  type ShopifyBillingApi,
  type ShopifyOutcomeApi,
  type Supplier,
} from './index';

const url = process.env.DATABASE_URL_TEST;
const HOUR = 3_600_000;
const ist = (s: string) => new Date(`${s}+05:30`);

const supplier: Supplier = {
  legalName: 'Nudgely Test Pvt Ltd',
  address: '1 Test Road, Bengaluru 560001',
  gstin: '29ABCDE1234F1Z5',
  stateCode: '29',
  email: 'billing@example.test',
  sac: '998314',
  invoicePrefix: 'TST',
};

/** A stand-in for Shopify's Billing API (plan charges and outcome subscriptions). */
function fakeShopify() {
  let n = 70_000 + Math.floor(Math.random() * 10_000);
  const calls: Array<{ op: string; args: unknown[] }> = [];
  const subs = new Map<string, ShopifySubscriptionNode>();
  const state = { live: [] as ShopifyAppSubscription[] };
  const usageKeys = new Map<string, string>();
  const api: ShopifyBillingApi & ShopifyOutcomeApi = {
    async createAppSubscription(shop, token, input) {
      calls.push({ op: 'create', args: [shop, token, input] });
      const id = `gid://shopify/AppSubscription/${++n}`;
      return { id, status: 'PENDING', confirmationUrl: `https://${shop}/admin/charges/${n}/confirm` };
    },
    async createOutcomeSubscription(shop, token, input) {
      calls.push({ op: 'create_outcome', args: [shop, token, input] });
      const id = `gid://shopify/AppSubscription/${++n}`;
      const line = `gid://shopify/AppSubscriptionLineItem/${n}?v=1&index=1`;
      subs.set(id, {
        id, status: 'PENDING', test: input.test, currentPeriodEnd: null,
        usage: { lineItemId: line, balanceUsedMinor: 0, cappedMinor: Math.round(Number(input.cap) * 100), currency: 'INR' },
      });
      return { id, status: 'PENDING', confirmationUrl: `https://${shop}/admin/charges/${n}/confirm`, usageLineItemId: line };
    },
    async appSubscription(_shop, _token, id) {
      calls.push({ op: 'node', args: [id] });
      return subs.get(id) ?? null;
    },
    async cancelAppSubscription(shop, token, id) {
      calls.push({ op: 'cancel', args: [shop, token, id] });
      state.live = state.live.filter((s) => s.id !== id);
      const s = subs.get(id);
      if (s) s.status = 'CANCELLED';
      return { id, status: 'CANCELLED' };
    },
    async activeAppSubscriptions(shop, token) {
      calls.push({ op: 'active', args: [shop, token] });
      return state.live;
    },
    async createUsageRecord(shop, token, input) {
      calls.push({ op: 'usage', args: [shop, token, input] });
      // Shopify's idempotency key: the same key returns the same record.
      const known = usageKeys.get(input.key);
      if (known) return { id: known };
      const id = `gid://shopify/AppUsageRecord/${++n}`;
      usageKeys.set(input.key, id);
      return { id };
    },
  };
  const set = (id: string, status: string) => {
    const s = subs.get(id);
    if (s) s.status = status;
  };
  return { api, calls, subs, state, set };
}

describe.skipIf(!url)('outcome pricing through Shopify (111) against Postgres', () => {
  const pool = createPool(url ?? '');
  const vault = new CredentialVault(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const shop = `osh-${run}.myshopify.com`;
  const owner = { id: randomUUID(), email: `osh-owner-${run}@example.test` };
  const staff = { id: randomUUID(), email: `osh-staff-${run}@example.test` };
  const fake = fakeShopify();
  let ws: Membership;
  let store = '';
  let contact = '';
  let flatGid = '';
  let outcomeGid = '';
  const actor = () => ({ workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' as const });
  const deps = (mode: 'billing_api' | 'managed' = 'billing_api') => ({
    api: fake.api,
    vault,
    test: true,
    mode,
    returnUrl: (id: string) => `https://app.example.test/w/x/settings/billing/outcome/shopify-return?enrolment=${id}`,
  });
  const billingDeps = () => ({ supplier, shopify: { api: fake.api, vault } });
  const optIn = { planCode: 'scale', mode: 'attributed' as const, liftFallbackAgreed: false, acceptRules: true };
  const q = async <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows as T[];

  async function order(key: string, placed: Date, subtotal: number) {
    const r = await pool.query<{ id: string }>(
      `insert into orders (workspace_id, store_id, external_id, order_number, contact_id, subtotal, total, currency, payment_method, cod_status,
                           financial_status, placed_at)
       values ($1, $2, $3, $4, $5, $6, $6, 'INR', 'prepaid', 'not_applicable', 'paid', $7) returning id`,
      [ws.workspaceId, store, `${run}-${key}`, `#${key}`, contact, subtotal, placed],
    );
    const t = await pool.query<{ id: string }>(
      `insert into attribution_touches (workspace_id, contact_id, channel, touch_type, occurred_at) values ($1, $2, 'whatsapp', 'click', $3) returning id`,
      [ws.workspaceId, contact, new Date(placed.getTime() - 2 * HOUR)],
    );
    await pool.query(
      `insert into conversions (workspace_id, order_id, contact_id, model, window_hours, attributed_touch_id, channel, revenue, converted_at, match_method)
       values ($1, $2, $3, 'last_click', 168, $4, 'whatsapp', $5, $6, 'identity_window')`,
      [ws.workspaceId, r.rows[0]!.id, contact, t.rows[0]!.id, subtotal, placed],
    );
  }

  beforeAll(async () => {
    for (const x of [owner, staff]) await pool.query('insert into users (id, email, email_verified) values ($1, $2, true)', [x.id, x.email]);
    await pool.query(`insert into admin_users (user_id, level) values ($1, 'owner')`, [staff.id]);
    ws = await createWorkspace(pool, owner.id, { name: `OSH ${run}`, slug: `osh-${run}` });
    await connectShopifyStore(pool, vault, actor(), {
      shop, accessToken: `shpat_${run}`, scopes: ['read_orders'], externalShopId: `gid://shopify/Shop/${run}`,
      name: 'OSH Co', currency: 'INR', timezone: 'Asia/Kolkata',
    });
    store = (await q<{ id: string }>(`select id from stores where workspace_id = $1`, [ws.workspaceId]))[0]!.id;
    contact = (await q<{ id: string }>(`insert into contacts (workspace_id, phone_e164, source) values ($1, $2, 'manual') returning id`, [ws.workspaceId, `+9197${String(Date.now()).slice(-8)}`]))[0]!.id;
    // Scale outcome terms: ₹2,999 fixed + 3 %, cap ₹50,000 (the outcome-pricing test uses Growth).
    await saveOutcomeTerms(pool, staff.id, 'scale', {
      enabled: true, fixedFeeMinor: 299_900, rateBp: 300, capMinor: 5_000_000, minimumMinor: 0,
      rules: { windowHours: 24, channels: ['whatsapp', 'email', 'sms'], revenueMeasure: 'subtotal' },
    }, 'test');
    // Pays for Growth through Shopify (E2).
    const r = await startShopifyBilling(pool, vault, actor(), { plan: 'growth' }, { api: fake.api, test: true, returnUrl: (id) => `https://app.example.test/r?charge=${id}` });
    flatGid = (await q<{ g: string }>(`select subscription_gid as g from shopify_billing_charges where id = $1`, [r.chargeId]))[0]!.g;
    fake.state.live = [{ id: flatGid, name: 'Nudgely Growth plan', status: 'ACTIVE', test: true, createdAt: null, currentPeriodEnd: '2026-10-25T00:00:00Z' }];
    expect(await confirmShopifyBilling(pool, vault, ws.workspaceId, fake.api, { chargeId: r.chargeId, now: ist('2026-09-25T10:00:00') })).toBe('active');
  });
  afterAll(() => pool.end());

  it('says plainly that Shopify-managed pricing cannot do outcome pricing', async () => {
    await expect(startShopifyOutcome(pool, actor(), optIn, deps('managed'))).rejects.toMatchObject({ code: 'not_offered', message: expect.stringMatching(/not available/) });
    // The direct opt-in points a Shopify-billed brand to Shopify.
    await expect(optInOutcome(pool, actor(), optIn, { supplier })).rejects.toMatchObject({ code: 'conflict', message: expect.stringMatching(/Shopify/) });
    await expect(
      startShopifyOutcome(pool, { ...actor(), role: 'admin' }, optIn, deps()),
    ).rejects.toMatchObject({ name: 'ForbiddenError' });
  });

  it('drops an approval that expires or is declined, and never bills it', async () => {
    const a = await startShopifyOutcome(pool, actor(), optIn, deps(), ist('2026-09-28T10:00:00'));
    const create = fake.calls.find((c) => c.op === 'create_outcome')!.args[2] as Record<string, unknown>;
    expect(create).toMatchObject({ name: 'Nudgely Scale outcome plan', amount: '2999.00', cap: '50000.00', currency: 'INR', test: true });
    expect(String(create.terms)).toMatch(/3% of revenue/);
    expect(a.url).toMatch(/^https:\/\//);
    const o = await outcomeOverview(pool, actor(), ist('2026-09-28T11:00:00'));
    expect(o.enrolment).toMatchObject({ status: 'pending', channel: 'shopify', shopify: { status: 'pending', confirmationUrl: a.url, test: true } });
    // The flat Shopify plan cannot change while an outcome approval is open.
    await expect(startShopifyBilling(pool, vault, actor(), { plan: 'scale' }, { api: fake.api, test: true, returnUrl: () => 'https://x.test' })).rejects.toMatchObject({ code: 'conflict' });
    // Still pending at Shopify: two days later it expires.
    expect(await confirmShopifyOutcome(pool, vault, ws.workspaceId, fake.api, { enrolmentId: a.enrolmentId, now: ist('2026-09-28T12:00:00') })).toBe('pending');
    expect(await confirmShopifyOutcome(pool, vault, ws.workspaceId, fake.api, { enrolmentId: a.enrolmentId, now: ist('2026-10-01T12:00:00') })).toBe('ended');
    expect((await q(`select status, shopify_status from outcome_enrolments where id = $1`, [a.enrolmentId]))[0]).toEqual({ status: 'ended', shopify_status: 'expired' });

    const b = await startShopifyOutcome(pool, actor(), optIn, deps(), ist('2026-10-01T12:00:00'));
    const gid = (await q<{ g: string }>(`select shopify_subscription_gid as g from outcome_enrolments where id = $1`, [b.enrolmentId]))[0]!.g;
    fake.set(gid, 'DECLINED');
    expect(await confirmShopifyOutcome(pool, vault, ws.workspaceId, fake.api, { enrolmentId: b.enrolmentId, now: ist('2026-10-01T12:05:00') })).toBe('ended');
    expect((await q(`select shopify_status, activated_at from outcome_enrolments where id = $1`, [b.enrolmentId]))[0]).toEqual({ shopify_status: 'declined', activated_at: null });
    // Still on the flat Growth plan through Shopify.
    expect((await q(`select p.code, s.billing_channel::text as ch from subscriptions s join plans p on p.id = s.plan_id where s.workspace_id = $1 and s.status = 'active'`, [ws.workspaceId]))[0]).toEqual({ code: 'growth', ch: 'shopify' });
    const r = await runOutcomeBilling(pool, ws.workspaceId, billingDeps(), ist('2026-10-02T09:00:00'));
    expect(r.built).toBe(0);
  });

  it('enrols once Shopify says ACTIVE and cancels the old flat charge', async () => {
    const now = ist('2026-10-01T13:00:00');
    const c = await startShopifyOutcome(pool, actor(), optIn, deps(), now);
    outcomeGid = (await q<{ g: string }>(`select shopify_subscription_gid as g from outcome_enrolments where id = $1`, [c.enrolmentId]))[0]!.g;
    fake.set(outcomeGid, 'ACTIVE');
    expect(await confirmShopifyOutcome(pool, vault, ws.workspaceId, fake.api, { enrolmentId: c.enrolmentId, now })).toBe('active');
    expect(fake.calls.some((x) => x.op === 'cancel' && x.args[2] === flatGid)).toBe(true);
    const e = (await q(`select status, shopify_status, activated_at, shopify_capped_minor::text as cap from outcome_enrolments where id = $1`, [c.enrolmentId]))[0]!;
    expect(e).toMatchObject({ status: 'active', shopify_status: 'active', activated_at: now, cap: '5000000' });
    const sub = (await q(`select p.code, s.billing_channel::text as ch, s.external_subscription_id as ext, s.current_period_end as pe
                            from subscriptions s join plans p on p.id = s.plan_id where s.workspace_id = $1 and s.status = 'active'`, [ws.workspaceId]))[0]!;
    expect(sub).toMatchObject({ code: 'scale', ch: 'shopify', ext: outcomeGid, pe: ist('2026-12-01T00:00:00') });
    expect((await q(`select status from shopify_billing_charges where subscription_gid = $1`, [flatGid]))[0]).toEqual({ status: 'cancelled' });
    // The flat-plan checker leaves the outcome subscription alone.
    expect(await confirmShopifyBilling(pool, vault, ws.workspaceId, fake.api, { now })).toBe('none');
    expect((await q(`select cancel_at_period_end from subscriptions where workspace_id = $1 and status = 'active'`, [ws.workspaceId]))[0]).toEqual({ cancel_at_period_end: false });
  });

  it('charges each final month as one usage record net of the fixed fee, never above the cap, and only once', async () => {
    await order('o1', ist('2026-10-10T12:00:00'), 100_000);
    await order('o2', ist('2026-10-12T12:00:00'), 100_000);
    // Shopify's cap on the usage line is lower than this month's usage: it caps the charge.
    await pool.query(`update outcome_enrolments set shopify_capped_minor = 500000 where shopify_subscription_gid = $1`, [outcomeGid]);
    // This 30-day cycle has no room left: the charge waits.
    fake.subs.get(outcomeGid)!.usage!.balanceUsedMinor = fake.subs.get(outcomeGid)!.usage!.cappedMinor;
    let r = await runOutcomeBilling(pool, ws.workspaceId, billingDeps(), ist('2026-11-16T01:00:00'));
    expect(r.finalised).toBe(1);
    expect(r.charged).toBe(0);
    const st = (await q<{ id: string; status: string; charge_error: string; fee_minor: string; fixed_minor: string; invoice_id: string | null }>(
      `select s.id, s.status, s.charge_error, s.fee_minor::text, s.fixed_minor::text, s.invoice_id from outcome_statements s
         join outcome_enrolments e on e.id = s.enrolment_id where e.shopify_subscription_gid = $1 and s.month = '2026-10-01'`, [outcomeGid]))[0]!;
    expect(st).toMatchObject({ status: 'final', invoice_id: null });
    expect(st.charge_error).toMatch(/next cycle/);
    expect(Number(st.fee_minor)).toBe(Number(st.fixed_minor) + 600_000);

    fake.subs.get(outcomeGid)!.usage!.balanceUsedMinor = 0;
    r = await runOutcomeBilling(pool, ws.workspaceId, billingDeps(), ist('2026-11-17T01:00:00'));
    expect(r.charged).toBe(1);
    const usage = fake.calls.filter((c) => c.op === 'usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]!.args[2]).toMatchObject({ amount: '5000.00', currency: 'INR', key: `nudgely-outcome-${st.id}` });
    const view = (await outcomeStatement(pool, actor(), st.id, ist('2026-11-17T02:00:00')))!;
    expect(view).toMatchObject({ status: 'paid', channel: 'shopify', shopifyChargedMinor: 500_000, chargeError: null });
    expect(view.chargeNote).toMatch(/was not charged/);
    // No Nudgely GST invoice for a Shopify-billed charge (as for E2 plan charges).
    expect(await q(`select 1 from invoices where workspace_id = $1 and purpose like 'outcome%'`, [ws.workspaceId])).toEqual([]);
    await runOutcomeBilling(pool, ws.workspaceId, billingDeps(), ist('2026-11-18T01:00:00'));
    expect(fake.calls.filter((c) => c.op === 'usage')).toHaveLength(1);
  });

  it('takes a dispute accepted after charging off the next statement', async () => {
    const line = (await q<{ id: string }>(
      `select l.id from outcome_statement_lines l join outcome_statements s on s.id = l.statement_id
        where s.workspace_id = $1 and s.month = '2026-10-01' and l.status = 'counted' order by l.placed_at limit 1`, [ws.workspaceId]))[0]!;
    const d = await raiseOutcomeDispute(pool, actor(), { lineId: line.id, reason: 'refunded' }, ist('2026-11-20T10:00:00'));
    await decideOutcomeDispute(pool, staff.id, d.id, true, null);
    await creditOutcomeDisputes(pool, ws.workspaceId, supplier, ist('2026-11-20T11:00:00'));
    const credit = (await q<{ c: string; n: string | null }>(`select credit_minor::text as c, credit_note_id as n from outcome_disputes where id = $1`, [d.id]))[0]!;
    expect(Number(credit.c)).toBe(300_000);
    expect(credit.n).toBeNull(); // Shopify billed: no GST credit note
    expect((await outcomeOverview(pool, actor(), ist('2026-11-20T12:00:00'))).creditAvailableMinor).toBe(300_000);

    await order('o3', ist('2026-11-10T12:00:00'), 100_000);
    await runOutcomeBilling(pool, ws.workspaceId, billingDeps(), ist('2026-12-16T01:00:00'));
    const nov = (await q<{ status: string; credit_applied_minor: string; shopify_charged_minor: string; charge_note: string }>(
      `select status, credit_applied_minor::text, shopify_charged_minor::text, charge_note from outcome_statements where workspace_id = $1 and month = '2026-11-01'`, [ws.workspaceId]))[0]!;
    expect(nov).toMatchObject({ status: 'paid', credit_applied_minor: '300000', shopify_charged_minor: '0' });
    expect(nov.charge_note).toMatch(/credit from accepted disputes/);
    expect(fake.calls.filter((c) => c.op === 'usage')).toHaveLength(1); // nothing left to charge
  });

  it('switching back keeps the Shopify charge until the last month is charged, then cancels it', async () => {
    await optOutOutcome(pool, actor(), ist('2026-12-05T10:00:00'));
    expect((await q(`select billing_channel::text as ch from subscriptions where workspace_id = $1 and status = 'active'`, [ws.workspaceId]))[0]).toEqual({ ch: 'direct' });
    await expect(startShopifyBilling(pool, vault, actor(), { plan: 'growth' }, { api: fake.api, test: true, returnUrl: () => 'https://x.test' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(startShopifyOutcome(pool, actor(), optIn, deps(), ist('2026-12-06T10:00:00'))).rejects.toMatchObject({ code: 'conflict' });
    await runOutcomeBilling(pool, ws.workspaceId, billingDeps(), ist('2026-12-20T01:00:00'));
    expect(fake.calls.some((c) => c.op === 'cancel' && c.args[2] === outcomeGid)).toBe(false);
    await runOutcomeBilling(pool, ws.workspaceId, billingDeps(), ist('2027-01-16T01:00:00'));
    expect(fake.calls.some((c) => c.op === 'cancel' && c.args[2] === outcomeGid)).toBe(true);
    expect((await q(`select shopify_status from outcome_enrolments where shopify_subscription_gid = $1`, [outcomeGid]))[0]).toEqual({ shopify_status: 'cancelled' });
  });

  it('ends the enrolment when the app is uninstalled', async () => {
    // Paying through Shopify again, then a new outcome approval that Shopify confirms.
    await pool.query(`update subscriptions set billing_channel = 'shopify', current_period_end = $2 where workspace_id = $1 and status = 'active'`, [ws.workspaceId, ist('2027-02-10T00:00:00')]);
    const now = ist('2027-01-20T10:00:00');
    const e = await startShopifyOutcome(pool, actor(), optIn, deps(), now);
    const gid = (await q<{ g: string }>(`select shopify_subscription_gid as g from outcome_enrolments where id = $1`, [e.enrolmentId]))[0]!.g;
    fake.set(gid, 'ACTIVE');
    expect(await confirmShopifyOutcome(pool, vault, ws.workspaceId, fake.api, { now })).toBe('active');
    await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) => endShopifyBillingOnUninstall(db, ws.workspaceId));
    expect((await q(`select status, shopify_status from outcome_enrolments where id = $1`, [e.enrolmentId]))[0]).toEqual({ status: 'ended', shopify_status: 'uninstalled' });
    expect((await q(`select billing_channel::text as ch, cancel_at_period_end from subscriptions where workspace_id = $1 and status = 'active'`, [ws.workspaceId]))[0]).toEqual({ ch: 'direct', cancel_at_period_end: true });
    const audit = await q<{ action: string }>(`select action from audit_logs where workspace_id = $1 and action like 'billing.outcome_%'`, [ws.workspaceId]);
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining([
      'billing.outcome_shopify_requested', 'billing.outcome_shopify_not_approved', 'billing.outcome_opt_in',
      'billing.outcome_shopify_charged', 'billing.outcome_shopify_cancelled', 'billing.outcome_shopify_ended',
    ]));
  });
});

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
  endShopifyOutcomeOnUninstall,
  issueAwaitingOutcomeInvoices,
  listOutcomeFallbacks,
  optOutOutcome,
  outcomeOverview,
  outcomeStatement,
  paySandboxPayment,
  payOutcomeStatement,
  runOutcomeBilling,
  saveBillingProfile,
  saveOutcomeTerms,
  startShopifyBilling,
  startShopifyOutcome,
  withWorkspace,
  type CheckoutDeps,
  type Membership,
  type ShopifyBillingApi,
  type ShopifyOutcomeApi,
  type Supplier,
} from './index';

// Migration 115: a Nudgely GST invoice when Shopify can no longer charge an outcome month, and
// credit for a fixed fee Shopify billed after switching back.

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

function fakeShopify() {
  let n = 80_000 + Math.floor(Math.random() * 10_000);
  const calls: Array<{ op: string; args: unknown[] }> = [];
  const subs = new Map<string, ShopifySubscriptionNode>();
  const state = { live: [] as ShopifyAppSubscription[] };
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
      return { id: `gid://shopify/AppUsageRecord/${++n}` };
    },
  };
  const set = (id: string, status: string) => {
    const s = subs.get(id);
    if (s) s.status = status;
  };
  return { api, calls, state, set };
}

describe.skipIf(!url)('outcome invoice fallback and overlap credit (115) against Postgres', () => {
  const pool = createPool(url ?? '');
  const vault = new CredentialVault(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const shop = `ofb-${run}.myshopify.com`;
  const owner = { id: randomUUID(), email: `ofb-owner-${run}@example.test` };
  const staff = { id: randomUUID(), email: `ofb-staff-${run}@example.test` };
  const fake = fakeShopify();
  let ws: Membership;
  let store = '';
  let contact = '';
  const actor = () => ({ workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' as const });
  const deps = () => ({
    api: fake.api,
    vault,
    test: true,
    mode: 'billing_api' as const,
    returnUrl: (id: string) => `https://app.example.test/w/x/settings/billing/outcome/shopify-return?enrolment=${id}`,
  });
  const billingDeps = () => ({ supplier, shopify: { api: fake.api, vault } });
  const sandbox: CheckoutDeps = {
    gateway: null,
    sandbox: true,
    supplier,
    returnUrl: (id) => `https://app.example.test/w/x/settings/billing/return?payment=${id}`,
  };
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

  /** Back on Shopify billing, then an outcome approval Shopify confirms at `now`. */
  async function enrolThroughShopify(now: Date): Promise<{ id: string; gid: string }> {
    await pool.query(`update subscriptions set billing_channel = 'shopify' where workspace_id = $1 and status = 'active'`, [ws.workspaceId]);
    const e = await startShopifyOutcome(pool, actor(), optIn, deps(), now);
    const gid = (await q<{ g: string }>(`select shopify_subscription_gid as g from outcome_enrolments where id = $1`, [e.enrolmentId]))[0]!.g;
    fake.set(gid, 'ACTIVE');
    expect(await confirmShopifyOutcome(pool, vault, ws.workspaceId, fake.api, { enrolmentId: e.enrolmentId, now })).toBe('active');
    return { id: e.enrolmentId, gid };
  }

  const stmt = async (month: string) =>
    (await q<{ id: string; status: string; charge_path: string | null; fallback_state: string | null; fallback_reason: string | null; invoice_id: string | null;
               credit_applied_minor: string; overlap_credit_minor: string; shopify_charged_minor: string | null; charge_note: string | null; due_at: Date | null }>(
      `select id, status, charge_path, fallback_state, fallback_reason, invoice_id, credit_applied_minor::text, overlap_credit_minor::text,
              shopify_charged_minor::text, charge_note, due_at
         from outcome_statements where workspace_id = $1 and month = $2::date`, [ws.workspaceId, month]))[0]!;

  beforeAll(async () => {
    for (const x of [owner, staff]) await pool.query('insert into users (id, email, email_verified) values ($1, $2, true)', [x.id, x.email]);
    await pool.query(`insert into admin_users (user_id, level) values ($1, 'owner')`, [staff.id]);
    ws = await createWorkspace(pool, owner.id, { name: `OFB ${run}`, slug: `ofb-${run}` });
    await connectShopifyStore(pool, vault, actor(), {
      shop, accessToken: `shpat_${run}`, scopes: ['read_orders'], externalShopId: `gid://shopify/Shop/f${run}`,
      name: 'OFB Co', currency: 'INR', timezone: 'Asia/Kolkata',
    });
    store = (await q<{ id: string }>(`select id from stores where workspace_id = $1`, [ws.workspaceId]))[0]!.id;
    contact = (await q<{ id: string }>(`insert into contacts (workspace_id, phone_e164, source) values ($1, $2, 'manual') returning id`, [ws.workspaceId, `+9196${String(Date.now()).slice(-8)}`]))[0]!.id;
    // Same Scale terms as outcome-shopify.test.ts: ₹2,999 fixed + 3 %, cap ₹50,000.
    await saveOutcomeTerms(pool, staff.id, 'scale', {
      enabled: true, fixedFeeMinor: 299_900, rateBp: 300, capMinor: 5_000_000, minimumMinor: 0,
      rules: { windowHours: 24, channels: ['whatsapp', 'email', 'sms'], revenueMeasure: 'subtotal' },
    }, 'test');
    const r = await startShopifyBilling(pool, vault, actor(), { plan: 'growth' }, { api: fake.api, test: true, returnUrl: (id) => `https://app.example.test/r?charge=${id}` });
    const flat = (await q<{ g: string }>(`select subscription_gid as g from shopify_billing_charges where id = $1`, [r.chargeId]))[0]!.g;
    fake.state.live = [{ id: flat, name: 'Nudgely Growth plan', status: 'ACTIVE', test: true, createdAt: null, currentPeriodEnd: '2026-10-25T00:00:00Z' }];
    expect(await confirmShopifyBilling(pool, vault, ws.workspaceId, fake.api, { chargeId: r.chargeId, now: ist('2026-09-25T10:00:00') })).toBe('active');
  });
  afterAll(() => pool.end());

  it('uninstalled before the month was charged: waits for billing details, then a GST invoice paid through the gateway', async () => {
    await enrolThroughShopify(ist('2026-10-01T13:00:00'));
    await order('a1', ist('2026-10-10T12:00:00'), 100_000);
    await order('a2', ist('2026-10-12T12:00:00'), 100_000);
    await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) => endShopifyOutcomeOnUninstall(db, ws.workspaceId, ist('2026-10-20T10:00:00')));

    const r = await runOutcomeBilling(pool, ws.workspaceId, billingDeps(), ist('2026-11-16T01:00:00'));
    expect(r).toMatchObject({ finalised: 1, fallbacks: 1, charged: 0 });
    expect(fake.calls.some((c) => c.op === 'usage')).toBe(false);
    const st = await stmt('2026-10-01');
    expect(st).toMatchObject({ status: 'final', charge_path: 'invoice_fallback', fallback_state: 'awaiting_billing_details', fallback_reason: 'uninstalled', invoice_id: null });
    // The owner is told to add billing details (bell + email notice).
    expect(r.notices).toEqual(expect.arrayContaining([
      { type: 'billing_outcome_fallback', payload: expect.objectContaining({ state: 'awaiting_billing_details', taxable_minor: 600_000 }) },
      { type: 'billing_outcome_statement', payload: expect.objectContaining({ shopify_ended: true }) },
    ]));
    expect(await q(`select 1 from notifications where workspace_id = $1 and type = 'billing_outcome_fallback'`, [ws.workspaceId])).toHaveLength(1);
    const view = (await outcomeStatement(pool, actor(), st.id, ist('2026-11-16T02:00:00')))!;
    expect(view).toMatchObject({ chargePath: 'invoice_fallback', fallback: { state: 'awaiting_billing_details', reason: 'uninstalled' } });
    await expect(payOutcomeStatement(pool, actor(), st.id, sandbox, ist('2026-11-16T02:00:00'))).rejects.toMatchObject({ code: 'conflict' });
    // Running again changes nothing and sends nothing new.
    expect((await runOutcomeBilling(pool, ws.workspaceId, billingDeps(), ist('2026-11-17T01:00:00'))).fallbacks).toBe(0);

    // Billing details in Maharashtra (supplier in Karnataka): IGST.
    await saveBillingProfile(pool, actor(), {
      legalName: 'OFB Retail Pvt Ltd', addressLine1: '5 Linking Road', city: 'Mumbai', stateCode: '27', pincode: '400050',
      emails: `accounts-${run}@example.test`,
    });
    const notices = await issueAwaitingOutcomeInvoices(pool, ws.workspaceId, supplier, ist('2026-11-18T10:00:00'));
    expect(notices).toEqual([{ type: 'billing_outcome_fallback', payload: expect.objectContaining({ state: 'invoiced', total_minor: 708_000 }) }]);
    const after = await stmt('2026-10-01');
    expect(after).toMatchObject({ status: 'final', fallback_state: 'invoiced' });
    const inv = (await q<Record<string, string>>(
      `select subtotal::text, igst::text, cgst::text, total::text, sac, purpose, invoice_type, place_of_supply, status from invoices where id = $1`, [after.invoice_id]))[0]!;
    expect(inv).toEqual({ subtotal: '6000.00', igst: '1080.00', cgst: '0.00', total: '7080.00', sac: '998314', purpose: 'outcome_fee', invoice_type: 'tax_invoice', place_of_supply: '27', status: 'open' });
    const lines = await q<{ description: string }>(`select description from invoice_lines where invoice_id = $1 order by line_no`, [after.invoice_id]);
    expect(lines[0]!.description).toMatch(/not charged through Shopify .*uninstalled.*fixed fee was billed by Shopify/);
    // Nothing more to issue.
    expect(await issueAwaitingOutcomeInvoices(pool, ws.workspaceId, supplier, ist('2026-11-18T11:00:00'))).toEqual([]);

    // Console lists it.
    const list = await listOutcomeFallbacks(pool, staff.id);
    expect(list.find((f) => f.statementId === st.id)).toMatchObject({ state: 'invoiced', reason: 'uninstalled', invoiceTotalMinor: 708_000, brand: { id: ws.workspaceId } });

    // Paid through the gateway path direct brands use (sandbox here).
    const pay = await payOutcomeStatement(pool, actor(), st.id, sandbox, ist('2026-11-19T10:00:00'));
    expect(pay.kind).toBe('redirect');
    expect(await paySandboxPayment(pool, actor(), pay.kind === 'redirect' ? pay.paymentId : '', supplier, ist('2026-11-19T10:00:00'))).toBe('paid');
    expect(await stmt('2026-10-01')).toMatchObject({ status: 'paid', charge_path: 'invoice_fallback' });
    expect((await q(`select status from invoices where id = $1`, [after.invoice_id]))[0]).toEqual({ status: 'paid' });
  });

  it('a fixed fee Shopify bills after switching back is taken off the final month’s usage charge', async () => {
    const e = await enrolThroughShopify(ist('2026-12-01T10:00:00'));
    await order('b1', ist('2026-12-03T12:00:00'), 100_000);
    await optOutOutcome(pool, actor(), ist('2026-12-20T10:00:00'));
    // Shopify renews the recurring line on 31 Dec (30 days after approval): one overlapping fixed fee.
    await runOutcomeBilling(pool, ws.workspaceId, billingDeps(), ist('2027-01-16T01:00:00'));
    const usage = fake.calls.filter((c) => c.op === 'usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]!.args[2]).toMatchObject({ amount: '1.00' }); // ₹3,000 usage − ₹2,999 overlapping fixed fee
    const st = await stmt('2026-12-01');
    expect(st).toMatchObject({ status: 'paid', charge_path: 'shopify_usage', overlap_credit_minor: '299900', shopify_charged_minor: '100' });
    expect(st.charge_note).toMatch(/after you switched back/);
    expect(fake.calls.some((c) => c.op === 'cancel' && c.args[2] === e.gid)).toBe(true);
    expect((await q<{ ended: Date | null }>(`select shopify_ended_at as ended from outcome_enrolments where id = $1`, [e.id]))[0]!.ended).not.toBeNull();
    const view = (await outcomeStatement(pool, actor(), st.id, ist('2027-01-16T02:00:00')))!;
    expect(view.overlapCreditMinor).toBe(299_900);
  });

  it('the merchant cancels the Shopify charge after switching back: invoice right away, with the overlapping fee credited', async () => {
    const e = await enrolThroughShopify(ist('2027-01-20T10:00:00'));
    await order('c1', ist('2027-01-22T12:00:00'), 200_000);
    await optOutOutcome(pool, actor(), ist('2027-01-25T10:00:00'));
    // Renewal on 19 Feb, then the merchant cancels on Shopify before the January charge.
    fake.set(e.gid, 'CANCELLED');
    const before = fake.calls.filter((c) => c.op === 'usage').length;
    const r = await runOutcomeBilling(pool, ws.workspaceId, billingDeps(), ist('2027-02-20T01:00:00'));
    expect(r).toMatchObject({ finalised: 1, fallbacks: 1 });
    expect(fake.calls.filter((c) => c.op === 'usage')).toHaveLength(before);
    expect((await q(`select shopify_status from outcome_enrolments where id = $1`, [e.id]))[0]).toEqual({ shopify_status: 'cancelled' });
    const st = await stmt('2027-01-01');
    expect(st).toMatchObject({ status: 'final', charge_path: 'invoice_fallback', fallback_state: 'invoiced', fallback_reason: 'cancelled', overlap_credit_minor: '299900' });
    expect(st.due_at).not.toBeNull();
    // ₹6,000 usage − ₹2,999 overlapping fixed fee = ₹3,001 + 18 % IGST.
    const inv = (await q<Record<string, string>>(`select subtotal::text, igst::text, total::text from invoices where id = $1`, [st.invoice_id]))[0]!;
    expect(inv).toEqual({ subtotal: '3001.00', igst: '540.18', total: '3541.18' });
    const lines = await q<{ description: string; taxable_minor: string }>(`select description, taxable_minor::text from invoice_lines where invoice_id = $1 order by line_no`, [st.invoice_id]);
    expect(lines.map((l) => l.taxable_minor)).toEqual(['600000', '-299900']);
    expect(lines[1]!.description).toMatch(/after you switched back/);
    const o = await outcomeOverview(pool, actor(), ist('2027-02-20T02:00:00'));
    expect(o.statements.find((s) => s.id === st.id)).toMatchObject({ chargePath: 'invoice_fallback', fallback: { state: 'invoiced', reason: 'cancelled' } });
    const audit = await q<{ action: string }>(`select action from audit_logs where workspace_id = $1 and action like 'billing.outcome_invoice_fallback%'`, [ws.workspaceId]);
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['billing.outcome_invoice_fallback', 'billing.outcome_invoice_fallback_issued']));
  });
});

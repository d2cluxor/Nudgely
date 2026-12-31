import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPool,
  createWorkspace,
  creditOutcomeDisputes,
  decideOutcomeDispute,
  getInvoice,
  listOutcomeDisputes,
  listOutcomeTerms,
  optInOutcome,
  optOutOutcome,
  outcomeOverview,
  outcomeRevenue,
  outcomeStatement,
  outcomeWorkspaces,
  paySandboxPayment,
  payOutcomeStatement,
  raiseOutcomeDispute,
  runOutcomeBilling,
  saveBillingProfile,
  saveOutcomeTerms,
  startCheckout,
  type CheckoutDeps,
  type Membership,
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

describe.skipIf(!url)('outcome pricing against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `op-owner-${run}@example.test` };
  const admin = { id: randomUUID(), email: `op-admin-${run}@example.test` };
  const staff = { id: randomUUID(), email: `op-staff-${run}@example.test` };
  let ws: Membership;
  let store = '';
  let contact = '';
  let growth = 0;
  const actor = () => ({ workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' as const });
  const asAdmin = () => ({ workspaceId: ws.workspaceId, userId: admin.id, role: 'admin' as const });
  const sandbox: CheckoutDeps = {
    gateway: null,
    sandbox: true,
    supplier,
    returnUrl: (id) => `https://app.example.test/w/x/settings/billing/return?payment=${id}`,
  };
  const orders: Record<string, string> = {};

  /** An order with a click (touch) `hoursBefore` and a last-click conversion. */
  async function order(key: string, o: { placed: Date; subtotal: number; total: number; channel?: string; hoursBefore?: number; cod?: boolean; financial?: string; refunded?: number; returned?: boolean }) {
    const r = await pool.query<{ id: string }>(
      `insert into orders (workspace_id, store_id, external_id, order_number, contact_id, subtotal, total, currency, payment_method, cod_status,
                           financial_status, refunded_total, returned_at, placed_at)
       values ($1, $2, $3, $4, $5, $6, $7, 'INR', $8::payment_method_kind, $9::cod_status, $10, $11, $12, $13) returning id`,
      [ws.workspaceId, store, `${run}-${key}`, `#${key}`, contact, o.subtotal, o.total, o.cod ? 'cod' : 'prepaid', o.cod ? 'confirmed' : 'not_applicable',
       o.financial ?? (o.cod ? 'pending' : 'paid'), o.refunded ?? 0, o.returned ? o.placed : null, o.placed],
    );
    const ch = o.channel ?? 'whatsapp';
    const t = await pool.query<{ id: string }>(
      `insert into attribution_touches (workspace_id, contact_id, channel, touch_type, occurred_at) values ($1, $2, $3::channel_type, 'click', $4) returning id`,
      [ws.workspaceId, contact, ch, new Date(o.placed.getTime() - (o.hoursBefore ?? 2) * HOUR)],
    );
    await pool.query(
      `insert into conversions (workspace_id, order_id, contact_id, model, window_hours, attributed_touch_id, channel, revenue, converted_at, match_method)
       values ($1, $2, $3, 'last_click', 168, $4, $5::channel_type, $6, $7, 'identity_window')`,
      [ws.workspaceId, r.rows[0]!.id, contact, t.rows[0]!.id, ch, o.subtotal, o.placed],
    );
    orders[key] = r.rows[0]!.id;
  }

  beforeAll(async () => {
    growth = Math.round(100 * Number((await pool.query(`select price_inr_monthly from plans where code = 'growth'`)).rows[0].price_inr_monthly));
    for (const x of [owner, admin, staff]) await pool.query('insert into users (id, email, email_verified) values ($1, $2, true)', [x.id, x.email]);
    // Another test file may have made the first owner already; this staff member is an owner too.
    await pool.query(`insert into admin_users (user_id, level) values ($1, 'owner')`, [staff.id]);
    ws = await createWorkspace(pool, owner.id, { name: `OP ${run}`, slug: `op-${run}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role, status) values ($1, $2, 'admin', 'active')`, [ws.workspaceId, admin.id]);
    await saveBillingProfile(pool, actor(), {
      legalName: 'Acme Retail Pvt Ltd',
      addressLine1: '12 MG Road',
      city: 'Bengaluru',
      stateCode: '29',
      pincode: '560001',
      emails: `accounts-${run}@example.test`,
    });
    store = (await pool.query<{ id: string }>(`insert into stores (workspace_id, platform, external_shop_id, shop_domain) values ($1, 'shopify', $2, $3) returning id`, [ws.workspaceId, `s-${run}`, `${run}.myshopify.com`])).rows[0]!.id;
    contact = (await pool.query<{ id: string }>(`insert into contacts (workspace_id, phone_e164, source) values ($1, $2, 'manual') returning id`, [ws.workspaceId, `+9198${String(Date.now()).slice(-8)}`])).rows[0]!.id;
  });
  afterAll(() => pool.end());

  it('applies the migration cleanly (tenant hygiene)', async () => {
    const r = await pool.query(`select * from app.tenant_hygiene_report() where table_name like 'outcome_%'`);
    expect(r.rows).toEqual([]);
  });

  it('is off until the owner turns it on for a plan', async () => {
    // The terms table is shared by the whole platform; start from "off" on every run.
    await pool.query(`update outcome_plan_terms set enabled = false where plan_id = (select id from plans where code = 'growth')`);
    const before = await outcomeOverview(pool, actor(), ist('2026-10-01T09:00:00'));
    expect(before.offers.find((o) => o.planCode === 'growth')).toBeUndefined();
    await expect(
      optInOutcome(pool, actor(), { planCode: 'growth', mode: 'attributed', liftFallbackAgreed: false, acceptRules: true }, { supplier }),
    ).rejects.toMatchObject({ code: 'not_offered' });
    await expect(
      saveOutcomeTerms(pool, staff.id, 'growth', { enabled: true, fixedFeeMinor: 199_900, rateBp: 300, capMinor: 100, minimumMinor: 299_900, rules: { windowHours: 24, channels: ['whatsapp'] } }, null),
    ).rejects.toMatchObject({ code: 'invalid' });
    const saved = await saveOutcomeTerms(
      pool,
      staff.id,
      'growth',
      { enabled: true, fixedFeeMinor: 199_900, rateBp: 300, capMinor: 2_500_000, minimumMinor: 299_900, liftModeAllowed: true, rules: { windowHours: 24, channels: ['whatsapp', 'email', 'sms'], revenueMeasure: 'subtotal' } },
      'Pilot',
    );
    expect(saved).toMatchObject({ planCode: 'growth', terms: { enabled: true, rateBp: 300 } });
    expect((await listOutcomeTerms(pool, staff.id)).map((p) => p.planCode)).toEqual(expect.arrayContaining(['starter', 'growth', 'scale']));
    const audit = await pool.query(`select count(*)::int as n from platform_audit_logs where action = 'billing.outcome_terms_saved' and target_id = 'growth'`);
    expect(audit.rows[0].n).toBeGreaterThan(0);
  });

  it('opts in mid-month with credit for unused prepaid days and refuses the flat checkout', async () => {
    // A flat Growth month paid on 1 Oct.
    const pay = await startCheckout(pool, actor(), { kind: 'plan', plan: 'growth', interval: 'month' }, sandbox, ist('2026-10-01T09:00:00'));
    expect(await paySandboxPayment(pool, actor(), pay.kind === 'redirect' ? pay.paymentId : '', supplier, ist('2026-10-01T09:00:00'))).toBe('paid');

    const now = ist('2026-10-16T10:00:00');
    await expect(
      optInOutcome(pool, asAdmin(), { planCode: 'growth', mode: 'attributed', liftFallbackAgreed: false, acceptRules: true }, { supplier }, now),
    ).rejects.toMatchObject({ name: 'ForbiddenError' });
    await expect(
      optInOutcome(pool, actor(), { planCode: 'growth', mode: 'attributed', liftFallbackAgreed: false, acceptRules: false }, { supplier }, now),
    ).rejects.toMatchObject({ code: 'invalid' });
    const e = await optInOutcome(pool, actor(), { planCode: 'growth', mode: 'attributed', liftFallbackAgreed: false, acceptRules: true }, { supplier }, now);
    expect(e).toMatchObject({ status: 'active', planCode: 'growth', mode: 'attributed', terms: { fixedFeeMinor: 199_900 } });
    expect(e.rules.join(' ')).toMatch(/24 hours/);

    const cn = await pool.query(`select subtotal::text, cgst::text, sgst::text, igst::text, invoice_type from invoices where workspace_id = $1 and purpose = 'outcome_switch_credit'`, [ws.workspaceId]);
    expect(cn.rows).toHaveLength(1);
    expect(cn.rows[0]).toMatchObject({ invoice_type: 'credit_note', igst: '0.00' });
    expect(Math.round(Number(cn.rows[0].subtotal) * 100)).toBe(Math.round((growth * 15) / 31));

    const sub = await pool.query(`select current_period_end from subscriptions where workspace_id = $1 and status = 'active'`, [ws.workspaceId]);
    expect(sub.rows[0].current_period_end).toEqual(ist('2026-12-01T00:00:00'));
    await expect(startCheckout(pool, actor(), { kind: 'plan', plan: 'growth', interval: 'month' }, sandbox, now)).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      optInOutcome(pool, actor(), { planCode: 'growth', mode: 'attributed', liftFallbackAgreed: false, acceptRules: true }, { supplier }, now),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(await outcomeWorkspaces(pool, 2000)).toContain(ws.workspaceId);
  });

  it('builds a draft statement that shows every attributed order and why', async () => {
    await order('before', { placed: ist('2026-10-10T12:00:00'), subtotal: 900, total: 1062 });
    await order('big', { placed: ist('2026-10-18T12:00:00'), subtotal: 100_000, total: 118_000 });
    await order('cod', { placed: ist('2026-10-20T12:00:00'), subtotal: 2_000, total: 2_360, cod: true });
    await order('partial', { placed: ist('2026-10-21T12:00:00'), subtotal: 5_000, total: 5_900, refunded: 2_950, financial: 'partially_refunded' });
    await order('rto', { placed: ist('2026-10-22T12:00:00'), subtotal: 3_000, total: 3_540, returned: true });
    await order('late', { placed: ist('2026-10-23T12:00:00'), subtotal: 4_000, total: 4_720, hoursBefore: 30 });
    await order('insta', { placed: ist('2026-10-24T12:00:00'), subtotal: 6_000, total: 7_080, channel: 'instagram' });

    const r = await runOutcomeBilling(pool, ws.workspaceId, { supplier }, ist('2026-10-25T09:00:00'));
    expect(r).toMatchObject({ finalised: 0 });
    const o = await outcomeOverview(pool, actor(), ist('2026-10-25T09:00:00'));
    const oct = o.statements.find((s) => s.month === '2026-10')!;
    expect(oct).toMatchObject({ status: 'draft', activeDays: 16, monthDays: 31, ordersCounted: 2, countedMinor: 10_250_000 });
    const st = (await outcomeStatement(pool, actor(), oct.id))!;
    const by = Object.fromEntries(st.lines.map((l) => [l.orderNumber, l]));
    expect(by['#before']).toBeUndefined();
    expect(by['#big']).toMatchObject({ status: 'counted', countedMinor: 10_000_000 });
    expect(by['#cod']).toMatchObject({ status: 'excluded_cod_pending', countedMinor: 0 });
    expect(by['#partial']).toMatchObject({ status: 'counted', countedMinor: 250_000, refundedMinor: 295_000 });
    expect(by['#rto']!.status).toBe('excluded_rto');
    expect(by['#late']!.status).toBe('excluded_window');
    expect(by['#insta']!.status).toBe('excluded_channel');
    // 16/31 of the fixed fee + 3 % of ₹1,02,500, inside the prorated cap and minimum.
    expect(st.fixedMinor).toBe(Math.round((199_900 * 16) / 31));
    expect(st.variableMinor).toBe(307_500);
    expect(st.feeMinor).toBe(st.fixedMinor + 307_500);
    expect(st.canDispute).toBe(false);
    await expect(raiseOutcomeDispute(pool, actor(), { lineId: by['#partial']!.id, reason: 'refunded' }, ist('2026-10-25T09:00:00'))).rejects.toMatchObject({ code: 'conflict' });
  });

  it('finalises 15 days after the month with a GST invoice, nets credit, and extends the plan', async () => {
    const now = ist('2026-11-16T01:00:00');
    const r = await runOutcomeBilling(pool, ws.workspaceId, { supplier }, now);
    expect(r.finalised).toBe(1);
    expect(r.notices[0]).toMatchObject({ type: 'billing_outcome_statement' });
    const o = await outcomeOverview(pool, actor(), now);
    const oct = o.statements.find((s) => s.month === '2026-10')!;
    expect(oct.status).toBe('final');
    expect(oct.invoiceId).toBeTruthy();
    const inv = (await getInvoice(pool, actor(), oct.invoiceId!))!;
    expect(inv.taxableMinor).toBe(oct.feeMinor);
    expect(inv.cgstMinor).toBe(Math.round((oct.feeMinor * 1800) / 2 / 10_000));
    expect(inv.igstMinor).toBe(0);
    expect(inv.sac).toBe('998314');
    expect(inv.lines.reduce((a, l) => a + l.taxableMinor, 0)).toBe(oct.feeMinor);
    expect(o.statements.find((s) => s.month === '2026-11')).toMatchObject({ status: 'draft' });
    const sub = await pool.query(`select current_period_end from subscriptions where workspace_id = $1 and status = 'active'`, [ws.workspaceId]);
    expect(sub.rows[0].current_period_end).toEqual(ist('2027-01-01T00:00:00'));
    // The unused-days credit note comes off the payment.
    expect(o.creditAvailableMinor).toBeGreaterThan(0);
  });

  it('lets the brand flag an order; staff accept it and a credit note follows', async () => {
    const now = ist('2026-11-17T10:00:00');
    const oct = (await outcomeOverview(pool, actor(), now)).statements.find((s) => s.month === '2026-10')!;
    const st = (await outcomeStatement(pool, actor(), oct.id, now))!;
    expect(st.canDispute).toBe(true);
    const partial = st.lines.find((l) => l.orderNumber === '#partial')!;
    const cod = st.lines.find((l) => l.orderNumber === '#cod')!;
    await expect(raiseOutcomeDispute(pool, actor(), { lineId: cod.id, reason: 'cod_not_paid' }, now)).rejects.toMatchObject({ code: 'invalid' });
    await expect(raiseOutcomeDispute(pool, actor(), { lineId: partial.id, reason: 'other' }, now)).rejects.toMatchObject({ code: 'invalid' });
    const d = await raiseOutcomeDispute(pool, asAdmin(), { lineId: partial.id, reason: 'not_from_messages', note: 'Walk-in customer' }, now);
    await expect(raiseOutcomeDispute(pool, actor(), { lineId: partial.id, reason: 'refunded' }, now)).rejects.toMatchObject({ code: 'conflict' });

    const queue = await listOutcomeDisputes(pool, staff.id, 'open');
    expect(queue.find((x) => x.id === d.id)).toMatchObject({ reason: 'not_from_messages', line: { orderNumber: '#partial', countedMinor: 250_000 } });
    await expect(decideOutcomeDispute(pool, staff.id, d.id, false, '')).rejects.toMatchObject({ code: 'invalid' });
    const decided = await decideOutcomeDispute(pool, staff.id, d.id, true, null);
    expect(decided.status).toBe('accepted');
    await expect(decideOutcomeDispute(pool, staff.id, d.id, true, null)).rejects.toMatchObject({ code: 'conflict' });
    const notices = await creditOutcomeDisputes(pool, ws.workspaceId, supplier, now);
    expect(notices).toEqual([{ type: 'billing_outcome_dispute', payload: expect.objectContaining({ credit_minor: 7_500 }) }]);
    const cn = await pool.query(`select subtotal::text, cgst::text, sgst::text from invoices where workspace_id = $1 and purpose = 'outcome_credit'`, [ws.workspaceId]);
    expect(cn.rows).toEqual([{ subtotal: '75.00', cgst: '6.75', sgst: '6.75' }]);
    const after = (await outcomeStatement(pool, actor(), oct.id, now))!;
    expect(after.lines.find((l) => l.id === partial.id)!.dispute).toMatchObject({ status: 'credited', creditMinor: 7_500 });
    expect((await outcomeRevenue(pool, staff.id)).months.find((m) => m.month === '2026-10')!.creditMinor).toBeGreaterThanOrEqual(7_500);
  });

  it('pays the statement through the gateway (sandbox), less available credit', async () => {
    const now = ist('2026-11-18T10:00:00');
    const before = await outcomeOverview(pool, actor(), now);
    const oct = before.statements.find((s) => s.month === '2026-10')!;
    const r = await payOutcomeStatement(pool, actor(), oct.id, sandbox, now);
    expect(r.kind).toBe('redirect');
    const pt = await pool.query(`select amount::text, purpose, intent from payment_transactions where id = $1`, [r.kind === 'redirect' ? r.paymentId : '']);
    expect(pt.rows[0].purpose).toBe('invoice');
    expect(Math.round(Number(pt.rows[0].amount) * 100)).toBe(oct.invoiceTotalMinor! - Math.min(oct.invoiceTotalMinor!, before.creditAvailableMinor));
    expect(await paySandboxPayment(pool, actor(), r.kind === 'redirect' ? r.paymentId : '', supplier, now)).toBe('paid');
    const after = await outcomeOverview(pool, actor(), now);
    expect(after.statements.find((s) => s.month === '2026-10')).toMatchObject({ status: 'paid' });
    expect((await pool.query(`select status from invoices where id = $1`, [oct.invoiceId])).rows[0].status).toBe('paid');
    // The wallet is never touched by an outcome payment.
    expect((await pool.query(`select count(*)::int as n from wallet_ledger where workspace_id = $1`, [ws.workspaceId])).rows[0].n).toBe(0);
    await expect(payOutcomeStatement(pool, actor(), oct.id, sandbox, now)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('counts COD late once delivered and takes off orders refunded after a final statement', async () => {
    await pool.query(
      `insert into fulfillments (workspace_id, order_id, external_id, status, shipment_status, delivered_at) values ($1, $2, $3, 'success', 'delivered', now())`,
      [ws.workspaceId, orders.cod, `${run}-f1`],
    );
    await pool.query(`update orders set refunded_total = total, financial_status = 'refunded' where id = $1`, [orders.big]);
    await runOutcomeBilling(pool, ws.workspaceId, { supplier }, ist('2026-11-20T09:00:00'));
    const nov = (await outcomeOverview(pool, actor(), ist('2026-11-20T09:00:00'))).statements.find((s) => s.month === '2026-11')!;
    const st = (await outcomeStatement(pool, actor(), nov.id))!;
    expect(st.lines.find((l) => l.orderNumber === '#cod')).toMatchObject({ status: 'counted_late', countedMinor: 200_000 });
    expect(st.lines.find((l) => l.orderNumber === '#big')).toMatchObject({ status: 'adjustment', countedMinor: -10_000_000 });
    expect(st.adjustmentsMinor).toBe(-10_000_000);
    // Net revenue cannot go below zero: only the fixed fee / minimum is due.
    expect(st.basisMinor).toBe(0);
    expect(st.feeMinor).toBe(299_900);
  });

  it('switching back mid-month prorates the last statement and re-opens the flat checkout', async () => {
    const now = ist('2026-11-20T15:00:00');
    expect(await optOutOutcome(pool, actor(), now)).toEqual({ planCode: 'growth' });
    await runOutcomeBilling(pool, ws.workspaceId, { supplier }, ist('2026-11-21T09:00:00'));
    const nov = (await outcomeOverview(pool, actor(), ist('2026-11-21T09:00:00'))).statements.find((s) => s.month === '2026-11')!;
    expect(nov).toMatchObject({ activeDays: 19, monthDays: 30 });
    expect(nov.feeMinor).toBe(Math.round((299_900 * 19) / 30));
    const r = await startCheckout(pool, actor(), { kind: 'plan', plan: 'growth', interval: 'month' }, sandbox, now);
    expect(r.kind).toBe('redirect');
    const audit = await pool.query(`select action from audit_logs where workspace_id = $1 and action like 'billing.outcome_%' order by occurred_at`, [ws.workspaceId]);
    expect(audit.rows.map((a) => a.action)).toEqual(expect.arrayContaining(['billing.outcome_opt_in', 'billing.outcome_dispute_raised', 'billing.outcome_opt_out']));
  });
});

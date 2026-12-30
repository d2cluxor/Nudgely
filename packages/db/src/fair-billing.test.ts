import { randomUUID } from 'node:crypto';
import { ProviderError, type GatewayLink, type PaymentGatewayProvider } from '@nudgely/core/ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  billingNoticeRecipients,
  billingOverview,
  cancelAtPeriodEnd,
  cancelWalletRefund,
  checkOpenPayments,
  createPool,
  createWorkspace,
  decideWalletRefund,
  keepCurrentPlan,
  listWalletRefunds,
  markRefundLinePaid,
  paySandboxPayment,
  processWalletRefunds,
  quotePlan,
  requestWalletRefund,
  runBillingLifecycle,
  saveBillingProfile,
  sendPriceNotice,
  setStaff,
  startCheckout,
  walletRefunds,
  workspacesNeedingPriceNotice,
  workspacesWithRefundWork,
  type CheckoutDeps,
  type Membership,
  type Supplier,
} from './index';

const url = process.env.DATABASE_URL_TEST;
const DAY = 86_400_000;

const supplier: Supplier = {
  legalName: 'Nudgely Test Pvt Ltd',
  address: '1 Test Road, Bengaluru 560001',
  gstin: '29ABCDE1234F1Z5',
  stateCode: '29',
  email: 'billing@example.test',
  sac: '998314',
  invoicePrefix: 'TST',
};

describe.skipIf(!url)('fair billing against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const people = ['owner', 'admin', 'marketer', 'sOwner', 'sDev', 'sSupport', 'sSales', 'trialOwner'] as const;
  const u = Object.fromEntries(people.map((k) => [k, { id: randomUUID(), email: `fb-${k.toLowerCase()}-${run}@example.test` }])) as Record<
    (typeof people)[number],
    { id: string; email: string }
  >;
  let ws: Membership;
  const actor = () => ({ workspaceId: ws.workspaceId, userId: u.owner.id, role: 'owner' as const });
  const sandbox: CheckoutDeps = {
    gateway: null,
    sandbox: true,
    supplier,
    returnUrl: (id) => `https://app.example.test/w/x/settings/billing/return?payment=${id}`,
  };
  const payPlan = async (plan: string, interval: 'month' | 'year', now: Date) => {
    const r = await startCheckout(pool, actor(), { kind: 'plan', plan, interval }, sandbox, now);
    expect(await paySandboxPayment(pool, actor(), r.kind === 'redirect' ? r.paymentId : '', supplier, now)).toBe('paid');
  };
  const balance = async () => (await billingOverview(pool, actor())).wallet.balanceMinor;
  const openRequest = async () => (await walletRefunds(pool, actor()))[0]!;
  let growth = 0; // Growth's monthly list price in paise (read from the plans table)

  beforeAll(async () => {
    growth = Math.round(100 * Number((await pool.query(`select price_inr_monthly from plans where code = 'growth'`)).rows[0].price_inr_monthly));
    for (const x of Object.values(u)) await pool.query('insert into users (id, email, email_verified) values ($1, $2, true)', [x.id, x.email]);
    await pool.query(`insert into admin_users (user_id, level) values ($1, 'owner')`, [u.sOwner.id]);
    await setStaff(pool, u.sOwner.id, u.sDev.email, 'developer');
    await setStaff(pool, u.sOwner.id, u.sSupport.email, 'support');
    await setStaff(pool, u.sOwner.id, u.sSales.email, 'sales');
    ws = await createWorkspace(pool, u.owner.id, { name: `FB ${run}`, slug: `fb-${run}` });
    for (const [k, role] of [['admin', 'admin'], ['marketer', 'marketer']] as const)
      await pool.query(`insert into workspace_members (workspace_id, user_id, role, status) values ($1, $2, $3, 'active')`, [ws.workspaceId, u[k].id, role]);
    await saveBillingProfile(pool, actor(), {
      legalName: 'Acme Retail Pvt Ltd',
      gstin: '29AAACA1234A1Z5',
      addressLine1: '12 MG Road',
      city: 'Bengaluru',
      stateCode: '29',
      pincode: '560001',
      emails: `accounts-${run}@example.test`,
    }).catch(async () =>
      saveBillingProfile(pool, actor(), { legalName: 'Acme Retail Pvt Ltd', addressLine1: '12 MG Road', city: 'Bengaluru', stateCode: '29', pincode: '560001', emails: `accounts-${run}@example.test` }),
    );
  });
  afterAll(() => pool.end());

  it('trial starts without any payment method and reminds 3 days and 1 day before it ends', async () => {
    const t = await createWorkspace(pool, u.trialOwner.id, { name: `FB trial ${run}`, slug: `fb-trial-${run}` });
    const pm = await pool.query(`select count(*)::int as n from payment_transactions where workspace_id = $1`, [t.workspaceId]);
    expect(pm.rows[0].n).toBe(0);
    const end = new Date(Date.now() + 10 * DAY);
    await pool.query(`update subscriptions set trial_ends_at = $2 where workspace_id = $1`, [t.workspaceId, end]);
    expect((await runBillingLifecycle(pool, t.workspaceId, new Date(end.getTime() - 5 * DAY))).reminded).toBe(false);
    const r3 = await runBillingLifecycle(pool, t.workspaceId, new Date(end.getTime() - 2.9 * DAY));
    expect(r3.notices).toEqual([{ type: 'billing_trial_ending', payload: expect.objectContaining({ stage: 3, days: 3 }) }]);
    expect((await runBillingLifecycle(pool, t.workspaceId, new Date(end.getTime() - 2 * DAY))).reminded).toBe(false);
    const r1 = await runBillingLifecycle(pool, t.workspaceId, new Date(end.getTime() - 0.5 * DAY));
    expect(r1.notices[0]).toMatchObject({ type: 'billing_trial_ending', payload: { stage: 1 } });
    // Trial over: marketing stops, once, with a notice to email.
    const over = await runBillingLifecycle(pool, t.workspaceId, new Date(end.getTime() + 60_000));
    expect(over).toMatchObject({ hold: 'marketing', notices: [{ type: 'billing_trial_hold' }] });
  });

  it('locks the price paid for 12 months; a higher price needs notice and waits for the lock', async () => {
    const now = new Date();
    await payPlan('growth', 'month', now);
    let o = await billingOverview(pool, actor());
    expect(o.priceLock).toMatchObject({ planCode: 'growth', interval: 'month', priceMinor: growth, pendingChange: null });
    expect(Math.abs(o.priceLock!.until.getTime() - now.getTime() - 365 * DAY)).toBeLessThan(2 * DAY);

    // The list price is now higher than what this brand locked (simulated by a lower lock, so the
    // shared plans table is not touched while other tests run).
    const locked = growth - 100_000;
    await pool.query(`update subscriptions set price_locked_minor = $2 where workspace_id = $1 and status = 'active'`, [ws.workspaceId, locked]);
    const renewal = await quotePlan(pool, actor(), 'growth', 'month', supplier, now);
    expect(renewal).toMatchObject({ kind: 'renewal', lines: [expect.objectContaining({ taxableMinor: locked })] });
    expect((await billingOverview(pool, actor())).plans.find((p) => p.code === 'growth')!.monthlyMinor).toBe(locked);

    expect(await workspacesNeedingPriceNotice(pool, 1000)).toContain(ws.workspaceId);
    const notice = await sendPriceNotice(pool, ws.workspaceId, now);
    expect(notice).toMatchObject({ type: 'billing_price_change', payload: { old_minor: locked, new_minor: growth, plan: 'Growth' } });
    // At least the lock's end, and at least 30 days from the notice.
    const applies = new Date(notice!.payload.applies_at as string);
    expect(applies.getTime()).toBeGreaterThanOrEqual(o.priceLock!.until.getTime());
    expect(applies.getTime()).toBeGreaterThanOrEqual(now.getTime() + 30 * DAY);
    expect(await sendPriceNotice(pool, ws.workspaceId, now)).toBeNull();
    expect(await workspacesNeedingPriceNotice(pool, 1000)).not.toContain(ws.workspaceId);
    const inApp = await pool.query(`select count(*)::int as n from notifications where workspace_id = $1 and type = 'billing_price_change'`, [ws.workspaceId]);
    expect(inApp.rows[0].n).toBe(2); // owner + admin
    o = await billingOverview(pool, actor());
    expect(o.priceLock!.pendingChange).toMatchObject({ newMinor: growth });
    expect((await quotePlan(pool, actor(), 'growth', 'month', supplier, now)).lines[0]!.taxableMinor).toBe(locked);

    // Once the lock and the notice period are over, the renewal is at the new price; paying it
    // starts a fresh 12-month lock at that price.
    await pool.query(
      `update subscriptions set price_locked_until = now() - interval '40 days', price_notice_at = now() - interval '31 days'
        where workspace_id = $1 and status = 'active'`,
      [ws.workspaceId],
    );
    expect((await quotePlan(pool, actor(), 'growth', 'month', supplier, now)).lines[0]!.taxableMinor).toBe(growth);
    await payPlan('growth', 'month', now);
    o = await billingOverview(pool, actor());
    expect(o.priceLock).toMatchObject({ priceMinor: growth, pendingChange: null });
    expect(o.priceLock!.until.getTime()).toBeGreaterThan(now.getTime() + 360 * DAY);
  });

  it('reminds 7 days and 1 day before a paid renewal, with the price; emails go to owners, admins and billing contacts', async () => {
    const end = (await billingOverview(pool, actor())).periodEnd!;
    const r7 = await runBillingLifecycle(pool, ws.workspaceId, new Date(end.getTime() - 6.5 * DAY));
    expect(r7.notices).toEqual([{ type: 'billing_renewal_due', payload: expect.objectContaining({ stage: 7, plan: 'Growth', price_minor: growth }) }]);
    expect((await runBillingLifecycle(pool, ws.workspaceId, new Date(end.getTime() - 3 * DAY))).reminded).toBe(false);
    expect((await runBillingLifecycle(pool, ws.workspaceId, new Date(end.getTime() - 0.5 * DAY))).notices[0]).toMatchObject({ payload: { stage: 1 } });
    const to = await billingNoticeRecipients(pool, ws.workspaceId);
    expect(to?.emails.sort()).toEqual([u.admin.email, u.owner.email, `accounts-${run}@example.test`].sort());
    expect(to?.emails).not.toContain(u.marketer.email);
  });

  it('Shopify plans renew by themselves: the reminder says so', async () => {
    const s = await createWorkspace(pool, u.owner.id, { name: `FB shop ${run}`, slug: `fb-shop-${run}` });
    const end = new Date(Date.now() + 0.5 * DAY);
    await pool.query(
      `update subscriptions set status = 'active', billing_channel = 'shopify', current_period_start = now() - interval '29 days',
              current_period_end = $2, plan_id = (select id from plans where code = 'starter') where workspace_id = $1`,
      [s.workspaceId, end],
    );
    const r = await runBillingLifecycle(pool, s.workspaceId);
    expect(r.notices).toEqual([{ type: 'billing_auto_renewal', payload: expect.objectContaining({ stage: 1 }) }]);
  });

  it('cancels at period end in one click, reason optional', async () => {
    await expect(cancelAtPeriodEnd(pool, { ...actor(), role: 'marketer' }, null)).rejects.toThrow();
    await cancelAtPeriodEnd(pool, actor(), '');
    let o = await billingOverview(pool, actor());
    expect(o).toMatchObject({ cancelAtPeriodEnd: true, cancelReason: null });
    await keepCurrentPlan(pool, actor());
    await cancelAtPeriodEnd(pool, actor(), 'Too expensive for now');
    o = await billingOverview(pool, actor());
    expect(o).toMatchObject({ cancelAtPeriodEnd: true, cancelReason: 'Too expensive for now' });
    await keepCurrentPlan(pool, actor());
  });

  it('refunds unused wallet balance: owner asks, owner-level staff approve, paid back by hand with a credit note', async () => {
    const r = await startCheckout(pool, actor(), { kind: 'topup', amountInr: 2000 }, sandbox);
    await paySandboxPayment(pool, actor(), r.kind === 'redirect' ? r.paymentId : '', supplier);
    expect(await balance()).toBe(200_000);

    await expect(requestWalletRefund(pool, { ...actor(), userId: u.marketer.id, role: 'marketer' }, {})).rejects.toMatchObject({ name: 'ForbiddenError' });
    await expect(requestWalletRefund(pool, actor(), { amountInr: 3000 })).rejects.toMatchObject({ code: 'invalid' });
    const req = await requestWalletRefund(pool, actor(), { reason: 'Moving to another tool' });
    expect(req).toMatchObject({ status: 'requested', amountMinor: 200_000 });
    await expect(requestWalletRefund(pool, actor(), {})).rejects.toMatchObject({ code: 'conflict' });
    // Nothing leaves the wallet until staff approve.
    expect(await balance()).toBe(200_000);

    // Support and developers can see the queue but not approve; sales and brand users see nothing.
    expect((await listWalletRefunds(pool, u.sSupport.id)).map((x) => x.id)).toContain(req.id);
    await expect(listWalletRefunds(pool, u.sSales.id)).rejects.toThrow(/access/);
    await expect(listWalletRefunds(pool, u.owner.id)).rejects.toThrow(/access/);
    await expect(decideWalletRefund(pool, u.sSupport.id, req.id, true, null)).rejects.toThrow(/access/);
    await expect(decideWalletRefund(pool, u.sDev.id, req.id, true, null)).rejects.toThrow(/access/);
    const approved = await decideWalletRefund(pool, u.sOwner.id, req.id, true, null);
    expect(approved).toMatchObject({ status: 'approved', balanceMinor: 200_000, brand: { id: ws.workspaceId } });
    await expect(decideWalletRefund(pool, u.sOwner.id, req.id, true, null)).rejects.toMatchObject({ code: 'conflict' });
    expect(await workspacesWithRefundWork(pool, 1000)).toContain(ws.workspaceId);

    // A test-page top-up has no gateway refund: one manual line, the balance is taken out once.
    let run1 = await processWalletRefunds(pool, ws.workspaceId, { gateway: null, supplier });
    expect(run1).toMatchObject({ processed: 0, notices: [] });
    expect(await balance()).toBe(0);
    let [c] = (await listWalletRefunds(pool, u.sOwner.id)).filter((x) => x.id === req.id);
    expect(c).toMatchObject({ status: 'refunding', grossMinor: 236_000, lines: [{ method: 'manual', status: 'pending', grossMinor: 236_000 }] });
    await processWalletRefunds(pool, ws.workspaceId, { gateway: null, supplier });
    expect(await balance()).toBe(0);

    await expect(markRefundLinePaid(pool, u.sSupport.id, c!.lines[0]!.id, 'UTR123')).rejects.toThrow(/access/);
    await markRefundLinePaid(pool, u.sOwner.id, c!.lines[0]!.id, 'UTR123');
    run1 = await processWalletRefunds(pool, ws.workspaceId, { gateway: null, supplier });
    expect(run1.notices).toEqual([{ type: 'billing_refund_update', payload: expect.objectContaining({ status: 'refunded', gross_minor: 236_000 }) }]);
    [c] = (await listWalletRefunds(pool, u.sOwner.id)).filter((x) => x.id === req.id);
    expect(c).toMatchObject({ status: 'refunded', lines: [{ status: 'processed', providerRefundId: 'UTR123' }] });
    const o = await billingOverview(pool, actor());
    expect(o.invoices[0]).toMatchObject({ purpose: 'wallet_refund', totalMinor: 236_000 });
    const cn = await pool.query(`select invoice_type, subtotal::text, cgst::text, sgst::text from invoices where workspace_id = $1 and purpose = 'wallet_refund'`, [ws.workspaceId]);
    expect(cn.rows).toEqual([{ invoice_type: 'credit_note', subtotal: '2000.00', cgst: '180.00', sgst: '180.00' }]);
    const log = await pool.query<{ action: string }>(
      `select action from platform_audit_logs where workspace_id = $1 and action like 'billing.refund%' order by occurred_at`,
      [ws.workspaceId],
    );
    expect(log.rows.map((x) => x.action)).toEqual(['billing.refund_approved', 'billing.refund_paid_manually']);
  });

  it('a rejection needs a note for the brand; a request not yet decided can be withdrawn', async () => {
    const r = await startCheckout(pool, actor(), { kind: 'topup', amountInr: 1000 }, sandbox);
    await paySandboxPayment(pool, actor(), r.kind === 'redirect' ? r.paymentId : '', supplier);
    const a = await requestWalletRefund(pool, actor(), { amountInr: 400 });
    expect(await cancelWalletRefund(pool, actor(), a.id)).toBe(true);
    const b = await requestWalletRefund(pool, actor(), { amountInr: 400 });
    await expect(decideWalletRefund(pool, u.sOwner.id, b.id, false, ' ')).rejects.toMatchObject({ code: 'invalid' });
    expect(await decideWalletRefund(pool, u.sOwner.id, b.id, false, 'Credits came from a promotion.')).toMatchObject({ status: 'rejected' });
    expect(await openRequest()).toMatchObject({ id: b.id, status: 'rejected', decisionNote: 'Credits came from a promotion.' });
    const n = await pool.query(`select payload from notifications where workspace_id = $1 and type = 'billing_refund_update' order by created_at desc limit 1`, [ws.workspaceId]);
    expect(n.rows[0].payload).toMatchObject({ status: 'rejected' });
    expect(await balance()).toBe(100_000);
  });

  it('refunds through the gateway that took the top-up, and puts the balance back if it refuses', async () => {
    let refundMode: 'ok' | 'refuse' = 'ok';
    let links = 0;
    const refunds: Array<{ amount: number; paymentRef: string; refundId: string }> = [];
    const provider = {
      provider: 'razorpay',
      verifyKeys: async () => undefined,
      createLink: async () => ({ id: `plink_F${++links}${run}`, url: 'https://rzp.io/i/f', status: 'created', amountPaid: 0 }),
      findByReference: async () => null,
      fetchLink: async (_k, id): Promise<GatewayLink> => ({ id, url: 'https://rzp.io/i/f', status: 'paid', amountPaid: 1180, paymentRef: `pay_${id}` }),
      createRefund: async (_k, input) => {
        if (refundMode === 'refuse') throw new ProviderError('bad_request', false, 'The refund amount exceeds the payment.');
        refunds.push({ amount: input.amount, paymentRef: input.paymentRef, refundId: input.refundId });
        return { id: `rfnd_${refunds.length}_${run}`, status: 'pending', amount: input.amount };
      },
      fetchRefund: async (_k, input) => ({ id: input.providerRefundId, status: 'processed', amount: 0, providerStatus: 'processed' }),
    } satisfies PaymentGatewayProvider;
    const gateway = { provider, keys: { keyId: 'rzp_test_abcdef', keySecret: 's' } };
    const deps: CheckoutDeps = { ...sandbox, gateway };
    const r = await startCheckout(pool, actor(), { kind: 'topup', amountInr: 1000 }, deps);
    expect(r.kind).toBe('redirect');
    expect(await checkOpenPayments(pool, ws.workspaceId, { gateway, supplier })).toMatchObject({ paid: 1 });
    expect(await balance()).toBe(200_000);

    const req = await requestWalletRefund(pool, actor(), { amountInr: 1000 });
    await decideWalletRefund(pool, u.sOwner.id, req.id, true, null);
    let out = await processWalletRefunds(pool, ws.workspaceId, { gateway, supplier });
    expect(out).toMatchObject({ pending: 1, processed: 0 });
    // Newest top-up first: the Razorpay one, with its GST.
    expect(refunds).toEqual([{ amount: 1180, paymentRef: `pay_plink_F1${run}`, refundId: expect.any(String) }]);
    out = await processWalletRefunds(pool, ws.workspaceId, { gateway, supplier });
    expect(out).toMatchObject({ processed: 1, notices: [{ payload: expect.objectContaining({ status: 'refunded', gross_minor: 118_000 }) }] });
    expect(refunds).toHaveLength(1); // never twice
    expect(await balance()).toBe(100_000);

    refundMode = 'refuse';
    const r2 = await startCheckout(pool, actor(), { kind: 'topup', amountInr: 1000 }, deps);
    expect(r2.kind).toBe('redirect');
    await checkOpenPayments(pool, ws.workspaceId, { gateway, supplier });
    const req2 = await requestWalletRefund(pool, actor(), { amountInr: 500 });
    await decideWalletRefund(pool, u.sOwner.id, req2.id, true, null);
    out = await processWalletRefunds(pool, ws.workspaceId, { gateway, supplier });
    expect(out).toMatchObject({ failed: 1, notices: [{ payload: expect.objectContaining({ status: 'failed' }) }] });
    expect(await balance()).toBe(200_000); // restored
    const [c] = (await listWalletRefunds(pool, u.sOwner.id)).filter((x) => x.id === req2.id);
    expect(c).toMatchObject({ status: 'failed', lines: [{ status: 'failed', lastError: 'The refund amount exceeds the payment.' }] });
  });
});

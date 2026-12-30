import { randomUUID } from 'node:crypto';
import type { GatewayLink, PaymentGatewayProvider } from '@nudgely/core/ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  billingOverview,
  cancelAtPeriodEnd,
  checkOpenPayments,
  createPool,
  createWorkspace,
  getInvoice,
  keepCurrentPlan,
  messageIsMarketing,
  paySandboxPayment,
  quotePlan,
  runBillingLifecycle,
  saveBillingProfile,
  settlePayment,
  startCheckout,
  workspaceSendStanding,
  workspacesForBilling,
  workspacesWithOpenPayments,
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

describe.skipIf(!url)('billing against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `bill-${run}@example.test` };
  const admin = { id: randomUUID(), email: `bill-admin-${run}@example.test` };
  let ws: Membership;
  const actor = () => ({ workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' as const });
  const sandbox: CheckoutDeps = {
    gateway: null,
    sandbox: true,
    supplier,
    returnUrl: (id) => `https://app.example.test/w/x/settings/billing/return?payment=${id}`,
  };

  beforeAll(async () => {
    for (const u of [owner, admin]) await pool.query('insert into users (id, email, email_verified) values ($1, $2, true)', [u.id, u.email]);
    ws = await createWorkspace(pool, owner.id, { name: `Bill ${run}`, slug: `bill-${run}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role, status) values ($1, $2, 'admin', 'active')`, [ws.workspaceId, admin.id]);
  });
  afterAll(() => pool.end());

  it('starts on the trial with trial limits; paying needs billing details, and only the owner pays', async () => {
    const o = await billingOverview(pool, actor());
    expect(o).toMatchObject({ status: 'trialing', plan: { code: 'trial' }, hold: 'none', limits: { mmh: 2000, contacts: 2000, seats: 3 } });
    expect(o.plans.map((p) => [p.code, p.monthlyMinor, p.annualMinor])).toEqual([
      ['starter', 249_900, 2_499_000],
      ['growth', 599_900, 5_999_000],
      ['scale', 1_499_900, 14_999_000],
    ]);
    await expect(startCheckout(pool, actor(), { kind: 'plan', plan: 'starter', interval: 'month' }, sandbox)).rejects.toMatchObject({ code: 'profile_required' });
    await expect(startCheckout(pool, actor(), { kind: 'plan', plan: 'starter', interval: 'month' }, { ...sandbox, sandbox: false })).rejects.toMatchObject({ code: 'not_configured' });
    const adminActor = { workspaceId: ws.workspaceId, userId: admin.id, role: 'admin' as const };
    await expect(startCheckout(pool, adminActor, { kind: 'plan', plan: 'starter', interval: 'month' }, sandbox)).rejects.toMatchObject({ name: 'ForbiddenError' });

    await expect(saveBillingProfile(pool, actor(), { legalName: 'Chai Co', gstin: '27AAPFU0939F1ZX', addressLine1: '12 MG Road', city: 'Pune', stateCode: '27', pincode: '411001' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(saveBillingProfile(pool, actor(), { legalName: 'Chai Co', addressLine1: '12 MG Road', city: 'Pune', stateCode: '27', pincode: '41100' })).rejects.toMatchObject({ code: 'invalid' });
    // The GSTIN decides the state (Maharashtra), whatever was picked.
    const p = await saveBillingProfile(pool, actor(), { legalName: 'Chai Co Pvt Ltd', gstin: '27aapfu0939f1zv', addressLine1: '12 MG Road', city: 'Pune', stateCode: '29', pincode: '411001', emails: 'accounts@chai.example, owner@chai.example' });
    expect(p).toMatchObject({ gstin: '27AAPFU0939F1ZV', stateCode: '27', emails: ['accounts@chai.example', 'owner@chai.example'] });
  });

  it('buys a plan: test payment, active subscription, GST invoice (IGST across states)', async () => {
    const now = new Date();
    const q = await quotePlan(pool, actor(), 'starter', 'month', supplier, now);
    expect(q).toMatchObject({ kind: 'new', tax: { taxableMinor: 249_900, igstMinor: 44_982, cgstMinor: 0, totalMinor: 294_882 } });
    const r = await startCheckout(pool, actor(), { kind: 'plan', plan: 'starter', interval: 'month' }, sandbox, now);
    expect(r).toMatchObject({ kind: 'redirect', url: expect.stringMatching(/\/settings\/billing\/pay\/[0-9a-f-]{36}$/) });
    const paymentId = r.kind === 'redirect' ? r.paymentId : '';
    expect((await billingOverview(pool, actor())).openPayment).toMatchObject({ id: paymentId, totalMinor: 294_882 });

    expect(await paySandboxPayment(pool, actor(), paymentId, supplier, now)).toBe('paid');
    expect(await paySandboxPayment(pool, actor(), paymentId, supplier, now)).toBe('already_paid');
    const o = await billingOverview(pool, actor());
    expect(o).toMatchObject({ status: 'active', workspaceStatus: 'active', plan: { code: 'starter' }, interval: 'month', limits: { mmh: 15000 }, openPayment: null });
    expect(o.periodEnd!.getTime() - now.getTime()).toBeGreaterThan(27 * DAY);
    expect(o.invoices).toHaveLength(1);
    const inv = await getInvoice(pool, actor(), o.invoices[0]!.id);
    expect(inv).toMatchObject({
      number: expect.stringMatching(/^TST\/\d{4}\/\d{6}$/),
      placeOfSupply: '27', sac: '998314', taxableMinor: 249_900, igstMinor: 44_982, cgstMinor: 0, totalMinor: 294_882,
      buyer: { legalName: 'Chai Co Pvt Ltd', gstin: '27AAPFU0939F1ZV' }, supplier: { gstin: supplier.gstin },
    });
    expect(inv!.lines[0]!.description).toMatch(/^Nudgely Starter plan \(monthly\)/);
    const n = await pool.query(`select type from notifications where workspace_id = $1 and type = 'billing_paid'`, [ws.workspaceId]);
    expect(n.rowCount).toBe(2); // owner and admin
  });

  it('upgrades mid-period with proration, schedules a downgrade, and can undo it', async () => {
    const o = await billingOverview(pool, actor());
    const tenDaysIn = new Date(o.periodStart!.getTime() + 10 * DAY);
    const q = await quotePlan(pool, actor(), 'growth', 'month', supplier, tenDaysIn);
    expect(q.kind).toBe('upgrade');
    expect(q.tax.taxableMinor).toBeGreaterThan(200_000);
    expect(q.tax.taxableMinor).toBeLessThan(260_000);
    const r = await startCheckout(pool, actor(), { kind: 'plan', plan: 'growth', interval: 'month' }, sandbox, tenDaysIn);
    expect(await paySandboxPayment(pool, actor(), r.kind === 'redirect' ? r.paymentId : '', supplier, tenDaysIn)).toBe('paid');
    const after = await billingOverview(pool, actor());
    expect(after).toMatchObject({ plan: { code: 'growth' }, limits: { mmh: 75000 } });
    expect(after.periodEnd!.getTime()).toBe(o.periodEnd!.getTime());

    const down = await startCheckout(pool, actor(), { kind: 'plan', plan: 'starter', interval: 'month' }, sandbox, tenDaysIn);
    expect(down).toMatchObject({ kind: 'scheduled', note: expect.stringContaining('next renewal') });
    expect((await billingOverview(pool, actor())).scheduled).toMatchObject({ code: 'starter', interval: 'month' });
    await keepCurrentPlan(pool, actor());
    expect((await billingOverview(pool, actor())).scheduled).toBeNull();
    // Monthly to yearly on the same plan is not a downgrade: a new yearly period starts, with credit.
    const yearly = await quotePlan(pool, actor(), 'growth', 'year', supplier, tenDaysIn);
    expect(yearly.kind).toBe('upgrade');
    expect(yearly.lines).toHaveLength(2);
    expect(yearly.lines[1]!.taxableMinor).toBeLessThan(0);
  });

  it('collects through Razorpay: pending until the API says paid, then a wallet top-up lands once', async () => {
    let status: GatewayLink['status'] = 'created';
    const created: string[] = [];
    const provider = {
      provider: 'razorpay',
      verifyKeys: async () => undefined,
      createLink: async (_k, input) => {
        created.push(input.referenceId);
        expect(input.callbackUrl).toContain(`payment=${input.referenceId}`);
        return { id: `plink_T${run}`, url: 'https://rzp.io/i/test', status: 'created', amountPaid: 0 };
      },
      findByReference: async () => null,
      fetchLink: async () => ({ id: `plink_T${run}`, url: 'https://rzp.io/i/test', status, amountPaid: 0 }),
    } satisfies PaymentGatewayProvider;
    const deps: CheckoutDeps = { ...sandbox, gateway: { provider, keys: { keyId: 'rzp_test_abcdef', keySecret: 's' } } };
    await expect(startCheckout(pool, actor(), { kind: 'topup', amountInr: 500 }, deps)).rejects.toMatchObject({ code: 'invalid' });
    const r = await startCheckout(pool, actor(), { kind: 'topup', amountInr: 2000 }, deps);
    expect(r).toMatchObject({ kind: 'redirect', url: 'https://rzp.io/i/test' });
    const id = r.kind === 'redirect' ? r.paymentId : '';
    expect(created).toEqual([id]);
    expect(await settlePayment(pool, ws.workspaceId, id, deps)).toBe('pending');
    // The worker's sweeps find this brand (they run as the definer role, not inside the workspace).
    expect(await workspacesWithOpenPayments(pool)).toContain(ws.workspaceId);
    await expect(workspacesForBilling(pool, 1000)).resolves.toBeInstanceOf(Array);
    // A test payment cannot settle a Razorpay payment.
    expect(await paySandboxPayment(pool, actor(), id, supplier)).toBe('failed');
    status = 'paid';
    expect(await checkOpenPayments(pool, ws.workspaceId, deps)).toEqual({ paid: 1, failed: 0 });
    expect(await settlePayment(pool, ws.workspaceId, id, deps)).toBe('already_paid');
    const o = await billingOverview(pool, actor());
    expect(o.wallet.balanceMinor).toBe(200_000);
    expect(o.wallet.entries[0]).toMatchObject({ type: 'topup', amountMinor: 200_000 });
    expect(o.invoices[0]).toMatchObject({ purpose: 'wallet_topup', totalMinor: 236_000 });
    // Invoice numbers run in sequence (one platform-wide series: other tests running at the same
    // time take numbers too, so this brand's are unique and rising, not necessarily next to each other).
    const nums = o.invoices.map((i) => Number(i.number.split('/')[2]));
    expect(new Set(nums).size).toBe(nums.length);
    expect([...nums].sort((a, b) => b - a)).toEqual(nums);
  });

  it('pauses marketing, then everything, when a period runs out unpaid; reminders before', async () => {
    const o = await billingOverview(pool, actor());
    const end = o.periodEnd!;
    const r7 = await runBillingLifecycle(pool, ws.workspaceId, new Date(end.getTime() - 6.5 * DAY));
    expect(r7).toMatchObject({ hold: 'none', reminded: true });
    expect((await runBillingLifecycle(pool, ws.workspaceId, new Date(end.getTime() - 6 * DAY))).reminded).toBe(false);
    expect((await runBillingLifecycle(pool, ws.workspaceId, new Date(end.getTime() - 0.5 * DAY))).reminded).toBe(true);

    expect(await runBillingLifecycle(pool, ws.workspaceId, new Date(end.getTime() + DAY))).toMatchObject({ hold: 'none', status: 'past_due' });
    expect((await billingOverview(pool, actor())).workspaceStatus).toBe('past_due');
    expect(await workspaceSendStanding(pool, ws.workspaceId)).toBe('ok');
    expect(await runBillingLifecycle(pool, ws.workspaceId, new Date(end.getTime() + 7.1 * DAY))).toMatchObject({ hold: 'marketing', changed: true });
    expect(await workspaceSendStanding(pool, ws.workspaceId)).toBe('marketing_paused');
    expect(await runBillingLifecycle(pool, ws.workspaceId, new Date(end.getTime() + 14.1 * DAY))).toMatchObject({ hold: 'all' });
    expect(await workspaceSendStanding(pool, ws.workspaceId)).toBe('paused');
    const holds = await pool.query(`select type from notifications where workspace_id = $1 and type = 'billing_hold'`, [ws.workspaceId]);
    expect(holds.rowCount).toBe(4); // two steps x (owner, admin)

    // Paying again lifts the hold at once.
    const late = new Date(end.getTime() + 15 * DAY);
    const q = await quotePlan(pool, actor(), 'growth', 'month', supplier, late);
    expect(q.kind).toBe('new');
    const r = await startCheckout(pool, actor(), { kind: 'plan', plan: 'growth', interval: 'month' }, sandbox, late);
    await paySandboxPayment(pool, actor(), r.kind === 'redirect' ? r.paymentId : '', supplier, late);
    expect(await workspaceSendStanding(pool, ws.workspaceId)).toBe('ok');
    expect(await billingOverview(pool, actor())).toMatchObject({ status: 'active', workspaceStatus: 'active', hold: 'none' });
  });

  it('a cancelled plan stops at the period end; a trial that ends pauses marketing only', async () => {
    await cancelAtPeriodEnd(pool, actor(), 'Trying another tool');
    const end = (await billingOverview(pool, actor())).periodEnd!;
    expect((await runBillingLifecycle(pool, ws.workspaceId, new Date(end.getTime() - 3 * DAY))).reminded).toBe(false);
    expect(await runBillingLifecycle(pool, ws.workspaceId, new Date(end.getTime() + 60_000))).toMatchObject({ hold: 'all', status: 'paused' });

    const t = await createWorkspace(pool, owner.id, { name: `Trial ${run}`, slug: `trial-${run}` });
    await pool.query(`update subscriptions set trial_ends_at = now() - interval '1 hour' where workspace_id = $1`, [t.workspaceId]);
    expect(await runBillingLifecycle(pool, t.workspaceId)).toMatchObject({ hold: 'marketing', status: 'trialing' });
    expect(await workspaceSendStanding(pool, t.workspaceId)).toBe('marketing_paused');
    // F4: order updates keep going and nothing is deleted, however long it takes to pick a plan.
    expect(await runBillingLifecycle(pool, t.workspaceId, new Date(Date.now() + 30 * DAY))).toMatchObject({ hold: 'marketing' });
    expect(await workspaceSendStanding(pool, t.workspaceId)).toBe('marketing_paused');
    expect(await messageIsMarketing(pool, t.workspaceId, randomUUID())).toBe(false);
  });
});

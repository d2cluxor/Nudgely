import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import {
  ProviderError,
  type CreatePaymentLinkInput,
  type CreateRefundInput,
  type GatewayLink,
  type GatewayRefund,
  type PaymentGatewayProvider,
} from '@nudgely/core/ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  checkOpenPayments,
  connectPaymentGateway,
  createPool,
  createWorkspace,
  getPaymentGateway,
  recentPaymentLinks,
  requestRefund,
  runPaymentLinkWork,
  saveBillingProfile,
  settlePayment,
  startCheckout,
  workspacesWithOpenPayments,
  workspacesWithPaymentWork,
  type CheckoutDeps,
  type Membership,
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

/** A stand-in gateway that records calls; each test steers it through `state`. */
function fakeGateway(name: 'cashfree' | 'payu') {
  const state = {
    linkStatus: 'created' as GatewayLink['status'],
    paymentRef: null as string | null,
    refundStatus: 'pending' as GatewayRefund['status'],
    refundError: null as ProviderError | null,
    links: [] as CreatePaymentLinkInput[],
    refunds: [] as CreateRefundInput[],
    keys: [] as unknown[],
  };
  const gw: PaymentGatewayProvider = {
    provider: name,
    verifyKeys: async (k) => {
      state.keys.push(k);
      if (k.keySecret !== 'goodsecret1') throw new ProviderError('auth_expired', false, `${name}_401`);
    },
    createLink: async (_k, input) => {
      state.links.push(input);
      return { id: input.referenceId, url: 'https://payments.example/l/1', status: 'created', amountPaid: 0 };
    },
    findByReference: async () => null,
    fetchLink: async (_k, id) => ({
      id,
      url: 'https://payments.example/l/1',
      status: state.linkStatus,
      amountPaid: state.linkStatus === 'paid' ? 1500 : 0,
      paymentRef: state.linkStatus === 'paid' ? state.paymentRef : null,
    }),
    createRefund: async (_k, input) => {
      state.refunds.push(input);
      if (state.refundError) throw state.refundError;
      return { id: `rf_${state.refunds.length}`, status: 'pending', amount: input.amount };
    },
    fetchRefund: async (_k, input) => ({ id: input.providerRefundId, status: state.refundStatus, amount: 0, providerStatus: state.refundStatus.toUpperCase() }),
  };
  return { gw, state };
}

describe.skipIf(!url)('Cashfree and PayU gateways, refunds, and Cashfree plan payments', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `gw-${run}@example.test` };
  let ws: Membership;
  let storeId = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const vault = new CredentialVault(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const opts = { linkBase: 'https://go.example' };

  beforeAll(async () => {
    await pool.query('insert into users (id, email, email_verified) values ($1, $2, true)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: `Gateway ${run}`, slug: `gw-${run}` });
    storeId = (
      await pool.query<{ id: string }>(
        `insert into stores (workspace_id, platform, external_shop_id, shop_domain) values ($1, 'shopify', $2, $3) returning id`,
        [ws.workspaceId, `gw-${run}`, `gw-${run}.myshopify.com`],
      )
    ).rows[0]!.id;
  });
  afterAll(() => pool.end());

  /** A COD order and a gateway link for it, as the journey runner writes them. */
  async function newLink(gatewayId: string, provider: string, amount = 1500) {
    const order = (
      await pool.query<{ id: string }>(
        `insert into orders (workspace_id, store_id, external_id, order_number, total, currency, payment_method, placed_at)
         values ($1, $2, $3, $4, $5, 'INR', 'cod', now()) returning id`,
        [ws.workspaceId, storeId, randomUUID(), `#${Math.floor(Math.random() * 1e6)}`, amount],
      )
    ).rows[0]!.id;
    const token = randomBytes(18).toString('base64').replace(/[^A-Za-z0-9]/g, '').padEnd(24, 'x').slice(0, 24);
    return (
      await pool.query<{ id: string; provider_link_id: string }>(
        `insert into payment_links (workspace_id, order_id, provider, provider_link_id, url, amount, expires_at, gateway_id, test_mode)
         values ($1, $2, $3::payment_link_provider, $4, $5, $6, now() + interval '1 day', $7, true) returning id, provider_link_id`,
        [ws.workspaceId, order, provider, token, `https://go.example/pay/${token}`, amount, gatewayId],
      )
    ).rows[0]!;
  }

  it('connects PayU (test or live chosen by the brand) and Cashfree (TEST app ids are sandbox), one at a time', async () => {
    const payu = fakeGateway('payu');
    await expect(connectPaymentGateway(pool, vault, payu.gw, as(), { provider: 'payu', keyId: 'gtKFFx', keySecret: 'goodsecret1' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(connectPaymentGateway(pool, vault, payu.gw, as(), { provider: 'payu', keyId: 'bad key!', keySecret: 'goodsecret1', mode: 'test' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(connectPaymentGateway(pool, vault, payu.gw, as(), { provider: 'payu', keyId: 'gtKFFx', keySecret: 'wrongsalt', mode: 'test' })).rejects.toMatchObject({ code: 'rejected' });
    const p = await connectPaymentGateway(pool, vault, payu.gw, as(), { provider: 'payu', keyId: 'gtKFFx', keySecret: 'goodsecret1', mode: 'test' });
    expect(p).toMatchObject({ provider: 'payu', mode: 'test', keyId: 'gtKFFx' });
    expect(payu.state.keys.at(-1)).toEqual({ keyId: 'gtKFFx', keySecret: 'goodsecret1', mode: 'test' });

    const cf = fakeGateway('cashfree');
    await expect(connectPaymentGateway(pool, vault, cf.gw, as('marketer'), { provider: 'cashfree', keyId: 'TEST1234567890ab', keySecret: 'goodsecret1' })).rejects.toThrow();
    await expect(connectPaymentGateway(pool, vault, cf.gw, as(), { provider: 'cashfree', keyId: 'x', keySecret: 'goodsecret1' })).rejects.toMatchObject({ code: 'invalid' });
    const g = await connectPaymentGateway(pool, vault, cf.gw, as(), { provider: 'cashfree', keyId: 'TEST1234567890ab', keySecret: 'goodsecret1' });
    expect(g).toMatchObject({ provider: 'cashfree', mode: 'test', status: 'active' });
    // Connecting Cashfree replaced PayU.
    expect(await getPaymentGateway(pool, as('analyst'))).toMatchObject({ id: g.id, provider: 'cashfree' });
    const live = await pool.query(`select provider from payment_gateways where workspace_id = $1 and status <> 'disconnected'`, [ws.workspaceId]);
    expect(live.rows).toEqual([{ provider: 'cashfree' }]);
  });

  it('creates and confirms Cashfree links, then refunds them in part through the gateway', async () => {
    const cf = fakeGateway('cashfree');
    const g = (await getPaymentGateway(pool, as()))!;
    const link = await newLink(g.id, 'cashfree');
    const providers = { cashfree: cf.gw };

    expect(await runPaymentLinkWork(pool, vault, providers, ws.workspaceId, opts)).toMatchObject({ created: 1 });
    expect(cf.state.links[0]).toMatchObject({ referenceId: link.id, amount: 1500, callbackUrl: `https://go.example/pay/${link.provider_link_id}` });
    // A test link cannot be refunded before it is paid.
    await expect(requestRefund(pool, vault, providers, as(), { linkId: link.id, amountPaise: 10_000 })).rejects.toMatchObject({ code: 'invalid' });

    cf.state.linkStatus = 'paid';
    cf.state.paymentRef = 'order_cf_1';
    await pool.query(`update payment_links set check_requested_at = now() where id = $1`, [link.id]);
    expect(await runPaymentLinkWork(pool, vault, providers, ws.workspaceId, opts)).toMatchObject({ paid: 1 });
    const [paid] = (await pool.query(`select status, provider_payment_ref from payment_links where id = $1`, [link.id])).rows;
    expect(paid).toEqual({ status: 'paid', provider_payment_ref: 'order_cf_1' });
    const [ev] = (await pool.query(`select payload from domain_events where workspace_id = $1 and event_type = 'payment_link.paid' order by occurred_at desc limit 1`, [ws.workspaceId])).rows;
    expect(ev.payload).toMatchObject({ payment_link_id: link.id, provider: 'cashfree' });

    // Only owners and admins; never more than was paid; whole paise.
    await expect(requestRefund(pool, vault, providers, as('marketer'), { linkId: link.id, amountPaise: 10_000 })).rejects.toThrow();
    await expect(requestRefund(pool, vault, providers, as('admin'), { linkId: link.id, amountPaise: 150_001 })).rejects.toMatchObject({ code: 'invalid' });
    await expect(requestRefund(pool, vault, providers, as(), { linkId: link.id, amountPaise: 12.5 })).rejects.toMatchObject({ code: 'invalid' });

    const r1 = await requestRefund(pool, vault, providers, as('admin'), { linkId: link.id, amountPaise: 50_000, reason: 'One item out of stock' });
    expect(r1).toMatchObject({ amountPaise: 50_000, status: 'pending', reason: 'One item out of stock' });
    // Our refund id is the gateway's reference, so a retry never refunds twice.
    expect(cf.state.refunds[0]).toEqual({ paymentRef: 'order_cf_1', refundId: r1.id, amount: 500, note: 'One item out of stock' });
    const [row] = (await pool.query(`select provider_refund_id, attempts, provider from payment_refunds where id = $1`, [r1.id])).rows;
    expect(row).toEqual({ provider_refund_id: 'rf_1', attempts: 1, provider: 'cashfree' });
    const [audit] = (await pool.query(`select action, after from audit_logs where workspace_id = $1 and target_type = 'payment_refunds' and target_id = $2`, [ws.workspaceId, r1.id])).rows;
    expect(audit).toMatchObject({ action: 'payment.refund_requested', after: { amount_paise: 50_000, provider: 'cashfree' } });

    let view = (await recentPaymentLinks(pool, as())).find((l) => l.id === link.id)!;
    expect(view).toMatchObject({ refundedPaise: 50_000, refundablePaise: 100_000 });
    await expect(requestRefund(pool, vault, providers, as(), { linkId: link.id, amountPaise: 100_100 })).rejects.toMatchObject({ code: 'invalid' });

    // The worker polls the refund until the gateway says it is done.
    expect(await workspacesWithPaymentWork(pool, 1000)).not.toContain(ws.workspaceId);
    await pool.query(`update payment_refunds set check_after = now() - interval '1 minute' where id = $1`, [r1.id]);
    expect(await workspacesWithPaymentWork(pool, 1000)).toContain(ws.workspaceId);
    cf.state.refundStatus = 'processed';
    expect(await runPaymentLinkWork(pool, vault, providers, ws.workspaceId, opts)).toMatchObject({ refundsDone: 1 });
    view = (await recentPaymentLinks(pool, as())).find((l) => l.id === link.id)!;
    expect(view.refunds[0]).toMatchObject({ id: r1.id, status: 'processed', processedAt: expect.any(Date) });

    // A refund the gateway refuses is failed and does not count against the payment.
    cf.state.refundError = new ProviderError('bad_request', false, 'Refund amount exceeds');
    const r2 = await requestRefund(pool, vault, providers, as(), { linkId: link.id, amountPaise: 100_000 });
    expect(r2).toMatchObject({ status: 'failed', lastError: 'Refund amount exceeds' });

    // An outage leaves the refund pending; the worker sends it later with the same id.
    cf.state.refundError = new ProviderError('provider_unavailable', true, 'network');
    const r3 = await requestRefund(pool, vault, providers, as(), { linkId: link.id, amountPaise: 100_000 });
    expect(r3).toMatchObject({ status: 'pending', lastError: expect.stringContaining('could not be reached') });
    await expect(requestRefund(pool, vault, providers, as(), { linkId: link.id, amountPaise: 100 })).rejects.toMatchObject({ code: 'conflict' });
    cf.state.refundError = null;
    cf.state.refundStatus = 'pending';
    await pool.query(`update payment_refunds set check_after = now() - interval '1 minute' where id = $1`, [r3.id]);
    expect(await runPaymentLinkWork(pool, vault, providers, ws.workspaceId, opts)).toMatchObject({ refundsSent: 1 });
    expect(cf.state.refunds.filter((r) => r.refundId === r3.id)).toHaveLength(2);
    view = (await recentPaymentLinks(pool, as())).find((l) => l.id === link.id)!;
    expect(view).toMatchObject({ refundedPaise: 150_000, refundablePaise: 0 });
  });

  it('marks the gateway as needing attention when it refuses the keys', async () => {
    const cf = fakeGateway('cashfree');
    const g = (await getPaymentGateway(pool, as()))!;
    await newLink(g.id, 'cashfree', 999);
    cf.gw.createLink = async () => {
      throw new ProviderError('auth_expired', false, 'cashfree_401');
    };
    expect(await runPaymentLinkWork(pool, vault, { cashfree: cf.gw }, ws.workspaceId, opts)).toMatchObject({ failed: 1 });
    expect(await getPaymentGateway(pool, as())).toMatchObject({ status: 'error', lastError: expect.stringContaining('Connect Cashfree again') });
  });

  it('refuses refunds on test links', async () => {
    const order = (
      await pool.query<{ id: string }>(
        `insert into orders (workspace_id, store_id, external_id, total, currency, payment_method, placed_at) values ($1, $2, $3, 100, 'INR', 'cod', now()) returning id`,
        [ws.workspaceId, storeId, randomUUID()],
      )
    ).rows[0]!.id;
    const l = (
      await pool.query<{ id: string }>(
        `insert into payment_links (workspace_id, order_id, provider, provider_link_id, url, amount, status, paid_at)
         values ($1, $2, 'test', $3, 'https://go.example/pay/x', 100, 'paid', now()) returning id`,
        [ws.workspaceId, order, randomBytes(12).toString('hex').slice(0, 24)],
      )
    ).rows[0]!.id;
    await expect(requestRefund(pool, vault, {}, as(), { linkId: l, amountPaise: 100 })).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('test link') });
  });

  it("collects Nudgely's own plan payments through Cashfree", async () => {
    await saveBillingProfile(pool, as(), { legalName: 'Gateway Co', addressLine1: '1 Road', city: 'Pune', stateCode: '27', pincode: '411001', emails: 'accounts@gw.example' });
    let status: GatewayLink['status'] = 'created';
    const made: CreatePaymentLinkInput[] = [];
    const provider: PaymentGatewayProvider = {
      provider: 'cashfree',
      verifyKeys: async () => undefined,
      createLink: async (_k, input) => {
        made.push(input);
        return { id: input.referenceId, url: 'https://payments.cashfree.com/links/x', status: 'created', amountPaid: 0 };
      },
      findByReference: async () => null,
      fetchLink: async (_k, id) => ({ id, url: 'https://payments.cashfree.com/links/x', status, amountPaid: 0 }),
    };
    const deps: CheckoutDeps = {
      gateway: { provider, keys: { keyId: 'TESTapp123456', keySecret: 's', mode: 'test' } },
      sandbox: false,
      supplier,
      returnUrl: (id) => `https://app.example.test/w/x/settings/billing/return?payment=${id}`,
    };
    const r = await startCheckout(pool, as(), { kind: 'topup', amountInr: 2000 }, deps);
    expect(r).toMatchObject({ kind: 'redirect', url: 'https://payments.cashfree.com/links/x' });
    const id = r.kind === 'redirect' ? r.paymentId : '';
    expect(made[0]).toMatchObject({ referenceId: id, customer: { name: 'Gateway Co', email: 'accounts@gw.example' } });
    const [pt] = (await pool.query(`select provider from payment_transactions where id = $1`, [id])).rows;
    expect(pt.provider).toBe('cashfree');
    expect(await workspacesWithOpenPayments(pool)).toContain(ws.workspaceId);
    expect(await settlePayment(pool, ws.workspaceId, id, deps)).toBe('pending');
    status = 'paid';
    // A far-off date puts the invoice in its own financial-year sequence, so this file never
    // breaks billing.test.ts's check that invoice numbers run without gaps.
    expect(await checkOpenPayments(pool, ws.workspaceId, deps, new Date('2091-06-01T00:00:00Z'))).toEqual({ paid: 1, failed: 0 });
    const [done] = (await pool.query(`select status, method from payment_transactions where id = $1`, [id])).rows;
    expect(done).toEqual({ status: 'captured', method: 'cashfree' });
  });
});

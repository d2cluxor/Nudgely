import { describe, expect, it } from 'vitest';
import { ProviderError, cashfreeMode } from '@nudgely/core/ports';
import { CASHFREE_API_VERSION, CashfreeProvider, cashfreeTime } from './cashfree';

type Call = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
};

function fakeFetch(responses: Array<{ status?: number; body: unknown }>) {
  const calls: Call[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      method: String(init.method),
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : null,
    });
    const r = responses.shift() ?? { body: {} };
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const sandboxKeys = { keyId: 'TEST1234567890abcdef', keySecret: 'cfsk_ma_test_sekret' };
const liveKeys = {
  keyId: '1234567890abcdef',
  keySecret: 'cfsk_ma_prod_sekret',
  mode: 'live' as const,
};
const REF = '0190f3a2-7c1d-7e2a-9b3c-4d5e6f708192';
const link = (over: Record<string, unknown> = {}) => ({
  cf_link_id: 1234,
  link_id: REF,
  link_url: 'https://payments-test.cashfree.com/links/o1a2b3',
  link_status: 'ACTIVE',
  link_amount: 1249.5,
  link_amount_paid: 0,
  ...over,
});
const input = {
  referenceId: REF,
  amount: 1249.5,
  currency: 'INR',
  description: 'Chai Co: order #1042',
  expiresAt: new Date(Date.now() + 24 * 3600_000),
  callbackUrl: 'https://l.example/pay/tok',
  customer: { name: 'Asha', phone: '+919812345678' },
};

describe('CashfreeProvider', () => {
  it('creates a link on the sandbox with our link id, notices off and a return flag', async () => {
    const { fn, calls } = fakeFetch([{ body: link() }]);
    const r = await new CashfreeProvider({ fetch: fn }).createLink(sandboxKeys, input);
    expect(r).toEqual({
      id: REF,
      url: 'https://payments-test.cashfree.com/links/o1a2b3',
      status: 'created',
      amountPaid: 0,
      paymentRef: null,
    });
    const c = calls[0]!;
    expect(c.url).toBe('https://sandbox.cashfree.com/pg/links');
    expect(c.headers).toMatchObject({
      'x-client-id': 'TEST1234567890abcdef',
      'x-client-secret': 'cfsk_ma_test_sekret',
      'x-api-version': CASHFREE_API_VERSION,
      'x-idempotency-key': REF,
    });
    expect(c.body).toMatchObject({
      link_id: REF,
      link_amount: 1249.5,
      link_currency: 'INR',
      customer_details: { customer_phone: '9812345678', customer_name: 'Asha' },
      link_partial_payments: false,
      link_notify: { send_sms: false, send_email: false },
      link_auto_reminders: false,
      link_meta: { return_url: 'https://l.example/pay/tok?returned=cashfree' },
    });
    expect(String(c.body!.link_expiry_time)).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+05:30$/);
  });

  it('uses the production host for live keys', async () => {
    const { fn, calls } = fakeFetch([{ body: link() }]);
    await new CashfreeProvider({ fetch: fn }).fetchLink(liveKeys, REF);
    expect(calls[0]!.url).toBe(`https://api.cashfree.com/pg/links/${REF}`);
  });

  it('finds the first link when the link id was already used', async () => {
    const { fn, calls } = fakeFetch([
      { status: 409, body: { message: 'link_id already exists', code: 'link_post_failed' } },
      { body: link({ link_status: 'PAID', link_amount_paid: 1249.5 }) },
      { body: [{ order_id: 'CFPay_x_1', order_status: 'PAID' }] },
    ]);
    const r = await new CashfreeProvider({ fetch: fn }).createLink(sandboxKeys, input);
    expect(r).toMatchObject({ status: 'paid', amountPaid: 1249.5, paymentRef: 'CFPay_x_1' });
    expect(calls[1]!.url).toBe(`https://sandbox.cashfree.com/pg/links/${REF}`);
    expect(calls[2]!.url).toBe(`https://sandbox.cashfree.com/pg/links/${REF}/orders`);
  });

  it('verifies keys: a 404 for an unknown link means the keys work', async () => {
    const ok = fakeFetch([{ status: 404, body: { message: 'link does not exist' } }]);
    await expect(
      new CashfreeProvider({ fetch: ok.fn }).verifyKeys(sandboxKeys),
    ).resolves.toBeUndefined();
    const bad = fakeFetch([{ status: 401, body: { message: 'authentication Failed' } }]);
    await expect(
      new CashfreeProvider({ fetch: bad.fn }).verifyKeys(sandboxKeys),
    ).rejects.toMatchObject({
      kind: 'auth_expired',
    });
  });

  it('maps errors: outages, rate limits and merchant-facing messages', async () => {
    const p = (status: number, body: unknown = {}) =>
      new CashfreeProvider({ fetch: fakeFetch([{ status, body }]).fn }).createLink(
        sandboxKeys,
        input,
      );
    await expect(p(503)).rejects.toMatchObject({ kind: 'provider_unavailable', retryable: true });
    await expect(p(429)).rejects.toMatchObject({ kind: 'rate_limited' });
    await expect(p(400, { message: 'link_amount : must be greater than 1' })).rejects.toMatchObject(
      {
        kind: 'bad_request',
        providerCode: 'link_amount : must be greater than 1',
      },
    );
    await expect(
      new CashfreeProvider({ fetch: fakeFetch([]).fn }).fetchLink(sandboxKeys, '../x'),
    ).rejects.toBeInstanceOf(ProviderError);
  });

  it('cancels a link', async () => {
    const { fn, calls } = fakeFetch([{ body: link({ link_status: 'CANCELLED' }) }]);
    await new CashfreeProvider({ fetch: fn }).cancelLink(sandboxKeys, REF);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: `https://sandbox.cashfree.com/pg/links/${REF}/cancel`,
    });
  });

  it('refunds on the order with our refund id, and reads the refund back on a repeat', async () => {
    const rid = '0190f3a2-0000-7000-8000-000000000001';
    const { fn, calls } = fakeFetch([
      { body: { refund_id: rid, refund_amount: 500, refund_status: 'PENDING' } },
      { status: 409, body: { message: 'refund_id already exists' } },
      { body: { refund_id: rid, refund_amount: 500, refund_status: 'SUCCESS' } },
      { body: { refund_id: rid, refund_amount: 500, refund_status: 'CANCELLED' } },
    ]);
    const cf = new CashfreeProvider({ fetch: fn });
    const args = { paymentRef: 'CFPay_x_1', refundId: rid, amount: 500, note: 'Damaged' };
    expect(await cf.createRefund(sandboxKeys, args)).toEqual({
      id: rid,
      status: 'pending',
      amount: 500,
      providerStatus: 'PENDING',
    });
    expect(calls[0]!.url).toBe('https://sandbox.cashfree.com/pg/orders/CFPay_x_1/refunds');
    expect(calls[0]!.body).toEqual({
      refund_amount: 500,
      refund_id: rid,
      refund_note: 'Damaged',
      refund_speed: 'STANDARD',
    });
    expect(calls[0]!.headers['x-idempotency-key']).toBe(rid);
    expect((await cf.createRefund(sandboxKeys, args)).status).toBe('processed');
    expect(calls[2]!.url).toBe(`https://sandbox.cashfree.com/pg/orders/CFPay_x_1/refunds/${rid}`);
    expect(
      (
        await cf.fetchRefund(sandboxKeys, {
          paymentRef: 'CFPay_x_1',
          refundId: rid,
          providerRefundId: rid,
        })
      ).status,
    ).toBe('failed');
  });

  it('formats times in India time and reads the key mode', () => {
    expect(cashfreeTime(new Date('2026-01-02T04:50:12.345Z'))).toBe('2026-01-02T10:20:12+05:30');
    expect(cashfreeMode('TEST1234567890ab')).toBe('test');
    expect(cashfreeMode('1234567890ab', 'cfsk_ma_test_x')).toBe('test');
    expect(cashfreeMode('1234567890ab', 'cfsk_ma_prod_x')).toBe('live');
    expect(cashfreeMode('rzp_test_x')).toBeNull();
  });
});

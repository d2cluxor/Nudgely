import { describe, expect, it } from 'vitest';
import { ProviderError, razorpayMode } from '@nudgely/core/ports';
import { RazorpayProvider, toPaise } from './razorpay';

type Call = {
  url: string;
  method: string;
  auth: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
};

function fakeFetch(responses: Array<{ status?: number; body: unknown }>) {
  const calls: Call[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    const h = init.headers as Record<string, string>;
    calls.push({
      url,
      method: String(init.method),
      auth: h.authorization ?? '',
      headers: h,
      body: init.body ? JSON.parse(String(init.body)) : null,
    });
    const r = responses.shift() ?? { body: {} };
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const keys = { keyId: 'rzp_test_AbCdEf123456', keySecret: 'sekret' };
const link = (over: Record<string, unknown> = {}) => ({
  id: 'plink_Abc123',
  short_url: 'https://rzp.io/i/xyz',
  status: 'created',
  amount_paid: 0,
  reference_id: 'ref-1',
  ...over,
});
const input = {
  referenceId: 'ref-1',
  amount: 1249.5,
  currency: 'INR',
  description: 'Order #1042',
  expiresAt: new Date(Date.now() + 24 * 3600_000),
  callbackUrl: 'https://l.example/pay/tok',
  customer: { name: 'Asha', phone: '919812345678' },
};

describe('RazorpayProvider', () => {
  it('creates a link in paise with notices off and our reference', async () => {
    const { fn, calls } = fakeFetch([{ body: link() }]);
    const r = await new RazorpayProvider({ fetch: fn }).createLink(keys, input);
    expect(r).toEqual({
      id: 'plink_Abc123',
      url: 'https://rzp.io/i/xyz',
      status: 'created',
      amountPaid: 0,
      paymentRef: null,
    });
    const c = calls[0]!;
    expect(c.url).toBe('https://api.razorpay.com/v1/payment_links');
    expect(c.auth).toBe(`Basic ${Buffer.from('rzp_test_AbCdEf123456:sekret').toString('base64')}`);
    expect(c.body).toMatchObject({
      amount: 124950,
      currency: 'INR',
      reference_id: 'ref-1',
      accept_partial: false,
      notify: { sms: false, email: false },
      customer: { name: 'Asha', contact: '+919812345678' },
      callback_url: 'https://l.example/pay/tok',
      callback_method: 'get',
    });
  });

  it('keeps expire_by at least 15 minutes ahead', async () => {
    const { fn, calls } = fakeFetch([{ body: link() }]);
    await new RazorpayProvider({ fetch: fn }).createLink(keys, { ...input, expiresAt: new Date() });
    expect(Number(calls[0]!.body!.expire_by) * 1000).toBeGreaterThan(Date.now() + 15 * 60_000);
  });

  it('finds the earlier link when the reference was already used', async () => {
    const { fn, calls } = fakeFetch([
      {
        status: 400,
        body: { error: { code: 'BAD_REQUEST_ERROR', description: 'reference_id already exists' } },
      },
      { body: { payment_links: [link({ status: 'paid', amount_paid: 124950 })] } },
    ]);
    const r = await new RazorpayProvider({ fetch: fn }).createLink(keys, input);
    expect(r.status).toBe('paid');
    expect(r.amountPaid).toBe(1249.5);
    expect(calls[1]!.url).toBe('https://api.razorpay.com/v1/payment_links?reference_id=ref-1');
  });

  it('maps errors: bad keys, outages and merchant-facing messages', async () => {
    const p = (status: number, body: unknown = {}) =>
      new RazorpayProvider({ fetch: fakeFetch([{ status, body }]).fn }).verifyKeys(keys);
    await expect(p(401)).rejects.toMatchObject({ kind: 'auth_expired', retryable: false });
    await expect(p(503)).rejects.toMatchObject({ kind: 'provider_unavailable', retryable: true });
    await expect(
      p(400, { error: { description: 'The amount must be at least INR 1.00' } }),
    ).rejects.toMatchObject({
      kind: 'bad_request',
      providerCode: 'The amount must be at least INR 1.00',
    });
  });

  it('fetches a link and refuses odd ids', async () => {
    const { fn, calls } = fakeFetch([{ body: link({ status: 'expired' }) }]);
    const rp = new RazorpayProvider({ fetch: fn, baseUrl: 'http://stub/' });
    expect((await rp.fetchLink(keys, 'plink_Abc123')).status).toBe('expired');
    expect(calls[0]!.url).toBe('http://stub/v1/payment_links/plink_Abc123');
    await expect(rp.fetchLink(keys, '../x')).rejects.toBeInstanceOf(ProviderError);
  });

  it('converts rupees and reads the key mode', () => {
    expect(toPaise(0.1 + 0.2)).toBe(30);
    expect(razorpayMode('rzp_live_AbCdEf123456')).toBe('live');
    expect(razorpayMode(' rzp_test_AbCdEf123456 ')).toBe('test');
    expect(razorpayMode('sk_live_x')).toBeNull();
  });

  it('reads the captured payment and refunds it with our id as the idempotency key', async () => {
    const { fn, calls } = fakeFetch([
      {
        body: link({
          status: 'paid',
          amount_paid: 124950,
          payments: [
            { payment_id: 'pay_Fail1', status: 'failed' },
            { payment_id: 'pay_Ok123', status: 'captured' },
          ],
        }),
      },
      { body: { id: 'rfnd_A1', amount: 50000, status: 'pending' } },
      { body: { id: 'rfnd_A1', amount: 50000, status: 'processed' } },
    ]);
    const rp = new RazorpayProvider({ fetch: fn });
    expect((await rp.fetchLink(keys, 'plink_Abc123')).paymentRef).toBe('pay_Ok123');
    const r = await rp.createRefund(keys, {
      paymentRef: 'pay_Ok123',
      refundId: 'ref-uuid-1',
      amount: 500,
      note: 'Damaged',
    });
    expect(r).toEqual({ id: 'rfnd_A1', status: 'pending', amount: 500, providerStatus: 'pending' });
    expect(calls[1]!.url).toBe('https://api.razorpay.com/v1/payments/pay_Ok123/refund');
    expect(calls[1]!.headers['x-refund-idempotency']).toBe('ref-uuid-1');
    expect(calls[1]!.body).toMatchObject({ amount: 50000, speed: 'normal', receipt: 'ref-uuid-1' });
    const f = await rp.fetchRefund(keys, {
      paymentRef: 'pay_Ok123',
      refundId: 'ref-uuid-1',
      providerRefundId: 'rfnd_A1',
    });
    expect(f.status).toBe('processed');
    expect(calls[2]!.url).toBe('https://api.razorpay.com/v1/payments/pay_Ok123/refunds/rfnd_A1');
    await expect(
      rp.createRefund(keys, { paymentRef: '../x', refundId: 'r', amount: 1 }),
    ).rejects.toBeInstanceOf(ProviderError);
  });

  it('cancels a link', async () => {
    const { fn, calls } = fakeFetch([{ body: link({ status: 'cancelled' }) }]);
    await new RazorpayProvider({ fetch: fn }).cancelLink(keys, 'plink_Abc123');
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: 'https://api.razorpay.com/v1/payment_links/plink_Abc123/cancel',
    });
  });
});

import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ProviderError } from '@nudgely/core/ports';
import { CashfreeSubscriptions } from './cashfree-subscriptions';
import { JudgeMeClient } from './judgeme';
import { RazorpaySubscriptions } from './razorpay-subscriptions';
import { SandboxSubscriptions } from './sandbox-subscriptions';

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
const keys = { keyId: 'rzp_test_abc', keySecret: 'sekret', mode: 'test' as const };
const mandateInput = {
  referenceId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
  planName: 'Monthly soap',
  amount: 449.1,
  maxAmount: 1000,
  intervalUnit: 'month' as const,
  intervalCount: 1,
  totalCount: 60,
  firstChargeAt: new Date(Date.now() + 3 * 86400_000),
  returnUrl: 'https://go.test/sub/x?returned=1',
  customer: { name: 'Asha', phone: '+919876543210', email: 'asha@example.test' },
};

describe('Razorpay subscriptions', () => {
  it('creates a plan then a subscription in paise, with our reference in notes', async () => {
    const f = fakeFetch([
      { body: { id: 'plan_abc123' } },
      {
        body: {
          id: 'sub_XYZ12345',
          status: 'created',
          short_url: 'https://rzp.io/i/abc',
          plan_id: 'plan_abc123',
        },
      },
    ]);
    const m = await new RazorpaySubscriptions({ fetch: f.fn }).createMandate(keys, mandateInput);
    expect(m).toMatchObject({
      id: 'sub_XYZ12345',
      authUrl: 'https://rzp.io/i/abc',
      status: 'created',
    });
    expect(f.calls[0]!.body).toMatchObject({
      period: 'monthly',
      interval: 1,
      item: { amount: 44910, currency: 'INR' },
    });
    expect(f.calls[1]!.body).toMatchObject({
      plan_id: 'plan_abc123',
      customer_notify: 0,
      notes: { nudgely_ref: mandateInput.referenceId },
    });
    expect(f.calls[1]!.headers.authorization).toBe(
      `Basic ${Buffer.from('rzp_test_abc:sekret').toString('base64')}`,
    );
  });

  it('maps errors and refuses bad ids', async () => {
    const f = fakeFetch([{ status: 401, body: {} }]);
    await expect(
      new RazorpaySubscriptions({ fetch: f.fn }).pause(keys, 'sub_XYZ12345'),
    ).rejects.toMatchObject({ kind: 'auth_expired' });
    await expect(
      new RazorpaySubscriptions({ fetch: f.fn }).cancel(keys, '../x'),
    ).rejects.toBeInstanceOf(ProviderError);
  });

  it('verifies the webhook signature (hex HMAC of the body) and reads charged events', () => {
    const raw = JSON.stringify({
      event: 'subscription.charged',
      created_at: 1_800_000_000,
      payload: {
        subscription: {
          entity: {
            id: 'sub_XYZ12345',
            status: 'active',
            charge_at: 1_802_592_000,
            notes: { nudgely_ref: 'ref1' },
          },
        },
        payment: { entity: { id: 'pay_1', amount: 44910, status: 'captured' } },
      },
    });
    const sig = createHmac('sha256', 'whsec').update(raw).digest('hex');
    const rz = new RazorpaySubscriptions();
    const ev = rz.verifyWebhook(
      raw,
      { 'x-razorpay-signature': sig, 'x-razorpay-event-id': 'evt_1' },
      'whsec',
    )!;
    expect(ev[0]).toMatchObject({
      eventId: 'rzp:evt_1',
      subscriptionId: 'sub_XYZ12345',
      referenceId: 'ref1',
      status: 'active',
      payment: { id: 'pay_1', amount: 449.1, status: 'paid' },
    });
    expect(ev[0]!.chargeAt!.getTime()).toBe(1_802_592_000_000);
    expect(rz.verifyWebhook(raw, { 'x-razorpay-signature': sig }, 'other')).toBeNull();
    expect(rz.verifyWebhook(`${raw} `, { 'x-razorpay-signature': sig }, 'whsec')).toBeNull();
    expect(rz.verifyWebhook(raw, {}, 'whsec')).toBeNull();
  });
});

describe('Cashfree subscriptions', () => {
  const cfKeys = { keyId: 'TEST123', keySecret: 'cfsk_ma_test_x', mode: 'test' as const };
  it('creates an on-demand mandate and returns UPI app links', async () => {
    const f = fakeFetch([
      {
        body: {
          subscription_id: mandateInput.referenceId,
          subscription_session_id: 'sess_1',
          subscription_status: 'INITIALIZED',
        },
      },
      {
        body: {
          data: {
            payload: { upiIntentData: { androidAuthAppLinks: { phonepe: 'phonepe://mandate?x' } } },
          },
        },
      },
    ]);
    const m = await new CashfreeSubscriptions({ fetch: f.fn }).createMandate(cfKeys, mandateInput);
    expect(m.id).toBe(mandateInput.referenceId);
    expect(m.authLinks).toMatchObject({ PHONEPE: 'phonepe://mandate?x' });
    expect(f.calls[0]!.body).toMatchObject({
      plan_details: { plan_type: 'ON_DEMAND', plan_max_amount: 1000 },
      customer_details: { customer_phone: '9876543210', customer_email: 'asha@example.test' },
    });
    expect(f.calls[1]!.body).toMatchObject({
      payment_type: 'AUTH',
      payment_method: { upi: { channel: 'link' } },
    });
  });

  it('raises a charge with our id as the idempotent payment id', async () => {
    const f = fakeFetch([{ body: { cf_payment_id: 'cf_9', payment_status: 'SUCCESS' } }]);
    const c = await new CashfreeSubscriptions({ fetch: f.fn }).charge(cfKeys, {
      mandateId: 'm-1',
      referenceId: 'c-1',
      amount: 449.1,
      chargeAt: new Date('2027-01-05T05:30:00Z'),
      remarks: 'soap',
    });
    expect(c).toMatchObject({ id: 'cf_9', status: 'paid' });
    expect(f.calls[0]!.body).toMatchObject({
      subscription_id: 'm-1',
      payment_id: 'c-1',
      payment_type: 'CHARGE',
      payment_amount: 449.1,
    });
  });

  it('verifies base64 HMAC(timestamp + body) with the client secret', () => {
    const raw = JSON.stringify({
      type: 'SUBSCRIPTION_PAYMENT_SUCCESS',
      data: {
        subscription_id: 'm-1',
        payment_id: 'c-1',
        cf_payment_id: 'cf_9',
        payment_status: 'SUCCESS',
        payment_amount: 449.1,
        payment_type: 'CHARGE',
      },
    });
    const ts = '1800000000';
    const sig = createHmac('sha256', 'cfsk')
      .update(ts + raw)
      .digest('base64');
    const cf = new CashfreeSubscriptions();
    const ev = cf.verifyWebhook(
      raw,
      { 'x-webhook-signature': sig, 'x-webhook-timestamp': ts },
      'cfsk',
    )!;
    expect(ev[0]).toMatchObject({
      subscriptionId: 'm-1',
      payment: { id: 'cf_9', referenceId: 'c-1', status: 'paid', amount: 449.1 },
    });
    // The same body and time always give the same event id (dedupe of redeliveries).
    expect(
      cf.verifyWebhook(raw, { 'x-webhook-signature': sig, 'x-webhook-timestamp': ts }, 'cfsk')![0]!
        .eventId,
    ).toBe(ev[0]!.eventId);
    expect(
      cf.verifyWebhook(
        raw,
        { 'x-webhook-signature': sig, 'x-webhook-timestamp': '1800000001' },
        'cfsk',
      ),
    ).toBeNull();
  });
});

describe('sandbox subscriptions', () => {
  it('fails charges ending in .13 to try dunning', async () => {
    const s = new SandboxSubscriptions();
    expect(
      (
        await s.charge(keys, {
          mandateId: 'm',
          referenceId: 'r1',
          amount: 449.1,
          chargeAt: new Date(),
          remarks: '',
        })
      ).status,
    ).toBe('paid');
    expect(
      (
        await s.charge(keys, {
          mandateId: 'm',
          referenceId: 'r2',
          amount: 449.13,
          chargeAt: new Date(),
          remarks: '',
        })
      ).status,
    ).toBe('failed');
  });
});

describe('Judge.me client', () => {
  it('sends the token as a query parameter and the review as the body', async () => {
    const f = fakeFetch([{ body: { review: { id: 42 } } }]);
    const r = await new JudgeMeClient({ fetch: f.fn }).createReview({
      apiToken: 'tok',
      payload: { shop_domain: 'a.myshopify.com', platform: 'shopify', id: 1, rating: 2 },
    });
    expect(r.id).toBe('42');
    const u = new URL(f.calls[0]!.url);
    expect(u.pathname).toBe('/api/v1/reviews');
    expect(u.searchParams.get('api_token')).toBe('tok');
    expect(u.searchParams.get('shop_domain')).toBe('a.myshopify.com');
    expect(f.calls[0]!.body).toMatchObject({ rating: 2 });
  });
  it('maps a refused token', async () => {
    const f = fakeFetch([{ status: 401, body: {} }]);
    await expect(
      new JudgeMeClient({ fetch: f.fn }).verifyToken({
        shopDomain: 'a.myshopify.com',
        apiToken: 'bad',
      }),
    ).rejects.toMatchObject({ kind: 'auth_expired' });
  });
});

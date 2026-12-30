import { createHmac, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { InboundEvent } from './ingest';
import {
  handleReviewPhoto,
  handleSubPage,
  handleSubscriptionWebhook,
  type SubPageInfo,
} from './subscriptions';

const WS: string = randomUUID();

describe('subscription webhooks', () => {
  const got: InboundEvent[] = [];
  const deps = { ingest: async (e: InboundEvent) => (got.push(e), 'accepted' as const) };
  const post = (
    gateway: string,
    headers: Record<string, string>,
    body = '{"event":"subscription.charged"}',
    ws = WS,
  ) =>
    handleSubscriptionWebhook(
      new Request(`https://go.test/webhooks/subscriptions/${gateway}/${ws}`, {
        method: 'POST',
        body,
        headers,
      }),
      { gateway, workspaceId: ws },
      deps,
    );

  it('requires the signature header and a known gateway', async () => {
    expect((await post('razorpay', {})).status).toBe(401);
    expect((await post('cashfree', { 'x-webhook-signature': 'abc' })).status).toBe(401);
    expect((await post('payu', { 'x-razorpay-signature': 'a' })).status).toBe(404);
    expect(
      (await post('razorpay', { 'x-razorpay-signature': 'a' }, '{}', 'not-a-uuid')).status,
    ).toBe(404);
    expect((await post('razorpay', { 'x-razorpay-signature': 'a' }, 'not json')).status).toBe(400);
    expect(got).toHaveLength(0);
  });

  it('stores the raw body and signature headers for the worker, deduped by event id', async () => {
    const r = await post('razorpay', {
      'x-razorpay-signature': 'f'.repeat(64),
      'x-razorpay-event-id': 'evt_123',
      cookie: 'nope',
    });
    expect(r.status).toBe(200);
    expect(got[0]).toMatchObject({
      provider: 'razorpay',
      externalAccountId: WS,
      topic: 'subscription',
      dedupeKey: 'sub:razorpay:evt_123',
      payload: {
        kind: 'subscription_webhook',
        gateway: 'razorpay',
        raw: '{"event":"subscription.charged"}',
        headers: { 'x-razorpay-signature': 'f'.repeat(64) },
      },
    });
    expect(JSON.stringify(got[0])).not.toContain('cookie');
    await post('cashfree', { 'x-webhook-signature': 'sig', 'x-webhook-timestamp': '1700000000' });
    expect(got[1]!.dedupeKey).toMatch(/^sub:cashfree:[0-9a-f]{40}$/);
  });

  it('answers 503 when the event cannot be stored (the gateway retries)', async () => {
    const r = await handleSubscriptionWebhook(
      new Request(`https://go.test/x`, {
        method: 'POST',
        body: '{}',
        headers: { 'x-sandbox-signature': 'a' },
      }),
      { gateway: 'sandbox', workspaceId: WS },
      {
        ingest: async () => {
          throw new Error('db down');
        },
      },
    );
    expect(r.status).toBe(503);
  });
});

describe('/sub/<token> approval page', () => {
  const token = 'A'.repeat(24);
  const base: SubPageInfo = {
    provider: 'sandbox',
    test: true,
    status: 'pending_mandate',
    redirect: null,
    links: null,
    amount: 449.1,
    plan: 'Monthly soap',
    interval_unit: 'month',
    interval_count: 1,
    shop: 'Asha <Organics>',
  };
  const deps = (
    info: SubPageInfo | null,
    approve: 'approved' | 'already' | 'not_found' = 'approved',
  ) => ({
    lookup: async () => info,
    approveTest: async () => approve,
  });

  it('test subscriptions get an approve button; POST approves and redirects', async () => {
    const r = await handleSubPage(new Request(`https://go.test/sub/${token}`), token, deps(base));
    const html = await r.text();
    expect(html).toContain('Approve (test)');
    expect(html).toContain('Asha &lt;Organics&gt;');
    expect(html).toContain('every month');
    const p = await handleSubPage(
      new Request(`https://go.test/sub/${token}`, { method: 'POST' }),
      token,
      deps(base),
    );
    expect(p.status).toBe(303);
    expect(p.headers.get('location')).toBe(`/sub/${token}`);
  });

  it('Razorpay redirects to its page; Cashfree lists UPI apps; bad tokens are not found', async () => {
    const rz = await handleSubPage(
      new Request('https://go.test'),
      token,
      deps({ ...base, provider: 'razorpay', test: false, redirect: 'https://rzp.io/i/abc' }),
    );
    expect(rz.status).toBe(302);
    expect(rz.headers.get('location')).toBe('https://rzp.io/i/abc');
    const cf = await handleSubPage(
      new Request('https://go.test'),
      token,
      deps({
        ...base,
        provider: 'cashfree',
        test: false,
        links: { phonepe: 'phonepe://pay?x=1', evil: 'javascript:alert(1)' },
      }),
    );
    const html = await cf.text();
    expect(html).toContain('phonepe://pay?x=1');
    expect(html).not.toContain('javascript:');
    expect((await handleSubPage(new Request('https://go.test'), 'short', deps(base))).status).toBe(
      404,
    );
    expect((await handleSubPage(new Request('https://go.test'), token, deps(null))).status).toBe(
      404,
    );
  });
});

describe('/m/<file> review photos', () => {
  const secret = 's'.repeat(32);
  const id = randomUUID();
  const link = (exp: number, key = secret) =>
    `${id}.${exp}.${createHmac('sha256', key).update(`${id}.${exp}`).digest('hex').slice(0, 32)}`;
  const deps = {
    secret,
    now: () => 1_800_000_000_000,
    load: async () => ({ bytes: new Uint8Array([0xff, 0xd8]), mime: 'image/jpeg' }),
  };

  it('serves a signed, unexpired photo and nothing else', async () => {
    const ok = await handleReviewPhoto(link(1_800_003_600), deps);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('image/jpeg');
    expect((await handleReviewPhoto(link(1_799_999_000), deps)).status).toBe(410);
    expect((await handleReviewPhoto(link(1_800_003_600, 'x'.repeat(32)), deps)).status).toBe(404);
    expect((await handleReviewPhoto(link(1_800_003_600), { ...deps, secret: null })).status).toBe(
      404,
    );
    expect((await handleReviewPhoto('nope', deps)).status).toBe(404);
  });
});

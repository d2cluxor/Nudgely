import { createHmac, randomUUID } from 'node:crypto';
import { createPool } from '@nudgely/db';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createIngest, type InboundEvent, type Ingest } from './ingest';
import { MAX_BODY_BYTES, handleShopifyWebhook } from './shopify';

const SECRET = 'shpss_test_secret';
const body = JSON.stringify({
  id: 820982911946154500,
  email: 'asha@example.com',
  total_price: '1499.00',
});

function sign(raw: string, secret = SECRET) {
  return createHmac('sha256', secret).update(raw).digest('base64');
}

function request(raw: string, headers: Record<string, string> = {}) {
  return new Request('https://ingress.test/webhooks/shopify', {
    method: 'POST',
    body: raw,
    headers: {
      'content-type': 'application/json',
      'x-shopify-hmac-sha256': sign(raw),
      'x-shopify-topic': 'orders/create',
      'x-shopify-shop-domain': 'brand-a.myshopify.com',
      'x-shopify-webhook-id': randomUUID(),
      'x-shopify-api-version': '2026-10',
      ...headers,
    },
  });
}

function fakeIngest(outcome: Awaited<ReturnType<Ingest>> = 'accepted') {
  const calls: InboundEvent[] = [];
  const ingest = vi.fn(async (e: InboundEvent) => {
    calls.push(e);
    return outcome;
  });
  return { ingest, calls };
}

describe('handleShopifyWebhook', () => {
  it('stores a correctly signed webhook and answers 200', async () => {
    const { ingest, calls } = fakeIngest();
    const res = await handleShopifyWebhook(request(body), { secrets: [SECRET], ingest });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      provider: 'shopify',
      externalAccountId: 'brand-a.myshopify.com',
      topic: 'orders/create',
      payload: JSON.parse(body),
    });
    expect(calls[0]!.headers).not.toHaveProperty('x-shopify-hmac-sha256');
  });

  it.each([
    ['missing signature', { 'x-shopify-hmac-sha256': '' }],
    ['wrong secret', { 'x-shopify-hmac-sha256': sign(body, 'other') }],
    ['signature of a different body', { 'x-shopify-hmac-sha256': sign(body + ' ') }],
  ])('rejects %s with 401 and stores nothing', async (_label, headers) => {
    const { ingest } = fakeIngest();
    const res = await handleShopifyWebhook(request(body, headers), { secrets: [SECRET], ingest });
    expect(res.status).toBe(401);
    expect(ingest).not.toHaveBeenCalled();
  });

  it('accepts the previous secret during rotation', async () => {
    const { ingest } = fakeIngest();
    const res = await handleShopifyWebhook(
      request(body, { 'x-shopify-hmac-sha256': sign(body, 'old') }),
      {
        secrets: [SECRET, 'old'],
        ingest,
      },
    );
    expect(res.status).toBe(200);
  });

  it('fails closed when no secret is configured', async () => {
    const { ingest } = fakeIngest();
    const res = await handleShopifyWebhook(request(body), { secrets: ['', ''], ingest });
    expect(res.status).toBe(401);
  });

  it.each([
    ['non-Shopify shop domain', { 'x-shopify-shop-domain': 'evil.example.com' }],
    ['missing topic', { 'x-shopify-topic': '' }],
    ['missing webhook id', { 'x-shopify-webhook-id': '' }],
  ])('rejects %s with 400', async (_label, headers) => {
    const { ingest } = fakeIngest();
    const res = await handleShopifyWebhook(request(body, headers), { secrets: [SECRET], ingest });
    expect(res.status).toBe(400);
    expect(ingest).not.toHaveBeenCalled();
  });

  it('rejects bodies over 1 MB', async () => {
    const big = JSON.stringify({ pad: 'x'.repeat(MAX_BODY_BYTES) });
    const { ingest } = fakeIngest();
    const res = await handleShopifyWebhook(request(big), { secrets: [SECRET], ingest });
    expect(res.status).toBe(413);
  });

  it('rejects signed but invalid JSON with 400', async () => {
    const { ingest } = fakeIngest();
    const res = await handleShopifyWebhook(request('not json'), { secrets: [SECRET], ingest });
    expect(res.status).toBe(400);
  });

  it('answers 503 when the database fails, so Shopify retries', async () => {
    const ingest = vi.fn(async () => {
      throw new Error('connection refused');
    });
    const res = await handleShopifyWebhook(request(body), { secrets: [SECRET], ingest });
    expect(res.status).toBe(503);
  });
});

// End to end through app.ingest_inbound_event as app_ingress. Needs the database prepared by
// db/tests/run_validation.sh (fixture store brand-a.myshopify.com belongs to workspace A).
const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('Shopify webhook into Postgres', () => {
  const pool = createPool(url ?? '');
  afterAll(() => pool.end());
  const ingest = createIngest(pool);

  it('accepts, dedupes, and parks unknown shops', async () => {
    const webhookId = randomUUID();
    const send = (shop: string) =>
      handleShopifyWebhook(
        request(body, { 'x-shopify-webhook-id': webhookId, 'x-shopify-shop-domain': shop }),
        {
          secrets: [SECRET],
          ingest,
        },
      );

    expect((await send('brand-a.myshopify.com')).status).toBe(200);
    expect((await send('brand-a.myshopify.com')).status).toBe(200); // Shopify retry → duplicate

    const stored = await pool.query(
      'select workspace_id, topic, signature_valid from inbound_events where dedupe_key = $1',
      [webhookId],
    );
    expect(stored.rows).toEqual([
      {
        workspace_id: 'aaaaaaaa-0000-0000-0000-000000000000',
        topic: 'orders/create',
        signature_valid: true,
      },
    ]);

    expect((await send('unknown-shop.myshopify.com')).status).toBe(200);
    const parked = await pool.query(
      "select reason from inbound_events_unrouted where external_account_id = 'unknown-shop.myshopify.com' order by received_at desc limit 1",
    );
    expect(parked.rows[0]?.reason).toBe('unknown_account');
  });

  it('app_ingress cannot read what it wrote', async () => {
    await expect(
      import('@nudgely/db').then(({ withRole }) =>
        withRole(pool, 'app_ingress', (db) => db.query('select count(*) from inbound_events')),
      ),
    ).rejects.toThrow(/permission denied/);
  });
});

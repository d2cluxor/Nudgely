import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { InboundEvent } from './ingest';
import { handleLoyaltyWebhook } from './loyalty';

const KEY = 'k3yK3yk3yK3yk3yK3yk3yK3y';
const url = `https://go.example.test/webhooks/loyalty/nector/${KEY}`;

describe('Nector loyalty webhook', () => {
  const got: InboundEvent[] = [];
  const deps = { ingest: async (e: InboundEvent) => (got.push(e), 'accepted' as const) };

  it('stores the body with a hash of the secret header and the topic header', async () => {
    const body = JSON.stringify({ user_email: 'a@b.co', value: 'X1' });
    const r = await handleLoyaltyWebhook(
      new Request(url, {
        method: 'POST',
        body,
        headers: {
          'content-type': 'application/json',
          'x-nudgely-secret': 'nls_abc',
          'x-nector-topic': 'nector.coupon_create',
        },
      }),
      { provider: 'nector', key: KEY },
      deps,
    );
    expect(r.status).toBe(200);
    expect(got[0]).toMatchObject({
      provider: 'nector',
      externalAccountId: KEY,
      payload: {
        key: KEY,
        topic_header: 'nector.coupon_create',
        secret_sha256: createHash('sha256').update('nls_abc').digest('hex'),
        body: { value: 'X1' },
      },
    });
    expect(JSON.stringify(got[0])).not.toContain('nls_abc');
  });

  it('rejects bad keys, providers and bodies before storing anything', async () => {
    const n = got.length;
    const post = (body: string, p = { provider: 'nector', key: KEY }) =>
      handleLoyaltyWebhook(new Request(url, { method: 'POST', body }), p, deps);
    expect((await post('{}', { provider: 'other', key: KEY })).status).toBe(404);
    expect((await post('{}', { provider: 'nector', key: 'short' })).status).toBe(404);
    expect((await post('not json')).status).toBe(400);
    expect((await post('[1]')).status).toBe(400);
    expect(got.length).toBe(n);
  });

  it('answers 503 when storing fails, so Nector can retry', async () => {
    const r = await handleLoyaltyWebhook(
      new Request(url, { method: 'POST', body: '{"a":1}' }),
      { provider: 'nector', key: KEY },
      {
        ingest: async () => {
          throw new Error('db down');
        },
      },
    );
    expect(r.status).toBe(503);
  });
});

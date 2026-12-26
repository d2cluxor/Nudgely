import { describe, expect, it } from 'vitest';
import type { InboundEvent } from './ingest';
import { handleRcsWebhook } from './rcs';

const KEY = 'k3yK3yk3yK3yk3yK3yk3yK3y';
const url = `https://go.example.test/webhooks/rcs/google/${KEY}`;

describe('RCS webhook', () => {
  const got: InboundEvent[] = [];
  const deps = { ingest: async (e: InboundEvent) => (got.push(e), 'accepted' as const) };

  it('answers the verification with the secret', async () => {
    const r = await handleRcsWebhook(
      new Request(url, {
        method: 'POST',
        body: JSON.stringify({ clientToken: 'tok', secret: 's3cr3t' }),
        headers: { 'x-goog-webhook-type': 'verification' },
      }),
      { provider: 'google', key: KEY },
      deps,
    );
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('s3cr3t');
    expect(got).toHaveLength(0);
  });

  it('stores events with the data and signature for the worker to check', async () => {
    const data = Buffer.from(
      JSON.stringify({ agentId: 'a@rbm.goog', eventType: 'DELIVERED' }),
    ).toString('base64');
    const r = await handleRcsWebhook(
      new Request(url, {
        method: 'POST',
        body: JSON.stringify({ message: { data, messageId: 'ps-1' } }),
        headers: { 'x-goog-signature': 'c2ln', 'x-goog-webhook-type': 'message_callback' },
      }),
      { provider: 'google', key: KEY },
      deps,
    );
    expect(r.status).toBe(200);
    expect(got[0]).toMatchObject({
      provider: 'google_rbm',
      externalAccountId: KEY,
      dedupeKey: 'rbm:ps-1',
      payload: { provider: 'rcs_google', key: KEY, data, signature: 'c2ln' },
    });
  });

  it('rejects bad input and reports a database outage', async () => {
    const post = (body: string, p = { provider: 'google', key: KEY }, d = deps) =>
      handleRcsWebhook(new Request(url, { method: 'POST', body }), p, d);
    expect((await post('{}', { provider: 'other', key: KEY })).status).toBe(404);
    expect((await post('{}', { provider: 'google', key: 'short' })).status).toBe(404);
    expect((await post('not json')).status).toBe(400);
    expect((await post('{"message":{}}')).status).toBe(400);
    const down = { ingest: async () => Promise.reject(new Error('db down')) };
    expect((await post('{"message":{"data":"e30="}}', undefined, down)).status).toBe(503);
  });
});

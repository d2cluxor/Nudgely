import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { InboundEvent } from './ingest';
import { handleInstagramWebhook } from './instagram';

const secret = 'ig-app-secret';
const body = JSON.stringify({
  object: 'instagram',
  entry: [
    {
      id: '17841400000000001',
      messaging: [
        {
          sender: { id: '900001' },
          recipient: { id: '17841400000000001' },
          timestamp: 1,
          message: { mid: 'm1', text: 'hi' },
        },
      ],
      changes: [
        {
          field: 'comments',
          value: {
            id: 'c1',
            text: 'price',
            from: { id: '900002', username: 'a' },
            media: { id: '1' },
          },
        },
      ],
    },
  ],
});
const sign = (b: string, s = secret) => `sha256=${createHmac('sha256', s).update(b).digest('hex')}`;
const post = (b: string, sig?: string) =>
  new Request('https://go.example/webhooks/instagram', {
    method: 'POST',
    body: b,
    headers: sig ? { 'x-hub-signature-256': sig } : {},
  });

describe('Instagram webhook endpoint', () => {
  it('rejects bad signatures before storing anything', async () => {
    const got: InboundEvent[] = [];
    const deps = {
      appSecrets: [secret],
      ingest: async (e: InboundEvent) => (got.push(e), 'accepted' as const),
    };
    expect((await handleInstagramWebhook(post(body), deps)).status).toBe(401);
    expect((await handleInstagramWebhook(post(body, sign(body, 'wrong')), deps)).status).toBe(401);
    expect(got).toHaveLength(0);
  });

  it('stores one event per message and comment, routed by account', async () => {
    const got: InboundEvent[] = [];
    const res = await handleInstagramWebhook(post(body, sign(body)), {
      appSecrets: ['', secret],
      ingest: async (e) => (got.push(e), 'accepted'),
    });
    expect(res.status).toBe(200);
    expect(got.map((e) => [e.provider, e.externalAccountId, e.topic, e.dedupeKey])).toEqual([
      ['meta_instagram', '17841400000000001', 'messages', 'ig:msg:m1'],
      ['meta_instagram', '17841400000000001', 'comments', 'ig:comment:c1'],
    ]);
  });

  it('asks Meta to retry when the database is down', async () => {
    const res = await handleInstagramWebhook(post(body, sign(body)), {
      appSecrets: [secret],
      ingest: async () => {
        throw new Error('db down');
      },
    });
    expect(res.status).toBe(503);
  });
});

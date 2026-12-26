import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { handleAppWebhook } from './app-webhooks';
import type { InboundEvent } from './ingest';

const KEY = 'a1b2c3d4e5'.repeat(4);
const url = `https://go.example.test/webhooks/apps/${KEY}`;
const sha = (v: string) => createHash('sha256').update(v).digest('hex');

describe('app integration webhook', () => {
  const got: InboundEvent[] = [];
  const deps = { ingest: async (e: InboundEvent) => (got.push(e), 'accepted' as const) };

  it('stores the body with hashes of token headers (with and without Bearer), never the token', async () => {
    const r = await handleAppWebhook(
      new Request(url, {
        method: 'POST',
        body: JSON.stringify({ awb: 'A1' }),
        headers: { 'x-api-key': 'nut_abc', authorization: 'Bearer nut_def' },
      }),
      { key: KEY },
      deps,
    );
    expect(r.status).toBe(200);
    expect(got[0]).toMatchObject({
      provider: 'app_webhook',
      externalAccountId: KEY,
      payload: { key: KEY, body: { awb: 'A1' } },
    });
    const tokens = (got[0]!.payload as { token_sha256: string[] }).token_sha256;
    expect(tokens).toEqual(
      expect.arrayContaining([sha('nut_abc'), sha('nut_def'), sha('Bearer nut_def')]),
    );
    expect(JSON.stringify(got[0])).not.toContain('nut_abc');
  });

  it('refuses bad keys, non-JSON and arrays; answers 503 when storing fails', async () => {
    const p = (key: string, body: string) =>
      handleAppWebhook(new Request(url, { method: 'POST', body }), { key }, deps);
    expect((await p('sr' + 'a'.repeat(38), '{}')).status).toBe(404);
    expect((await p(KEY, 'nope')).status).toBe(400);
    expect((await p(KEY, '[1]')).status).toBe(400);
    const failing = await handleAppWebhook(
      new Request(url, { method: 'POST', body: '{}' }),
      { key: KEY },
      {
        ingest: async () => {
          throw new Error('db down');
        },
      },
    );
    expect(failing.status).toBe(503);
  });
});

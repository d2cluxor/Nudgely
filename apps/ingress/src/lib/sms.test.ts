import { describe, expect, it } from 'vitest';
import type { InboundEvent } from './ingest';
import { handleSmsWebhook } from './sms';

const KEY = 'k3yK3yk3yK3yk3yK3yk3yK3y';
const base = `https://go.example.test/webhooks/sms/msg91/${KEY}`;

describe('SMS delivery-report webhook', () => {
  const got: InboundEvent[] = [];
  const deps = { ingest: async (e: InboundEvent) => (got.push(e), 'accepted' as const) };

  it('stores JSON, form and query-string reports under the sender key', async () => {
    const data = JSON.stringify([
      { requestId: 'r1', report: [{ number: '919876543210', status: '1' }] },
    ]);
    const a = await handleSmsWebhook(
      new Request(base, {
        method: 'POST',
        body: JSON.stringify({ data }),
        headers: { 'content-type': 'application/json' },
      }),
      { provider: 'msg91', key: KEY },
      deps,
    );
    expect(a.status).toBe(200);
    expect(got[0]).toMatchObject({
      provider: 'sms_aggregator',
      externalAccountId: KEY,
      topic: 'delivery_report',
      payload: { provider: 'sms_msg91', body: { data } },
    });
    expect(got[0]!.dedupeKey).toMatch(/^dlr:[0-9a-f]{40}$/);
    const b = await handleSmsWebhook(
      new Request(base, {
        method: 'POST',
        body: new URLSearchParams({ data }).toString(),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      }),
      { provider: 'msg91', key: KEY },
      deps,
    );
    expect(b.status).toBe(200);
    expect(got[1]!.payload).toEqual({ provider: 'sms_msg91', body: { data } });
    const c = await handleSmsWebhook(
      new Request(`${base}?requestId=r2&status=9`),
      { provider: 'msg91', key: KEY },
      deps,
    );
    expect(c.status).toBe(200);
    expect(got[2]!.payload).toEqual({
      provider: 'sms_msg91',
      body: { requestId: 'r2', status: '9' },
    });
  });

  it('refuses unknown providers, short keys and empty bodies', async () => {
    const n = got.length;
    expect(
      (
        await handleSmsWebhook(
          new Request(base, { method: 'POST', body: '{}' }),
          { provider: 'twilio', key: KEY },
          deps,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await handleSmsWebhook(
          new Request(base, { method: 'POST', body: '{"a":1}' }),
          { provider: 'msg91', key: 'short' },
          deps,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await handleSmsWebhook(
          new Request(base, { method: 'POST', body: '' }),
          { provider: 'msg91', key: KEY },
          deps,
        )
      ).status,
    ).toBe(400);
    expect(got.length).toBe(n);
  });

  it('answers 503 when the database is down, so the aggregator retries', async () => {
    const r = await handleSmsWebhook(
      new Request(base, { method: 'POST', body: '{"a":1}' }),
      { provider: 'msg91', key: KEY },
      { ingest: async () => Promise.reject(new Error('db down')) },
    );
    expect(r.status).toBe(503);
  });
});

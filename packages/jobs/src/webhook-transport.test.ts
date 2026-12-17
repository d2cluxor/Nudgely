import { describe, expect, it } from 'vitest';
import { httpsWebhookTransport, publicOnlyLookup } from './tasks/webhook-transport';

const lookupOnce = (allowPrivate: boolean, host: string) =>
  new Promise<{ err: NodeJS.ErrnoException | null; address: string }>((resolve) =>
    publicOnlyLookup(allowPrivate)(host, { family: 0 }, (err, address) =>
      resolve({ err, address: String(address) }),
    ),
  );

describe('webhook transport guard', () => {
  it('refuses hosts that resolve to private addresses unless allowed', async () => {
    const refused = await lookupOnce(false, 'localhost');
    expect(refused.err?.code).toBe('EPRIVATE');
    const allowed = await lookupOnce(true, 'localhost');
    expect(allowed.err).toBeNull();
    expect(allowed.address).toMatch(/^(127\.0\.0\.1|::1)$/);
  });

  it('refuses private and non-https addresses before connecting', async () => {
    const send = httpsWebhookTransport();
    const r = await send({ url: 'https://127.0.0.1/x', body: '{}', headers: {} });
    expect(r).toMatchObject({
      status: null,
      error: 'The address must be reachable on the public internet.',
    });
    const h = await send({ url: 'http://example.com/x', body: '{}', headers: {} });
    expect(h.status).toBeNull();
  });
});

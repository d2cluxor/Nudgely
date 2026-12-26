import { createHmac, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AdapterContext } from '@nudgely/core/ports';
import { GoogleRbmProvider, parseRbmSecret, verifyRbmSignature } from './google-rbm';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const secret = JSON.stringify({
  serviceAccount: {
    client_email: 'rbm@proj.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    token_uri: 'https://oauth.test/token',
  },
  clientToken: 'client-token-123',
});
const ctx: AdapterContext = {
  workspaceId: 'w',
  channelAccountId: 'a',
  requestId: 'r',
  credentials: { use: (fn) => fn(Buffer.from(secret)) },
};

function fakeFetch(routes: Record<string, (init: RequestInit, url: string) => Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const key = Object.keys(routes).find((k) => `${init.method} ${url}`.startsWith(k));
    return key ? routes[key]!(init, url) : new Response('nope', { status: 500 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('Google RBM', () => {
  it('parses the key file and checks signatures', () => {
    expect(parseRbmSecret(secret)?.clientToken).toBe('client-token-123');
    expect(parseRbmSecret('{"serviceAccount":{}}')).toBeNull();
    const data = Buffer.from('{"agentId":"a@rbm.goog"}');
    const sig = createHmac('sha512', 'client-token-123').update(data).digest('base64');
    expect(verifyRbmSignature(data, sig, 'client-token-123')).toBe(true);
    expect(verifyRbmSignature(data, sig, 'other-token')).toBe(false);
    expect(verifyRbmSignature(data, null, 'client-token-123')).toBe(false);
  });

  it('gets a token once, checks capabilities, sends and revokes', async () => {
    const { f, calls } = fakeFetch({
      'POST https://oauth.test/token': () =>
        Response.json({ access_token: 'tok', expires_in: 3600 }),
      'GET https://rbm.test/v1/phones/%2B919800000001/capabilities': () =>
        Response.json({ features: ['RICHCARD_STANDALONE', 'ACTION_OPEN_URL'] }),
      'GET https://rbm.test/v1/phones/%2B919800000002/capabilities': () =>
        new Response('{}', { status: 404 }),
      'POST https://rbm.test/v1/phones/%2B919800000001/agentMessages': () =>
        Response.json({ name: 'x' }),
      'DELETE https://rbm.test/v1/phones/%2B919800000001/agentMessages/m1': () =>
        new Response('{}', { status: 200 }),
      'DELETE https://rbm.test/v1/phones/%2B919800000001/agentMessages/m2': () =>
        new Response('{}', { status: 404 }),
    });
    const p = new GoogleRbmProvider({ baseUrl: 'https://rbm.test', fetch: f });
    expect(await p.reachable(ctx, 'a@rbm.goog', '+919800000001')).toEqual({
      reachable: true,
      richCards: true,
    });
    expect(await p.reachable(ctx, 'a@rbm.goog', '+919800000002')).toEqual({
      reachable: false,
      richCards: false,
    });
    expect(
      await p.send(ctx, {
        agentId: 'a@rbm.goog',
        to: '+919800000001',
        messageId: 'm1',
        body: { contentMessage: { text: 'hi' } },
      }),
    ).toEqual({ providerMessageId: 'm1' });
    expect(await p.revoke(ctx, 'a@rbm.goog', '+919800000001', 'm1')).toBe('revoked');
    expect(await p.revoke(ctx, 'a@rbm.goog', '+919800000001', 'm2')).toBe('delivered');
    expect(calls.filter((c) => c.url.includes('oauth')).length).toBe(1);
    const send = calls.find((c) => c.init.method === 'POST' && c.url.includes('agentMessages'))!;
    expect(send.url).toContain('messageId=m1');
    expect(send.url).toContain('agentId=a%40rbm.goog');
    expect((send.init.headers as Record<string, string>).authorization).toBe('Bearer tok');
    const assertion = new URLSearchParams(String(calls[0]!.init.body)).get('assertion')!;
    expect(
      JSON.parse(Buffer.from(assertion.split('.')[1]!, 'base64url').toString()).scope,
    ).toContain('rcsbusinessmessaging');
  });

  it('maps errors and checks credentials', async () => {
    const { f } = fakeFetch({
      'POST https://oauth.test/token': () => new Response('{}', { status: 400 }),
    });
    const p = new GoogleRbmProvider({ baseUrl: 'https://rbm.test', fetch: f });
    expect(await p.checkCredentials(secret, 'a@rbm.goog')).toEqual({
      ok: false,
      error: 'token_400',
    });
    expect(await p.checkCredentials('nope', 'a@rbm.goog')).toEqual({
      ok: false,
      error: 'bad_key_file',
    });
    await expect(p.reachable(ctx, 'a@rbm.goog', '+919800000001')).rejects.toMatchObject({
      kind: 'auth_expired',
    });
  });
});

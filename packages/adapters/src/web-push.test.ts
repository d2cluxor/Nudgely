import { createECDH, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decryptPushPayload, generateVapidKeys, verifyVapidAuthorization } from '@nudgely/crypto';
import { webPushConfigFromEnv, webPushSender } from './web-push';

describe('web push sender', () => {
  const k = generateVapidKeys();
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  const auth = randomBytes(16);
  const sub = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/xyz',
    p256dh: ua.getPublicKey().toString('base64url'),
    auth: auth.toString('base64url'),
  };
  const payload = {
    title: 'Meera · Chai Co',
    body: 'New message',
    url: '/w/chai/inbox?c=1',
    tag: 'chat-1',
  };

  it('reads config from env, refusing broken keys and dev origins in production', () => {
    expect(webPushConfigFromEnv({})).toBeNull();
    expect(
      webPushConfigFromEnv({
        VAPID_PUBLIC_KEY: generateVapidKeys().publicKey,
        VAPID_PRIVATE_KEY: k.privateKey,
      }),
    ).toBeNull();
    const env = {
      VAPID_PUBLIC_KEY: k.publicKey,
      VAPID_PRIVATE_KEY: k.privateKey,
      PUSH_DEV_ORIGINS: 'http://localhost:3998,https://evil.test',
    };
    expect(webPushConfigFromEnv(env)?.extraOrigins).toEqual(['http://localhost:3998']);
    expect(webPushConfigFromEnv({ ...env, NODE_ENV: 'production' })?.extraOrigins).toEqual([]);
  });

  it('posts an encrypted, signed message and reports the status only', async () => {
    const cfg = webPushConfigFromEnv({
      VAPID_PUBLIC_KEY: k.publicKey,
      VAPID_PRIVATE_KEY: k.privateKey,
      VAPID_SUBJECT: 'mailto:ops@example.test',
    })!;
    let seen: { url: string; init: RequestInit } | null = null;
    const send = webPushSender(cfg, {
      fetchImpl: (async (url: string, init: RequestInit) => {
        seen = { url, init };
        return new Response(null, { status: 201 });
      }) as unknown as typeof fetch,
    });
    expect(await send(sub, payload)).toEqual({ status: 201 });
    const h = seen!.init.headers as Record<string, string>;
    expect(verifyVapidAuthorization(h.Authorization!)?.aud).toBe('https://fcm.googleapis.com');
    expect(h.Topic).toBe('chat-1');
    expect(seen!.init.redirect).toBe('manual');
    const plain = decryptPushPayload(
      Buffer.from(seen!.init.body as Uint8Array),
      ua.getPrivateKey(),
      auth,
    );
    expect(JSON.parse(plain.toString())).toEqual(payload);
    // Never calls a host outside the push services.
    expect(await send({ ...sub, endpoint: 'https://169.254.169.254/x' }, payload)).toEqual({
      status: 400,
      error: 'endpoint_not_allowed',
    });
    const gone = webPushSender(cfg, {
      fetchImpl: (async () => new Response('bye', { status: 410 })) as unknown as typeof fetch,
    });
    expect(await gone(sub, payload)).toEqual({ status: 410, error: 'http_410' });
    const down = webPushSender(cfg, {
      fetchImpl: (async () => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch,
    });
    expect(await down(sub, payload)).toEqual({ status: 0, error: 'network' });
  });
});

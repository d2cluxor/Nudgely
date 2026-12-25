import { createECDH, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildPushRequest,
  decryptPushPayload,
  encryptPushPayload,
  generateVapidKeys,
  isValidVapidKeyPair,
  vapidAuthorization,
  verifyVapidAuthorization,
} from './web-push';

const u = (s: string) => Buffer.from(s, 'base64url');

describe('web push', () => {
  it('matches the RFC 8291 Appendix A example', () => {
    const out = encryptPushPayload(
      'When I grow up, I want to be a watermelon',
      {
        p256dh:
          'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg',
      },
      {
        salt: u('DGv6ra1nlYgDCS1FRnbzlw'),
        asPrivateKey: u('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'),
      },
    );
    expect(out.toString('base64url')).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    );
    expect(
      decryptPushPayload(
        out,
        u('q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94'),
        u('BTBZMqHH6r4Tts7J_aSIgg'),
      ).toString(),
    ).toBe('When I grow up, I want to be a watermelon');
  });

  it('round-trips with fresh keys and refuses oversized or malformed input', () => {
    const ua = createECDH('prime256v1');
    ua.generateKeys();
    const auth = randomBytes(16);
    const sub = {
      p256dh: ua.getPublicKey().toString('base64url'),
      auth: auth.toString('base64url'),
    };
    const msg = JSON.stringify({ title: 'Meera', body: 'Is the kurta in stock?' });
    expect(
      decryptPushPayload(encryptPushPayload(msg, sub), ua.getPrivateKey(), auth).toString(),
    ).toBe(msg);
    expect(() => encryptPushPayload('x'.repeat(4000), sub)).toThrow(/too large/);
    expect(() => encryptPushPayload('hi', { ...sub, auth: 'AAAA' })).toThrow(/auth/);
  });

  it('signs and verifies VAPID tokens', () => {
    const k = generateVapidKeys();
    expect(isValidVapidKeyPair(k.publicKey, k.privateKey)).toBe(true);
    expect(isValidVapidKeyPair(generateVapidKeys().publicKey, k.privateKey)).toBe(false);
    const keys = { ...k, subject: 'mailto:ops@example.test' };
    const h = vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', keys, 1_800_000_000);
    expect(verifyVapidAuthorization(h, 1_800_000_000)).toEqual({
      aud: 'https://fcm.googleapis.com',
      sub: 'mailto:ops@example.test',
      publicKey: k.publicKey,
    });
    expect(verifyVapidAuthorization(h, 1_800_000_000 + 13 * 3600)).toBeNull();
    expect(
      verifyVapidAuthorization(
        h.replace(/k=.*/, `k=${generateVapidKeys().publicKey}`),
        1_800_000_000,
      ),
    ).toBeNull();
    const ua = createECDH('prime256v1');
    ua.generateKeys();
    const req = buildPushRequest(
      {
        endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
        p256dh: ua.getPublicKey().toString('base64url'),
        auth: randomBytes(16).toString('base64url'),
      },
      '{}',
      keys,
      { topic: 'chat-1', urgency: 'high' },
    );
    expect(req.headers).toMatchObject({
      'Content-Encoding': 'aes128gcm',
      TTL: '3600',
      Urgency: 'high',
      Topic: 'chat-1',
    });
  });
});

import { describe, expect, it } from 'vitest';
import { signShopifySessionToken, verifyShopifySessionToken } from './shopify-session';

const secret = 'shpss_test_secret';
const apiKey = 'api-key-123';
const now = Date.UTC(2026, 11, 27, 10, 0, 0);
const t = Math.floor(now / 1000);
const claims = (over: Record<string, unknown> = {}) => ({
  iss: 'https://glow.myshopify.com/admin',
  dest: 'https://glow.myshopify.com',
  aud: apiKey,
  sub: '42',
  exp: t + 60,
  nbf: t - 5,
  iat: t - 5,
  jti: 'j1',
  sid: 's1',
  ...over,
});
const verify = (
  token: string,
  extra: Partial<Parameters<typeof verifyShopifySessionToken>[1]> = {},
) => verifyShopifySessionToken(token, { apiKey, secrets: [secret], now, ...extra });

describe('verifyShopifySessionToken', () => {
  it('accepts a good token and returns the shop', () => {
    const r = verify(signShopifySessionToken(claims(), secret));
    expect(r).toEqual({
      ok: true,
      claims: { shop: 'glow.myshopify.com', userId: '42', sessionId: 's1', exp: t + 60 },
    });
  });

  it('accepts the previous secret during rotation', () => {
    const r = verify(signShopifySessionToken(claims(), 'old'), { secrets: [secret, 'old'] });
    expect(r.ok).toBe(true);
  });

  it('refuses an expired token, allowing a little clock skew', () => {
    expect(verify(signShopifySessionToken(claims({ exp: t - 5 }), secret)).ok).toBe(true);
    expect(verify(signShopifySessionToken(claims({ exp: t - 30 }), secret))).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it('refuses a token that is not valid yet', () => {
    expect(verify(signShopifySessionToken(claims({ nbf: t + 60 }), secret))).toEqual({
      ok: false,
      reason: 'not_yet_valid',
    });
  });

  it('refuses the wrong audience', () => {
    expect(verify(signShopifySessionToken(claims({ aud: 'someone-else' }), secret))).toEqual({
      ok: false,
      reason: 'bad_audience',
    });
  });

  it('refuses the wrong signature and other algorithms', () => {
    expect(verify(signShopifySessionToken(claims(), 'not-our-secret'))).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    const tampered = signShopifySessionToken(claims(), secret).split('.');
    tampered[1] = Buffer.from(
      JSON.stringify(claims({ dest: 'https://evil.myshopify.com' })),
    ).toString('base64url');
    expect(verify(tampered.join('.'))).toEqual({ ok: false, reason: 'bad_signature' });
    expect(verify(signShopifySessionToken(claims(), secret, 'none'))).toEqual({
      ok: false,
      reason: 'bad_alg',
    });
    expect(verify('not.a.jwt!')).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses the wrong shop', () => {
    expect(
      verify(signShopifySessionToken(claims(), secret), { shop: 'other.myshopify.com' }),
    ).toEqual({ ok: false, reason: 'bad_shop' });
    expect(
      verify(signShopifySessionToken(claims({ iss: 'https://other.myshopify.com/admin' }), secret)),
    ).toEqual({ ok: false, reason: 'bad_shop' });
    expect(
      verify(signShopifySessionToken(claims({ dest: 'https://glow.example.com' }), secret)),
    ).toEqual({ ok: false, reason: 'bad_shop' });
  });
});

import { describe, expect, it } from 'vitest';
import { signShopifySessionToken, verifyShopifyExtensionToken } from './shopify-session';

const opts = { apiKey: 'client-1', secrets: ['s1', 's0'] };
const t = Math.floor(Date.now() / 1000);
const tok = (c: Record<string, unknown> = {}, secret = 's1', alg = 'HS256') =>
  signShopifySessionToken(
    {
      dest: 'glow.myshopify.com',
      aud: 'client-1',
      exp: t + 300,
      nbf: t - 1,
      jti: 'j1',
      sub: 'gid://shopify/Customer/9',
      ...c,
    },
    secret,
    alg,
  );

describe('checkout / customer account session tokens', () => {
  it('accepts a valid token (also signed with the previous secret) and reads the claims', () => {
    expect(verifyShopifyExtensionToken(tok(), opts)).toEqual({
      ok: true,
      claims: {
        shop: 'glow.myshopify.com',
        customerGid: 'gid://shopify/Customer/9',
        jti: 'j1',
        exp: t + 300,
      },
    });
    expect(verifyShopifyExtensionToken(tok({ sub: undefined }, 's0'), opts)).toMatchObject({
      ok: true,
      claims: { customerGid: null },
    });
    expect(
      verifyShopifyExtensionToken(tok({ dest: 'https://glow.myshopify.com' }), opts),
    ).toMatchObject({ ok: true });
  });
  it('refuses bad signature, alg, audience, shop, admin tokens and expiry', () => {
    expect(verifyShopifyExtensionToken(tok({}, 'x'), opts)).toMatchObject({
      ok: false,
      reason: 'bad_signature',
    });
    expect(verifyShopifyExtensionToken(tok({}, 's1', 'none'), opts)).toMatchObject({
      ok: false,
      reason: 'bad_alg',
    });
    expect(verifyShopifyExtensionToken(tok({ aud: 'other' }), opts)).toMatchObject({
      ok: false,
      reason: 'bad_audience',
    });
    expect(verifyShopifyExtensionToken(tok({ dest: 'evil.com' }), opts)).toMatchObject({
      ok: false,
      reason: 'bad_shop',
    });
    expect(
      verifyShopifyExtensionToken(tok({ iss: 'https://glow.myshopify.com/admin' }), opts),
    ).toMatchObject({ ok: false, reason: 'bad_shop' });
    expect(verifyShopifyExtensionToken(tok({ exp: t - 60 }), opts)).toMatchObject({
      ok: false,
      reason: 'expired',
    });
    expect(verifyShopifyExtensionToken('a.b', opts)).toMatchObject({
      ok: false,
      reason: 'malformed',
    });
    expect(verifyShopifyExtensionToken(tok(), { ...opts, apiKey: '' })).toMatchObject({
      ok: false,
      reason: 'bad_audience',
    });
  });
});

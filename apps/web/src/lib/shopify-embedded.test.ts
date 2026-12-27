import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
process.env.BETTER_AUTH_SECRET = 'test-secret-for-links';
process.env.SHOPIFY_API_KEY = 'key-1';
process.env.SHOPIFY_API_SECRET = 'shh';

const { adminAppUrl, readShopLink, signShopLink, verifyEmbeddedToken } =
  await import('./shopify-embedded');
const { signShopifySessionToken } = await import('@nudgely/crypto');

describe('embedded Shopify app helpers', () => {
  const shop = 'glow.myshopify.com';

  it('signs a short-lived link to /shopify for one shop', () => {
    const now = Date.now();
    const link = signShopLink(shop, now);
    expect(readShopLink(link, shop, now)).toBe(true);
    expect(readShopLink(link, 'other.myshopify.com', now)).toBe(false);
    expect(readShopLink(link, shop, now + 2 * 3600_000)).toBe(false);
    expect(readShopLink(link.replace(/.$/, link.endsWith('A') ? 'B' : 'A'), shop, now)).toBe(false);
    expect(readShopLink(null, shop, now)).toBe(false);
  });

  it('checks the session token against our key, secret and the shop', () => {
    const t = Math.floor(Date.now() / 1000);
    const token = signShopifySessionToken(
      {
        iss: `https://${shop}/admin`,
        dest: `https://${shop}`,
        aud: 'key-1',
        sub: '1',
        exp: t + 60,
        nbf: t,
      },
      'shh',
    );
    expect(verifyEmbeddedToken(token, shop).ok).toBe(true);
    expect(verifyEmbeddedToken(token, 'other.myshopify.com')).toEqual({
      ok: false,
      reason: 'bad_shop',
    });
  });

  it('links to the app in Shopify admin', () => {
    expect(adminAppUrl(shop)).toBe('https://admin.shopify.com/store/glow/apps/nudgely');
  });
});

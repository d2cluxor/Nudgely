import 'server-only';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { isShopDomain } from '@nudgely/core';
import { verifyShopifySessionToken, type ShopifySessionResult } from '@nudgely/crypto';

/**
 * The embedded Shopify app (/shopify/app). Shopify opens it inside admin with ?shop=&host=&
 * id_token=; the id_token (a session token) is the only proof of who opened it, so every render
 * checks it. Our own cookies are not sent inside Shopify's frame, so anything that needs a
 * Nudgely sign-in opens in a new tab.
 */
export function apiKey(): string {
  return process.env.SHOPIFY_API_KEY ?? '';
}

export function verifyEmbeddedToken(token: string, shop: string): ShopifySessionResult {
  return verifyShopifySessionToken(token, {
    apiKey: apiKey(),
    secrets: [process.env.SHOPIFY_API_SECRET ?? '', process.env.SHOPIFY_API_SECRET_PREVIOUS ?? ''],
    shop,
  });
}

/** Shopify admin's page for this app in a shop (opened at the top level, outside our frame). */
export function adminAppUrl(shop: string): string {
  const store = shop.replace(/\.myshopify\.com$/, '');
  const handle = process.env.SHOPIFY_APP_HANDLE || 'nudgely';
  return `https://admin.shopify.com/store/${encodeURIComponent(store)}/apps/${encodeURIComponent(handle)}`;
}

function key(): string {
  const s = process.env.BETTER_AUTH_SECRET;
  if (!s) throw new Error('BETTER_AUTH_SECRET is not set');
  return s;
}

const LINK_MAX_AGE_S = 3600;
const mac = (body: string) =>
  createHmac('sha256', key()).update(`shopify-link:${body}`).digest('base64url');

/**
 * A short-lived signed link from the embedded app to /shopify (sign in, pick or create the brand
 * to connect). It stands in for Shopify's own signed query, which we do not pass around.
 */
export function signShopLink(shop: string, now = Date.now()): string {
  const body = `${shop}.${Math.floor(now / 1000) + LINK_MAX_AGE_S}`;
  return `${body}.${mac(body)}`;
}

export function readShopLink(link: string | null, shop: string, now = Date.now()): boolean {
  if (!link || !isShopDomain(shop)) return false;
  const i = link.lastIndexOf('.');
  if (i < 0) return false;
  const body = link.slice(0, i);
  const want = Buffer.from(mac(body));
  const got = Buffer.from(link.slice(i + 1));
  if (want.length !== got.length || !timingSafeEqual(want, got)) return false;
  const j = body.lastIndexOf('.');
  const exp = Number(body.slice(j + 1));
  return body.slice(0, j) === shop && Number.isFinite(exp) && exp >= now / 1000;
}

import 'server-only';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { shopifyClient } from '@nudgely/adapters';

/**
 * Shopify OAuth helpers for the web app. The install starts at /api/shopify/install (from the
 * Store page) or at /shopify (when a merchant installs from the Shopify App Store or admin).
 * A signed, short-lived cookie carries the nonce and the workspace across the redirect.
 */
export const STATE_COOKIE = 'nudgely_shopify_state';
const STATE_MAX_AGE_S = 600;

export function shopifyAppConfigured(): boolean {
  return shopifyClient().configured;
}

export function appBaseUrl(): string {
  return (process.env.BETTER_AUTH_URL || 'http://localhost:3000').replace(/\/+$/, '');
}

export function shopifyRedirectUri(): string {
  return `${appBaseUrl()}/api/shopify/callback`;
}

/** Where Shopify sends webhooks (ingress). */
export function shopifyWebhookUrl(): string | null {
  const base = (process.env.INGRESS_PUBLIC_URL || process.env.LINK_BASE_URL || '').replace(
    /\/+$/,
    '',
  );
  return base ? `${base}/webhooks/shopify` : null;
}

/** Ingress address the storefront pixel posts to. */
export function storefrontBaseUrl(): string | null {
  const base = (process.env.INGRESS_PUBLIC_URL || process.env.LINK_BASE_URL || '').replace(
    /\/+$/,
    '',
  );
  return base || null;
}

function key(): string {
  const s = process.env.BETTER_AUTH_SECRET;
  if (!s) throw new Error('BETTER_AUTH_SECRET is not set');
  return s;
}

const sign = (body: string) =>
  createHmac('sha256', key()).update(`shopify-state:${body}`).digest('base64url');

/** A new OAuth state: the nonce goes to Shopify, the signed cookie value stays in the browser. */
export function newState(
  slug: string,
  shop: string,
  from: 'setup' | null = null,
): { nonce: string; cookie: string } {
  const nonce = randomBytes(18).toString('base64url');
  const body = Buffer.from(
    JSON.stringify({
      n: nonce,
      s: slug,
      h: shop,
      t: Math.floor(Date.now() / 1000),
      ...(from ? { f: from } : {}),
    }),
  ).toString('base64url');
  return { nonce, cookie: `${body}.${sign(body)}` };
}

/** Check the cookie against the state Shopify echoed. Returns the workspace slug and shop. */
export function readState(
  cookie: string | undefined,
  nonce: string | null,
): { slug: string; shop: string; from: 'setup' | null } | null {
  if (!cookie || !nonce) return null;
  const [body, mac] = cookie.split('.');
  if (!body || !mac) return null;
  const want = Buffer.from(sign(body));
  const got = Buffer.from(mac);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const v = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
      n: string;
      s: string;
      h: string;
      t: number;
      f?: string;
    };
    if (v.n !== nonce || Date.now() / 1000 - v.t > STATE_MAX_AGE_S) return null;
    return { slug: v.s, shop: v.h, from: v.f === 'setup' ? 'setup' : null };
  } catch {
    return null;
  }
}

export const stateCookieOptions = {
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: process.env.NODE_ENV === 'production',
  path: '/api/shopify',
  maxAge: STATE_MAX_AGE_S,
};

/** Messages for ?shopify_error= on the Store page. */
export const SHOPIFY_ERRORS: Record<string, string> = {
  not_configured:
    'The Shopify app is not set up on this server yet (SHOPIFY_API_KEY and SHOPIFY_API_SECRET).',
  bad_shop: 'That does not look like a Shopify store address. Use the name before .myshopify.com.',
  bad_signature: 'Shopify’s reply could not be verified. Start the connection again.',
  expired: 'The connection took too long or was started in another browser. Start again.',
  denied: 'Access was not granted in Shopify.',
  scopes: 'Shopify did not grant all the access we need. Start again and approve every permission.',
  exists: 'This Shopify store is already connected to another workspace.',
  other_store: 'This workspace is already connected to a different store. Disconnect it first.',
  failed: 'Shopify did not answer as expected. Try again in a minute.',
  forbidden: 'Your role cannot connect a store.',
};

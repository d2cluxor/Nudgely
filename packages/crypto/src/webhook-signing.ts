import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Outbound webhook signatures (doc 06 §6.3):
 *   Nudgely-Signature: t=<unix seconds>,v1=<hex>[,v1=<hex>]
 *   v1 = hex(HMAC-SHA256(endpoint_secret, "{t}.{raw_body}"))
 * During a 24 h secret rotation both the new and old secrets sign (two v1 values).
 * Receivers reject when |now - t| > 300 s.
 */
export const SIGNATURE_HEADER = 'Nudgely-Signature';
export const REPLAY_WINDOW_SECONDS = 300;

function sign(secret: string, t: number, rawBody: string | Buffer): string {
  return createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex');
}

export function signWebhook(
  secrets: string[],
  rawBody: string | Buffer,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  if (secrets.length === 0) throw new Error('signWebhook: at least one secret required');
  return [`t=${nowSeconds}`, ...secrets.map((s) => `v1=${sign(s, nowSeconds, rawBody)}`)].join(',');
}

export function verifyWebhookSignature(
  secret: string,
  header: string,
  rawBody: string | Buffer,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  let t: number | undefined;
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const [k, v] = part.split('=', 2);
    if (k === 't' && v && /^\d+$/.test(v)) t = Number(v);
    else if (k === 'v1' && v) v1.push(v);
  }
  if (t === undefined || Math.abs(nowSeconds - t) > REPLAY_WINDOW_SECONDS) return false;
  const expected = Buffer.from(sign(secret, t, rawBody), 'hex');
  return v1.some((sig) => {
    const got = Buffer.from(sig, 'hex');
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

/** Constant-time check of a hex or base64 HMAC-SHA256 over a raw body (Meta, Shopify, Razorpay ingress). */
export function verifyHmacSha256(
  secret: string,
  rawBody: string | Buffer,
  signature: string,
  encoding: 'hex' | 'base64',
): boolean {
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  const got = Buffer.from(signature, encoding);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/**
 * Shopify OAuth and app-URL requests carry `hmac`: hex HMAC-SHA256 (client secret) of the other
 * query parameters (minus `hmac` and `signature`), sorted by name and written back as a
 * URL-encoded query string (`k=v&k=v`, spaces as %20), the way Shopify's own API library builds
 * it (checked 2 Jan 2027: shopify.dev/docs/apps/build/authentication-authorization/access-tokens/authorization-code-grant
 * and github.com/Shopify/shopify-app-js, lib/utils/hmac-validator.ts). `timestamp` older than
 * `maxAgeSeconds` is refused so a captured link can't be replayed later.
 */
export function verifyShopifyQueryHmac(
  params: URLSearchParams,
  secret: string,
  opts: { now?: number; maxAgeSeconds?: number } = {},
): boolean {
  const hmac = params.get('hmac') ?? '';
  if (!secret || !/^[0-9a-f]{64}$/i.test(hmac)) return false;
  const ts = Number(params.get('timestamp'));
  const now = (opts.now ?? Date.now()) / 1000;
  if (!Number.isFinite(ts) || Math.abs(now - ts) > (opts.maxAgeSeconds ?? 600)) return false;
  const signed = new URLSearchParams(
    [...params.entries()]
      .filter(([k]) => k !== 'hmac' && k !== 'signature')
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const message = signed.toString().replace(/\+/g, '%20');
  return verifyHmacSha256(secret, message, hmac, 'hex');
}

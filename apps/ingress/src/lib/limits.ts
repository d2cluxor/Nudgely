import { hitRateLimitSoft, type Pool, type RateLimitRule } from '@nudgely/db';
import { clientIp, ipBucket } from './client-ip';
import { PAGE_CSP } from './security-headers';

/**
 * Per-address limits on the public endpoints, counted in the shared Postgres limiter. They stop
 * token guessing and floods from one address; nginx keeps its own coarser limit in front.
 * Signed provider webhooks (Meta, Shopify, Razorpay, Resend...) and the Meta-signed Flows
 * endpoint are never limited by address: providers send bursts from shared addresses.
 * A limiter outage (database error) always lets the request through.
 */
export const INGRESS_LIMITS = {
  /** Storefront pixel batches. Generous: many shoppers share one mobile carrier address. */
  storefront: { limit: 300, windowSeconds: 60 },
  /** Payment page views and test payments (the "confirming" page refreshes every 5 seconds). */
  pay: { limit: 120, windowSeconds: 10 * 60 },
  /** Unsubscribe page views and page clicks. */
  unsubscribe: { limit: 60, windowSeconds: 10 * 60 },
  /** RFC 8058 one-click unsubscribes: mail providers send these from shared servers. */
  unsubscribeOneClick: { limit: 1000, windowSeconds: 10 * 60 },
  /** Website pop-up views (G7): many shoppers share one carrier address. */
  popupView: { limit: 600, windowSeconds: 60 },
  /** Website pop-up sign-ups (G7): a person signs up once; this stops floods and number guessing. */
  popupSubmit: { limit: 30, windowSeconds: 10 * 60 },
} satisfies Record<string, RateLimitRule>;

export type IngressLimit = keyof typeof INGRESS_LIMITS;

/** Counts one request from the caller's address; returns seconds to wait when over, else null. */
export async function overLimit(
  pool: Pool,
  name: IngressLimit,
  request: Request,
): Promise<number | null> {
  const found = clientIp(request.headers);
  // No trusted address: outside production (local runs) skip; in production share one bucket,
  // since a missing address means a proxy is misconfigured or bypassed.
  if (!found && (process.env.APP_ENV ?? 'production') !== 'production') return null;
  const ip = found ?? 'unknown-address';
  const r = await hitRateLimitSoft(
    pool,
    `ingress:${name}`,
    ipBucket(ip),
    INGRESS_LIMITS[name],
    (err) =>
      console.error(
        JSON.stringify({
          event: 'ingress.rate_limit_unavailable',
          message: err instanceof Error ? err.message.slice(0, 200) : String(err),
        }),
      ),
  );
  return r.allowed ? null : r.resetSeconds;
}

/** A plain 429 page for the customer pages, in their style. */
export function tooManyPage(seconds: number): Response {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Please wait a moment</title>` +
      `<body style="font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;color:#1a1a1a;line-height:1.5">` +
      `<h1 style="font-size:1.35rem;margin:0 0 .75rem">Please wait a moment</h1><p>Too many requests came from your network. Try again in a few minutes.</p></body></html>`,
    {
      status: 429,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': String(seconds),
        'referrer-policy': 'no-referrer',
        'x-robots-tag': 'noindex',
        'x-frame-options': 'DENY',
        'content-security-policy': PAGE_CSP,
      },
    },
  );
}

/** A 429 for JSON endpoints called from shoppers' browsers (keeps the CORS headers). */
export function tooManyJson(seconds: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: 'rate_limited' }), {
    status: 429,
    headers: {
      ...headers,
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'retry-after': String(seconds),
    },
  });
}

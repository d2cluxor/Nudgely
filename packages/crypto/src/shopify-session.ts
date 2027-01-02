import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Shopify session tokens (embedded apps). Inside Shopify admin, App Bridge hands the app a short
 * JWT (HS256, signed with the app's client secret) and Shopify also adds it to the first page load
 * as `?id_token=`. It says which shop and which staff member opened the app. It lives about one
 * minute, so a few seconds of clock skew are allowed either way.
 *
 * Claims checked: alg HS256, signature, aud = our client id (API key), dest = https://<shop>,
 * iss = https://<shop>/admin, exp and nbf (checked 2 Jan 2027:
 * shopify.dev/docs/apps/build/authentication-authorization/id-tokens).
 */
export interface ShopifySessionClaims {
  /** glow.myshopify.com */
  shop: string;
  /** Shopify staff user id (numeric string) when present. */
  userId: string | null;
  /** Shopify session id. */
  sessionId: string | null;
  exp: number;
}

export type ShopifySessionResult =
  | { ok: true; claims: ShopifySessionClaims }
  | {
      ok: false;
      reason:
        | 'malformed'
        | 'bad_alg'
        | 'bad_signature'
        | 'bad_audience'
        | 'bad_shop'
        | 'expired'
        | 'not_yet_valid';
    };

const SHOP_RE = /^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$/;

function b64json(part: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function shopFromUrl(v: unknown, path: '' | '/admin'): string | null {
  if (typeof v !== 'string') return null;
  const m = /^https:\/\/([a-z0-9][a-z0-9-]{0,60}\.myshopify\.com)(\/admin)?\/?$/.exec(v);
  if (!m || (m[2] ?? '') !== path) return null;
  return SHOP_RE.test(m[1]!) ? m[1]! : null;
}

export function verifyShopifySessionToken(
  token: string,
  opts: {
    apiKey: string;
    /** Current client secret first; during rotation also the previous one. */
    secrets: string[];
    /** Milliseconds since the epoch. */
    now?: number;
    skewSeconds?: number;
    /** When set, the token must be for this shop. */
    shop?: string;
  },
): ShopifySessionResult {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p)))
    return { ok: false, reason: 'malformed' };
  const [h, p, sig] = parts as [string, string, string];
  const header = b64json(h);
  const payload = b64json(p);
  if (!header || !payload) return { ok: false, reason: 'malformed' };
  if (header.alg !== 'HS256') return { ok: false, reason: 'bad_alg' };

  const got = Buffer.from(sig, 'base64url');
  const signedBy = opts.secrets.filter(Boolean).some((secret) => {
    const want = createHmac('sha256', secret).update(`${h}.${p}`).digest();
    return want.length === got.length && timingSafeEqual(want, got);
  });
  if (!signedBy) return { ok: false, reason: 'bad_signature' };

  const aud = payload.aud;
  const audOk = Array.isArray(aud) ? aud.includes(opts.apiKey) : aud === opts.apiKey;
  if (!opts.apiKey || !audOk) return { ok: false, reason: 'bad_audience' };

  const shop = shopFromUrl(payload.dest, '');
  if (!shop || shopFromUrl(payload.iss, '/admin') !== shop || (opts.shop && opts.shop !== shop))
    return { ok: false, reason: 'bad_shop' };

  const now = (opts.now ?? Date.now()) / 1000;
  const skew = opts.skewSeconds ?? 10;
  const exp = Number(payload.exp);
  if (!Number.isFinite(exp) || exp + skew < now) return { ok: false, reason: 'expired' };
  if (payload.nbf !== undefined) {
    const nbf = Number(payload.nbf);
    if (!Number.isFinite(nbf) || nbf - skew > now) return { ok: false, reason: 'not_yet_valid' };
  }
  return {
    ok: true,
    claims: {
      shop,
      userId: typeof payload.sub === 'string' && payload.sub ? payload.sub : null,
      sessionId: typeof payload.sid === 'string' && payload.sid ? payload.sid : null,
      exp,
    },
  };
}

/** Builds a session token the way Shopify does. Tests and the local fake only. */
export function signShopifySessionToken(
  claims: Record<string, unknown>,
  secret: string,
  alg = 'HS256',
): string {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const body = `${enc({ alg, typ: 'JWT' })}.${enc(claims)}`;
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

/**
 * Session tokens from checkout and customer account UI extensions (the thank-you and order
 * status opt-in block). Same HS256 signature and audience as admin tokens, but `dest` is the bare
 * shop domain ("glow.myshopify.com"), `sub` is the customer's GID when they are signed in, and the
 * token must NOT be an admin token (Shopify: reject an `iss` ending in /admin). They live about
 * five minutes (checked 2 Jan 2027:
 * shopify.dev/docs/api/checkout-ui-extensions/2026-10/target-apis/platform-apis/session-token-api).
 */
export interface ShopifyExtensionClaims {
  shop: string;
  /** gid://shopify/Customer/… when the buyer is signed in, else null. */
  customerGid: string | null;
  jti: string | null;
  exp: number;
}

export function verifyShopifyExtensionToken(
  token: string,
  opts: { apiKey: string; secrets: string[]; now?: number; skewSeconds?: number },
):
  | { ok: true; claims: ShopifyExtensionClaims }
  | { ok: false; reason: Exclude<ShopifySessionResult, { ok: true }>['reason'] } {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p)))
    return { ok: false, reason: 'malformed' };
  const [h, p, sig] = parts as [string, string, string];
  const header = b64json(h);
  const payload = b64json(p);
  if (!header || !payload) return { ok: false, reason: 'malformed' };
  if (header.alg !== 'HS256') return { ok: false, reason: 'bad_alg' };
  const got = Buffer.from(sig, 'base64url');
  const signedBy = opts.secrets.filter(Boolean).some((secret) => {
    const want = createHmac('sha256', secret).update(`${h}.${p}`).digest();
    return want.length === got.length && timingSafeEqual(want, got);
  });
  if (!signedBy) return { ok: false, reason: 'bad_signature' };
  const aud = payload.aud;
  const audOk = Array.isArray(aud) ? aud.includes(opts.apiKey) : aud === opts.apiKey;
  if (!opts.apiKey || !audOk) return { ok: false, reason: 'bad_audience' };
  const dest =
    typeof payload.dest === 'string'
      ? payload.dest.replace(/^https:\/\//, '').replace(/\/$/, '')
      : '';
  if (!SHOP_RE.test(dest)) return { ok: false, reason: 'bad_shop' };
  if (typeof payload.iss === 'string' && /\/admin\/?$/.test(payload.iss))
    return { ok: false, reason: 'bad_shop' };
  const now = (opts.now ?? Date.now()) / 1000;
  const skew = opts.skewSeconds ?? 10;
  const exp = Number(payload.exp);
  if (!Number.isFinite(exp) || exp + skew < now) return { ok: false, reason: 'expired' };
  if (payload.nbf !== undefined) {
    const nbf = Number(payload.nbf);
    if (!Number.isFinite(nbf) || nbf - skew > now) return { ok: false, reason: 'not_yet_valid' };
  }
  const sub =
    typeof payload.sub === 'string' && /^gid:\/\/shopify\/Customer\/\d+$/.test(payload.sub)
      ? payload.sub
      : null;
  return {
    ok: true,
    claims: {
      shop: dest,
      customerGid: sub,
      jti: typeof payload.jti === 'string' ? payload.jti.slice(0, 100) : null,
      exp,
    },
  };
}

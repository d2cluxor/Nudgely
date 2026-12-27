import type { RateLimitRule } from '@nudgely/db';

/**
 * Sign-in, sign-up and email limits for Better Auth (lib/auth.ts). Pure values and helpers,
 * so they can be tested without a server.
 *
 * Per address: Better Auth's own limiter keys every request by "address|path" and these rules
 * pick the window; the counts live in our shared Postgres limiter, so every server agrees.
 */
export const AUTH_IP_RULES: Record<string, { window: number; max: number }> = {
  '/sign-in/*': { window: 5 * 60, max: 10 },
  '/sign-up/*': { window: 60 * 60, max: 5 },
  '/request-password-reset': { window: 60 * 60, max: 10 },
  '/forget-password': { window: 60 * 60, max: 10 },
  '/send-verification-email': { window: 60 * 60, max: 10 },
  '/reset-password': { window: 60 * 60, max: 10 },
  '/two-factor/verify-totp': { window: 5 * 60, max: 10 },
  '/two-factor/verify-backup-code': { window: 5 * 60, max: 10 },
  '/two-factor/verify-otp': { window: 5 * 60, max: 10 },
};

/**
 * True when the address in Better Auth's limiter key ("<address>|<path>") is this machine or
 * missing ("no-trusted-ip"). That only happens without our nginx in front: local runs and
 * end-to-end tests, where every request comes from 127.0.0.1.
 */
export function isLocalAddress(limiterKey: string): boolean {
  const address = limiterKey.slice(0, limiterKey.lastIndexOf('|'));
  if (address === 'no-trusted-ip' || address === '::1') return true;
  // Better Auth shortens IPv6 to its /64 network, which turns ::1 into all zeros (not routable).
  return /^127\./.test(address) || /^(0{4}:){7}0{3}[01]$/.test(address);
}

/**
 * The key actually counted for one Better Auth limiter hit, or null to skip it.
 *
 * - Local or missing addresses are skipped only outside production (APP_ENV other than
 *   "production"), so local runs and tests work. In production they share ONE strict bucket:
 *   a missing address means a proxy is misconfigured or bypassed, and must not mean "no limit".
 * - Paths without their own rule are counted under one "*" key per address, so random
 *   /api/auth paths cannot fill the table with new rows.
 */
export function authLimiterKey(limiterKey: string, production: boolean): string | null {
  const cut = limiterKey.lastIndexOf('|');
  const address = limiterKey.slice(0, cut);
  const path = limiterKey.slice(cut + 1);
  if (isLocalAddress(limiterKey)) {
    if (!production) return null;
    return `unknown-address|${ruleFor(path)}`;
  }
  return `${address}|${ruleFor(path)}`;
}

/** The AUTH_IP_RULES key that covers a path ("/sign-in/*" for "/sign-in/email"), or "*". */
export function ruleFor(path: string): string {
  if (AUTH_IP_RULES[path]) return path;
  for (const k of Object.keys(AUTH_IP_RULES))
    if (k.endsWith('/*') && path.startsWith(k.slice(0, -1))) return k;
  return '*';
}

/** Everything else on /api/auth: generous, it only stops floods. */
export const AUTH_DEFAULT_RULE = { window: 60, max: 120 };

/** Per email address or per pending sign-in, checked in Better Auth's "before" hook. */
export const AUTH_KEY_RULES = {
  /**
   * Sign-in attempts for one email from one address, counted BEFORE the password is checked (so
   * parallel guesses cannot slip past): 5 in 15 minutes. Keyed with the address, so a stranger
   * elsewhere cannot lock the real owner out.
   */
  signInEmailAddress: { limit: 5, windowSeconds: 15 * 60 },
  /** All sign-in attempts for one email from anywhere: a ceiling against guessing from many addresses. */
  signInEmail: { limit: 30, windowSeconds: 60 * 60 },
  /** Password reset emails to one address. */
  resetEmail: { limit: 3, windowSeconds: 60 * 60 },
  /** Verification emails to one address. */
  verifyEmail: { limit: 3, windowSeconds: 60 * 60 },
  /** Code attempts for one pending sign-in (or one signed-in session turning two-step on). */
  twoFactor: { limit: 5, windowSeconds: 5 * 60 },
} satisfies Record<string, RateLimitRule>;

export const PASSWORD_RESET_PATHS = new Set(['/request-password-reset', '/forget-password']);

/** Lower-cased, trimmed email, or null when it does not look like one. */
export function normalEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  return s.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(s) ? s : null;
}

/** "a minute", "4 minutes", "an hour": plain words for a wait in seconds. */
export function waitText(seconds: number): string {
  const s = Math.max(1, Math.ceil(seconds));
  if (s <= 60) return 'a minute';
  if (s < 3600) return `${Math.ceil(s / 60)} minutes`;
  const h = Math.ceil(s / 3600);
  return h === 1 ? 'an hour' : `${h} hours`;
}

export function tooManyMessage(seconds: number): string {
  return `Too many attempts. Wait ${waitText(seconds)} and try again.`;
}

/**
 * Better Auth's limiter answers 429 with only X-Retry-After and a generic message. Add the
 * standard Retry-After header and a message that says how long to wait.
 */
export async function withRetryAfter(res: Response): Promise<Response> {
  if (res.status !== 429) return res;
  const headers = new Headers(res.headers);
  const seconds = Number(headers.get('retry-after') ?? headers.get('x-retry-after') ?? '60') || 60;
  headers.set('retry-after', String(Math.max(1, Math.ceil(seconds))));
  let body: Record<string, unknown> = {};
  try {
    body = (await res.clone().json()) as Record<string, unknown>;
  } catch {
    /* not JSON: replace it */
  }
  const generic = !body.message || /^Too many requests/i.test(String(body.message));
  headers.set('content-type', 'application/json');
  headers.delete('content-length');
  return new Response(
    JSON.stringify({
      ...body,
      code: body.code ?? 'TOO_MANY_REQUESTS',
      message: generic ? tooManyMessage(seconds) : body.message,
    }),
    { status: 429, statusText: 'Too Many Requests', headers },
  );
}

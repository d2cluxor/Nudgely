import { resendRoute, verifySvix } from '@nudgely/adapters/resend';
import { withRole, type Pool } from '@nudgely/db';
import type { Ingest } from './ingest';

/**
 * Email on the link domain (BUILD-PLAN A7):
 * - `POST /webhooks/email/resend`: Resend delivery events (Svix-signed). Stored for the worker,
 *   routed to the brand by the sender id tagged on every email.
 * - `/u/<token>`: unsubscribe. GET shows a page with one button (link scanners only GET, so they
 *   never unsubscribe anyone); POST unsubscribes — also what mail apps send for one-click
 *   unsubscribe (RFC 8058, `List-Unsubscribe=One-Click`).
 */
const MAX_BODY_BYTES = 256 * 1024;
const TOKEN_RE = /^[A-Za-z0-9]{24}$/;

export interface ResendWebhookDeps {
  secrets: string[];
  ingest: Ingest;
  now?: () => number;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

export async function handleResendWebhook(
  request: Request,
  deps: ResendWebhookDeps,
): Promise<Response> {
  const log = deps.log ?? (() => undefined);
  if (Number(request.headers.get('content-length') ?? '0') > MAX_BODY_BYTES)
    return json(413, 'payload_too_large');
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return json(413, 'payload_too_large');
  const now = (deps.now ?? Date.now)();
  if (!deps.secrets.filter(Boolean).some((s) => verifySvix(raw, request.headers, s, now))) {
    log('email.bad_signature', { hasSignature: request.headers.has('svix-signature') });
    return json(401, 'invalid_signature');
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return json(400, 'invalid_json');
  }
  const r = resendRoute(payload);
  // Events for emails we did not send (tests from the Resend dashboard, other apps on the key) are acknowledged and dropped.
  if (!r.accountId || !r.dedupeKey || !r.topic) {
    log('email.ignored', { topic: r.topic });
    return Response.json({ received: true, ignored: true });
  }
  try {
    const outcome = await deps.ingest({
      provider: 'resend',
      externalAccountId: r.accountId,
      topic: r.topic,
      dedupeKey: r.dedupeKey,
      headers: { 'svix-id': request.headers.get('svix-id') ?? '' },
      payload,
    });
    log('email.ingested', { topic: r.topic, outcome });
  } catch (err) {
    log('email.ingest_failed', {
      error: err instanceof Error ? err.message.slice(0, 120) : 'error',
    });
    return json(503, 'temporarily_unavailable');
  }
  return Response.json({ received: true });
}

export interface UnsubscribeDeps {
  info(token: string): Promise<{ brand: string; done: boolean } | null>;
  unsubscribe(token: string, via: 'one_click' | 'page'): Promise<{ brand: string } | null>;
}

export function createUnsubscribeDeps(pool: Pool): UnsubscribeDeps {
  return {
    info: (token) =>
      withRole(pool, 'app_ingress', async (db) => {
        const r = await db.query<{ brand: string; done: boolean }>(
          `select brand, done from app.email_unsubscribe_info($1)`,
          [token],
        );
        return r.rows[0] ?? null;
      }),
    unsubscribe: (token, via) =>
      withRole(pool, 'app_ingress', async (db) => {
        const r = await db.query<{ brand: string }>(
          `select brand from app.email_unsubscribe($1, $2)`,
          [token, via],
        );
        return r.rows[0] ?? null;
      }),
  };
}

/** RFC 8058 one-click unsubscribe: what mail apps POST for List-Unsubscribe=One-Click. */
export function isOneClickBody(body: string): boolean {
  return /(^|&)List-Unsubscribe=One-Click(&|$)/.test(body);
}

export async function handleUnsubscribe(
  request: Request,
  token: string,
  deps: UnsubscribeDeps,
  log?: (e: string, f: Record<string, unknown>) => void,
): Promise<Response> {
  if (!TOKEN_RE.test(token)) return NOT_FOUND();
  try {
    if (request.method === 'POST') {
      const body = await request.text();
      const oneClick = isOneClickBody(body);
      const r = await deps.unsubscribe(token, oneClick ? 'one_click' : 'page');
      if (!r) return oneClick ? new Response(null, { status: 404 }) : NOT_FOUND();
      if (oneClick)
        return new Response(null, { status: 200, headers: { 'cache-control': 'no-store' } });
      return new Response(null, {
        status: 303,
        headers: { location: `/u/${token}`, 'cache-control': 'no-store' },
      });
    }
    const info = await deps.info(token);
    if (!info) return NOT_FOUND();
    const brand = esc(info.brand);
    if (info.done)
      return page(
        200,
        'You are unsubscribed',
        `<p>You will not get marketing emails from ${brand} any more. Order emails (like delivery updates) still arrive.</p><p style="color:#666;font-size:.9rem">Changed your mind? Sign up again on ${brand}'s website.</p>`,
      );
    return page(
      200,
      `Unsubscribe from ${info.brand}?`,
      `<p>You will stop getting offers and news from ${brand} by email. Order emails still arrive.</p>` +
        `<form method="post"><button style="font:inherit;padding:.6rem 1.2rem;border:0;border-radius:.5rem;background:#1a1a1a;color:#fff;cursor:pointer">Unsubscribe</button></form>`,
    );
  } catch (err) {
    log?.('unsubscribe_failed', {
      error: err instanceof Error ? err.message.slice(0, 120) : 'error',
    });
    return page(
      503,
      'Please try again',
      '<p>We could not open this page just now. Try again in a minute.</p>',
    );
  }
}

const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex',
  'x-frame-options': 'DENY',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

function page(status: number, title: string, body: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>` +
      `<body style="font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;color:#1a1a1a;line-height:1.5">` +
      `<h1 style="font-size:1.35rem;margin:0 0 .75rem">${esc(title)}</h1>${body}</body></html>`,
    { status, headers: HEADERS },
  );
}
const NOT_FOUND = () =>
  page(
    404,
    'Link not found',
    '<p>This unsubscribe link is not valid. Use the link in the email you got.</p>',
  );
const json = (status: number, code: string) => Response.json({ error: code }, { status });
const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

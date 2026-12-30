import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { withRole, type Pool } from '@nudgely/db';
import type { Ingest } from './ingest';

/**
 * G10 subscriptions and G8 review photos on the link domain.
 *
 * - `POST /webhooks/subscriptions/<razorpay|cashfree|sandbox>/<workspace id>`: the gateway's
 *   webhook. The signature header must be there (else 401), but the ingress has no secrets: the
 *   worker checks the signature with the brand's secret from the vault and applies each gateway
 *   event once. Stored as provider 'razorpay', routed by the workspace id.
 * - `GET /sub/<token>`: where the customer approves UPI Autopay (Razorpay: on to its page;
 *   Cashfree: UPI app links; test subscriptions: an approve button, no money moves).
 * - `GET /m/<file>.<expiry>.<sig>`: a review photo for Judge.me, signed and expiring.
 */
const MAX_BODY_BYTES = 256 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SIGNATURE_HEADERS: Record<string, string[]> = {
  razorpay: ['x-razorpay-signature'],
  cashfree: ['x-webhook-signature', 'x-webhook-timestamp'],
  sandbox: ['x-sandbox-signature'],
};
const KEPT_HEADERS = [
  'x-razorpay-signature',
  'x-razorpay-event-id',
  'x-webhook-signature',
  'x-webhook-timestamp',
  'x-webhook-version',
  'x-sandbox-signature',
];

export interface SubscriptionWebhookDeps {
  ingest: Ingest;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

export async function handleSubscriptionWebhook(
  request: Request,
  params: { gateway: string; workspaceId: string },
  deps: SubscriptionWebhookDeps,
): Promise<Response> {
  const log = deps.log ?? (() => undefined);
  const needed = SIGNATURE_HEADERS[params.gateway];
  if (!needed || !UUID_RE.test(params.workspaceId)) return json(404, 'not_found');
  if (Number(request.headers.get('content-length') ?? '0') > MAX_BODY_BYTES)
    return json(413, 'payload_too_large');
  if (needed.some((h) => !request.headers.get(h))) return json(401, 'signature_missing');
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return json(413, 'payload_too_large');
  try {
    const b = JSON.parse(raw) as unknown;
    if (!b || typeof b !== 'object' || Array.isArray(b)) return json(400, 'invalid_json');
  } catch {
    return json(400, 'invalid_json');
  }
  const headers: Record<string, string> = {};
  for (const h of KEPT_HEADERS) {
    const v = request.headers.get(h);
    if (v && v.length <= 300) headers[h] = v;
  }
  const eventId = headers['x-razorpay-event-id'];
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 40);
  try {
    const outcome = await deps.ingest({
      provider: 'razorpay',
      externalAccountId: params.workspaceId.toLowerCase(),
      topic: 'subscription',
      dedupeKey: `sub:${params.gateway}:${eventId && /^[A-Za-z0-9_-]{1,80}$/.test(eventId) ? eventId : digest}`,
      headers: {},
      payload: { kind: 'subscription_webhook', gateway: params.gateway, raw, headers },
    });
    log('subscription_webhook.ingested', { gateway: params.gateway, outcome });
  } catch (err) {
    log('subscription_webhook.ingest_failed', {
      error: err instanceof Error ? err.message.slice(0, 120) : 'error',
    });
    return json(503, 'temporarily_unavailable');
  }
  return Response.json({ received: true });
}

function json(status: number, error: string) {
  return Response.json({ error }, { status });
}

// ---------------------------------------------------------------------------
// /sub/<token>
// ---------------------------------------------------------------------------
export interface SubPageInfo {
  provider: 'razorpay' | 'cashfree' | 'sandbox';
  test: boolean;
  status: string;
  redirect: string | null;
  links: Record<string, string> | null;
  amount: number;
  plan: string;
  interval_unit: 'day' | 'week' | 'month';
  interval_count: number;
  shop: string;
}
export type SubApproveResult = 'approved' | 'already' | 'not_found';
export interface SubPageDeps {
  lookup(token: string): Promise<SubPageInfo | null>;
  approveTest(token: string): Promise<SubApproveResult>;
}
export const SUB_TOKEN_RE = /^[A-Za-z0-9]{24}$/;

export function createSubPageDeps(pool: Pool): SubPageDeps {
  return {
    lookup: (token) =>
      withRole(pool, 'app_ingress', async (db) => {
        const r = await db.query<{ info: SubPageInfo | null }>(
          'select app.subscription_auth_page($1) as info',
          [token],
        );
        return r.rows[0]?.info ?? null;
      }),
    approveTest: (token) =>
      withRole(pool, 'app_ingress', async (db) => {
        const r = await db.query<{ r: SubApproveResult }>(
          'select app.subscription_test_approve($1) as r',
          [token],
        );
        return r.rows[0]?.r ?? 'not_found';
      }),
  };
}

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
const money = (n: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: n % 1 ? 2 : 0,
  }).format(n);
const every = (unit: string, count: number) =>
  count === 1 ? `every ${unit}` : `every ${count} ${unit}s`;

const HTML_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex',
  'x-frame-options': 'DENY',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

function page(status: number, title: string, body: string, test = false): Response {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>` +
      `<body style="font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;color:#1a1a1a;line-height:1.5">` +
      (test
        ? `<p style="display:inline-block;margin:0 0 1rem;padding:.2rem .6rem;border-radius:999px;background:#fff4d6;color:#7a5200;font-size:.8rem;font-weight:600">Test subscription: no money moves</p>`
        : '') +
      `<h1 style="font-size:1.35rem;margin:0 0 .75rem">${esc(title)}</h1>${body}</body></html>`,
    { status, headers: HTML_HEADERS },
  );
}

const SUB_NOT_FOUND = () =>
  page(404, 'Link not found', '<p>This link is not valid. Check the message it came from.</p>');
const BUTTON =
  'display:block;text-align:center;font:inherit;font-weight:600;padding:.75rem 1.25rem;border:0;border-radius:.5rem;background:#1f5eff;color:#fff;cursor:pointer;width:100%;text-decoration:none;margin:.5rem 0';
const UPI_APPS: Record<string, string> = {
  gpay: 'Google Pay',
  phonepe: 'PhonePe',
  paytm: 'Paytm',
  bhim: 'BHIM',
  web: 'Other UPI app',
  default: 'Open UPI app',
};

export function renderSubPage(token: string, info: SubPageInfo): Response {
  const what = `${esc(info.plan)} from ${esc(info.shop)}: ${esc(money(Number(info.amount)))} ${every(info.interval_unit, info.interval_count)}`;
  if (info.status === 'active')
    return page(
      200,
      'Subscription active',
      `<p>${what}. You can close this page; manage it from WhatsApp any time.</p>`,
      info.test,
    );
  if (info.status !== 'pending_mandate')
    return page(
      410,
      'This link is closed',
      `<p>This subscription is ${esc(info.status.replace('_', ' '))}. Reply in WhatsApp if you need help.</p>`,
      info.test,
    );
  if (info.provider === 'razorpay') {
    if (info.redirect && /^https:\/\//.test(info.redirect))
      return new Response(null, {
        status: 302,
        headers: {
          location: info.redirect,
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
        },
      });
    return page(
      200,
      'Getting your approval page ready',
      `<p>${what}. Try this link again in a minute.</p>`,
    );
  }
  if (info.provider === 'cashfree') {
    const links = Object.entries(info.links ?? {}).filter(([, v]) =>
      /^(upi|tez|phonepe|paytmmp|https):/i.test(v),
    );
    if (!links.length)
      return page(
        200,
        'Getting your approval page ready',
        `<p>${what}. Try this link again in a minute.</p>`,
      );
    return page(
      200,
      'Approve UPI Autopay',
      `<p>${what}.</p><p>Choose your UPI app and approve the mandate with your UPI PIN.</p>` +
        links
          .map(
            ([k, v]) =>
              `<a style="${BUTTON}" href="${esc(v)}">${esc(UPI_APPS[k.toLowerCase()] ?? k)}</a>`,
          )
          .join(''),
    );
  }
  return page(
    200,
    'Approve your subscription',
    `<p>${what}.</p><form method="post" action="/sub/${esc(token)}"><button type="submit" style="${BUTTON}">Approve (test)</button></form>` +
      `<p style="font-size:.85rem;color:#555">This is a test page. With a connected gateway the customer approves UPI Autopay in their UPI app.</p>`,
    true,
  );
}

/** GET shows the page; POST approves a test subscription (POST/redirect/GET). */
export async function handleSubPage(
  request: Request,
  token: string,
  deps: SubPageDeps,
): Promise<Response> {
  if (!SUB_TOKEN_RE.test(token)) return SUB_NOT_FOUND();
  try {
    if (request.method === 'POST') {
      const r = await deps.approveTest(token);
      if (r === 'not_found') return SUB_NOT_FOUND();
      return new Response(null, {
        status: 303,
        headers: { location: `/sub/${token}`, 'cache-control': 'no-store' },
      });
    }
    const info = await deps.lookup(token);
    return info ? renderSubPage(token, info) : SUB_NOT_FOUND();
  } catch {
    return page(
      503,
      'Please try again',
      '<p>We could not open this page just now. Try again in a minute.</p>',
    );
  }
}

// ---------------------------------------------------------------------------
// /m/<file>.<expiry>.<sig>
// ---------------------------------------------------------------------------
export interface PhotoDeps {
  secret: string | null;
  load(fileId: string): Promise<{ bytes: Uint8Array; mime: string | null } | null>;
  now?: () => number;
}
const PHOTO_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(\d{10})\.([0-9a-f]{32})(?:\.(?:jpg|jpeg|png|webp))?$/;
const IMAGE_MIME = /^image\/(jpeg|png|webp)$/;

export function createPhotoDeps(pool: Pool): PhotoDeps {
  return {
    secret: process.env.MEDIA_LINK_SECRET || null,
    load: (fileId) =>
      withRole(pool, 'app_ingress', async (db) => {
        const r = await db.query<{ bytes: Buffer | null; mime: string | null }>(
          'select bytes, mime from app.review_photo($1::uuid)',
          [fileId],
        );
        const row = r.rows[0];
        return row?.bytes ? { bytes: new Uint8Array(row.bytes), mime: row.mime } : null;
      }),
  };
}

export async function handleReviewPhoto(file: string, deps: PhotoDeps): Promise<Response> {
  const notFound = () =>
    new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
  const m = PHOTO_RE.exec(file);
  if (!m || !deps.secret) return notFound();
  const [, id, exp, sig] = m as unknown as [string, string, string, string];
  const now = Math.floor((deps.now ?? Date.now)() / 1000);
  if (Number(exp) < now)
    return new Response('Link expired', { status: 410, headers: { 'cache-control': 'no-store' } });
  const want = createHmac('sha256', deps.secret).update(`${id}.${exp}`).digest('hex').slice(0, 32);
  if (!timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return notFound();
  try {
    const f = await deps.load(id);
    if (!f) return notFound();
    const mime = f.mime && IMAGE_MIME.test(f.mime) ? f.mime : 'image/jpeg';
    return new Response(Buffer.from(f.bytes), {
      status: 200,
      headers: {
        'content-type': mime,
        'cache-control': 'private, max-age=3600',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        'referrer-policy': 'no-referrer',
      },
    });
  } catch {
    return new Response('Try again', { status: 503, headers: { 'cache-control': 'no-store' } });
  }
}

import { withRole, type Pool } from '@nudgely/db';

/**
 * The payment page behind every COD-to-prepaid link (F-11C), `/pay/<token>` on the link domain.
 *
 * - Razorpay links (the merchant connected Razorpay): the page sends the customer on to
 *   Razorpay's payment page. Razorpay sends them back here after paying; we ask the worker for
 *   an early check and show "confirming" until the payment is seen. Payment is only ever taken
 *   from Razorpay's own API, never from the query string.
 * - Test links (no gateway connected): a tester "pays" here without any money moving, and the
 *   journey reacts exactly as it would to a real payment.
 * The token in the URL is the only key; the page shows no personal data.
 */
export interface PayInfo {
  provider?: string;
  test?: boolean;
  redirect?: string | null;
  shop: string;
  order_number: string | null;
  amount: number;
  discount: number;
  currency: string;
  status: 'open' | 'paid' | 'expired' | 'closed';
}
export type PaySettleResult = 'paid' | 'already_paid' | 'expired' | 'closed' | 'not_found';
export interface PayDeps {
  lookup(token: string): Promise<PayInfo | null>;
  settle(token: string): Promise<PaySettleResult>;
  /** The customer is back from the gateway: check this link soon. */
  requestCheck?(token: string): Promise<void>;
}

export const PAY_TOKEN_RE = /^[A-Za-z0-9]{24}$/;

export function createPayDeps(pool: Pool): PayDeps {
  return {
    lookup: (token) =>
      withRole(pool, 'app_ingress', async (db) => {
        const r = await db.query<{ info: PayInfo | null }>(
          'select app.payment_link_page($1) as info',
          [token],
        );
        return r.rows[0]?.info ?? null;
      }),
    settle: (token) =>
      withRole(pool, 'app_ingress', async (db) => {
        const r = await db.query<{ r: PaySettleResult }>(
          'select app.pay_test_payment_link($1) as r',
          [token],
        );
        return r.rows[0]?.r ?? 'not_found';
      }),
    requestCheck: (token) =>
      withRole(pool, 'app_ingress', async (db) => {
        await db.query('select app.request_payment_link_check($1)', [token]);
      }),
  };
}

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

const money = (n: number, currency: string) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: currency || 'INR',
    maximumFractionDigits: n % 1 ? 2 : 0,
  }).format(n);

const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex',
  'x-frame-options': 'DENY',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

function page(
  status: number,
  title: string,
  body: string,
  opts: { test?: boolean; refresh?: { seconds: number; url: string } } = {},
): Response {
  const test = opts.test ?? true;
  const refresh = opts.refresh
    ? `<meta http-equiv="refresh" content="${opts.refresh.seconds};url=${esc(opts.refresh.url)}">`
    : '';
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh}<title>${esc(title)}</title>` +
      `<body style="font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;color:#1a1a1a;line-height:1.5">` +
      (test
        ? `<p style="display:inline-block;margin:0 0 1rem;padding:.2rem .6rem;border-radius:999px;background:#fff4d6;color:#7a5200;font-size:.8rem;font-weight:600">Test payment: no money moves</p>`
        : '') +
      `<h1 style="font-size:1.35rem;margin:0 0 .75rem">${esc(title)}</h1>${body}</body></html>`,
    { status, headers: HEADERS },
  );
}

const NOT_FOUND = () =>
  page(
    404,
    'Payment link not found',
    '<p>This link is not valid. Check the message it came from.</p>',
  );
const UNAVAILABLE = () =>
  page(
    503,
    'Please try again',
    '<p>We could not open this payment just now. Try again in a minute.</p>',
  );

function render(token: string, info: PayInfo, returning = false): Response {
  const order = info.order_number ? `order ${esc(info.order_number)}` : 'your order';
  const shop = esc(info.shop);
  const gateway = Boolean(info.provider && info.provider !== 'test');
  const test = gateway ? Boolean(info.test) : true;
  switch (info.status) {
    case 'paid':
      return page(
        200,
        'Payment received',
        `<p>Thank you. ${shop} has your payment of ${esc(money(info.amount, info.currency))} for ${order}. Nothing is due on delivery.</p>`,
        { test },
      );
    case 'expired':
      return page(
        410,
        'This payment link has expired',
        `<p>You can still pay cash on delivery for ${order}. Nothing else is needed.</p>`,
        { test },
      );
    case 'closed':
      return page(
        410,
        'This payment link is closed',
        `<p>${shop} has closed this link. Nothing is due here.</p>`,
        { test },
      );
    default: {
      if (gateway) {
        if (returning)
          return page(
            200,
            'Confirming your payment',
            `<p>Thank you. We are confirming your payment of ${esc(money(info.amount, info.currency))} with ${shop}. This page updates by itself in a few seconds.</p>` +
              `<p style="font-size:.85rem;color:#555">If you closed the payment page without paying, <a href="/pay/${esc(token)}">open it again</a>.</p>`,
            { test, refresh: { seconds: 5, url: `/pay/${token}?checking=1` } },
          );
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
          'Getting your payment page ready',
          `<p>${shop}: ${esc(money(info.amount, info.currency))} for ${order}. The secure payment page opens in a moment.</p>`,
          { test, refresh: { seconds: 3, url: `/pay/${token}` } },
        );
      }
      const saving =
        info.discount > 0
          ? `<p style="margin:.25rem 0;color:#1d6b35">You save ${esc(money(info.discount, info.currency))} by paying online.</p>`
          : '';
      return page(
        200,
        `Pay for ${order}`,
        `<p style="margin:0">${shop}</p><p style="font-size:2rem;font-weight:700;margin:.5rem 0">${esc(money(info.amount, info.currency))}</p>${saving}` +
          `<form method="post" action="/pay/${esc(token)}" style="margin-top:1.5rem"><button type="submit" style="font:inherit;font-weight:600;padding:.75rem 1.25rem;border:0;border-radius:.5rem;background:#1f5eff;color:#fff;cursor:pointer;width:100%">Pay ${esc(money(info.amount, info.currency))} (test)</button></form>` +
          `<p style="font-size:.85rem;color:#555;margin-top:1rem">This is a test page. A real payment link opens the store's payment gateway instead.</p>`,
      );
    }
  }
}

/** GET shows the link; POST pays it, then shows the result (POST/redirect/GET). */
export async function handlePay(
  request: Request,
  token: string,
  deps: PayDeps,
  log?: (e: string, f: Record<string, unknown>) => void,
): Promise<Response> {
  if (!PAY_TOKEN_RE.test(token)) return NOT_FOUND();
  try {
    if (request.method === 'POST') {
      const r = await deps.settle(token);
      if (r === 'not_found') return NOT_FOUND();
      return new Response(null, {
        status: 303,
        headers: { location: `/pay/${token}`, 'cache-control': 'no-store' },
      });
    }
    const info = await deps.lookup(token);
    if (!info) return NOT_FOUND();
    const q = new URL(request.url).searchParams;
    // Back from the gateway (Razorpay's callback adds razorpay_* parameters; Cashfree's return
    // URL carries our `returned` flag): ask for an early check. What the parameters say is never
    // trusted; the worker asks the gateway's API.
    const back =
      q.has('razorpay_payment_link_id') || q.has('razorpay_payment_id') || q.has('returned');
    if (back && info.status === 'open') await deps.requestCheck?.(token);
    return render(token, info, back || q.get('checking') === '1');
  } catch (err) {
    log?.('pay_page_failed', { error: err instanceof Error ? err.message.slice(0, 120) : 'error' });
    return UNAVAILABLE();
  }
}

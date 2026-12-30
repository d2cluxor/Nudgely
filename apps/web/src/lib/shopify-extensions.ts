import { randomBytes } from 'node:crypto';
import {
  EXTENSION_CORS_HEADERS,
  parseFlowActionRequest,
  parseOptInRequest,
  parseOrderMessageRequest,
  shopifyLegacyId,
  type FlowActionRequest,
  type OptInRequest,
  type OrderMessageRequest,
} from '@nudgely/core';
import {
  verifyHmacSha256,
  verifyShopifyExtensionToken,
  verifyShopifySessionToken,
} from '@nudgely/crypto';
import type {
  FlowActionResult,
  OptInNotice,
  OrderMessageContext,
  ShopifyLinkRef,
} from '@nudgely/db';

/**
 * Endpoints for our Shopify extensions (A5). Each one proves who is calling before anything else:
 *  - POST /api/shopify/flow/action: Shopify Flow action runs, signed with X-Shopify-Hmac-Sha256
 *    (base64 HMAC-SHA256 of the raw body with the app's client secret, like webhooks);
 *  - /api/shopify/extensions/opt-in: the thank-you / order status block, with a checkout or
 *    customer account session token (Authorization: Bearer);
 *  - /api/shopify/extensions/order-message: the admin order action, with an admin session token
 *    (Shopify adds it to fetch() calls to our app URL).
 * The shop comes from the signature or token, never from the request body alone. Data access is
 * injected (`ShopifyExtDeps`) so the checks can be tested without a database.
 */
export interface ShopifyExtDeps {
  apiKey: string;
  /** Current client secret first, then the previous one during rotation. */
  secrets: string[];
  link(shop: string): Promise<ShopifyLinkRef | null>;
  runFlowAction(link: ShopifyLinkRef, req: FlowActionRequest): Promise<FlowActionResult>;
  notices(
    link: ShopifyLinkRef,
  ): Promise<{ transactional: OptInNotice; marketing: OptInNotice; brand: string }>;
  recordOptIn(
    link: ShopifyLinkRef,
    req: OptInRequest,
    meta: {
      shop: string;
      customerGid: string | null;
      tokenId: string | null;
      userAgent: string | null;
    },
  ): Promise<{ contactId: string; granted: string[]; already: string[] }>;
  orderContext(link: ShopifyLinkRef, orderId: string): Promise<OrderMessageContext>;
  orderMessage(
    link: ShopifyLinkRef,
    req: OrderMessageRequest,
    opts: { preview: boolean; staffUserId: string | null; requestId: string },
  ): Promise<{
    preview: string;
    missing: string[];
    sent?: { status: string; skipReason: string | null; messageId: string | null };
  }>;
  /** False when the caller should slow down. */
  rateLimit(scope: string, key: string): Promise<boolean>;
  /** Errors the handler turns into a 4xx with this message (OptInError, OrderMessageError). */
  userMessage(err: unknown): string | null;
}

const MAX_BODY = 64_000;

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extra,
    },
  });
}
const cors = (status: number, body: unknown) => json(status, body, { ...EXTENSION_CORS_HEADERS });

async function readBody(req: Request): Promise<string | null> {
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY) return null;
  const raw = await req.text();
  return raw.length > MAX_BODY ? null : raw;
}

// -- Flow actions --------------------------------------------------------------------------

/**
 * Flow action runtime endpoint. Shopify's rules: verify the HMAC with the client secret (500 if
 * none is configured), then a body that starts with "{" and is an object (else 401), then a handle
 * that is ours (404). 4xx answers are shown to the merchant (with `message`) and not retried;
 * 5xx and 429 are retried for up to 36 hours.
 */
export async function handleFlowAction(req: Request, deps: ShopifyExtDeps): Promise<Response> {
  const secrets = deps.secrets.filter(Boolean);
  if (!secrets.length) return json(500, { message: 'Nudgely is not set up for Shopify yet.' });
  const raw = await readBody(req);
  if (raw === null) return json(413, { message: 'Request too large.' });
  const sig = req.headers.get('x-shopify-hmac-sha256') ?? '';
  if (!sig || !secrets.some((s) => verifyHmacSha256(s, raw, sig, 'base64')))
    return json(401, { message: 'Invalid signature.' });
  const parsed = parseFlowActionRequest(raw);
  if (!parsed.ok) return json(parsed.status, { message: parsed.message });
  if (!(await deps.rateLimit('shopify_flow', parsed.request.shopDomain)))
    return json(429, { message: 'Too many Nudgely actions at once.' }, { 'retry-after': '30' });
  const link = await deps.link(parsed.request.shopDomain);
  if (!link)
    return json(400, {
      message:
        'This store is not connected to a Nudgely brand. Open the Nudgely app in Shopify admin to connect it.',
    });
  const res = await deps.runFlowAction(link, parsed.request);
  return json(res.status, res.body);
}

// -- Thank-you / order status opt-in -------------------------------------------------------

function bearer(req: Request): string | null {
  const m = /^Bearer\s+([A-Za-z0-9_.-]+)$/.exec(req.headers.get('authorization')?.trim() ?? '');
  return m ? m[1]! : null;
}

async function checkoutCaller(req: Request, deps: ShopifyExtDeps) {
  const token = bearer(req);
  if (!token) return { error: cors(401, { message: 'Missing session token.' }) };
  const v = verifyShopifyExtensionToken(token, { apiKey: deps.apiKey, secrets: deps.secrets });
  if (!v.ok) return { error: cors(401, { message: 'Invalid session token.', reason: v.reason }) };
  const link = await deps.link(v.claims.shop);
  if (!link)
    return {
      error: cors(404, { enabled: false, message: 'This store is not connected to Nudgely.' }),
    };
  return { claims: v.claims, link };
}

/** GET: the words to show (the brand's notices). POST: record what the customer ticked. */
export async function handleOptIn(req: Request, deps: ShopifyExtDeps): Promise<Response> {
  if (req.method === 'OPTIONS')
    return new Response(null, { status: 204, headers: EXTENSION_CORS_HEADERS });
  const c = await checkoutCaller(req, deps);
  if ('error' in c) return c.error!;
  if (req.method === 'GET') {
    const n = await deps.notices(c.link);
    return cors(200, {
      enabled: true,
      brand: n.brand,
      transactional: n.transactional,
      marketing: n.marketing,
    });
  }
  if (req.method !== 'POST') return cors(405, { message: 'Use GET or POST.' });
  if (!(await deps.rateLimit('shopify_optin', `${c.claims.shop}:${c.claims.jti ?? 'none'}`)))
    return cors(429, { message: 'Please wait a moment and try again.' });
  const raw = await readBody(req);
  if (raw === null) return cors(413, { message: 'Request too large.' });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return cors(400, { message: 'Send JSON.' });
  }
  const parsed = parseOptInRequest(body);
  if (!parsed.ok) return cors(400, { message: parsed.message });
  try {
    const r = await deps.recordOptIn(c.link, parsed.value, {
      shop: c.claims.shop,
      customerGid: c.claims.customerGid,
      tokenId: c.claims.jti,
      userAgent: req.headers.get('user-agent'),
    });
    return cors(200, { ok: true, granted: r.granted, already: r.already });
  } catch (err) {
    const msg = deps.userMessage(err);
    if (msg) return cors(400, { message: msg });
    throw err;
  }
}

// -- Admin order action --------------------------------------------------------------------

async function adminCaller(req: Request, deps: ShopifyExtDeps) {
  const token = bearer(req);
  if (!token) return { error: cors(401, { message: 'Missing session token.' }) };
  const v = verifyShopifySessionToken(token, { apiKey: deps.apiKey, secrets: deps.secrets });
  if (!v.ok) return { error: cors(401, { message: 'Invalid session token.', reason: v.reason }) };
  const link = await deps.link(v.claims.shop);
  if (!link)
    return {
      error: cors(404, {
        message: 'This store is not connected to Nudgely. Open the Nudgely app to connect it.',
      }),
    };
  return { claims: v.claims, link };
}

/**
 * GET ?order_id=gid://shopify/Order/…: the customer, their consent and approved templates.
 * POST {order_id, template_id, variables, preview?}: a preview, or the send (through the send gate).
 */
export async function handleOrderMessage(req: Request, deps: ShopifyExtDeps): Promise<Response> {
  if (req.method === 'OPTIONS')
    return new Response(null, { status: 204, headers: EXTENSION_CORS_HEADERS });
  const c = await adminCaller(req, deps);
  if ('error' in c) return c.error!;
  if (req.method === 'GET') {
    const orderId = shopifyLegacyId(new URL(req.url).searchParams.get('order_id'), 'Order');
    if (!orderId) return cors(400, { message: 'order_id is missing.' });
    return cors(200, await deps.orderContext(c.link, orderId));
  }
  if (req.method !== 'POST') return cors(405, { message: 'Use GET or POST.' });
  if (!(await deps.rateLimit('shopify_admin_send', `${c.claims.shop}:${c.claims.userId ?? ''}`)))
    return cors(429, { message: 'Too many messages at once. Wait a minute.' });
  const raw = await readBody(req);
  if (raw === null) return cors(413, { message: 'Request too large.' });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return cors(400, { message: 'Send JSON.' });
  }
  const parsed = parseOrderMessageRequest(body);
  if (!parsed.ok) return cors(400, { message: parsed.message });
  const preview = (body as Record<string, unknown>).preview === true;
  try {
    const r = await deps.orderMessage(c.link, parsed.value, {
      preview,
      staffUserId: c.claims.userId,
      requestId: randomBytes(12).toString('base64url'),
    });
    return cors(200, r);
  } catch (err) {
    const msg = deps.userMessage(err);
    if (msg) return cors(400, { message: msg });
    throw err;
  }
}

import { verifyHmacSha256 } from '@nudgely/crypto';
import type { Ingest } from './ingest';

/**
 * POST /webhooks/shopify (doc 06 §7, doc 10 §11.2). Header names, base64 HMAC of the raw body and
 * "answer 2xx within 5 seconds" (checked 2 Jan 2027: shopify.dev/docs/apps/build/webhooks/verify-deliveries,
 * shopify.dev/docs/apps/build/webhooks/delivery-structure). The 1 MB body cap is our own [EXT-VERIFY]
 * — not in public docs as of 2 Jan 2027: Shopify gives no size cap for classic HTTPS webhooks
 * (HTTPS Events overflow at 5 MB). A 413 makes Shopify retry and, after 8 failures, drop an
 * API-made subscription, so watch for 413s in the logs.
 *  1. Read the raw body (max 1 MB) and verify X-Shopify-Hmac-Sha256 (base64 HMAC-SHA256 with the
 *     app client secret) before parsing anything. Missing or wrong → 401, nothing stored.
 *  2. Route by X-Shopify-Shop-Domain, dedupe by X-Shopify-Webhook-Id, store, answer 200 fast.
 *  3. Database trouble → 503 so Shopify retries.
 */
export const MAX_BODY_BYTES = 1_000_000;
const SHOP_DOMAIN_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
const TOPIC_RE = /^[a-z_]+\/[a-z_]+$/;
const KEPT_HEADERS = [
  'x-shopify-topic',
  'x-shopify-shop-domain',
  'x-shopify-webhook-id',
  'x-shopify-event-id',
  'x-shopify-triggered-at',
  'x-shopify-api-version',
] as const;

export interface ShopifyWebhookDeps {
  /** Current client secret first; during rotation also the previous one. */
  secrets: string[];
  ingest: Ingest;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

export async function handleShopifyWebhook(
  request: Request,
  deps: ShopifyWebhookDeps,
): Promise<Response> {
  const log = deps.log ?? (() => undefined);
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) return problem(413, 'payload_too_large');

  const raw = Buffer.from(await request.arrayBuffer());
  if (raw.length > MAX_BODY_BYTES) return problem(413, 'payload_too_large');

  const signature = request.headers.get('x-shopify-hmac-sha256');
  const validSecrets = deps.secrets.filter(Boolean);
  if (
    !signature ||
    validSecrets.length === 0 ||
    !validSecrets.some((s) => verifyHmacSha256(s, raw, signature, 'base64'))
  ) {
    log('shopify.bad_signature', { hasSignature: Boolean(signature) });
    return problem(401, 'invalid_signature');
  }

  const shop = request.headers.get('x-shopify-shop-domain')?.toLowerCase() ?? '';
  const topic = request.headers.get('x-shopify-topic') ?? '';
  const webhookId = request.headers.get('x-shopify-webhook-id') ?? '';
  if (!SHOP_DOMAIN_RE.test(shop) || !TOPIC_RE.test(topic) || !webhookId) {
    return problem(400, 'missing_or_invalid_headers');
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    return problem(400, 'invalid_json');
  }

  const headers: Record<string, string> = {};
  for (const name of KEPT_HEADERS) {
    const v = request.headers.get(name);
    if (v) headers[name] = v;
  }

  try {
    const outcome = await deps.ingest({
      provider: 'shopify',
      externalAccountId: shop,
      topic,
      dedupeKey: webhookId,
      headers,
      payload,
    });
    log('shopify.ingested', { outcome, topic });
    return Response.json({ received: true });
  } catch (err) {
    log('shopify.ingest_failed', {
      topic,
      error: err instanceof Error ? err.message : String(err),
    });
    return problem(503, 'temporarily_unavailable');
  }
}

function problem(status: number, code: string): Response {
  return Response.json({ error: code }, { status });
}

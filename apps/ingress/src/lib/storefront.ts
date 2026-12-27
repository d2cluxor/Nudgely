import type { Ingest, IngestOutcome } from './ingest';

/**
 * POST /storefront/<workspace id>/events: product views, add-to-cart and checkout starts from
 * the store's pixel (F-11E browse abandonment; spike S-3). The pixel runs in shoppers'
 * browsers, so nothing it sends is trusted: fields are checked and trimmed to a fixed shape,
 * product names and links are never taken from it, and the worker only acts on people it can
 * recognise. Two things are decided here, before anything is stored:
 *
 * - A visitor who declined tracking in the store's cookie banner is dropped (AC-11E-05).
 * - A visitor with neither a Shopify customer id nor one of our click tokens is dropped: an
 *   anonymous view can never become a message (AC-11E-04).
 */
export const STOREFRONT_EVENT_NAMES = [
  'product_viewed',
  'product_added_to_cart',
  'checkout_started',
] as const;
export const MAX_BODY_BYTES = 32 * 1024;
export const MAX_EVENTS = 25;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SHOPIFY_ID_RE = /^(?:gid:\/\/shopify\/(?:Customer|Product)\/)?[1-9][0-9]{0,19}$/;

export interface CleanEvent {
  id: string;
  name: (typeof STOREFRONT_EVENT_NAMES)[number];
  occurred_at: string;
  customer_id: string | null;
  click_token: string | null;
  product_id: string | null;
  consent: { analytics: boolean | null; marketing: boolean | null };
}

type Skip = 'invalid' | 'declined' | 'unidentified';

const bool = (v: unknown) => (typeof v === 'boolean' ? v : null);
const shopifyId = (v: unknown) => {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  return SHOPIFY_ID_RE.test(s) ? s : null;
};

/** One raw event → the stored shape, or why it is not stored. */
export function cleanEvent(raw: unknown): CleanEvent | Skip {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'invalid';
  const e = raw as Record<string, unknown>;
  if (typeof e.id !== 'string' || !ID_RE.test(e.id)) return 'invalid';
  if (!(STOREFRONT_EVENT_NAMES as readonly string[]).includes(String(e.name))) return 'invalid';
  const at = typeof e.occurred_at === 'string' ? Date.parse(e.occurred_at) : Number.NaN;
  if (Number.isNaN(at) || at > Date.now() + 5 * 60_000 || at < Date.now() - 7 * 86_400_000)
    return 'invalid';
  const consent =
    e.consent && typeof e.consent === 'object' ? (e.consent as Record<string, unknown>) : {};
  const analytics = bool(consent.analytics);
  const marketing = bool(consent.marketing);
  if (e.consent === false || analytics === false || marketing === false) return 'declined';
  const customer = shopifyId(e.customer_id);
  const token =
    typeof e.click_token === 'string' && /^[A-Za-z0-9]{10}$/.test(e.click_token)
      ? e.click_token
      : null;
  if (!customer && !token) return 'unidentified';
  const product = shopifyId(e.product_id);
  if (e.name === 'product_viewed' && !product) return 'invalid';
  return {
    id: e.id,
    name: e.name as CleanEvent['name'],
    occurred_at: new Date(at).toISOString(),
    customer_id: customer,
    click_token: token,
    product_id: product,
    consent: { analytics, marketing },
  };
}

export const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '86400',
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

export async function handleStorefrontEvents(
  request: Request,
  workspaceId: string,
  ingest: Ingest,
  log?: (e: string, f: Record<string, unknown>) => void,
): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (!UUID_RE.test(workspaceId)) return json(404, { error: 'not_found' });
  const length = Number(request.headers.get('content-length') ?? 0);
  if (length > MAX_BODY_BYTES) return json(413, { error: 'too_large' });
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return json(413, { error: 'too_large' });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json(400, { error: 'invalid_json' });
  }
  const list = body && typeof body === 'object' ? (body as { events?: unknown }).events : undefined;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_EVENTS)
    return json(400, { error: 'invalid_events' });

  const counts: Record<IngestOutcome | Skip, number> = {
    accepted: 0,
    duplicate: 0,
    unrouted: 0,
    invalid: 0,
    declined: 0,
    unidentified: 0,
  };
  try {
    for (const raw of list) {
      const e = cleanEvent(raw);
      if (typeof e === 'string') {
        counts[e]++;
        continue;
      }
      const outcome = await ingest({
        provider: 'storefront_pixel',
        externalAccountId: workspaceId.toLowerCase(),
        topic: e.name,
        dedupeKey: e.id,
        headers: {},
        payload: e,
      });
      counts[outcome]++;
      if (outcome === 'unrouted') break; // unknown workspace: don't store the rest
    }
  } catch (err) {
    log?.('storefront_ingest_failed', {
      error: err instanceof Error ? err.message.slice(0, 120) : 'error',
    });
    return json(503, { error: 'unavailable' });
  }
  if (counts.unrouted) return json(404, { error: 'not_found' });
  return json(202, counts);
}

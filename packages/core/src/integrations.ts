/**
 * App integrations (BUILD-PLAN C5): Shiprocket, GoKwik, Shopflo and Judge.me.
 *
 * Each brand connects an app in Settings → Integrations and gets one webhook address
 * (`/webhooks/apps/<key>`, the key is 40 lowercase hex characters: Shiprocket refuses addresses
 * that contain "sr", "kr" or "shiprocket", and hex has none of those letters).
 *
 * - Shiprocket (tracking webhook, apidocs.shiprocket.in "Webhooks" and "Tracking statuses"):
 *   the brand pastes our token as the security token; Shiprocket sends it unchanged in
 *   `x-api-key` (or `Authorization`). No signature, no retries, duplicates possible
 *   (dedupe on awb + current_timestamp + status). NDR = shipment status 21 (UNDELIVERED).
 * - Shopflo (abandoned checkout webhook, Shopflo help centre): event `checkout_abandoned`;
 *   no signing documented, so the secret address is the check.
 * - GoKwik (abandoned cart webhook, set up in the GoKwik dashboard or by their team): the
 *   payload is not published, so common field names are read and the event is recorded as
 *   "not used" when no phone/email and checkout link can be found.
 * - Judge.me (`review/created`): signed with JUDGEME-HMAC-SHA256 using the store's private
 *   API token, which we do not hold; the secret address is the check. Payload `{review: {...}}`.
 */

export const INTEGRATION_APPS = [
  'shiprocket',
  'gokwik',
  'shopflo',
  'judgeme',
  'gorgias',
  'freshdesk',
] as const;
export type IntegrationApp = (typeof INTEGRATION_APPS)[number];

export const INTEGRATION_APP_INFO: Record<
  IntegrationApp,
  {
    name: string;
    kind: 'delivery' | 'checkout' | 'reviews' | 'helpdesk';
    summary: string;
    tokenHeader: boolean;
  }
> = {
  shiprocket: {
    name: 'Shiprocket',
    kind: 'delivery',
    summary:
      'Failed delivery attempts (NDR), out for delivery and delivered updates from your courier.',
    tokenHeader: true,
  },
  gokwik: {
    name: 'GoKwik',
    kind: 'checkout',
    summary: 'Abandoned carts from GoKwik checkout, for the cart recovery journey.',
    tokenHeader: false,
  },
  shopflo: {
    name: 'Shopflo',
    kind: 'checkout',
    summary: 'Abandoned checkouts from Shopflo, for the cart recovery journey.',
    tokenHeader: false,
  },
  gorgias: {
    name: 'Gorgias',
    kind: 'helpdesk',
    summary:
      'Turn WhatsApp chats into Gorgias tickets, and message customers when a ticket is opened or resolved.',
    tokenHeader: true,
  },
  freshdesk: {
    name: 'Freshdesk',
    kind: 'helpdesk',
    summary:
      'Turn WhatsApp chats into Freshdesk tickets, and message customers when a ticket is opened or resolved.',
    tokenHeader: true,
  },
  judgeme: {
    name: 'Judge.me',
    kind: 'reviews',
    summary: 'New product reviews: thank happy customers, follow up on unhappy ones.',
    tokenHeader: false,
  },
};

export const INTEGRATION_KEY_RE = /^[0-9a-f]{40}$/;

export function isIntegrationApp(v: unknown): v is IntegrationApp {
  return typeof v === 'string' && (INTEGRATION_APPS as readonly string[]).includes(v);
}

// ---------------------------------------------------------------------------
// Small readers
// ---------------------------------------------------------------------------
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

function str(v: unknown, max = 500): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t && t.toUpperCase() !== 'NA' ? t.slice(0, max) : null;
}

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v.replace(/,/g, ''))))
    return Number(v.replace(/,/g, ''));
  return null;
}

/** First non-empty value at any of the dotted paths. */
function pick(o: Obj, paths: string[]): unknown {
  for (const p of paths) {
    let cur: unknown = o;
    for (const part of p.split('.')) cur = isObj(cur) ? cur[part] : undefined;
    if (cur !== undefined && cur !== null && cur !== '') return cur;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Shiprocket
// ---------------------------------------------------------------------------
export type DeliveryKind =
  'ndr' | 'out_for_delivery' | 'delivered' | 'rto' | 'in_transit' | 'other';

/** Shipment status ids (shipment_status_id / scans sr-status), compared by number. */
const SHIPROCKET_STATUS: Record<number, DeliveryKind> = {
  21: 'ndr', // UNDELIVERED
  17: 'out_for_delivery',
  7: 'delivered',
  23: 'delivered', // PARTIAL DELIVERED
  9: 'rto', // RTO INITIATED
  6: 'in_transit', // SHIPPED
  18: 'in_transit',
  42: 'in_transit', // PICKED UP
};

export const DELIVERY_KIND_LABELS: Record<DeliveryKind, string> = {
  ndr: 'Delivery attempt failed',
  out_for_delivery: 'Out for delivery',
  delivered: 'Delivered',
  rto: 'Returning to you (RTO)',
  in_transit: 'In transit',
  other: 'Other update',
};

/** Shopify-style shipment status we keep on the fulfilment for each kind. */
export const DELIVERY_SHIPMENT_STATUS: Partial<Record<DeliveryKind, string>> = {
  out_for_delivery: 'out_for_delivery',
  delivered: 'delivered',
  ndr: 'attempted_delivery',
  in_transit: 'in_transit',
  rto: 'failure',
};

export interface DeliveryUpdate {
  awb: string;
  orderRef: string | null;
  courier: string | null;
  statusId: number | null;
  statusLabel: string | null;
  kind: DeliveryKind;
  reason: string | null;
  reasonCode: string | null;
  attempts: number | null;
  etd: string | null;
  at: string | null;
  isTest: boolean;
  dedupeParts: string[];
}

export function parseShiprocketWebhook(
  body: unknown,
): { ok: true; update: DeliveryUpdate } | { ok: false; reason: string } {
  if (!isObj(body)) return { ok: false, reason: 'not_an_object' };
  const awb = str(body.awb, 60);
  if (!awb) return { ok: false, reason: 'missing_awb' };
  const statusId = num(body.shipment_status_id);
  const kind = (statusId != null && SHIPROCKET_STATUS[statusId]) || 'other';
  const at = str(body.current_timestamp, 40);
  return {
    ok: true,
    update: {
      awb,
      orderRef: str(body.order_id, 80),
      courier: str(body.courier_name, 80),
      statusId,
      statusLabel: str(body.shipment_status, 60) ?? str(body.current_status, 60),
      kind,
      reason: str(body.undelivered_reason, 200),
      reasonCode: str(body.undelivered_reason_code, 40),
      attempts: num(body.delivery_attempt_count),
      etd: str(body.etd, 40),
      at,
      // The test webhook sent when the address is saved (docs: do not act on it).
      isTest: awb === '123456',
      dedupeParts: [
        'shiprocket',
        awb,
        at ?? '',
        String(statusId ?? ''),
        String(num(body.current_status_id) ?? ''),
      ],
    },
  };
}

/** "2026-12-28 18:00:00" → "28 Dec" (null when it cannot be read). */
export function formatDeliveryDate(v: string | null | undefined): string | null {
  const m = typeof v === 'string' ? /^(\d{4})-(\d{2})-(\d{2})/.exec(v) : null;
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

// ---------------------------------------------------------------------------
// GoKwik / Shopflo abandoned checkouts
// ---------------------------------------------------------------------------
export interface AppCheckout {
  checkoutId: string;
  phone: string | null;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  total: number | null;
  currency: string | null;
  lineItems: Array<{ title: string; quantity: number; price: number | null }>;
  recoveryUrl: string | null;
  abandonedAt: string | null;
}

const CHECKOUT_EVENTS_IGNORED = /order|complete|placed|success|paid/i;

export function parseCheckoutWebhook(
  body: unknown,
):
  | { ok: true; checkout: AppCheckout; event: string | null }
  | { ok: false; reason: string; event: string | null } {
  if (!isObj(body)) return { ok: false, reason: 'not_an_object', event: null };
  // Some senders wrap the cart: { event, data: {...} } / { payload: {...} }.
  const root = isObj(body.data)
    ? { ...body, ...body.data }
    : isObj(body.payload)
      ? { ...body, ...body.payload }
      : body;
  const event = str(
    pick(root, ['event_name', 'event', 'eventName', 'event_type', 'type', 'topic']),
    60,
  );
  if (event && CHECKOUT_EVENTS_IGNORED.test(event) && !/abandon/i.test(event))
    return { ok: false, reason: 'not_an_abandoned_cart', event };

  let recoveryUrl = str(
    pick(root, [
      'abandoned_checkout_url',
      'checkout_url',
      'checkoutURL',
      'checkoutUrl',
      'recovery_url',
      'cart_url',
      'abc_url',
      'abandoned_cart_url',
      'link',
    ]),
    1000,
  );
  const notes = Array.isArray(root.note_attributes) ? root.note_attributes : [];
  if (!recoveryUrl)
    for (const n of notes)
      if (isObj(n) && n.name === 'shopflo_checkout_url') recoveryUrl = str(n.value, 1000);
  if (!recoveryUrl) {
    const tok = str(root.token_id, 1000);
    if (tok && /^https:\/\//.test(tok)) recoveryUrl = tok;
  }
  if (recoveryUrl && !/^https:\/\//i.test(recoveryUrl)) recoveryUrl = null;

  const phone = str(
    pick(root, [
      'phone',
      'customer.phone',
      'phone_number',
      'mobile',
      'customer.mobile',
      'shipping_address.phone',
      'billing_address.phone',
      'customer_phone',
    ]),
    30,
  );
  const email = str(pick(root, ['email', 'customer.email', 'customer_email']), 200);
  const checkoutId = str(
    pick(root, ['checkout_id', 'cart_token', 'cart_id', 'request_id', 'id', 'token', 'session_id']),
    120,
  );
  if (!checkoutId) return { ok: false, reason: 'missing_checkout_id', event };
  if (!phone && !email) return { ok: false, reason: 'no_phone_or_email', event };

  const rawItems = pick(root, ['line_items', 'items', 'products', 'cart.items']);
  const lineItems = (Array.isArray(rawItems) ? rawItems : [])
    .filter(isObj)
    .slice(0, 50)
    .map((li) => ({
      title: str(pick(li, ['title', 'name', 'product_title', 'product_name']), 200) ?? 'Item',
      quantity: Math.max(1, Math.round(num(pick(li, ['quantity', 'qty'])) ?? 1)),
      price: num(pick(li, ['price', 'final_price', 'unit_price'])),
    }));
  const total = num(
    pick(root, ['total_price', 'total', 'cart_value', 'grand_total', 'amount', 'subtotal_price']),
  );
  const tsRaw = pick(root, ['updated_at', 'abandoned_at', 'created_at', 'timestamp']);
  const tsStr = str(tsRaw, 40);
  const abandonedAt =
    typeof tsRaw === 'number'
      ? new Date(tsRaw > 1e12 ? tsRaw : tsRaw * 1000).toISOString()
      : // A time without a zone ("2026-12-26 18:00:00") is India time, not UTC.
        tsStr && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(tsStr)
        ? `${tsStr.replace(' ', 'T')}+05:30`
        : tsStr;
  return {
    ok: true,
    event,
    checkout: {
      checkoutId,
      phone,
      email,
      firstName: str(
        pick(root, [
          'customer.first_name',
          'first_name',
          'customer.firstName',
          'name',
          'customer_name',
        ]),
        80,
      ),
      lastName: str(pick(root, ['customer.last_name', 'last_name', 'customer.lastName']), 80),
      total,
      currency: str(root.currency, 3)?.toUpperCase() ?? null,
      lineItems,
      recoveryUrl,
      abandonedAt:
        abandonedAt && !Number.isNaN(Date.parse(abandonedAt))
          ? new Date(abandonedAt).toISOString()
          : null,
    },
  };
}

// ---------------------------------------------------------------------------
// Judge.me
// ---------------------------------------------------------------------------
export interface ReviewEvent {
  reviewId: string;
  rating: number;
  title: string | null;
  body: string | null;
  reviewerName: string | null;
  reviewerEmail: string | null;
  reviewerPhone: string | null;
  productTitle: string | null;
  productHandle: string | null;
  productExternalId: string | null;
}

export function parseJudgemeWebhook(
  body: unknown,
): { ok: true; review: ReviewEvent } | { ok: false; reason: string } {
  if (!isObj(body)) return { ok: false, reason: 'not_an_object' };
  const r = isObj(body.review) ? body.review : body;
  const reviewId = str(r.id, 60);
  const rating = num(r.rating);
  if (!reviewId) return { ok: false, reason: 'missing_review_id' };
  if (rating == null || rating < 1 || rating > 5) return { ok: false, reason: 'missing_rating' };
  const reviewer = isObj(r.reviewer) ? r.reviewer : {};
  return {
    ok: true,
    review: {
      reviewId,
      rating: Math.round(rating),
      title: str(r.title, 200),
      body: str(r.body, 1000),
      reviewerName:
        str(pick(reviewer, ['name']), 80) ?? str(r.reviewer_name, 80) ?? str(r.name, 80),
      reviewerEmail:
        str(pick(reviewer, ['email']), 200) ?? str(r.reviewer_email, 200) ?? str(r.email, 200),
      reviewerPhone: str(pick(reviewer, ['phone']), 30),
      productTitle: str(r.product_title, 200) ?? str(pick(r, ['product.title']), 200),
      productHandle: str(r.product_handle, 200) ?? str(pick(r, ['product.handle']), 200),
      productExternalId:
        str(r.product_external_id, 40) ?? str(pick(r, ['product.external_id']), 40),
    },
  };
}

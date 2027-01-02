/**
 * Shopify webhook payloads → plain records (doc 03 F-03, FR-SHOP-009). Pure functions only:
 * the worker's normaliser feeds these into the database layer.
 *
 * Field names follow Shopify's REST webhook JSON (checked 2 Jan 2027 for 2026-10:
 * shopify.dev/docs/api/webhooks/2026-10; recheck when the app's webhook version moves). Anything missing or malformed becomes null rather than throwing, except the
 * few fields a record cannot exist without (id, timestamps, total), where the parser returns null
 * and the event is marked failed with a reason.
 */

export const SHOPIFY_TOPICS = [
  'orders/create',
  'orders/updated',
  'orders/paid',
  'orders/cancelled',
  'orders/fulfilled',
  'checkouts/create',
  'checkouts/update',
  'customers/create',
  'customers/update',
  'products/create',
  'products/update',
  'products/delete',
  'fulfillments/create',
  'fulfillments/update',
  'app/uninstalled',
  'app_subscriptions/update',
  'customers/data_request',
  'customers/redact',
  'shop/redact',
] as const;
export type ShopifyTopic = (typeof SHOPIFY_TOPICS)[number];

export type ShopifyKind =
  | 'order'
  | 'checkout'
  | 'customer'
  | 'product'
  | 'product_delete'
  | 'fulfillment'
  | 'app_uninstalled'
  | 'app_subscription'
  | 'customers_data_request'
  | 'customers_redact'
  | 'shop_redact';

export function shopifyTopicKind(topic: string): ShopifyKind | null {
  if (topic.startsWith('orders/'))
    return (SHOPIFY_TOPICS as readonly string[]).includes(topic) ? 'order' : null;
  switch (topic) {
    case 'checkouts/create':
    case 'checkouts/update':
      return 'checkout';
    case 'customers/create':
    case 'customers/update':
      return 'customer';
    case 'products/create':
    case 'products/update':
      return 'product';
    case 'products/delete':
      return 'product_delete';
    case 'fulfillments/create':
    case 'fulfillments/update':
      return 'fulfillment';
    case 'app/uninstalled':
      return 'app_uninstalled';
    case 'app_subscriptions/update':
      return 'app_subscription';
    case 'customers/data_request':
      return 'customers_data_request';
    case 'customers/redact':
      return 'customers_redact';
    case 'shop/redact':
      return 'shop_redact';
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Small readers
// ---------------------------------------------------------------------------
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Obj => (isObj(v) ? v : {});

/** Shopify ids arrive as numbers (REST) or GIDs (`gid://shopify/Order/123`); keep the digits. */
export function shopifyId(v: unknown): string | null {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return String(v);
  if (typeof v === 'string') {
    const m = /^(?:gid:\/\/shopify\/[A-Za-z]+\/)?([0-9]{1,20})$/.exec(v.trim());
    if (m) return m[1]!;
  }
  return null;
}

/**
 * A record's own id. REST payloads carry it twice: `id` as a JSON number, which loses digits
 * past 2^53 once parsed, and `admin_graphql_api_id` as an exact string. Prefer the string.
 */
function recordId(o: Obj): string | null {
  return (
    shopifyId(o.admin_graphql_api_id) ??
    (typeof o.id === 'number' && !Number.isSafeInteger(o.id) ? null : shopifyId(o.id))
  );
}

function str(v: unknown, max = 500): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}

/** Money as Shopify sends it ("1499.00"); rounded to paise, null when not a finite amount. */
export function money(v: unknown): number | null {
  const n =
    typeof v === 'number'
      ? v
      : typeof v === 'string' && /^-?[0-9]+(\.[0-9]+)?$/.test(v.trim())
        ? Number(v)
        : NaN;
  if (!Number.isFinite(n) || Math.abs(n) >= 1e12) return null;
  return Math.round(n * 100) / 100;
}

function time(v: unknown): Date | null {
  if (typeof v !== 'string' || !v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

function currency(v: unknown): string | null {
  return typeof v === 'string' && /^[A-Z]{3}$/.test(v) ? v : null;
}

function tagList(v: unknown): string[] {
  const parts = typeof v === 'string' ? v.split(',') : Array.isArray(v) ? v : [];
  return [
    ...new Set(
      parts.map((t) => (typeof t === 'string' ? t.trim().slice(0, 64) : '')).filter(Boolean),
    ),
  ].slice(0, 50);
}

/** "Shipping amount" lives in a money set: `total_shipping_price_set.shop_money.amount`. */
function shopMoney(v: unknown): number | null {
  return money(obj(obj(v).shop_money).amount);
}

// ---------------------------------------------------------------------------
// Customers and consent
// ---------------------------------------------------------------------------
export type MarketingState = 'granted' | 'withdrawn' | null;

export interface ShopifyMarketing {
  state: MarketingState;
  /** When Shopify recorded the change; falls back to the record's update time. */
  at: Date | null;
  optInLevel: string | null;
}

/**
 * `email_marketing_consent.state`: subscribed → granted; unsubscribed → withdrawn; anything else
 * (not_subscribed, pending, invalid, redacted) says nothing about our ledger (checked 2 Jan 2027:
 * shopify.dev/docs/api/webhooks/2026-10).
 */
export function marketingFrom(v: unknown): ShopifyMarketing {
  const o = obj(v);
  const s = typeof o.state === 'string' ? o.state.toLowerCase() : '';
  return {
    state: s === 'subscribed' ? 'granted' : s === 'unsubscribed' ? 'withdrawn' : null,
    at: time(o.consent_updated_at),
    optInLevel: str(o.opt_in_level, 40),
  };
}

export interface ShopifyCustomer {
  externalId: string;
  email: string | null;
  phone: string | null;
  firstName: string | null;
  lastName: string | null;
  tags: string[];
  emailMarketing: ShopifyMarketing;
  /**
   * Kept for display only. Whether Shopify SMS consent may count as WhatsApp consent is OPEN
   * (doc 07 §8.2); the DEFAULT is no, so it never writes to the WhatsApp ledger.
   */
  smsMarketing: ShopifyMarketing;
  updatedAt: Date | null;
}

export function parseCustomer(v: unknown): ShopifyCustomer | null {
  const c = obj(v);
  const externalId = recordId(c);
  if (!externalId) return null;
  const addr = obj(c.default_address);
  return {
    externalId,
    email: str(c.email, 254),
    phone: str(c.phone, 40) ?? str(addr.phone, 40),
    firstName: str(c.first_name, 100) ?? str(addr.first_name, 100),
    lastName: str(c.last_name, 100) ?? str(addr.last_name, 100),
    tags: tagList(c.tags),
    emailMarketing: marketingFrom(c.email_marketing_consent),
    smsMarketing: marketingFrom(c.sms_marketing_consent),
    updatedAt: time(c.updated_at),
  };
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------
export interface ShopifyLineItem {
  externalLineId: string | null;
  productExternalId: string | null;
  variantExternalId: string | null;
  title: string;
  sku: string | null;
  quantity: number;
  unitPrice: number;
  discountTotal: number;
}

export interface ShopifyOrder {
  externalId: string;
  orderNumber: string | null;
  email: string | null;
  phone: string | null;
  firstName: string | null;
  lastName: string | null;
  customer: ShopifyCustomer | null;
  currency: string | null;
  subtotal: number | null;
  discountTotal: number;
  taxTotal: number;
  shippingTotal: number;
  total: number;
  gateways: string[];
  financialStatus: string | null;
  /** H5: money refunded so far (successful refund transactions), 0 when none. */
  refundedTotal: number;
  fulfillmentStatus: string | null;
  checkoutExternalId: string | null;
  checkoutToken: string | null;
  sourceName: string | null;
  landingSite: string | null;
  referringSite: string | null;
  /** Shopify's order status page for the customer (https only). */
  statusUrl: string | null;
  buyerAcceptsMarketing: boolean | null;
  placedAt: Date;
  cancelledAt: Date | null;
  updatedAt: Date;
  test: boolean;
  lineItems: ShopifyLineItem[];
  /** The merchant's own order tags (e.g. "RTO" on returned parcels). */
  tags: string[];
  /** For the COD address check (C7). Only the result, pincode, city and state are stored. */
  shippingAddress: {
    name: string | null;
    address1: string | null;
    address2: string | null;
    city: string | null;
    province: string | null;
    provinceCode: string | null;
    zip: string | null;
    countryCode: string | null;
    phone: string | null;
  } | null;
}

export function parseOrder(v: unknown): ShopifyOrder | null {
  const o = obj(v);
  const externalId = recordId(o);
  const placedAt = time(o.processed_at) ?? time(o.created_at);
  const total = money(o.total_price);
  if (!externalId || !placedAt || total === null) return null;
  const customer = isObj(o.customer) ? parseCustomer(o.customer) : null;
  const ship = obj(o.shipping_address);
  const bill = obj(o.billing_address);
  const gateways = Array.isArray(o.payment_gateway_names)
    ? o.payment_gateway_names.map((g) => str(g, 100)).filter((g): g is string => Boolean(g))
    : str(o.gateway, 100)
      ? [str(o.gateway, 100)!]
      : [];
  const lineItems: ShopifyLineItem[] = [];
  for (const raw of Array.isArray(o.line_items) ? o.line_items.slice(0, 500) : []) {
    const li = obj(raw);
    const quantity =
      typeof li.quantity === 'number' && Number.isInteger(li.quantity) ? li.quantity : 0;
    const unitPrice = money(li.price);
    if (quantity <= 0 || unitPrice === null) continue;
    lineItems.push({
      externalLineId: shopifyId(li.id),
      productExternalId: shopifyId(li.product_id),
      variantExternalId: shopifyId(li.variant_id),
      title: str(li.title, 300) ?? str(li.name, 300) ?? 'Item',
      sku: str(li.sku, 100),
      quantity,
      unitPrice,
      discountTotal: money(li.total_discount) ?? 0,
    });
  }
  return {
    externalId,
    orderNumber:
      str(o.name, 40) ?? (o.order_number != null ? String(o.order_number).slice(0, 40) : null),
    email: str(o.email, 254) ?? str(o.contact_email, 254) ?? customer?.email ?? null,
    phone: str(o.phone, 40) ?? customer?.phone ?? str(ship.phone, 40) ?? str(bill.phone, 40),
    firstName: customer?.firstName ?? str(ship.first_name, 100) ?? str(bill.first_name, 100),
    lastName: customer?.lastName ?? str(ship.last_name, 100) ?? str(bill.last_name, 100),
    customer,
    currency: currency(o.currency),
    subtotal: money(o.subtotal_price),
    discountTotal: money(o.total_discounts) ?? 0,
    taxTotal: money(o.total_tax) ?? 0,
    shippingTotal: shopMoney(o.total_shipping_price_set) ?? 0,
    total,
    gateways,
    financialStatus: str(o.financial_status, 40),
    refundedTotal: refundedTotal(o.refunds, total, str(o.financial_status, 40)),
    fulfillmentStatus: str(o.fulfillment_status, 40),
    checkoutExternalId: shopifyId(o.checkout_id),
    checkoutToken: str(o.checkout_token, 100),
    sourceName: str(o.source_name, 100),
    landingSite: str(o.landing_site, 2000),
    referringSite: str(o.referring_site, 2000),
    statusUrl: (() => {
      const u = str(o.order_status_url, 2000);
      return u && /^https:\/\//.test(u) ? u : null;
    })(),
    buyerAcceptsMarketing:
      typeof o.buyer_accepts_marketing === 'boolean' ? o.buyer_accepts_marketing : null,
    placedAt,
    cancelledAt: time(o.cancelled_at),
    updatedAt: time(o.updated_at) ?? placedAt,
    test: o.test === true,
    lineItems,
    tags: tagList(o.tags),
    shippingAddress: Object.keys(ship).length
      ? {
          name:
            str(ship.name, 200) ??
            ([str(ship.first_name, 100), str(ship.last_name, 100)].filter(Boolean).join(' ') ||
              null),
          address1: str(ship.address1, 300),
          address2: str(ship.address2, 300),
          city: str(ship.city, 120),
          province: str(ship.province, 120),
          provinceCode: str(ship.province_code, 10),
          zip: str(ship.zip, 20),
          countryCode: str(ship.country_code, 4),
          phone: str(ship.phone, 40),
        }
      : null,
  };
}

/**
 * H5: money refunded on an order, from the REST order payload's `refunds[].transactions[]`
 * (kind "refund", status "success"). A fully refunded order without transaction detail counts as
 * its total. Order webhooks carry `refunds`, each with `transactions` (kind, status, amount)
 * (checked 2 Jan 2027: shopify.dev/docs/api/webhooks/2026-10).
 */
export function refundedTotal(
  refunds: unknown,
  total: number,
  financialStatus: string | null,
): number {
  let sum = 0;
  for (const r of Array.isArray(refunds) ? refunds.slice(0, 200) : []) {
    const txs = (r as { transactions?: unknown })?.transactions;
    for (const t of Array.isArray(txs) ? txs.slice(0, 50) : []) {
      const x = obj(t);
      if (x.kind === 'refund' && (x.status === 'success' || x.status === undefined))
        sum += money(x.amount) ?? 0;
    }
  }
  if (sum === 0 && financialStatus === 'refunded') sum = total;
  return Math.round(Math.min(Math.max(sum, 0), Math.max(total, 0)) * 100) / 100;
}

/**
 * COD by gateway name (FR-SHOP-010): case- and space-insensitive match against the merchant's
 * list, plus anything that literally says "cash on delivery" [EXT-VERIFY common COD app names]
 * — not in public docs as of 2 Jan 2027; gateway names from real Indian COD orders would settle it.
 */
export function isCodOrder(gateways: readonly string[], codNames: readonly string[]): boolean {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[\s_-]+/g, ' ')
      .trim();
  const names = new Set(codNames.map(norm).filter(Boolean));
  return gateways.some((g) => {
    const n = norm(g);
    return names.has(n) || n.includes('cash on delivery');
  });
}

const UTM_KEYS = ['source', 'medium', 'campaign', 'content', 'term', 'id'] as const;

/** utm_* from the landing page path Shopify records (`/collections/x?utm_source=...`). */
export function utmFromLandingSite(landing: string | null): Record<string, string> {
  if (!landing) return {};
  let params: URLSearchParams;
  try {
    params = new URL(landing, 'https://shop.invalid').searchParams;
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const k of UTM_KEYS) {
    const v = params.get(`utm_${k}`)?.trim();
    if (v) out[k] = v.slice(0, 200);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Checkouts
// ---------------------------------------------------------------------------
export interface ShopifyCheckoutLine {
  title: string;
  quantity: number;
  price: number;
  productExternalId: string | null;
  variantExternalId: string | null;
  sku: string | null;
}

export interface ShopifyCheckout {
  externalId: string;
  token: string | null;
  email: string | null;
  phone: string | null;
  firstName: string | null;
  lastName: string | null;
  customer: ShopifyCustomer | null;
  currency: string | null;
  total: number | null;
  lineItems: ShopifyCheckoutLine[];
  recoveryUrl: string | null;
  buyerAcceptsMarketing: boolean | null;
  completedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date;
}

export function parseCheckout(v: unknown): ShopifyCheckout | null {
  const c = obj(v);
  const externalId = recordId(c);
  const updatedAt = time(c.updated_at) ?? time(c.created_at);
  if (!externalId || !updatedAt) return null;
  const customer = isObj(c.customer) ? parseCustomer(c.customer) : null;
  const ship = obj(c.shipping_address);
  const bill = obj(c.billing_address);
  const lineItems: ShopifyCheckoutLine[] = [];
  for (const raw of Array.isArray(c.line_items) ? c.line_items.slice(0, 200) : []) {
    const li = obj(raw);
    const quantity =
      typeof li.quantity === 'number' && Number.isInteger(li.quantity) ? li.quantity : 0;
    const price = money(li.price);
    if (quantity <= 0 || price === null) continue;
    lineItems.push({
      title: str(li.title, 300) ?? 'Item',
      quantity,
      price,
      productExternalId: shopifyId(li.product_id),
      variantExternalId: shopifyId(li.variant_id),
      sku: str(li.sku, 100),
    });
  }
  const recovery = str(c.abandoned_checkout_url, 2000);
  return {
    externalId,
    token: str(c.token, 100),
    email: str(c.email, 254) ?? customer?.email ?? null,
    phone:
      str(c.phone, 40) ??
      str(c.sms_marketing_phone, 40) ??
      customer?.phone ??
      str(ship.phone, 40) ??
      str(bill.phone, 40),
    firstName: customer?.firstName ?? str(ship.first_name, 100) ?? str(bill.first_name, 100),
    lastName: customer?.lastName ?? str(ship.last_name, 100) ?? str(bill.last_name, 100),
    customer,
    currency: currency(c.currency) ?? currency(c.presentment_currency),
    total: money(c.total_price),
    lineItems,
    recoveryUrl: recovery && /^https:\/\//.test(recovery) ? recovery : null,
    buyerAcceptsMarketing:
      typeof c.buyer_accepts_marketing === 'boolean' ? c.buyer_accepts_marketing : null,
    completedAt: time(c.completed_at),
    createdAt: time(c.created_at),
    updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------
export interface ShopifyVariant {
  externalId: string;
  sku: string | null;
  title: string | null;
  price: number | null;
  compareAtPrice: number | null;
  inventoryQuantity: number | null;
  imageUrl: string | null;
}

export interface ShopifyProduct {
  externalId: string;
  title: string;
  handle: string | null;
  productType: string | null;
  vendor: string | null;
  status: string;
  tags: string[];
  imageUrl: string | null;
  priceMin: number | null;
  priceMax: number | null;
  variants: ShopifyVariant[];
  updatedAt: Date | null;
}

function httpsUrl(v: unknown): string | null {
  const s = str(v, 2000);
  return s && /^https:\/\//.test(s) ? s : null;
}

export function parseProduct(v: unknown): ShopifyProduct | null {
  const p = obj(v);
  const externalId = recordId(p);
  const title = str(p.title, 300);
  if (!externalId || !title) return null;
  const images = Array.isArray(p.images) ? p.images.map(obj) : [];
  const imageById = new Map(images.map((i) => [shopifyId(i.id), httpsUrl(i.src)]));
  const variants: ShopifyVariant[] = [];
  for (const raw of Array.isArray(p.variants) ? p.variants.slice(0, 100) : []) {
    const va = obj(raw);
    const id = shopifyId(va.id);
    if (!id) continue;
    variants.push({
      externalId: id,
      sku: str(va.sku, 100),
      title: str(va.title, 200),
      price: money(va.price),
      compareAtPrice: money(va.compare_at_price),
      inventoryQuantity:
        typeof va.inventory_quantity === 'number' && Number.isInteger(va.inventory_quantity)
          ? va.inventory_quantity
          : null,
      imageUrl: imageById.get(shopifyId(va.image_id)) ?? null,
    });
  }
  const prices = variants.map((x) => x.price).filter((x): x is number => x !== null);
  const status = str(p.status, 20)?.toLowerCase() ?? 'active';
  return {
    externalId,
    title,
    handle: str(p.handle, 255),
    productType: str(p.product_type, 255),
    vendor: str(p.vendor, 255),
    status: ['active', 'draft', 'archived'].includes(status) ? status : 'active',
    tags: tagList(p.tags),
    imageUrl:
      httpsUrl(obj(p.image).src) ?? images.map((i) => httpsUrl(i.src)).find(Boolean) ?? null,
    priceMin: prices.length ? Math.min(...prices) : null,
    priceMax: prices.length ? Math.max(...prices) : null,
    variants,
    updatedAt: time(p.updated_at),
  };
}

// ---------------------------------------------------------------------------
// Fulfilments
// ---------------------------------------------------------------------------
export interface ShopifyFulfillment {
  externalId: string;
  orderExternalId: string;
  status: string;
  shipmentStatus: string | null;
  trackingCompany: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  estimatedDeliveryAt: Date | null;
  updatedAt: Date | null;
  /** What is in this parcel: Shopify line item id and quantity (titles come from the order). */
  lineItems: Array<{ lineId: string; quantity: number }>;
}

export function parseFulfillment(v: unknown): ShopifyFulfillment | null {
  const f = obj(v);
  const externalId = recordId(f);
  const orderExternalId = shopifyId(f.order_id);
  if (!externalId || !orderExternalId) return null;
  return {
    externalId,
    orderExternalId,
    status: str(f.status, 40) ?? 'pending',
    shipmentStatus: str(f.shipment_status, 40),
    trackingCompany: str(f.tracking_company, 100),
    trackingNumber:
      str(f.tracking_number, 100) ??
      (Array.isArray(f.tracking_numbers) ? str(f.tracking_numbers[0], 100) : null),
    trackingUrl:
      httpsUrl(f.tracking_url) ??
      (Array.isArray(f.tracking_urls) ? httpsUrl(f.tracking_urls[0]) : null),
    estimatedDeliveryAt: time(f.estimated_delivery_at),
    updatedAt: time(f.updated_at) ?? time(f.created_at),
    lineItems: (Array.isArray(f.line_items) ? f.line_items : [])
      .map((li) => {
        const x = obj(li);
        const lineId = shopifyId(x.id);
        const quantity =
          typeof x.quantity === 'number' && Number.isInteger(x.quantity) && x.quantity > 0
            ? x.quantity
            : 0;
        return lineId && quantity ? { lineId, quantity } : null;
      })
      .filter((x): x is { lineId: string; quantity: number } => x !== null)
      .slice(0, 250),
  };
}

// ---------------------------------------------------------------------------
// Privacy webhooks (mandatory for public apps)
// (checked 2 Jan 2027: shopify.dev/docs/apps/build/compliance/privacy-law-compliance)
// ---------------------------------------------------------------------------
export interface ShopifyPrivacyRequest {
  customerExternalId: string | null;
  email: string | null;
  phone: string | null;
  requestId: string | null;
  orderExternalIds: string[];
}

export function parsePrivacy(v: unknown): ShopifyPrivacyRequest {
  const p = obj(v);
  const c = obj(p.customer);
  const orders = Array.isArray(p.orders_to_redact)
    ? p.orders_to_redact
    : Array.isArray(p.orders_requested)
      ? p.orders_requested
      : [];
  return {
    customerExternalId: shopifyId(c.id),
    email: str(c.email, 254),
    phone: str(c.phone, 40),
    requestId: shopifyId(obj(p.data_request).id),
    orderExternalIds: orders
      .map(shopifyId)
      .filter((x): x is string => Boolean(x))
      .slice(0, 1000),
  };
}

/** Shopify asks apps to act on redact requests within 30 days of receiving them (checked 2 Jan 2027: shopify.dev/docs/apps/build/compliance/privacy-law-compliance). */
export const SHOPIFY_REDACT_DAYS = 30;

// ---------------------------------------------------------------------------
// Sample payloads for the test store (and tests). Shapes mirror real webhooks closely enough
// for the parsers above; they are never sent to Shopify.
// ---------------------------------------------------------------------------
export interface SampleOrderInput {
  id: number;
  phone?: string | null;
  email?: string | null;
  firstName?: string;
  total: number;
  cod?: boolean;
  landingSite?: string | null;
  checkoutToken?: string | null;
  emailMarketing?: boolean;
  cancelled?: boolean;
  cancelledAt?: Date;
  createdAt?: Date;
  /** The order status page, e.g. https://shop.myshopify.com/.../orders/<token> */
  statusUrl?: string | null;
  customerId?: number;
  product?: { id: number; variantId: number; title: string };
  /** Add a second line item (for split-shipment tests); the total is shared between them. */
  twoItems?: boolean;
  /** Shipping address lines (C7 address check); defaults to a complete Pune address. */
  address?: {
    address1?: string | null;
    address2?: string | null;
    city?: string | null;
    provinceCode?: string | null;
    zip?: string | null;
    countryCode?: string | null;
  };
}

export function sampleOrderPayload(i: SampleOrderInput): Record<string, unknown> {
  const at = (i.createdAt ?? new Date()).toISOString();
  const customer = i.customerId
    ? {
        id: i.customerId,
        email: i.email ?? null,
        phone: i.phone ?? null,
        first_name: i.firstName ?? null,
        last_name: null,
        email_marketing_consent: i.emailMarketing
          ? { state: 'subscribed', opt_in_level: 'single_opt_in', consent_updated_at: at }
          : { state: 'not_subscribed', opt_in_level: null, consent_updated_at: null },
        updated_at: at,
      }
    : null;
  const total = i.total.toFixed(2);
  const cancelledAt = i.cancelled ? (i.cancelledAt ?? new Date()).toISOString() : null;
  return {
    id: i.id,
    name: `#${1000 + (i.id % 9000)}`,
    email: i.email ?? null,
    phone: i.phone ?? null,
    currency: 'INR',
    subtotal_price: total,
    total_discounts: '0.00',
    total_tax: '0.00',
    total_price: total,
    total_shipping_price_set: { shop_money: { amount: '0.00', currency_code: 'INR' } },
    payment_gateway_names: [i.cod ? 'Cash on Delivery (COD)' : 'razorpay'],
    financial_status: i.cod ? 'pending' : 'paid',
    fulfillment_status: null,
    checkout_token: i.checkoutToken ?? null,
    source_name: 'web',
    landing_site: i.landingSite ?? '/',
    referring_site: null,
    buyer_accepts_marketing: Boolean(i.emailMarketing),
    created_at: at,
    processed_at: at,
    updated_at: cancelledAt ?? at,
    cancelled_at: cancelledAt,
    order_status_url: i.statusUrl ?? null,
    test: false,
    customer,
    shipping_address: {
      first_name: i.firstName ?? null,
      last_name: null,
      phone: i.phone ?? null,
      address1: i.address
        ? (i.address.address1 ?? null)
        : 'Flat 12, Sunshine Apartments, Baner Road',
      address2: i.address?.address2 ?? null,
      city: i.address ? (i.address.city ?? null) : 'Pune',
      province_code: i.address ? (i.address.provinceCode ?? null) : 'MH',
      zip: i.address ? (i.address.zip ?? null) : '411045',
      country_code: i.address ? (i.address.countryCode ?? 'IN') : 'IN',
    },
    line_items: [
      {
        id: i.id * 10 + 1,
        product_id: i.product?.id ?? null,
        variant_id: i.product?.variantId ?? null,
        title: i.product?.title ?? 'Sample product',
        sku: null,
        quantity: 1,
        price: i.twoItems ? (i.total / 2).toFixed(2) : total,
        total_discount: '0.00',
      },
      ...(i.twoItems
        ? [
            {
              id: i.id * 10 + 2,
              product_id: null,
              variant_id: null,
              title: 'Second sample product',
              sku: null,
              quantity: 1,
              price: (i.total - Number((i.total / 2).toFixed(2))).toFixed(2),
              total_discount: '0.00',
            },
          ]
        : []),
    ],
  };
}

export function sampleCheckoutPayload(i: {
  id: number;
  token: string;
  phone?: string | null;
  email?: string | null;
  firstName?: string;
  total: number;
  updatedAt?: Date;
  acceptsMarketing?: boolean;
  completedAt?: Date | null;
}): Record<string, unknown> {
  const at = (i.updatedAt ?? new Date()).toISOString();
  return {
    id: i.id,
    token: i.token,
    email: i.email ?? null,
    phone: i.phone ?? null,
    currency: 'INR',
    total_price: i.total.toFixed(2),
    buyer_accepts_marketing: Boolean(i.acceptsMarketing),
    abandoned_checkout_url: `https://shop.example/checkouts/${i.token}/recover`,
    created_at: at,
    updated_at: at,
    completed_at: i.completedAt ? i.completedAt.toISOString() : null,
    shipping_address: { first_name: i.firstName ?? null, phone: i.phone ?? null },
    line_items: [
      {
        title: 'Sample product',
        quantity: 1,
        price: i.total.toFixed(2),
        product_id: null,
        variant_id: null,
      },
    ],
  };
}

export interface SampleFulfillmentInput {
  id: number;
  orderId: string;
  shipmentStatus: string | null;
  trackingCompany?: string | null;
  trackingNumber?: string | null;
  trackingUrl?: string | null;
  updatedAt?: Date;
  /** Line items in the parcel (Shopify line item id and quantity); none means not given. */
  lineItems?: Array<{ id: number; quantity: number }>;
}

/** A fulfilments/create or /update webhook body, for the test store. */
export function sampleFulfillmentPayload(i: SampleFulfillmentInput): Record<string, unknown> {
  const at = (i.updatedAt ?? new Date()).toISOString();
  return {
    id: i.id,
    order_id: Number(i.orderId),
    status: 'success',
    shipment_status: i.shipmentStatus,
    tracking_company: i.trackingCompany ?? null,
    tracking_number: i.trackingNumber ?? null,
    tracking_numbers: i.trackingNumber ? [i.trackingNumber] : [],
    tracking_url: i.trackingUrl ?? null,
    tracking_urls: i.trackingUrl ? [i.trackingUrl] : [],
    line_items: (i.lineItems ?? []).map((l) => ({ id: l.id, quantity: l.quantity })),
    created_at: at,
    updated_at: at,
  };
}

/**
 * Shopify app helpers (doc 03 F-03, doc 06 §8, FR-SHOP-001…008). Pure functions: no network, no
 * crypto. The adapter (packages/adapters/shopify.ts) calls the Admin GraphQL API; the OAuth HMAC
 * check lives in @nudgely/crypto.
 *
 * Backfill and reconciliation read the Admin GraphQL API, but the normaliser (shopify.ts) works on
 * Shopify's REST webhook JSON. The mappers below turn GraphQL nodes into that same REST shape, so
 * a backfilled order goes down exactly the path a webhook order does. Field names follow Admin API
 * 2026-10; recheck on each API version bump (checked 2 Jan 2027 against the 2026-10 schema:
 * shopify.dev/docs/api/admin-graphql/2026-10). Still valid but deprecated in 2026-10:
 * Customer.email/phone/emailMarketingConsent/smsMarketingConsent (use defaultEmailAddress /
 * defaultPhoneNumber), Product.featuredImage and ProductVariant.image. Move off them before a
 * later version removes them.
 */

/**
 * The one Admin API version every Shopify call uses (and shopify/shopify.app.toml's webhook
 * api_version). 2026-10 is the latest stable version and is accessible until 16 Oct 2027; move to
 * the next quarterly version before then. Override with SHOPIFY_API_VERSION.
 * Source: https://shopify.dev/docs/api/usage/versioning
 */
export const SHOPIFY_API_VERSION_DEFAULT = '2026-10';

/** SHOPIFY_API_VERSION if it looks like a quarterly version ("2026-10"), else the default. */
export function shopifyApiVersion(override?: string | null): string {
  const v = override?.trim();
  return v && /^20\d{2}-(01|04|07|10)$/.test(v) ? v : SHOPIFY_API_VERSION_DEFAULT;
}

/**
 * Access scopes. write_orders: tag orders and mark COD orders paid after an online payment.
 * write_pixels + read_customer_events: the web pixel for browse abandonment. Orders older than
 * 60 days need read_all_orders, which Shopify grants on request (checked 2 Jan 2027:
 * shopify.dev/docs/api/usage/access-scopes).
 */
export const SHOPIFY_SCOPES = [
  'read_orders',
  'write_orders',
  'read_customers',
  'read_products',
  'read_checkouts',
  'read_fulfillments',
  'write_pixels',
  'read_customer_events',
  // G2: one discount per code pool, with unique codes added in bulk.
  'write_discounts',
] as const;

/** Webhook topics we subscribe to through the API. Privacy (compliance) topics are set in shopify.app.toml. */
export const SHOPIFY_WEBHOOK_TOPICS = [
  'ORDERS_CREATE',
  'ORDERS_UPDATED',
  'ORDERS_PAID',
  'ORDERS_CANCELLED',
  'ORDERS_FULFILLED',
  'CHECKOUTS_CREATE',
  'CHECKOUTS_UPDATE',
  'CUSTOMERS_CREATE',
  'CUSTOMERS_UPDATE',
  'PRODUCTS_CREATE',
  'PRODUCTS_UPDATE',
  'PRODUCTS_DELETE',
  'FULFILLMENTS_CREATE',
  'FULFILLMENTS_UPDATE',
  'APP_UNINSTALLED',
  // Shopify Billing: the merchant approved, declined or cancelled their plan charge.
  'APP_SUBSCRIPTIONS_UPDATE',
] as const;

/** Days of history the first sync reads. */
export const SHOPIFY_BACKFILL_DAYS = 365;
/** Minutes between reconciliation passes (FR-SHOP-008: catch missed webhooks). */
export const SHOPIFY_RECONCILE_MINUTES = 15;

const SHOP_RE = /^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$/;

/**
 * "glow", "glow.myshopify.com", "https://glow.myshopify.com/admin" and
 * "admin.shopify.com/store/glow" all mean glow.myshopify.com. Custom domains can't be resolved
 * without a network call, so they are refused with a hint.
 */
export function normalizeShopDomain(input: string): string | null {
  let s = input.trim().toLowerCase();
  if (!s) return null;
  const admin = /admin\.shopify\.com\/store\/([a-z0-9][a-z0-9-]{0,60})/.exec(s);
  if (admin) return `${admin[1]}.myshopify.com`;
  s = s.replace(/^https?:\/\//, '').split(/[/?#]/)[0]!;
  if (/^[a-z0-9][a-z0-9-]{0,60}$/.test(s)) s = `${s}.myshopify.com`;
  return SHOP_RE.test(s) ? s : null;
}

export function isShopDomain(s: string): boolean {
  return SHOP_RE.test(s);
}

/** Shopify's authorize URL (offline token: no grant_options). */
export function shopifyInstallUrl(input: {
  shop: string;
  clientId: string;
  scopes: readonly string[];
  redirectUri: string;
  state: string;
}): string {
  const q = new URLSearchParams({
    client_id: input.clientId,
    scope: input.scopes.join(','),
    redirect_uri: input.redirectUri,
    state: input.state,
  });
  return `https://${input.shop}/admin/oauth/authorize?${q}`;
}

/** Scopes Shopify granted that we asked for but did not get. */
export function missingScopes(granted: string): string[] {
  const have = new Set(
    granted
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  // write_x implies read_x.
  for (const s of [...have]) if (s.startsWith('write_')) have.add(`read_${s.slice(6)}`);
  return SHOPIFY_SCOPES.filter((s) => !have.has(s));
}

// ---------------------------------------------------------------------------
// GraphQL documents
// ---------------------------------------------------------------------------

const MONEY = 'shopMoney { amount currencyCode }';
const CUSTOMER_FIELDS = `id email phone firstName lastName tags updatedAt
  emailMarketingConsent { marketingState consentUpdatedAt marketingOptInLevel }
  smsMarketingConsent { marketingState consentUpdatedAt marketingOptInLevel }
  defaultAddress { phone firstName lastName }`;

export const SHOP_QUERY = `query Shop { shop { id name currencyCode ianaTimezone myshopifyDomain email } }`;

export const ORDERS_QUERY = `query Orders($first: Int!, $after: String, $query: String) {
  orders(first: $first, after: $after, query: $query, sortKey: UPDATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id name email phone createdAt processedAt updatedAt cancelledAt test currencyCode
      displayFinancialStatus displayFulfillmentStatus paymentGatewayNames sourceName statusPageUrl
      customerAcceptsMarketing discountCodes
      totalPriceSet { ${MONEY} } subtotalPriceSet { ${MONEY} } totalDiscountsSet { ${MONEY} }
      totalTaxSet { ${MONEY} } totalShippingPriceSet { ${MONEY} }
      customer { ${CUSTOMER_FIELDS} }
      shippingAddress { firstName lastName phone }
      billingAddress { firstName lastName phone }
      lineItems(first: 30) {
        nodes { id title name sku quantity variant { id } product { id }
          originalUnitPriceSet { ${MONEY} } totalDiscountSet { ${MONEY} } }
      }
    }
  }
}`;

export const CUSTOMERS_QUERY = `query Customers($first: Int!, $after: String, $query: String) {
  customers(first: $first, after: $after, query: $query, sortKey: UPDATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes { ${CUSTOMER_FIELDS} }
  }
}`;

export const PRODUCTS_QUERY = `query Products($first: Int!, $after: String, $query: String) {
  products(first: $first, after: $after, query: $query, sortKey: UPDATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id title handle productType vendor status tags updatedAt featuredImage { url }
      variants(first: 20) { nodes { id sku title price compareAtPrice image { url } } }
    }
  }
}`;

// callbackUrl is deprecated in WebhookSubscriptionInput; uri (a String) replaces it.
export const WEBHOOK_CREATE_MUTATION = `mutation Hook($topic: WebhookSubscriptionTopic!, $url: String!) {
  webhookSubscriptionCreate(topic: $topic, webhookSubscription: { uri: $url, format: JSON }) {
    webhookSubscription { id }
    userErrors { field message }
  }
}`;

export const TAGS_ADD_MUTATION = `mutation Tag($id: ID!, $tags: [String!]!) {
  tagsAdd(id: $id, tags: $tags) { userErrors { field message } }
}`;

export const ORDER_MARK_PAID_MUTATION = `mutation Paid($id: ID!) {
  orderMarkAsPaid(input: { id: $id }) { order { id displayFinancialStatus } userErrors { field message } }
}`;

export const WEB_PIXEL_CREATE_MUTATION = `mutation Pixel($settings: JSON!) {
  webPixelCreate(webPixel: { settings: $settings }) { webPixel { id } userErrors { field message code } }
}`;

/** Search filter for "changed since" (Shopify search syntax). */
export function updatedSince(d: Date): string {
  return `updated_at:>='${d.toISOString()}'`;
}

// ---------------------------------------------------------------------------
// GraphQL node → REST webhook shape
// ---------------------------------------------------------------------------
type Obj = Record<string, unknown>;
const o = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const s = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const amount = (v: unknown): string | null => s(o(o(v).shopMoney).amount);
const nodes = (v: unknown): Obj[] =>
  Array.isArray(o(v).nodes) ? (o(v).nodes as unknown[]).map(o) : [];
const lower = (v: unknown): string | null => (s(v) ? s(v)!.toLowerCase() : null);

function consent(v: unknown): Obj | null {
  const c = o(v);
  if (!s(c.marketingState)) return null;
  return {
    state: lower(c.marketingState),
    consent_updated_at: s(c.consentUpdatedAt),
    opt_in_level: lower(c.marketingOptInLevel),
  };
}

function address(v: unknown): Obj | null {
  const a = o(v);
  return Object.keys(a).length
    ? { first_name: s(a.firstName), last_name: s(a.lastName), phone: s(a.phone) }
    : null;
}

export function customerToRest(v: unknown): Obj {
  const c = o(v);
  return {
    admin_graphql_api_id: s(c.id),
    email: s(c.email),
    phone: s(c.phone),
    first_name: s(c.firstName),
    last_name: s(c.lastName),
    tags: Array.isArray(c.tags) ? c.tags.join(', ') : '',
    updated_at: s(c.updatedAt),
    email_marketing_consent: consent(c.emailMarketingConsent),
    sms_marketing_consent: consent(c.smsMarketingConsent),
    default_address: address(c.defaultAddress),
  };
}

const FULFILLMENT: Record<string, string | null> = {
  FULFILLED: 'fulfilled',
  PARTIALLY_FULFILLED: 'partial',
  UNFULFILLED: null,
  RESTOCKED: 'restocked',
};

export function orderToRest(v: unknown): Obj {
  const n = o(v);
  return {
    admin_graphql_api_id: s(n.id),
    name: s(n.name),
    email: s(n.email),
    phone: s(n.phone),
    created_at: s(n.createdAt),
    processed_at: s(n.processedAt),
    updated_at: s(n.updatedAt),
    cancelled_at: s(n.cancelledAt),
    test: n.test === true,
    currency: s(n.currencyCode),
    financial_status: lower(n.displayFinancialStatus),
    fulfillment_status: s(n.displayFulfillmentStatus)
      ? (FULFILLMENT[String(n.displayFulfillmentStatus)] ?? lower(n.displayFulfillmentStatus))
      : null,
    payment_gateway_names: Array.isArray(n.paymentGatewayNames) ? n.paymentGatewayNames : [],
    source_name: s(n.sourceName),
    order_status_url: s(n.statusPageUrl),
    buyer_accepts_marketing:
      typeof n.customerAcceptsMarketing === 'boolean' ? n.customerAcceptsMarketing : null,
    total_price: amount(n.totalPriceSet),
    subtotal_price: amount(n.subtotalPriceSet),
    total_discounts: amount(n.totalDiscountsSet),
    discount_codes: Array.isArray(n.discountCodes)
      ? n.discountCodes.filter((c): c is string => typeof c === 'string').map((code) => ({ code }))
      : [],
    total_tax: amount(n.totalTaxSet),
    total_shipping_price_set: { shop_money: { amount: amount(n.totalShippingPriceSet) } },
    customer: Object.keys(o(n.customer)).length ? customerToRest(n.customer) : null,
    shipping_address: address(n.shippingAddress),
    billing_address: address(n.billingAddress),
    line_items: nodes(n.lineItems).map((li) => ({
      id: s(li.id),
      title: s(li.title) ?? s(li.name),
      sku: s(li.sku),
      quantity: typeof li.quantity === 'number' ? li.quantity : 0,
      price: amount(li.originalUnitPriceSet),
      total_discount: amount(li.totalDiscountSet) ?? '0.00',
      variant_id: s(o(li.variant).id),
      product_id: s(o(li.product).id),
    })),
    nudgely_source: 'sync',
  };
}

export function productToRest(v: unknown): Obj {
  const p = o(v);
  const variants = nodes(p.variants);
  return {
    admin_graphql_api_id: s(p.id),
    title: s(p.title),
    handle: s(p.handle),
    product_type: s(p.productType),
    vendor: s(p.vendor),
    status: lower(p.status),
    tags: Array.isArray(p.tags) ? p.tags.join(', ') : '',
    updated_at: s(p.updatedAt),
    image: s(o(p.featuredImage).url) ? { src: s(o(p.featuredImage).url) } : null,
    images: variants
      .filter((va) => s(o(va.image).url))
      .map((va) => ({ id: s(va.id), src: s(o(va.image).url) })),
    variants: variants.map((va) => ({
      id: s(va.id),
      sku: s(va.sku),
      title: s(va.title),
      price: s(va.price),
      compare_at_price: s(va.compareAtPrice),
      image_id: s(o(va.image).url) ? s(va.id) : null,
    })),
  };
}

export type SyncResource = 'products' | 'customers' | 'orders';
export const SYNC_RESOURCES: readonly SyncResource[] = ['products', 'customers', 'orders'];

/** Webhook topic a synced record is stored under, so the normaliser handles it like a webhook. */
export const SYNC_TOPIC: Record<SyncResource, string> = {
  products: 'products/update',
  customers: 'customers/update',
  orders: 'orders/updated',
};

export const SYNC_QUERY: Record<SyncResource, string> = {
  products: PRODUCTS_QUERY,
  customers: CUSTOMERS_QUERY,
  orders: ORDERS_QUERY,
};

export const SYNC_PAGE_SIZE: Record<SyncResource, number> = {
  products: 50,
  customers: 100,
  orders: 20,
};

export const SYNC_TO_REST: Record<SyncResource, (v: unknown) => Obj> = {
  products: productToRest,
  customers: customerToRest,
  orders: orderToRest,
};

/** Order GID for mutations. */
export const orderGid = (externalId: string) => `gid://shopify/Order/${externalId}`;

import { PAID_PLANS } from './billing';

/**
 * Shopify Billing (App Store installs pay for their Nudgely plan through their Shopify bill).
 * Pure helpers and GraphQL documents; the adapter (packages/adapters/shopify.ts) sends them and
 * packages/db/shopify-billing.ts keeps the result against the workspace's subscription, so plan
 * limits and meters work the same whichever way the brand pays.
 *
 * One recurring charge every 30 days at the plan's monthly price. Yearly plans stay on the direct
 * (Razorpay) channel. Field names follow Admin API 2026-10; recheck on each version bump
 * (checked 2 Jan 2027: shopify.dev/docs/api/admin-graphql/2026-10/mutations/appSubscriptionCreate).
 */

/** Shopify's AppSubscription.status values (ACCEPTED is deprecated and no longer sent). */
export const SHOPIFY_SUBSCRIPTION_STATUSES = [
  'PENDING',
  'ACTIVE',
  'DECLINED',
  'EXPIRED',
  'FROZEN',
  'CANCELLED',
  'ACCEPTED',
] as const;
export type ShopifySubscriptionStatus = (typeof SHOPIFY_SUBSCRIPTION_STATUSES)[number];

/** Our stored status (lower case, ACCEPTED counts as pending: not billing yet). */
export type ShopifyChargeStatus =
  'pending' | 'active' | 'declined' | 'expired' | 'frozen' | 'cancelled';

export function chargeStatus(s: string | null | undefined): ShopifyChargeStatus {
  switch (String(s ?? '').toUpperCase()) {
    case 'ACTIVE':
      return 'active';
    case 'DECLINED':
      return 'declined';
    case 'EXPIRED':
      return 'expired';
    case 'FROZEN':
      return 'frozen';
    case 'CANCELLED':
      return 'cancelled';
    default:
      return 'pending';
  }
}

/**
 * Test charges cost nothing: always outside production, and in production when
 * SHOPIFY_BILLING_TEST=1 (staging servers, Shopify's app review).
 */
export function shopifyBillingTestMode(env: Record<string, string | undefined>): boolean {
  return (
    env.NODE_ENV !== 'production' ||
    env.SHOPIFY_BILLING_TEST === '1' ||
    env.SHOPIFY_BILLING_TEST === 'true'
  );
}

/** The charge name the merchant sees on the approval screen and their Shopify bill. */
export function shopifyChargeName(planName: string): string {
  return `Nudgely ${planName} plan`.slice(0, 255);
}

/** "2499" → "2499.00": Shopify's Decimal amount as a string. */
export function shopifyAmount(rupees: number): string {
  if (!Number.isFinite(rupees) || rupees <= 0) throw new Error('shopify_amount_invalid');
  return rupees.toFixed(2);
}

export const SHOPIFY_SUBSCRIPTION_GID_RE = /^gid:\/\/shopify\/AppSubscription\/\d{1,20}$/;
/** Shopify adds ?charge_id=<numeric id> to the return URL. */
export const subscriptionGid = (chargeId: string): string | null =>
  /^\d{1,20}$/.test(chargeId) ? `gid://shopify/AppSubscription/${chargeId}` : null;

export const APP_SUBSCRIPTION_CREATE_MUTATION = `mutation Subscribe($name: String!, $returnUrl: URL!, $test: Boolean, $amount: Decimal!, $currency: CurrencyCode!, $replacement: AppSubscriptionReplacementBehavior) {
  appSubscriptionCreate(
    name: $name
    returnUrl: $returnUrl
    test: $test
    replacementBehavior: $replacement
    lineItems: [{ plan: { appRecurringPricingDetails: { price: { amount: $amount, currencyCode: $currency }, interval: EVERY_30_DAYS } } }]
  ) {
    appSubscription { id status }
    confirmationUrl
    userErrors { field message }
  }
}`;

export const APP_SUBSCRIPTION_CANCEL_MUTATION = `mutation Unsubscribe($id: ID!, $prorate: Boolean) {
  appSubscriptionCancel(id: $id, prorate: $prorate) {
    appSubscription { id status }
    userErrors { field message }
  }
}`;

export const ACTIVE_SUBSCRIPTIONS_QUERY = `query ActiveSubscriptions {
  currentAppInstallation {
    activeSubscriptions {
      id name status test createdAt currentPeriodEnd trialDays
      lineItems { plan { pricingDetails { ... on AppRecurringPricing { price { amount currencyCode } } } } }
    }
  }
}`;

export interface ShopifyAppSubscription {
  id: string;
  name: string;
  status: ShopifySubscriptionStatus | string;
  test: boolean;
  createdAt: string | null;
  currentPeriodEnd: string | null;
  /** The recurring price, when Shopify sent one (managed pricing plans are priced in USD). */
  price?: { amount: number; currency: string };
}

/** Reads `currentAppInstallation.activeSubscriptions` defensively. */
export function readActiveSubscriptions(data: unknown): ShopifyAppSubscription[] {
  const inst = (data as { currentAppInstallation?: { activeSubscriptions?: unknown } } | null)
    ?.currentAppInstallation;
  const list = Array.isArray(inst?.activeSubscriptions) ? inst.activeSubscriptions : [];
  return list
    .map((v) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {}))
    .filter((v) => typeof v.id === 'string' && SHOPIFY_SUBSCRIPTION_GID_RE.test(v.id))
    .map((v) => ({
      id: String(v.id),
      name: typeof v.name === 'string' ? v.name : '',
      status: typeof v.status === 'string' ? v.status : 'PENDING',
      test: v.test === true,
      createdAt: typeof v.createdAt === 'string' ? v.createdAt : null,
      currentPeriodEnd: typeof v.currentPeriodEnd === 'string' ? v.currentPeriodEnd : null,
      ...recurringPrice(v.lineItems),
    }));
}

function recurringPrice(lineItems: unknown): { price?: { amount: number; currency: string } } {
  for (const li of Array.isArray(lineItems) ? lineItems : []) {
    const price = (
      li as { plan?: { pricingDetails?: { price?: { amount?: unknown; currencyCode?: unknown } } } }
    )?.plan?.pricingDetails?.price;
    const amount = Number(price?.amount);
    const currency = typeof price?.currencyCode === 'string' ? price.currencyCode : '';
    if (Number.isFinite(amount) && amount > 0 && /^[A-Z]{3}$/.test(currency))
      return { price: { amount, currency } };
  }
  return {};
}

// ---------------------------------------------------------------------------
// Shopify App Pricing ("managed pricing")
// ---------------------------------------------------------------------------
// Shopify recommends App Pricing for public apps: plans and prices are set in the Partner
// Dashboard and the merchant picks one on Shopify's hosted page. The app never calls
// appSubscriptionCreate; it reads which plan is live. SHOPIFY_PRICING_MODE chooses:
//   billing_api (default) — Nudgely creates the charge (appSubscriptionCreate), as before.
//   managed               — "Pay through Shopify" opens Shopify's plan page; the plan comes from
//                           the app_subscriptions/update webhook + activeSubscriptions.
// https://shopify.dev/docs/apps/launch/billing/managed-pricing

export type ShopifyPricingMode = 'billing_api' | 'managed';

export function shopifyPricingMode(env: Record<string, string | undefined>): ShopifyPricingMode {
  return env.SHOPIFY_PRICING_MODE?.trim().toLowerCase() === 'managed' ? 'managed' : 'billing_api';
}

/** The app handle in Shopify URLs (shopify.app.toml `handle`), from SHOPIFY_APP_HANDLE. */
export function shopifyAppHandle(env: Record<string, string | undefined>): string {
  const h = env.SHOPIFY_APP_HANDLE?.trim().toLowerCase();
  return h && /^[a-z0-9][a-z0-9-]{0,60}$/.test(h) ? h : 'nudgely';
}

/**
 * Shopify's hosted plan selection page for a store:
 * https://admin.shopify.com/store/{store_handle}/charges/{app_handle}/pricing_plans
 * The store handle is the myshopify subdomain. Null for anything that is not a myshopify domain.
 */
export function shopifyManagedPricingUrl(shopDomain: string, appHandle: string): string | null {
  const m = /^([a-z0-9][a-z0-9-]{0,60})\.myshopify\.com$/.exec(shopDomain.trim().toLowerCase());
  if (!m || !/^[a-z0-9][a-z0-9-]{0,60}$/.test(appHandle)) return null;
  return `https://admin.shopify.com/store/${m[1]}/charges/${appHandle}/pricing_plans`;
}

/** Shopify plan name (or plan handle), lower case → Nudgely plan code. */
export type ShopifyPlanMap = Readonly<Record<string, string>>;

/**
 * SHOPIFY_PLAN_MAP, e.g. "Starter=starter,Growth=growth,Scale=scale" or the same as JSON
 * ({"Growth plan":"growth"}). Keys are matched without case. Codes must be one of `planCodes`;
 * bad entries are dropped. Without a map, a Shopify plan named like a Nudgely plan code
 * ("Growth", "Nudgely Growth plan") still matches (see nudgelyPlanForShopify).
 */
export function parseShopifyPlanMap(
  raw: string | undefined,
  planCodes: readonly string[],
): ShopifyPlanMap {
  const out: Record<string, string> = {};
  const text = raw?.trim();
  if (!text) return out;
  let pairs: [string, unknown][] = [];
  if (text.startsWith('{')) {
    try {
      const j: unknown = JSON.parse(text);
      if (j && typeof j === 'object' && !Array.isArray(j)) pairs = Object.entries(j);
    } catch {
      pairs = [];
    }
  } else {
    pairs = text.split(',').map((p) => {
      const i = p.indexOf('=');
      return i < 0 ? ['', ''] : [p.slice(0, i), p.slice(i + 1)];
    });
  }
  for (const [k, v] of pairs) {
    const key = k.trim().toLowerCase();
    const code = typeof v === 'string' ? v.trim().toLowerCase() : '';
    if (key && planCodes.includes(code)) out[key] = code;
  }
  return out;
}

/**
 * The Nudgely plan code for a Shopify subscription name (or plan handle): the map first, then
 * a name that is a plan code ("growth"), then "Nudgely <Code> plan" / "<Code> plan". Null when
 * nothing matches (we then do not change the brand's plan).
 */
export function nudgelyPlanForShopify(
  name: string | null | undefined,
  map: ShopifyPlanMap,
  planCodes: readonly string[],
): string | null {
  const n = (name ?? '').trim().toLowerCase();
  if (!n) return null;
  if (map[n]) return map[n];
  const bare = n
    .replace(/^nudgely\s+/, '')
    .replace(/\s+plan$/, '')
    .trim();
  if (map[bare]) return map[bare];
  return planCodes.includes(bare) ? bare : null;
}

/** What confirmShopifyBilling needs in managed mode (undefined in billing_api mode). */
export function shopifyManagedPricingOptions(
  env: Record<string, string | undefined>,
): { planMap: ShopifyPlanMap } | undefined {
  return shopifyPricingMode(env) === 'managed'
    ? { planMap: parseShopifyPlanMap(env.SHOPIFY_PLAN_MAP, PAID_PLANS) }
    : undefined;
}

/**
 * Shopify Billing (App Store installs pay for their Nudgely plan through their Shopify bill).
 * Pure helpers and GraphQL documents; the adapter (packages/adapters/shopify.ts) sends them and
 * packages/db/shopify-billing.ts keeps the result against the workspace's subscription, so plan
 * limits and meters work the same whichever way the brand pays.
 *
 * One recurring charge every 30 days at the plan's monthly price. Yearly plans stay on the direct
 * (Razorpay) channel. Field names follow Admin API 2025-07 [EXT-VERIFY on each version bump].
 */

/** Shopify's AppSubscription.status values. */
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
    activeSubscriptions { id name status test createdAt currentPeriodEnd trialDays }
  }
}`;

export interface ShopifyAppSubscription {
  id: string;
  name: string;
  status: ShopifySubscriptionStatus | string;
  test: boolean;
  createdAt: string | null;
  currentPeriodEnd: string | null;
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
    }));
}

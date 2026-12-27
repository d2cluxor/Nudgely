/**
 * Payment links at the merchant's own gateway (BUILD-PLAN step 5): Razorpay, Cashfree or PayU,
 * one at a time per brand. The money always goes to the brand's own gateway account. Amounts
 * are in rupees here; adapters convert to the gateway's unit (paise for Razorpay).
 */
export type GatewayName = 'razorpay' | 'cashfree' | 'payu';
export const GATEWAY_NAMES: readonly GatewayName[] = ['razorpay', 'cashfree', 'payu'];
export const GATEWAY_LABEL: Record<GatewayName, string> = {
  razorpay: 'Razorpay',
  cashfree: 'Cashfree',
  payu: 'PayU',
};

export interface GatewayKeys {
  /** Razorpay key id, Cashfree app id (x-client-id) or PayU merchant key. */
  keyId: string;
  /** Razorpay key secret, Cashfree secret key or PayU salt. */
  keySecret: string;
  /** Which environment the keys belong to (Cashfree and PayU have separate hosts). */
  mode?: 'test' | 'live';
}

export interface CreatePaymentLinkInput {
  /** Our payment_links.id; the gateway refuses a second link with the same reference. */
  referenceId: string;
  amount: number;
  currency: string;
  description: string;
  expiresAt: Date;
  /** Where the gateway sends the customer after paying (our pay page). */
  callbackUrl: string;
  customer?: { name?: string | null; phone?: string | null; email?: string | null };
}

export type GatewayLinkStatus = 'created' | 'partially_paid' | 'paid' | 'expired' | 'cancelled';

export interface GatewayLink {
  id: string;
  url: string;
  status: GatewayLinkStatus;
  amountPaid: number;
  /**
   * What a refund is made against, once paid: Razorpay's payment id, Cashfree's order id or
   * PayU's mihpayid.
   */
  paymentRef?: string | null;
}

export interface CreateRefundInput {
  /** GatewayLink.paymentRef of the paid link. */
  paymentRef: string;
  /** Our payment_refunds.id: sent as the gateway's idempotency key / refund reference. */
  refundId: string;
  amount: number;
  note?: string | null;
}

export interface GatewayRefund {
  /** The gateway's own refund id (Cashfree: our refund id). */
  id: string;
  status: 'pending' | 'processed' | 'failed';
  amount: number;
  /** The gateway's own words for the state, for the Payments list. */
  providerStatus?: string;
}

export interface PaymentGatewayProvider {
  readonly provider: GatewayName;
  /** A cheap authenticated call: resolves when the keys work, else throws `auth_expired`. */
  verifyKeys(keys: GatewayKeys): Promise<void>;
  createLink(keys: GatewayKeys, input: CreatePaymentLinkInput): Promise<GatewayLink>;
  /** Finds the link made for one of our references (after a create that may have gone through). */
  findByReference(keys: GatewayKeys, referenceId: string): Promise<GatewayLink | null>;
  fetchLink(keys: GatewayKeys, id: string): Promise<GatewayLink>;
  /** Closes an unpaid link at the gateway. */
  cancelLink?(keys: GatewayKeys, id: string): Promise<void>;
  /** Refunds all or part of a paid link. Repeating the same refundId never refunds twice. */
  createRefund?(keys: GatewayKeys, input: CreateRefundInput): Promise<GatewayRefund>;
  fetchRefund?(
    keys: GatewayKeys,
    input: { paymentRef: string; refundId: string; providerRefundId: string },
  ): Promise<GatewayRefund>;
}

/** `rzp_test_…` keys take test payments only; `rzp_live_…` keys move real money. */
export function razorpayMode(keyId: string): 'test' | 'live' | null {
  const m = /^rzp_(test|live)_[A-Za-z0-9]{6,32}$/.exec(keyId.trim());
  return m ? (m[1] as 'test' | 'live') : null;
}

/**
 * Cashfree sandbox app ids start with `TEST`; newer secret keys say `cfsk_ma_test_` or
 * `cfsk_ma_prod_`. Null when the app id does not look like one.
 */
export function cashfreeMode(appId: string, secretKey = ''): 'test' | 'live' | null {
  const id = appId.trim();
  if (!/^[A-Za-z0-9]{8,64}$/.test(id)) return null;
  const secret = secretKey.trim();
  if (/^TEST/i.test(id) || /^cfsk_ma_test_/.test(secret)) return 'test';
  return 'live';
}

/** PayU merchant keys are short letters-and-digits; test or live is chosen by the brand. */
export function payuKeyValid(key: string): boolean {
  return /^[A-Za-z0-9]{4,32}$/.test(key.trim());
}

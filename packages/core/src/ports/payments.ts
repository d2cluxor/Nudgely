/**
 * Payment links at the merchant's own gateway (BUILD-PLAN step 5). Razorpay today; Cashfree or
 * PayU can plug in behind the same port. Amounts are in rupees here; adapters convert to the
 * gateway's unit (paise for Razorpay).
 */
export interface GatewayKeys {
  keyId: string;
  keySecret: string;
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
  customer?: { name?: string | null; phone?: string | null };
}

export type GatewayLinkStatus = 'created' | 'partially_paid' | 'paid' | 'expired' | 'cancelled';

export interface GatewayLink {
  id: string;
  url: string;
  status: GatewayLinkStatus;
  amountPaid: number;
}

export interface PaymentGatewayProvider {
  readonly provider: 'razorpay';
  /** A cheap authenticated call: resolves when the keys work, else throws `auth_expired`. */
  verifyKeys(keys: GatewayKeys): Promise<void>;
  createLink(keys: GatewayKeys, input: CreatePaymentLinkInput): Promise<GatewayLink>;
  /** Finds the link made for one of our references (after a create that may have gone through). */
  findByReference(keys: GatewayKeys, referenceId: string): Promise<GatewayLink | null>;
  fetchLink(keys: GatewayKeys, id: string): Promise<GatewayLink>;
}

/** `rzp_test_…` keys take test payments only; `rzp_live_…` keys move real money. */
export function razorpayMode(keyId: string): 'test' | 'live' | null {
  const m = /^rzp_(test|live)_[A-Za-z0-9]{6,32}$/.exec(keyId.trim());
  return m ? (m[1] as 'test' | 'live') : null;
}

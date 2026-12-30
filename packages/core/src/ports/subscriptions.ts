import type { GatewayKeys } from './payments';
import type { SubscriptionIntervalUnit } from '../subscriptions';

/**
 * UPI Autopay subscriptions at the brand's own gateway (BUILD-PLAN G10). Amounts in rupees.
 *
 * - `schedule: 'gateway'` (Razorpay Subscriptions): the gateway charges on the plan's schedule;
 *   we pause/resume around skips and pauses.
 * - `schedule: 'merchant'` (Cashfree ON_DEMAND, sandbox): we raise every charge with `charge`.
 */
export interface CreateMandateInput {
  /** Our subscription id: the gateway's reference (Cashfree subscription_id, Razorpay notes). */
  referenceId: string;
  planName: string;
  amount: number;
  maxAmount: number;
  intervalUnit: SubscriptionIntervalUnit;
  intervalCount: number;
  /** Razorpay: how many charges the mandate covers (Razorpay needs a count). */
  totalCount: number;
  firstChargeAt: Date;
  /** Where the customer lands after approving in their UPI app. */
  returnUrl: string;
  customer: { name?: string | null; phone?: string | null; email?: string | null };
}

export interface GatewayMandate {
  /** The gateway's subscription id (Razorpay sub_…, Cashfree our id or cf_subscription_id). */
  id: string;
  /** Razorpay plan id we made for it. */
  planId?: string | null;
  /** A page that takes the customer to UPI approval (Razorpay short_url). */
  authUrl?: string | null;
  /** UPI app links to approve the mandate (Cashfree UPI intent), shown on our /sub page. */
  authLinks?: Record<string, string> | null;
  /** The gateway's own status word. */
  status: string;
  /** Razorpay: next charge date it holds. */
  chargeAt?: Date | null;
}

export interface GatewayCharge {
  id: string;
  status: 'pending' | 'paid' | 'failed' | 'cancelled';
  providerStatus: string;
}

/** One verified webhook, reduced to what the subscription engine needs. */
export interface SubscriptionWebhookEvent {
  /** Dedupe key: the gateway's event id, else a hash of the body. */
  eventId: string;
  type: string;
  /** The gateway's subscription id (or ours for Cashfree). */
  subscriptionId: string | null;
  /** Our subscription id, when the gateway echoes it back (notes / subscription_id). */
  referenceId?: string | null;
  /** New gateway status word, if the event carries one. */
  status?: string | null;
  payment?: {
    id: string;
    /** Our charge id, when echoed (Cashfree payment_id). */
    referenceId?: string | null;
    amount: number;
    status: 'paid' | 'failed' | 'pending';
    failureReason?: string | null;
  } | null;
  chargeAt?: Date | null;
  occurredAt: Date;
}

export interface SubscriptionGatewayProvider {
  readonly provider: 'razorpay' | 'cashfree' | 'sandbox';
  readonly schedule: 'gateway' | 'merchant';
  createMandate(keys: GatewayKeys, input: CreateMandateInput): Promise<GatewayMandate>;
  fetchMandate(keys: GatewayKeys, id: string): Promise<GatewayMandate>;
  pause(keys: GatewayKeys, id: string): Promise<void>;
  resume(keys: GatewayKeys, id: string): Promise<void>;
  cancel(keys: GatewayKeys, id: string): Promise<void>;
  /** Merchant-scheduled gateways: raise one charge (idempotent on referenceId). */
  charge?(
    keys: GatewayKeys,
    input: {
      mandateId: string;
      referenceId: string;
      amount: number;
      chargeAt: Date;
      remarks: string;
    },
  ): Promise<GatewayCharge>;
  cancelCharge?(
    keys: GatewayKeys,
    input: { mandateId: string; referenceId: string },
  ): Promise<void>;
  /**
   * Verify a webhook's signature and parse it. Razorpay signs with the webhook secret the brand
   * set (ours); Cashfree with the brand's client secret. Null when the signature is wrong.
   */
  verifyWebhook(
    rawBody: string,
    headers: Record<string, string>,
    secret: string,
  ): SubscriptionWebhookEvent[] | null;
}

/** Judge.me (BUILD-PLAN G8): create one review with the brand's private API token. */
export interface ReviewsPublisher {
  readonly provider: 'judgeme' | 'judgeme_sandbox';
  verifyToken(input: { shopDomain: string; apiToken: string }): Promise<void>;
  createReview(input: {
    apiToken: string;
    payload: Record<string, unknown>;
  }): Promise<{ id: string | null }>;
}

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  ProviderError,
  type CreateMandateInput,
  type GatewayCharge,
  type GatewayKeys,
  type GatewayMandate,
  type ReviewsPublisher,
  type SubscriptionGatewayProvider,
  type SubscriptionWebhookEvent,
} from '@nudgely/core/ports';

/**
 * Test subscriptions (no gateway connected, tests, local runs): nothing leaves the server and no
 * money moves. The mandate is "approved" on our /sub test page; charges we raise succeed unless
 * the amount ends in .13 paise (to try dunning). Webhooks are signed like Razorpay's (hex HMAC of
 * the body) so the same verification path is exercised.
 */
export class SandboxSubscriptions implements SubscriptionGatewayProvider {
  readonly provider = 'sandbox' as const;
  readonly schedule = 'merchant' as const;
  readonly calls: Array<{ op: string; id?: string; amount?: number; ref?: string }> = [];

  async createMandate(_keys: GatewayKeys, input: CreateMandateInput): Promise<GatewayMandate> {
    this.calls.push({ op: 'create', ref: input.referenceId, amount: input.amount });
    return { id: `sbx_sub_${input.referenceId.replace(/-/g, '').slice(0, 20)}`, status: 'created' };
  }
  async fetchMandate(_keys: GatewayKeys, id: string): Promise<GatewayMandate> {
    return { id, status: 'active' };
  }
  async pause(_keys: GatewayKeys, id: string) {
    this.calls.push({ op: 'pause', id });
  }
  async resume(_keys: GatewayKeys, id: string) {
    this.calls.push({ op: 'resume', id });
  }
  async cancel(_keys: GatewayKeys, id: string) {
    this.calls.push({ op: 'cancel', id });
  }
  async charge(
    _keys: GatewayKeys,
    input: {
      mandateId: string;
      referenceId: string;
      amount: number;
      chargeAt: Date;
      remarks: string;
    },
  ): Promise<GatewayCharge> {
    this.calls.push({
      op: 'charge',
      id: input.mandateId,
      ref: input.referenceId,
      amount: input.amount,
    });
    const fail = Math.round(input.amount * 100) % 100 === 13;
    return {
      id: `sbx_pay_${input.referenceId.replace(/-/g, '').slice(0, 20)}`,
      status: fail ? 'failed' : 'paid',
      providerStatus: fail ? 'FAILED' : 'SUCCESS',
    };
  }
  async cancelCharge(_keys: GatewayKeys, input: { mandateId: string; referenceId: string }) {
    this.calls.push({ op: 'cancel_charge', id: input.mandateId, ref: input.referenceId });
  }
  verifyWebhook(
    rawBody: string,
    headers: Record<string, string>,
    secret: string,
  ): SubscriptionWebhookEvent[] | null {
    const sig = headers['x-sandbox-signature'] ?? '';
    if (!secret || !/^[0-9a-f]{64}$/.test(sig)) return null;
    const want = createHmac('sha256', secret).update(rawBody).digest();
    if (!timingSafeEqual(want, Buffer.from(sig, 'hex'))) return null;
    try {
      const b = JSON.parse(rawBody) as Record<string, unknown>;
      return [
        {
          eventId: `sbx:${createHash('sha256').update(rawBody).digest('hex').slice(0, 40)}`,
          type: String(b.type ?? 'unknown'),
          subscriptionId: typeof b.subscription_id === 'string' ? b.subscription_id : null,
          status: typeof b.status === 'string' ? b.status : null,
          payment: null,
          occurredAt: new Date(),
        },
      ];
    } catch {
      return null;
    }
  }
}

/** Test Judge.me: records what would be sent; tokens starting "bad" are refused. */
export class SandboxJudgeMe implements ReviewsPublisher {
  readonly provider = 'judgeme_sandbox' as const;
  readonly sent: Array<Record<string, unknown>> = [];
  async verifyToken(input: { shopDomain: string; apiToken: string }) {
    if (/^bad/.test(input.apiToken)) throw new ProviderError('auth_expired', false, 'judgeme_401');
  }
  async createReview(input: { apiToken: string; payload: Record<string, unknown> }) {
    if (/^bad/.test(input.apiToken)) throw new ProviderError('auth_expired', false, 'judgeme_401');
    this.sent.push(input.payload);
    return { id: `sbx-review-${this.sent.length}` };
  }
}

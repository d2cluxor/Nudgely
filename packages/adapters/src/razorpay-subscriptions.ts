import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  ProviderError,
  type CreateMandateInput,
  type GatewayKeys,
  type GatewayMandate,
  type SubscriptionGatewayProvider,
  type SubscriptionWebhookEvent,
} from '@nudgely/core/ports';

/**
 * Razorpay Subscriptions (UPI Autopay) with the brand's own key id and secret (BUILD-PLAN G10).
 *
 * - A plan per subscription (`POST /v1/plans`, period daily/weekly/monthly + interval), then
 *   `POST /v1/subscriptions` with our id in `notes.nudgely_ref`; the customer approves the UPI
 *   mandate from `short_url`. Razorpay charges on the plan's schedule.
 * - Pause / resume / cancel through the API. A subscription the customer paused in their UPI app
 *   can only be resumed by the customer (Razorpay Subscriptions FAQ).
 * - Plan or amount changes are not possible for UPI subscriptions: a pricier swap means cancel +
 *   a new mandate (handled by the engine).
 * - Webhooks: `X-Razorpay-Signature` = hex HMAC-SHA256 of the raw body with the webhook secret the
 *   brand set in its Razorpay dashboard (we generate it); `x-razorpay-event-id` dedupes.
 */
export interface RazorpaySubscriptionsOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

type Json = Record<string, unknown>;
const PERIOD = { day: 'daily', week: 'weekly', month: 'monthly' } as const;
const SUB_ID_RE = /^sub_[A-Za-z0-9]{6,40}$/;
const obj = (v: unknown): Json =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};
const str = (v: unknown) => (typeof v === 'string' && v ? v : null);

function toMandate(d: Json, planId?: string | null): GatewayMandate {
  const id = str(d.id);
  if (!id || !SUB_ID_RE.test(id)) throw new ProviderError('unknown', true, 'razorpay_bad_response');
  const chargeAt =
    typeof d.charge_at === 'number' && d.charge_at > 0 ? new Date(d.charge_at * 1000) : null;
  const url = str(d.short_url);
  return {
    id,
    planId: planId ?? str(d.plan_id),
    authUrl: url && /^https:\/\//.test(url) ? url : null,
    status: str(d.status) ?? 'created',
    chargeAt,
  };
}

export class RazorpaySubscriptions implements SubscriptionGatewayProvider {
  readonly provider = 'razorpay' as const;
  readonly schedule = 'gateway' as const;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(opts: RazorpaySubscriptionsOptions = {}) {
    this.#base = (opts.baseUrl || 'https://api.razorpay.com').replace(/\/+$/, '');
    this.#fetch = opts.fetch ?? fetch;
    this.#timeoutMs = opts.timeoutMs ?? 15_000;
  }

  async #call(keys: GatewayKeys, method: 'GET' | 'POST', path: string, body?: Json): Promise<Json> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.#base}/v1${path}`, {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`${keys.keyId}:${keys.keySecret}`).toString('base64')}`,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      throw new ProviderError('provider_unavailable', true, 'network');
    }
    const data = obj(await res.json().catch(() => ({})));
    if (res.ok) return data;
    const description = str(obj(data.error).description) ?? '';
    if (res.status === 401) throw new ProviderError('auth_expired', false, 'razorpay_401');
    if (res.status === 429) throw new ProviderError('rate_limited', true, 'razorpay_429', 5_000);
    if (res.status >= 500)
      throw new ProviderError('provider_unavailable', true, `razorpay_${res.status}`);
    throw new ProviderError(
      'bad_request',
      false,
      description.slice(0, 160) || `razorpay_${res.status}`,
    );
  }

  async createMandate(keys: GatewayKeys, input: CreateMandateInput): Promise<GatewayMandate> {
    const plan = await this.#call(keys, 'POST', '/plans', {
      period: PERIOD[input.intervalUnit],
      interval: input.intervalCount,
      item: {
        name: input.planName.slice(0, 60),
        amount: Math.round(input.amount * 100),
        currency: 'INR',
      },
      notes: { nudgely_ref: input.referenceId },
    });
    const planId = str(plan.id);
    if (!planId) throw new ProviderError('unknown', true, 'razorpay_bad_response');
    const startAt = Math.floor(input.firstChargeAt.getTime() / 1000);
    const sub = await this.#call(keys, 'POST', '/subscriptions', {
      plan_id: planId,
      total_count: Math.min(Math.max(input.totalCount, 1), 100),
      quantity: 1,
      customer_notify: 0,
      // start_at must be in the future; without it the first charge is at authorisation.
      ...(startAt > Date.now() / 1000 + 600 ? { start_at: startAt } : {}),
      notes: { nudgely_ref: input.referenceId, source: 'nudgely' },
    });
    return toMandate(sub, planId);
  }

  async fetchMandate(keys: GatewayKeys, id: string): Promise<GatewayMandate> {
    if (!SUB_ID_RE.test(id))
      throw new ProviderError('bad_request', false, 'invalid_subscription_id');
    return toMandate(await this.#call(keys, 'GET', `/subscriptions/${id}`));
  }

  async pause(keys: GatewayKeys, id: string): Promise<void> {
    if (!SUB_ID_RE.test(id))
      throw new ProviderError('bad_request', false, 'invalid_subscription_id');
    await this.#call(keys, 'POST', `/subscriptions/${id}/pause`, { pause_at: 'now' });
  }

  async resume(keys: GatewayKeys, id: string): Promise<void> {
    if (!SUB_ID_RE.test(id))
      throw new ProviderError('bad_request', false, 'invalid_subscription_id');
    await this.#call(keys, 'POST', `/subscriptions/${id}/resume`, { resume_at: 'now' });
  }

  async cancel(keys: GatewayKeys, id: string): Promise<void> {
    if (!SUB_ID_RE.test(id))
      throw new ProviderError('bad_request', false, 'invalid_subscription_id');
    await this.#call(keys, 'POST', `/subscriptions/${id}/cancel`, { cancel_at_cycle_end: 0 });
  }

  verifyWebhook(
    rawBody: string,
    headers: Record<string, string>,
    secret: string,
  ): SubscriptionWebhookEvent[] | null {
    const sig = headers['x-razorpay-signature'] ?? '';
    if (!secret || !/^[0-9a-f]{64}$/.test(sig)) return null;
    const want = createHmac('sha256', secret).update(rawBody).digest();
    if (!timingSafeEqual(want, Buffer.from(sig, 'hex'))) return null;
    let body: Json;
    try {
      body = obj(JSON.parse(rawBody));
    } catch {
      return null;
    }
    const type = str(body.event) ?? 'unknown';
    const payload = obj(body.payload);
    const sub = obj(obj(payload.subscription).entity);
    const pay = obj(obj(payload.payment).entity);
    const eventId =
      headers['x-razorpay-event-id'] ||
      createHash('sha256').update(rawBody).digest('hex').slice(0, 40);
    const payStatus = str(pay.status);
    return [
      {
        eventId: `rzp:${eventId}`.slice(0, 120),
        type,
        subscriptionId: str(sub.id),
        referenceId: str(obj(sub.notes).nudgely_ref),
        status: str(sub.status),
        payment: str(pay.id)
          ? {
              id: str(pay.id)!,
              amount: Number(pay.amount ?? 0) / 100,
              status:
                payStatus === 'captured' || type === 'subscription.charged'
                  ? 'paid'
                  : payStatus === 'failed'
                    ? 'failed'
                    : 'pending',
              failureReason: str(pay.error_description),
            }
          : null,
        chargeAt:
          typeof sub.charge_at === 'number' && sub.charge_at > 0
            ? new Date(sub.charge_at * 1000)
            : null,
        occurredAt:
          typeof body.created_at === 'number' ? new Date(body.created_at * 1000) : new Date(),
      },
    ];
  }
}

export const razorpaySubscriptions = (opts?: RazorpaySubscriptionsOptions) =>
  new RazorpaySubscriptions(opts);

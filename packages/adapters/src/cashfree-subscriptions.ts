import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  ProviderError,
  type CreateMandateInput,
  type GatewayCharge,
  type GatewayKeys,
  type GatewayMandate,
  type SubscriptionGatewayProvider,
  type SubscriptionWebhookEvent,
} from '@nudgely/core/ports';
import { cashfreeTime } from './cashfree';

/**
 * Cashfree Subscriptions (PG API, x-api-version 2025-01-01) with the brand's own app id and
 * secret key (BUILD-PLAN G10).
 *
 * - `POST /pg/subscriptions` with an ON_DEMAND plan and `plan_max_amount` (the UPI mandate cap);
 *   our subscription id is Cashfree's `subscription_id` (merchant-chosen, unique).
 * - Authorisation: `POST /pg/subscriptions/pay` with `payment_type: AUTH` and UPI `channel: link`
 *   returns UPI app links (`data.payload.upiIntentData`), shown on our /sub page.
 * - Each charge: `POST /pg/subscriptions/pay` with `payment_type: CHARGE`, our charge id as
 *   `payment_id` and `payment_schedule_date`; Cashfree sends the bank's pre-debit notice itself.
 * - `POST /pg/subscriptions/{id}/manage` with PAUSE / ACTIVATE / CANCEL.
 * - Webhooks: `x-webhook-signature` = base64 HMAC-SHA256 of `x-webhook-timestamp` + raw body,
 *   keyed with the client secret.
 */
export interface CashfreeSubscriptionsOptions {
  sandboxBaseUrl?: string;
  productionBaseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

type Json = Record<string, unknown>;
export const CASHFREE_SUBS_API_VERSION = '2025-01-01';
const ID_RE = /^[A-Za-z0-9_.-]{1,250}$/;
const obj = (v: unknown): Json =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};
const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
const INTERVAL = { day: 'DAY', week: 'WEEK', month: 'MONTH' } as const;

function phone10(p: string | null | undefined): string | null {
  const d = (p ?? '').replace(/\D/g, '');
  if (d.length === 10) return d;
  if (d.length === 12 && d.startsWith('91')) return d.slice(2);
  return null;
}

function chargeStatus(s: string): GatewayCharge['status'] {
  const u = s.toUpperCase();
  if (u === 'SUCCESS') return 'paid';
  if (u === 'FAILED') return 'failed';
  if (u === 'CANCELLED') return 'cancelled';
  return 'pending';
}

/** UPI app → link, from the AUTH response (android first; https links only for the page). */
function authLinks(d: Json): Record<string, string> | null {
  const intent = obj(obj(obj(d.data).payload).upiIntentData);
  const out: Record<string, string> = {};
  for (const group of [obj(intent.androidAuthAppLinks), obj(intent.iosAuthAppLinks)])
    for (const [app, link] of Object.entries(group))
      if (
        typeof link === 'string' &&
        /^[a-z][a-z0-9+.-]*:/i.test(link) &&
        !/^javascript:/i.test(link) &&
        !out[app.toUpperCase()]
      )
        out[app.toUpperCase().slice(0, 20)] = link.slice(0, 2000);
  return Object.keys(out).length ? out : null;
}

export class CashfreeSubscriptions implements SubscriptionGatewayProvider {
  readonly provider = 'cashfree' as const;
  readonly schedule = 'merchant' as const;
  readonly #sandbox: string;
  readonly #production: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(opts: CashfreeSubscriptionsOptions = {}) {
    this.#sandbox = (opts.sandboxBaseUrl || 'https://sandbox.cashfree.com/pg').replace(/\/+$/, '');
    this.#production = (opts.productionBaseUrl || 'https://api.cashfree.com/pg').replace(
      /\/+$/,
      '',
    );
    this.#fetch = opts.fetch ?? fetch;
    this.#timeoutMs = opts.timeoutMs ?? 15_000;
  }

  #base(keys: GatewayKeys) {
    const test = keys.mode ? keys.mode === 'test' : /^TEST/i.test(keys.keyId);
    return test ? this.#sandbox : this.#production;
  }

  async #call(
    keys: GatewayKeys,
    method: 'GET' | 'POST',
    path: string,
    body?: Json,
    idem?: string,
  ): Promise<Json> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.#base(keys)}${path}`, {
        method,
        headers: {
          'x-client-id': keys.keyId,
          'x-client-secret': keys.keySecret,
          'x-api-version': CASHFREE_SUBS_API_VERSION,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(idem ? { 'x-idempotency-key': idem } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      throw new ProviderError('provider_unavailable', true, 'network');
    }
    const data = obj(await res.json().catch(() => ({})));
    if (res.ok) return data;
    const message = str(data.message) ?? '';
    if (res.status === 401 || res.status === 403)
      throw new ProviderError('auth_expired', false, 'cashfree_401');
    if (res.status === 429) throw new ProviderError('rate_limited', true, 'cashfree_429', 5_000);
    if (res.status >= 500)
      throw new ProviderError('provider_unavailable', true, `cashfree_${res.status}`);
    if (res.status === 409)
      throw new ProviderError('bad_request', false, `duplicate:${message.slice(0, 120)}`);
    throw new ProviderError(
      'bad_request',
      false,
      message.slice(0, 160) || `cashfree_${res.status}`,
    );
  }

  async createMandate(keys: GatewayKeys, input: CreateMandateInput): Promise<GatewayMandate> {
    if (!ID_RE.test(input.referenceId))
      throw new ProviderError('bad_request', false, 'invalid_reference');
    const phone = phone10(input.customer.phone);
    if (!phone)
      throw new ProviderError(
        'bad_request',
        false,
        'Cashfree needs a 10-digit Indian mobile number.',
      );
    let sub: Json;
    try {
      sub = await this.#call(keys, 'POST', '/subscriptions', {
        subscription_id: input.referenceId,
        customer_details: {
          customer_phone: phone,
          // Cashfree requires an email; the engine checks the customer has one before this call.
          ...(input.customer.email ? { customer_email: input.customer.email } : {}),
          ...(input.customer.name ? { customer_name: input.customer.name.slice(0, 60) } : {}),
        },
        plan_details: {
          plan_name: input.planName.slice(0, 40),
          plan_type: 'ON_DEMAND',
          plan_currency: 'INR',
          plan_max_amount: Math.round(input.maxAmount * 100) / 100,
          plan_note: `${input.intervalCount} ${INTERVAL[input.intervalUnit]}`,
        },
        authorization_details: {
          authorization_amount: 1,
          authorization_amount_refund: true,
          payment_methods: ['upi'],
        },
        subscription_meta: { return_url: input.returnUrl },
        subscription_tags: { source: 'nudgely' },
      });
    } catch (err) {
      // A create that timed out may have gone through: our id is unique at Cashfree.
      if (err instanceof ProviderError && /^duplicate/.test(err.providerCode ?? ''))
        sub = await this.#call(
          keys,
          'GET',
          `/subscriptions/${encodeURIComponent(input.referenceId)}`,
        );
      else throw err;
    }
    const session = str(sub.subscription_session_id);
    let links: Record<string, string> | null = null;
    if (session) {
      const auth = await this.#call(
        keys,
        'POST',
        '/subscriptions/pay',
        {
          subscription_id: input.referenceId,
          subscription_session_id: session,
          payment_id: `${input.referenceId}-auth`.slice(0, 250),
          payment_type: 'AUTH',
          payment_method: { upi: { channel: 'link' } },
        },
        `${input.referenceId}-auth`,
      );
      links = authLinks(auth);
    }
    return {
      id: input.referenceId,
      authLinks: links,
      status: str(sub.subscription_status) ?? 'INITIALIZED',
    };
  }

  async fetchMandate(keys: GatewayKeys, id: string): Promise<GatewayMandate> {
    if (!ID_RE.test(id)) throw new ProviderError('bad_request', false, 'invalid_subscription_id');
    const d = await this.#call(keys, 'GET', `/subscriptions/${encodeURIComponent(id)}`);
    return { id, status: str(d.subscription_status) ?? 'INITIALIZED' };
  }

  async #manage(keys: GatewayKeys, id: string, action: 'PAUSE' | 'ACTIVATE' | 'CANCEL') {
    if (!ID_RE.test(id)) throw new ProviderError('bad_request', false, 'invalid_subscription_id');
    await this.#call(keys, 'POST', `/subscriptions/${encodeURIComponent(id)}/manage`, {
      subscription_id: id,
      action,
    });
  }

  pause(keys: GatewayKeys, id: string) {
    return this.#manage(keys, id, 'PAUSE');
  }
  resume(keys: GatewayKeys, id: string) {
    return this.#manage(keys, id, 'ACTIVATE');
  }
  cancel(keys: GatewayKeys, id: string) {
    return this.#manage(keys, id, 'CANCEL');
  }

  async charge(
    keys: GatewayKeys,
    input: {
      mandateId: string;
      referenceId: string;
      amount: number;
      chargeAt: Date;
      remarks: string;
    },
  ): Promise<GatewayCharge> {
    if (!ID_RE.test(input.mandateId) || !ID_RE.test(input.referenceId))
      throw new ProviderError('bad_request', false, 'invalid_reference');
    try {
      const d = await this.#call(
        keys,
        'POST',
        '/subscriptions/pay',
        {
          subscription_id: input.mandateId,
          payment_id: input.referenceId,
          payment_type: 'CHARGE',
          payment_amount: Math.round(input.amount * 100) / 100,
          payment_schedule_date: cashfreeTime(input.chargeAt),
          payment_remarks: input.remarks.slice(0, 100),
        },
        input.referenceId,
      );
      const st = str(d.payment_status) ?? 'INITIALIZED';
      return {
        id: str(d.cf_payment_id) ?? input.referenceId,
        status: chargeStatus(st),
        providerStatus: st,
      };
    } catch (err) {
      if (err instanceof ProviderError && /^duplicate/.test(err.providerCode ?? ''))
        return { id: input.referenceId, status: 'pending', providerStatus: 'DUPLICATE' };
      throw err;
    }
  }

  async cancelCharge(
    keys: GatewayKeys,
    input: { mandateId: string; referenceId: string },
  ): Promise<void> {
    if (!ID_RE.test(input.mandateId) || !ID_RE.test(input.referenceId))
      throw new ProviderError('bad_request', false, 'invalid_reference');
    await this.#call(
      keys,
      'POST',
      `/subscriptions/${encodeURIComponent(input.mandateId)}/payments/${encodeURIComponent(input.referenceId)}/manage`,
      { subscription_id: input.mandateId, payment_id: input.referenceId, action: 'CANCEL' },
    );
  }

  verifyWebhook(
    rawBody: string,
    headers: Record<string, string>,
    secret: string,
  ): SubscriptionWebhookEvent[] | null {
    const sig = headers['x-webhook-signature'] ?? '';
    const ts = headers['x-webhook-timestamp'] ?? '';
    if (!secret || !sig || !/^\d{9,14}$/.test(ts)) return null;
    const want = createHmac('sha256', secret)
      .update(ts + rawBody)
      .digest();
    const got = Buffer.from(sig, 'base64');
    if (got.length !== want.length || !timingSafeEqual(want, got)) return null;
    let body: Json;
    try {
      body = obj(JSON.parse(rawBody));
    } catch {
      return null;
    }
    const type = str(body.type) ?? 'unknown';
    const data = obj(body.data);
    const details = obj(data.subscription_details);
    const subId = str(details.subscription_id) ?? str(data.subscription_id);
    const payStatus = str(data.payment_status);
    const paymentId = str(data.payment_id) ?? str(data.cf_payment_id);
    const isAuth = str(data.payment_type) === 'AUTH';
    const eventId = `cf:${createHash('sha256')
      .update(ts + rawBody)
      .digest('hex')
      .slice(0, 40)}`;
    return [
      {
        eventId,
        type,
        subscriptionId: subId,
        referenceId: subId,
        status: str(details.subscription_status) ?? str(data.subscription_status),
        payment:
          paymentId && payStatus && !isAuth
            ? {
                id: str(data.cf_payment_id) ?? paymentId,
                referenceId: str(data.payment_id),
                amount: Number(data.payment_amount ?? 0),
                status:
                  chargeStatus(payStatus) === 'paid'
                    ? 'paid'
                    : chargeStatus(payStatus) === 'failed'
                      ? 'failed'
                      : 'pending',
                failureReason: str(obj(data.failure_details).failure_reason),
              }
            : null,
        occurredAt: str(body.event_time)
          ? new Date(str(body.event_time)!)
          : new Date(Number(ts) * (ts.length > 11 ? 1 : 1000)),
      },
    ];
  }
}

export const cashfreeSubscriptions = (opts?: CashfreeSubscriptionsOptions) =>
  new CashfreeSubscriptions(opts);

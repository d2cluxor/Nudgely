import {
  ProviderError,
  type CreatePaymentLinkInput,
  type CreateRefundInput,
  type GatewayKeys,
  type GatewayLink,
  type GatewayLinkStatus,
  type GatewayRefund,
  type PaymentGatewayProvider,
} from '@nudgely/core/ports';

/**
 * Cashfree Payment Gateway, Payment Links API (version 2023-08-01), with the merchant's own
 * app id and secret key (`x-client-id` / `x-client-secret`). Sandbox keys (app id starting
 * `TEST`) go to sandbox.cashfree.com, live keys to api.cashfree.com.
 *
 * Our link id is the Cashfree `link_id` (merchant-chosen and unique per account), so a create
 * that timed out finds the first link instead of making a second. Cashfree's own SMS, email and
 * reminders stay off. A paid link has an order; refunds are made on that order, with our refund
 * id as Cashfree's `refund_id` (unique per order), so repeating a refund never refunds twice.
 */
export interface CashfreeOptions {
  /** Tests point these at a stand-in server. */
  sandboxBaseUrl?: string;
  productionBaseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /**
   * Cashfree requires a customer phone on every link. Used only when we have none (Nudgely's own
   * plan payments, where the brand types its details on Cashfree's page).
   */
  fallbackPhone?: string;
}

type Json = Record<string, unknown>;
export const CASHFREE_API_VERSION = '2023-08-01';
const LINK_ID_RE = /^[A-Za-z0-9_-]{1,50}$/;
const notFound = (err: unknown) =>
  err instanceof ProviderError && /^not_found/.test(err.providerCode ?? '');

const LINK_STATUS: Record<string, GatewayLinkStatus> = {
  ACTIVE: 'created',
  PARTIALLY_PAID: 'partially_paid',
  PAID: 'paid',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled',
};

/** Cashfree wants local time with an offset: 2026-01-02T10:20:12+05:30. */
export function cashfreeTime(d: Date): string {
  const ist = new Date(d.getTime() + 330 * 60_000);
  return `${ist.toISOString().slice(0, 19)}+05:30`;
}

/** Ten-digit Indian mobile number, as Cashfree's customer_phone expects. */
function phone10(p: string | null | undefined): string | undefined {
  const d = (p ?? '').replace(/\D/g, '');
  if (d.length === 10) return d;
  if (d.length === 12 && d.startsWith('91')) return d.slice(2);
  return undefined;
}

/** Cashfree has no query flag on its return; ours tells the pay page the customer is back. */
export function withReturnFlag(url: string, provider: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}returned=${provider}`;
}

function toLink(d: Json, paymentRef: string | null = null): GatewayLink {
  const id = typeof d.link_id === 'string' ? d.link_id : '';
  const url = typeof d.link_url === 'string' ? d.link_url : '';
  if (!id || !/^https:\/\//.test(url))
    throw new ProviderError('unknown', true, 'cashfree_bad_response');
  return {
    id,
    url,
    status: LINK_STATUS[String(d.link_status ?? '')] ?? 'created',
    amountPaid: Number(d.link_amount_paid ?? 0),
    paymentRef,
  };
}

function toRefund(d: Json): GatewayRefund {
  const id = typeof d.refund_id === 'string' ? d.refund_id : '';
  if (!id) throw new ProviderError('unknown', true, 'cashfree_bad_response');
  const st = String(d.refund_status ?? '');
  return {
    id,
    status:
      st === 'SUCCESS' ? 'processed' : st === 'CANCELLED' || st === 'FAILED' ? 'failed' : 'pending',
    amount: Number(d.refund_amount ?? 0),
    providerStatus: st,
  };
}

export class CashfreeProvider implements PaymentGatewayProvider {
  readonly provider = 'cashfree' as const;
  readonly #sandbox: string;
  readonly #production: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #fallbackPhone: string;

  constructor(opts: CashfreeOptions = {}) {
    this.#sandbox = (opts.sandboxBaseUrl || 'https://sandbox.cashfree.com/pg').replace(/\/+$/, '');
    this.#production = (opts.productionBaseUrl || 'https://api.cashfree.com/pg').replace(
      /\/+$/,
      '',
    );
    this.#fetch = opts.fetch ?? fetch;
    this.#timeoutMs = opts.timeoutMs ?? 15_000;
    this.#fallbackPhone = opts.fallbackPhone ?? '9999999999';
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
    idempotencyKey?: string,
  ): Promise<{ status: number; data: Json | Json[] }> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.#base(keys)}${path}`, {
        method,
        headers: {
          'x-client-id': keys.keyId,
          'x-client-secret': keys.keySecret,
          'x-api-version': CASHFREE_API_VERSION,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(idempotencyKey ? { 'x-idempotency-key': idempotencyKey } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      throw new ProviderError('provider_unavailable', true, 'network');
    }
    const data = ((await res.json().catch(() => ({}))) ?? {}) as Json | Json[];
    if (res.ok) return { status: res.status, data };
    const err = (Array.isArray(data) ? {} : data) as Json;
    const message = typeof err.message === 'string' ? err.message : '';
    if (res.status === 401 || res.status === 403)
      throw new ProviderError('auth_expired', false, `cashfree_${res.status}`);
    if (res.status === 429) throw new ProviderError('rate_limited', true, 'cashfree_429', 5_000);
    if (res.status >= 500)
      throw new ProviderError('provider_unavailable', true, `cashfree_${res.status}`);
    if (res.status === 404)
      throw new ProviderError('bad_request', false, `not_found: ${message.slice(0, 140)}`);
    if (res.status === 409)
      throw new ProviderError('bad_request', false, `already exists: ${message.slice(0, 140)}`);
    // Cashfree's messages are short sentences ("link_amount : must be greater than 1").
    throw new ProviderError(
      'bad_request',
      false,
      message.slice(0, 160) || `cashfree_${res.status}`,
    );
  }

  async #obj(keys: GatewayKeys, method: 'GET' | 'POST', path: string, body?: Json, idem?: string) {
    const { data } = await this.#call(keys, method, path, body, idem);
    return (Array.isArray(data) ? {} : data) as Json;
  }

  /** Looking up a link that cannot exist: 404 means the keys work, 401 means they do not. */
  async verifyKeys(keys: GatewayKeys): Promise<void> {
    try {
      await this.#call(keys, 'GET', '/links/nudgely_key_check');
    } catch (err) {
      if (notFound(err)) return;
      throw err;
    }
  }

  async createLink(keys: GatewayKeys, input: CreatePaymentLinkInput): Promise<GatewayLink> {
    if (!LINK_ID_RE.test(input.referenceId))
      throw new ProviderError('bad_request', false, 'invalid_reference');
    // Cashfree wants the expiry comfortably in the future.
    const expiry = new Date(Math.max(input.expiresAt.getTime(), Date.now() + 16 * 60_000));
    const name = input.customer?.name?.trim().slice(0, 60);
    const email = input.customer?.email?.trim();
    try {
      return toLink(
        await this.#obj(
          keys,
          'POST',
          '/links',
          {
            link_id: input.referenceId,
            link_amount: Math.round(input.amount * 100) / 100,
            link_currency: input.currency || 'INR',
            link_purpose: input.description.slice(0, 500),
            customer_details: {
              customer_phone: phone10(input.customer?.phone) ?? this.#fallbackPhone,
              ...(name ? { customer_name: name } : {}),
              ...(email ? { customer_email: email } : {}),
            },
            link_partial_payments: false,
            link_expiry_time: cashfreeTime(expiry),
            link_notify: { send_sms: false, send_email: false },
            link_auto_reminders: false,
            link_meta: { return_url: withReturnFlag(input.callbackUrl, 'cashfree') },
            link_notes: { source: 'nudgely' },
          },
          input.referenceId,
        ),
      );
    } catch (err) {
      // An earlier attempt went through: the link_id is ours, so fetch that link.
      if (
        err instanceof ProviderError &&
        err.kind === 'bad_request' &&
        /already exists|duplicate/i.test(err.providerCode ?? '')
      ) {
        const found = await this.findByReference(keys, input.referenceId);
        if (found) return found;
      }
      throw err;
    }
  }

  async findByReference(keys: GatewayKeys, referenceId: string): Promise<GatewayLink | null> {
    try {
      return await this.fetchLink(keys, referenceId);
    } catch (err) {
      if (notFound(err)) return null;
      throw err;
    }
  }

  async fetchLink(keys: GatewayKeys, id: string): Promise<GatewayLink> {
    if (!LINK_ID_RE.test(id)) throw new ProviderError('bad_request', false, 'invalid_link_id');
    const d = await this.#obj(keys, 'GET', `/links/${encodeURIComponent(id)}`);
    if (d.link_status !== 'PAID') return toLink(d);
    // A paid link has an order: refunds are made on it.
    const { data } = await this.#call(keys, 'GET', `/links/${encodeURIComponent(id)}/orders`);
    const orders = Array.isArray(data) ? data : [];
    const paid = orders.find((o) => o.order_status === 'PAID' && typeof o.order_id === 'string');
    return toLink(d, paid ? String(paid.order_id) : null);
  }

  async cancelLink(keys: GatewayKeys, id: string): Promise<void> {
    if (!LINK_ID_RE.test(id)) throw new ProviderError('bad_request', false, 'invalid_link_id');
    await this.#call(keys, 'POST', `/links/${encodeURIComponent(id)}/cancel`, {});
  }

  async createRefund(keys: GatewayKeys, input: CreateRefundInput): Promise<GatewayRefund> {
    if (!LINK_ID_RE.test(input.paymentRef) || !LINK_ID_RE.test(input.refundId))
      throw new ProviderError('bad_request', false, 'invalid_refund');
    try {
      return toRefund(
        await this.#obj(
          keys,
          'POST',
          `/orders/${encodeURIComponent(input.paymentRef)}/refunds`,
          {
            refund_amount: Math.round(input.amount * 100) / 100,
            refund_id: input.refundId,
            refund_note: (input.note || 'Refund').slice(0, 100),
            refund_speed: 'STANDARD',
          },
          input.refundId,
        ),
      );
    } catch (err) {
      if (
        err instanceof ProviderError &&
        err.kind === 'bad_request' &&
        /already exists|duplicate/i.test(err.providerCode ?? '')
      )
        return this.fetchRefund(keys, { ...input, providerRefundId: input.refundId });
      throw err;
    }
  }

  async fetchRefund(
    keys: GatewayKeys,
    input: { paymentRef: string; refundId: string; providerRefundId: string },
  ): Promise<GatewayRefund> {
    if (!LINK_ID_RE.test(input.paymentRef) || !LINK_ID_RE.test(input.providerRefundId))
      throw new ProviderError('bad_request', false, 'invalid_refund');
    return toRefund(
      await this.#obj(
        keys,
        'GET',
        `/orders/${encodeURIComponent(input.paymentRef)}/refunds/${encodeURIComponent(input.providerRefundId)}`,
      ),
    );
  }
}

let cashfree: CashfreeProvider | undefined;

/** The Cashfree adapter; CASHFREE_API_BASE points tests and staging at a stand-in API. */
export function cashfreeProvider(): CashfreeProvider {
  const stub = process.env.CASHFREE_API_BASE || undefined;
  cashfree ??= new CashfreeProvider({ sandboxBaseUrl: stub, productionBaseUrl: stub });
  return cashfree;
}

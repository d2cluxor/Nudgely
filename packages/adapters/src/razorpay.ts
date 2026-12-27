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
 * Razorpay Payment Links API (v1), with the merchant's own key id and secret (HTTP basic auth).
 * Our link id goes in `reference_id`, which Razorpay keeps unique per account, so a create that
 * timed out is found again instead of made twice. Razorpay's own SMS/email notices stay off:
 * the customer gets the link on WhatsApp from us.
 */
export interface RazorpayOptions {
  /** Tests point this at a stand-in server. */
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

type Json = Record<string, unknown>;
const STATUSES: GatewayLinkStatus[] = ['created', 'partially_paid', 'paid', 'expired', 'cancelled'];

/** Razorpay wants the smallest currency unit (paise) as an integer. */
export const toPaise = (rupees: number) => Math.round(rupees * 100);

/** Indian mobile numbers as Razorpay's contact field expects them: +91XXXXXXXXXX. */
function contact(phone: string | null | undefined): string | undefined {
  const d = (phone ?? '').replace(/\D/g, '');
  return d.length >= 10 && d.length <= 15 ? `+${d}` : undefined;
}

function toLink(d: Json): GatewayLink {
  const id = typeof d.id === 'string' ? d.id : '';
  const url = typeof d.short_url === 'string' ? d.short_url : '';
  const status = STATUSES.find((s) => s === d.status) ?? 'created';
  if (!id || !/^https:\/\//.test(url))
    throw new ProviderError('unknown', true, 'razorpay_bad_response');
  // `payments` lists the attempts on the link; a refund goes against the captured one.
  const payments = Array.isArray(d.payments) ? (d.payments as Json[]) : [];
  const captured = payments.find(
    (p) => p.status === 'captured' && typeof p.payment_id === 'string',
  );
  return {
    id,
    url,
    status,
    amountPaid: Number(d.amount_paid ?? 0) / 100,
    paymentRef: captured ? String(captured.payment_id) : null,
  };
}

function toRefund(d: Json): GatewayRefund {
  const id = typeof d.id === 'string' ? d.id : '';
  if (!id) throw new ProviderError('unknown', true, 'razorpay_bad_response');
  const st = String(d.status ?? '');
  return {
    id,
    status: st === 'processed' ? 'processed' : st === 'failed' ? 'failed' : 'pending',
    amount: Number(d.amount ?? 0) / 100,
    providerStatus: st,
  };
}

export class RazorpayProvider implements PaymentGatewayProvider {
  readonly provider = 'razorpay' as const;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(opts: RazorpayOptions = {}) {
    this.#base = (opts.baseUrl || 'https://api.razorpay.com').replace(/\/+$/, '');
    this.#fetch = opts.fetch ?? fetch;
    this.#timeoutMs = opts.timeoutMs ?? 15_000;
  }

  async #call(
    keys: GatewayKeys,
    method: 'GET' | 'POST',
    path: string,
    body?: Json,
    extraHeaders: Record<string, string> = {},
  ) {
    let res: Response;
    try {
      res = await this.#fetch(`${this.#base}/v1${path}`, {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`${keys.keyId}:${keys.keySecret}`).toString('base64')}`,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...extraHeaders,
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      throw new ProviderError('provider_unavailable', true, 'network');
    }
    const data = ((await res.json().catch(() => ({}))) ?? {}) as Json;
    if (res.ok) return data;
    const err = (data.error ?? {}) as Json;
    const description = typeof err.description === 'string' ? err.description : '';
    if (res.status === 401) throw new ProviderError('auth_expired', false, 'razorpay_401');
    if (res.status === 429) throw new ProviderError('rate_limited', true, 'razorpay_429', 5_000);
    if (res.status >= 500)
      throw new ProviderError('provider_unavailable', true, `razorpay_${res.status}`);
    // Razorpay's descriptions are plain sentences for the merchant ("The amount must be ...").
    throw new ProviderError(
      'bad_request',
      false,
      description.slice(0, 160) || `razorpay_${res.status}`,
    );
  }

  async verifyKeys(keys: GatewayKeys): Promise<void> {
    await this.#call(keys, 'GET', '/payment_links?count=1');
  }

  async createLink(keys: GatewayKeys, input: CreatePaymentLinkInput): Promise<GatewayLink> {
    // Razorpay needs expire_by at least 15 minutes ahead.
    const expireBy = Math.max(input.expiresAt.getTime(), Date.now() + 16 * 60_000);
    const phone = contact(input.customer?.phone);
    const name = input.customer?.name?.trim().slice(0, 60);
    try {
      return toLink(
        await this.#call(keys, 'POST', '/payment_links', {
          amount: toPaise(input.amount),
          currency: input.currency || 'INR',
          accept_partial: false,
          reference_id: input.referenceId,
          description: input.description.slice(0, 2000),
          expire_by: Math.floor(expireBy / 1000),
          ...(phone || name
            ? { customer: { ...(name ? { name } : {}), ...(phone ? { contact: phone } : {}) } }
            : {}),
          notify: { sms: false, email: false },
          reminder_enable: false,
          callback_url: input.callbackUrl,
          callback_method: 'get',
          notes: { source: 'nudgely' },
        }),
      );
    } catch (err) {
      // An earlier attempt may have gone through: Razorpay refuses a repeated reference_id.
      if (
        err instanceof ProviderError &&
        err.kind === 'bad_request' &&
        /reference/i.test(err.providerCode ?? '')
      ) {
        const found = await this.findByReference(keys, input.referenceId);
        if (found) return found;
      }
      throw err;
    }
  }

  async findByReference(keys: GatewayKeys, referenceId: string): Promise<GatewayLink | null> {
    const d = await this.#call(
      keys,
      'GET',
      `/payment_links?reference_id=${encodeURIComponent(referenceId)}`,
    );
    const list = Array.isArray(d.payment_links) ? (d.payment_links as Json[]) : [];
    const hit = list.find((l) => l.reference_id === referenceId);
    return hit ? toLink(hit) : null;
  }

  async fetchLink(keys: GatewayKeys, id: string): Promise<GatewayLink> {
    if (!/^plink_[A-Za-z0-9]+$/.test(id))
      throw new ProviderError('bad_request', false, 'invalid_link_id');
    return toLink(await this.#call(keys, 'GET', `/payment_links/${id}`));
  }

  async cancelLink(keys: GatewayKeys, id: string): Promise<void> {
    if (!/^plink_[A-Za-z0-9]+$/.test(id))
      throw new ProviderError('bad_request', false, 'invalid_link_id');
    await this.#call(keys, 'POST', `/payment_links/${id}/cancel`, {});
  }

  /**
   * Refunds go against the payment. `X-Refund-Idempotency` carries our refund id, so a repeated
   * request returns the first refund; `receipt` keeps our id on the refund too.
   */
  async createRefund(keys: GatewayKeys, input: CreateRefundInput): Promise<GatewayRefund> {
    if (!/^pay_[A-Za-z0-9]+$/.test(input.paymentRef))
      throw new ProviderError('bad_request', false, 'invalid_payment_id');
    return toRefund(
      await this.#call(
        keys,
        'POST',
        `/payments/${input.paymentRef}/refund`,
        {
          amount: toPaise(input.amount),
          speed: 'normal',
          receipt: input.refundId.slice(0, 40),
          notes: { source: 'nudgely', ...(input.note ? { reason: input.note.slice(0, 250) } : {}) },
        },
        { 'x-refund-idempotency': input.refundId },
      ),
    );
  }

  async fetchRefund(
    keys: GatewayKeys,
    input: { paymentRef: string; refundId: string; providerRefundId: string },
  ): Promise<GatewayRefund> {
    if (
      !/^pay_[A-Za-z0-9]+$/.test(input.paymentRef) ||
      !/^rfnd_[A-Za-z0-9]+$/.test(input.providerRefundId)
    )
      throw new ProviderError('bad_request', false, 'invalid_refund_id');
    return toRefund(
      await this.#call(
        keys,
        'GET',
        `/payments/${input.paymentRef}/refunds/${input.providerRefundId}`,
      ),
    );
  }
}

let razorpay: RazorpayProvider | undefined;

/** The Razorpay adapter; RAZORPAY_API_BASE points tests and staging at a stand-in API. */
export function razorpayProvider(): RazorpayProvider {
  razorpay ??= new RazorpayProvider({ baseUrl: process.env.RAZORPAY_API_BASE || undefined });
  return razorpay;
}

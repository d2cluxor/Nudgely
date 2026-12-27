import { createHash } from 'node:crypto';
import {
  ProviderError,
  type CreatePaymentLinkInput,
  type CreateRefundInput,
  type GatewayKeys,
  type GatewayLink,
  type GatewayRefund,
  type PaymentGatewayProvider,
} from '@nudgely/core/ports';

/**
 * PayU India, merchant "postservice" API with the merchant's own key and salt. Every call is a
 * form post of key, command, var1.. and hash = sha512(key|command|var1|salt). Test keys go to
 * test.payu.in, live keys to info.payu.in; PayU keys do not say which, so the brand chooses.
 *
 * - Links: `create_invoice` makes an email/SMS-free payment link for a transaction id (txnid).
 *   Our link id becomes the txnid (base 36, 25 characters, PayU's limit), so a retry asks for
 *   the same txnid and PayU refuses a duplicate instead of making a second link.
 * - Status: `verify_payment` on the txnid. A link PayU never saw a payment for stays open; its
 *   expiry is ours (`validation_period`).
 * - Refunds: `cancel_refund_transaction` on the payment (mihpayid) with our refund id as the
 *   token PayU keeps unique; `check_action_status` on PayU's request id.
 */
export interface PayuOptions {
  /** Tests point these at a stand-in server. */
  testBaseUrl?: string;
  liveBaseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

type Json = Record<string, unknown>;
const TXNID_RE = /^[A-Za-z0-9]{1,25}$/;

/** Our uuid as a 25-character PayU txnid (128 bits fit in 25 base-36 digits). */
export function payuTxnId(referenceId: string): string {
  const hex = referenceId.replace(/-/g, '');
  if (/^[0-9a-f]{32}$/i.test(hex)) return BigInt(`0x${hex}`).toString(36).padStart(25, '0');
  const plain = referenceId.replace(/[^A-Za-z0-9]/g, '');
  if (!plain || plain.length > 25)
    throw new ProviderError('bad_request', false, 'invalid_reference');
  return plain;
}

export function payuHash(key: string, command: string, var1: string, salt: string): string {
  return createHash('sha512').update(`${key}|${command}|${var1}|${salt}`).digest('hex');
}

/** A short PayU refund token from our refund uuid (PayU keeps it unique per merchant). */
const refundToken = (refundId: string) => payuTxnId(refundId);

export class PayuProvider implements PaymentGatewayProvider {
  readonly provider = 'payu' as const;
  readonly #test: string;
  readonly #live: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(opts: PayuOptions = {}) {
    this.#test = (opts.testBaseUrl || 'https://test.payu.in').replace(/\/+$/, '');
    this.#live = (opts.liveBaseUrl || 'https://info.payu.in').replace(/\/+$/, '');
    this.#fetch = opts.fetch ?? fetch;
    this.#timeoutMs = opts.timeoutMs ?? 15_000;
  }

  async #call(keys: GatewayKeys, command: string, vars: string[]): Promise<Json> {
    const base = keys.mode === 'test' ? this.#test : this.#live;
    const form = new URLSearchParams({ key: keys.keyId, command });
    vars.forEach((v, i) => form.set(`var${i + 1}`, v));
    form.set('hash', payuHash(keys.keyId, command, vars[0] ?? '', keys.keySecret));
    let res: Response;
    try {
      res = await this.#fetch(`${base}/merchant/postservice.php?form=2`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      throw new ProviderError('provider_unavailable', true, 'network');
    }
    if (res.status === 429) throw new ProviderError('rate_limited', true, 'payu_429', 5_000);
    if (res.status >= 500)
      throw new ProviderError('provider_unavailable', true, `payu_${res.status}`);
    const data = ((await res.json().catch(() => null)) ?? null) as Json | null;
    if (!res.ok || !data)
      throw new ProviderError('provider_unavailable', true, `payu_${res.status}`);
    const msg = typeof data.msg === 'string' ? data.msg : '';
    // PayU answers 200 for everything; a wrong key or salt shows up as the message.
    if (/invalid (hash|key)|merchant key/i.test(msg))
      throw new ProviderError('auth_expired', false, 'payu_auth');
    return data;
  }

  async verifyKeys(keys: GatewayKeys): Promise<void> {
    await this.#call(keys, 'verify_payment', ['nudgelykeycheck']);
  }

  async createLink(keys: GatewayKeys, input: CreatePaymentLinkInput): Promise<GatewayLink> {
    const txnid = payuTxnId(input.referenceId);
    const hours = Math.min(
      Math.max(Math.ceil((input.expiresAt.getTime() - Date.now()) / 3600_000), 1),
      24 * 30,
    );
    const phone = (input.customer?.phone ?? '').replace(/\D/g, '').slice(-10);
    const d = await this.#call(keys, 'create_invoice', [
      JSON.stringify({
        amount: (Math.round(input.amount * 100) / 100).toFixed(2),
        txnid,
        productinfo: input.description.slice(0, 100),
        firstname: input.customer?.name?.trim().slice(0, 60) || 'Customer',
        email: input.customer?.email?.trim() || '',
        phone,
        validation_period: String(hours),
        time_unit: 'H',
        send_email_now: '0',
        send_sms: '0',
      }),
    ]);
    const url = typeof d.URL === 'string' ? d.URL : '';
    if (/^https:\/\//.test(url))
      return { id: txnid, url, status: 'created', amountPaid: 0, paymentRef: null };
    const msg = typeof d.msg === 'string' ? d.msg : typeof d.Status === 'string' ? d.Status : '';
    // An earlier attempt went through: PayU refuses the same txnid. It has no call that returns
    // the link again, so the merchant sees why the link failed.
    if (/duplicate|already/i.test(msg))
      throw new ProviderError(
        'bad_request',
        false,
        'PayU already has a link for this payment; send a new one.',
      );
    throw new ProviderError('bad_request', false, msg.slice(0, 160) || 'payu_bad_response');
  }

  async findByReference(keys: GatewayKeys, referenceId: string): Promise<GatewayLink | null> {
    void keys;
    void referenceId;
    return null;
  }

  async fetchLink(keys: GatewayKeys, id: string): Promise<GatewayLink> {
    if (!TXNID_RE.test(id)) throw new ProviderError('bad_request', false, 'invalid_link_id');
    const d = await this.#call(keys, 'verify_payment', [id]);
    const details = (d.transaction_details ?? {}) as Record<string, Json>;
    const t = details[id] ?? {};
    const status = String(t.status ?? '').toLowerCase();
    const paid = status === 'success';
    const mihpayid = typeof t.mihpayid === 'string' && /^\d+$/.test(t.mihpayid) ? t.mihpayid : null;
    return {
      id,
      url: '',
      status: paid ? 'paid' : 'created',
      amountPaid: paid ? Number(t.amt ?? t.transaction_amount ?? 0) : 0,
      paymentRef: paid ? mihpayid : null,
    };
  }

  async createRefund(keys: GatewayKeys, input: CreateRefundInput): Promise<GatewayRefund> {
    if (!/^\d+$/.test(input.paymentRef))
      throw new ProviderError('bad_request', false, 'invalid_payment_id');
    const amount = (Math.round(input.amount * 100) / 100).toFixed(2);
    const d = await this.#call(keys, 'cancel_refund_transaction', [
      input.paymentRef,
      refundToken(input.refundId),
      amount,
    ]);
    const requestId = d.request_id != null ? String(d.request_id) : '';
    if (Number(d.status) === 1 && requestId)
      return {
        id: requestId,
        status: 'pending',
        amount: Number(amount),
        providerStatus: String(d.msg ?? ''),
      };
    const msg = typeof d.msg === 'string' ? d.msg : '';
    throw new ProviderError('bad_request', false, msg.slice(0, 160) || 'payu_refund_refused');
  }

  async fetchRefund(
    keys: GatewayKeys,
    input: { paymentRef: string; refundId: string; providerRefundId: string },
  ): Promise<GatewayRefund> {
    if (!/^[A-Za-z0-9]{1,40}$/.test(input.providerRefundId))
      throw new ProviderError('bad_request', false, 'invalid_refund_id');
    const d = await this.#call(keys, 'check_action_status', [input.providerRefundId]);
    const details = (d.transaction_details ?? {}) as Record<string, unknown>;
    const entry = details[input.providerRefundId];
    // PayU nests the request under its id, sometimes once more under the mihpayid.
    const flat = (
      entry && typeof entry === 'object' && !('status' in (entry as Json))
        ? Object.values(entry as Record<string, Json>)[0]
        : entry
    ) as Json | undefined;
    const st = String(flat?.status ?? '').toLowerCase();
    return {
      id: input.providerRefundId,
      status:
        st === 'success' ? 'processed' : st === 'failure' || st === 'failed' ? 'failed' : 'pending',
      amount: Number(flat?.amount ?? 0),
      providerStatus: st,
    };
  }
}

let payu: PayuProvider | undefined;

/** The PayU adapter; PAYU_API_BASE points tests and staging at a stand-in API. */
export function payuProvider(): PayuProvider {
  const stub = process.env.PAYU_API_BASE || undefined;
  payu ??= new PayuProvider({ testBaseUrl: stub, liveBaseUrl: stub });
  return payu;
}

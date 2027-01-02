import { randomUUID } from 'node:crypto';
import {
  ProviderError,
  type AdapterContext,
  type SmsDeliveryReport,
  type SmsProvider,
  type SmsSendRequest,
} from '@nudgely/core/ports';
import type { SmsDeliveryState } from '@nudgely/core';

/**
 * MSG91 text SMS with DLT fields: POST api.msg91.com/api/v2/sendsms, `authkey` header, body
 * { sender, route, DLT_TE_ID, sms: [{ message, to }] } (checked 2 Jan 2027:
 * msg91.com/help/MSG91/how-to-send-sms-in-clevertap-with-msg91). MSG91's main docs now lead with
 * the v5 Flow API; v2 is still in its help pages. `PE_ID` [EXT-VERIFY] — not in public docs as of
 * 2 Jan 2027 (the entity id is usually set on the MSG91 account); a live send settles whether it
 * is read or ignored. The brand brings its own MSG91 account: the credential is its auth key.
 * Route 4 is transactional/service, route 1 promotional. Delivery reports are pushed to the
 * webhook URL set in MSG91.
 */
export interface Msg91Options {
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

type Json = Record<string, unknown>;

/**
 * MSG91 report status codes: 1 delivered, 2 failed, 9 NDNC (DND), 16/25 rejected, 17 blocked
 * number (checked 2 Jan 2027: msg91.com/help/webhooks/how-can-i-get-the-delivery-reports-on-my-webhook-url).
 * 8/0 pending and 26 rejected [EXT-VERIFY] — not in public docs as of 2 Jan 2027; a real
 * delivery report log settles them.
 */
export function msg91State(code: string): SmsDeliveryState {
  if (code === '1') return 'delivered';
  if (code === '9') return 'dnd';
  if (code === '16' || code === '17' || code === '25' || code === '26') return 'rejected';
  if (code === '8' || code === '0') return 'pending';
  return 'failed';
}

export class Msg91SmsProvider implements SmsProvider {
  readonly id = 'sms_msg91' as const;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #timeout: number;

  constructor(opts: Msg91Options = {}) {
    this.#base = (opts.baseUrl ?? 'https://api.msg91.com').replace(/\/+$/, '');
    this.#fetch = opts.fetch ?? fetch;
    this.#timeout = opts.timeoutMs ?? 15_000;
  }

  async #call(key: string, method: string, path: string, body?: Json): Promise<Json> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.#base}${path}`, {
        method,
        headers: {
          authkey: key,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.#timeout),
      });
    } catch {
      throw new ProviderError('provider_unavailable', true, 'network');
    }
    const text = await res.text();
    let data: Json;
    try {
      data = JSON.parse(text) as Json;
    } catch {
      data = { message: text };
    }
    if (res.status === 401 || res.status === 403)
      throw new ProviderError('auth_expired', false, `http_${res.status}`);
    if (res.status === 429) throw new ProviderError('rate_limited', true, 'http_429');
    if (res.status >= 500)
      throw new ProviderError('provider_unavailable', true, `http_${res.status}`);
    if (!res.ok || data.type === 'error') {
      const msg = String(data.message ?? data.msg ?? '').toLowerCase();
      if (/auth|key/.test(msg)) throw new ProviderError('auth_expired', false, 'authkey');
      if (/dlt|template/.test(msg))
        throw new ProviderError('template_not_approved', false, 'dlt_mismatch');
      if (/balance|credit/.test(msg))
        throw new ProviderError('account_suspended', false, 'no_balance');
      if (/number|mobile/.test(msg))
        throw new ProviderError('invalid_recipient', false, 'invalid_number');
      throw new ProviderError('bad_request', false, `http_${res.status}`);
    }
    return data;
  }

  async send(ctx: AdapterContext, req: SmsSendRequest): Promise<{ providerMessageId: string }> {
    if (!/^\+91\d{10}$/.test(req.to))
      throw new ProviderError('invalid_recipient', false, 'not_indian_number');
    const data = await ctx.credentials.use((s) =>
      this.#call(s.toString('utf8'), 'POST', '/api/v2/sendsms', {
        sender: req.header,
        route: req.category === 'promotional' ? '1' : '4',
        country: '91',
        unicode: [...req.text].some((ch) => ch.charCodeAt(0) > 127) ? 1 : 0,
        DLT_TE_ID: req.dltTemplateId,
        PE_ID: req.dltEntityId,
        sms: [{ message: req.text, to: [req.to.slice(3)] }],
      }),
    );
    const id = String(data.message ?? data.request_id ?? '');
    if (!/^[\w-]{6,80}$/.test(id))
      throw new ProviderError('provider_unavailable', true, 'no_request_id');
    return { providerMessageId: id };
  }

  async checkKey(key: string): Promise<{ ok: boolean; balance?: number | null }> {
    try {
      const d = await this.#call(key, 'GET', '/api/balance.php?type=4');
      const n = Number(d.message ?? d.balance ?? NaN);
      return { ok: true, balance: Number.isFinite(n) ? n : null };
    } catch (err) {
      if (err instanceof ProviderError && err.kind === 'auth_expired') return { ok: false };
      throw err;
    }
  }

  /** MSG91 posts `data` = a JSON array of {requestId, report: [{number, status, desc, date}]} (as a string or already parsed). */
  parseDeliveryReports(body: unknown): SmsDeliveryReport[] {
    let raw: unknown = body;
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'data' in raw)
      raw = (raw as Json).data;
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch {
        return [];
      }
    }
    if (!Array.isArray(raw)) return [];
    const out: SmsDeliveryReport[] = [];
    for (const item of raw.slice(0, 500)) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Json;
      const id = String(r.requestId ?? r.request_id ?? '');
      if (!/^[\w-]{6,80}$/.test(id)) continue;
      const reports = Array.isArray(r.report) ? (r.report as Json[]) : [];
      for (const rep of reports.slice(0, 100)) {
        const code = String(rep.status ?? '');
        const at = new Date(
          String(rep.date ?? '').replace(' ', 'T') +
            (/[zZ+]/.test(String(rep.date ?? '')) ? '' : '+05:30'),
        );
        out.push({
          providerMessageId: id,
          number: String(rep.number ?? '')
            .replace(/\D/g, '')
            .slice(-12),
          state: msg91State(code),
          code: code.slice(0, 10) || 'unknown',
          occurredAt: Number.isNaN(at.getTime()) ? new Date() : at,
        });
      }
    }
    return out;
  }
}

/**
 * Test sender: nothing leaves the building. Numbers ending in 0000 fail as invalid; the db layer
 * reports numbers ending in 1111 as DND and the rest as delivered (see `sandboxDeliveryState`).
 */
export class SandboxSmsProvider implements SmsProvider {
  readonly id = 'sms_sandbox' as const;
  readonly sent: Array<SmsSendRequest & { providerMessageId: string }> = [];

  async send(_ctx: AdapterContext, req: SmsSendRequest): Promise<{ providerMessageId: string }> {
    if (!/^\+91\d{10}$/.test(req.to))
      throw new ProviderError('invalid_recipient', false, 'not_indian_number');
    if (req.to.endsWith('0000'))
      throw new ProviderError('invalid_recipient', false, 'invalid_number');
    const providerMessageId = `sbx${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    this.sent.push({ ...req, providerMessageId });
    if (this.sent.length > 200) this.sent.shift();
    return { providerMessageId };
  }

  async checkKey(): Promise<{ ok: boolean; balance?: number | null }> {
    return { ok: true, balance: null };
  }

  parseDeliveryReports(): SmsDeliveryReport[] {
    return [];
  }
}

export function sandboxDeliveryState(to: string): SmsDeliveryState {
  return to.endsWith('1111') ? 'dnd' : 'delivered';
}

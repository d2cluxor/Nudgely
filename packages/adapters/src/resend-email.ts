import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DnsRecord } from '@nudgely/core';
import {
  ProviderError,
  type AdapterContext,
  type EmailProvider,
  type NormalizedEvent,
  type SendResult,
} from '@nudgely/core/ports';

/**
 * Resend (https://resend.com/docs/api-reference). One platform API key; each brand's domain is
 * added to the platform account. Webhooks are signed with Svix (svix-id, svix-timestamp,
 * svix-signature: "v1,<base64 HMAC-SHA256 of `${id}.${timestamp}.${body}`>" with the base64
 * secret after "whsec_").
 */
export interface ResendOptions {
  apiKey: string;
  webhookSecret?: string;
  /** Resend region for new domains (nearest to India: ap-northeast-1). */
  region?: 'us-east-1' | 'eu-west-1' | 'sa-east-1' | 'ap-northeast-1';
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const UA = 'nudgely/1.0';
const TOLERANCE_S = 5 * 60;

interface ResendRecord {
  record?: string;
  name?: string;
  type?: string;
  value?: string;
  status?: string;
  priority?: number;
}

export class ResendEmailProvider implements EmailProvider {
  readonly id = 'resend' as const;
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  constructor(private readonly opts: ResendOptions) {
    this.base = (opts.baseUrl ?? 'https://api.resend.com').replace(/\/$/, '');
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async call<T>(
    ctx: AdapterContext | null,
    method: string,
    path: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.opts.apiKey}`,
          'content-type': 'application/json',
          'user-agent': UA,
          ...extra,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctx?.signal ?? AbortSignal.timeout(15_000),
      });
    } catch {
      throw new ProviderError('provider_unavailable', true, 'network');
    }
    if (res.ok) return (await res.json().catch(() => ({}))) as T;
    // The body names the problem (never the key); keep only its error name.
    const err = (await res.json().catch(() => ({}))) as { name?: unknown; message?: unknown };
    const name = typeof err.name === 'string' ? err.name.slice(0, 60) : `http_${res.status}`;
    if (res.status === 401 || (res.status === 403 && /api_key|restricted/.test(name)))
      throw new ProviderError('auth_expired', false, name);
    if (res.status === 429) {
      const quota = /quota/.test(name);
      throw new ProviderError('rate_limited', !quota, name, quota ? undefined : 2_000);
    }
    if (res.status === 403)
      throw new ProviderError(
        'bad_request',
        false,
        name === `http_403` ? 'domain_not_verified' : name,
      );
    if (res.status === 404) throw new ProviderError('bad_request', false, 'not_found');
    if (res.status === 409) throw new ProviderError('bad_request', false, name);
    if (res.status >= 500) throw new ProviderError('provider_unavailable', true, name);
    throw new ProviderError('bad_request', false, name);
  }

  async createDomain(ctx: AdapterContext, domain: string) {
    const r = await this.call<{ id?: string; records?: ResendRecord[] }>(ctx, 'POST', '/domains', {
      name: domain,
      region: this.opts.region ?? 'ap-northeast-1',
    });
    if (!r.id) throw new ProviderError('unknown', true, 'resend_bad_response');
    return { providerDomainId: r.id, records: mapRecords(r.records, domain) };
  }

  async getDomain(ctx: AdapterContext, id: string) {
    const r = await this.call<{ status?: string; name?: string; records?: ResendRecord[] }>(
      ctx,
      'GET',
      `/domains/${encodeURIComponent(id)}`,
    );
    return { status: r.status ?? 'unknown', records: mapRecords(r.records, r.name ?? '') };
  }

  async verifyDomain(ctx: AdapterContext, id: string) {
    await this.call(ctx, 'POST', `/domains/${encodeURIComponent(id)}/verify`);
  }

  async deleteDomain(ctx: AdapterContext, id: string) {
    try {
      await this.call(ctx, 'DELETE', `/domains/${encodeURIComponent(id)}`);
    } catch (err) {
      if (!(err instanceof ProviderError && err.providerCode === 'not_found')) throw err;
    }
  }

  async send(ctx: AdapterContext, msg: Parameters<EmailProvider['send']>[1]): Promise<SendResult> {
    const r = await this.call<{ id?: string }>(
      ctx,
      'POST',
      '/emails',
      {
        from: msg.from,
        to: [msg.to],
        subject: msg.subject,
        html: msg.html,
        text: msg.text,
        ...(msg.replyTo ? { reply_to: msg.replyTo } : {}),
        ...(msg.headers && Object.keys(msg.headers).length ? { headers: msg.headers } : {}),
        tags: [
          { name: 'workspace_id', value: msg.tags.workspaceId },
          { name: 'message_id', value: msg.tags.messageId },
          { name: 'channel_account_id', value: msg.tags.channelAccountId },
        ],
      },
      msg.idempotencyKey ? { 'idempotency-key': msg.idempotencyKey.slice(0, 256) } : {},
    );
    if (!r.id) throw new ProviderError('unknown', false, 'resend_bad_response');
    return { providerMessageId: r.id, acceptedAt: new Date() };
  }

  verifyWebhook(rawBody: string, headers: Headers): boolean {
    return verifySvix(
      rawBody,
      headers,
      this.opts.webhookSecret ?? '',
      this.opts.now?.() ?? Date.now(),
    );
  }

  parseWebhook(payload: unknown): NormalizedEvent[] {
    return parseResendEvent(payload);
  }
}

const RECORD_PURPOSE: Record<string, string> = {
  DKIM: 'DKIM',
  SPF: 'SPF',
  DMARC: 'DMARC',
  Tracking: 'Tracking',
};

function mapRecords(records: ResendRecord[] | undefined, domain: string): DnsRecord[] {
  return (records ?? []).flatMap((r) => {
    const type = r.type === 'TXT' || r.type === 'CNAME' || r.type === 'MX' ? r.type : null;
    if (!type || !r.name || !r.value) return [];
    // Resend gives the host relative to the domain ("resend._domainkey"); show the full name.
    const name =
      r.name === '@' || r.name === domain
        ? domain
        : r.name.endsWith(`.${domain}`) || !domain
          ? r.name
          : `${r.name}.${domain}`;
    const status =
      r.status === 'verified'
        ? 'verified'
        : r.status === 'failed' || r.status === 'temporary_failure'
          ? 'failed'
          : r.status === 'pending'
            ? 'pending'
            : 'not_started';
    return [
      {
        purpose: RECORD_PURPOSE[r.record ?? ''] ?? r.record ?? type,
        type,
        name,
        value: r.value,
        status,
        ...(typeof r.priority === 'number' ? { priority: r.priority } : {}),
      },
    ];
  });
}

/** Svix signature check (constant-time; any of the space-separated v1 signatures may match). */
export function verifySvix(body: string, headers: Headers, secret: string, nowMs: number): boolean {
  const id = headers.get('svix-id');
  const ts = headers.get('svix-timestamp');
  const sigs = headers.get('svix-signature');
  if (!id || !ts || !sigs || !secret) return false;
  const t = Number(ts);
  if (!Number.isFinite(t) || Math.abs(nowMs / 1000 - t) > TOLERANCE_S) return false;
  let key: Buffer;
  try {
    key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  } catch {
    return false;
  }
  if (!key.length) return false;
  const expected = createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest();
  return sigs.split(' ').some((part) => {
    const [v, sig] = part.split(',');
    if (v !== 'v1' || !sig) return false;
    const got = Buffer.from(sig, 'base64');
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

/** Signs like Svix (tests and the local stand-in). */
export function signSvix(
  body: string,
  secret: string,
  nowMs: number,
  id = `msg_${randomUUID()}`,
): Record<string, string> {
  const ts = String(Math.floor(nowMs / 1000));
  const sig = createHmac('sha256', Buffer.from(secret.replace(/^whsec_/, ''), 'base64'))
    .update(`${id}.${ts}.${body}`)
    .digest('base64');
  return { 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': `v1,${sig}` };
}

const EVENT_TYPES: Record<string, Extract<NormalizedEvent, { kind: 'email_event' }>['type']> = {
  'email.sent': 'sent',
  'email.delivered': 'delivered',
  'email.delivery_delayed': 'delayed',
  'email.bounced': 'bounced',
  'email.complained': 'complained',
  'email.opened': 'opened',
  'email.clicked': 'clicked',
  'email.failed': 'failed',
  'email.suppressed': 'failed',
};

export function parseResendEvent(payload: unknown): NormalizedEvent[] {
  const p = payload as {
    type?: unknown;
    created_at?: unknown;
    data?: Record<string, unknown>;
  } | null;
  const type = typeof p?.type === 'string' ? EVENT_TYPES[p.type] : undefined;
  const data = p?.data;
  if (!type || !data || typeof data.email_id !== 'string') return [];
  const at = new Date(
    typeof data.created_at === 'string'
      ? data.created_at
      : typeof p!.created_at === 'string'
        ? (p!.created_at as string)
        : Date.now(),
  );
  const tags = (data.tags && typeof data.tags === 'object' ? data.tags : {}) as Record<
    string,
    unknown
  >;
  const ev: Extract<NormalizedEvent, { kind: 'email_event' }> = {
    kind: 'email_event',
    providerMessageId: data.email_id,
    type,
    occurredAt: Number.isNaN(at.getTime()) ? new Date() : at,
  };
  if (typeof tags.message_id === 'string') ev.messageId = tags.message_id;
  if (type === 'bounced') {
    const b = (data.bounce ?? {}) as { type?: unknown; subType?: unknown };
    ev.bounceType = b.type === 'Permanent' ? 'hard' : 'soft';
    ev.detail = [b.type, b.subType]
      .filter((x) => typeof x === 'string')
      .join(':')
      .slice(0, 80);
  }
  if (p!.type === 'email.suppressed') ev.detail = 'suppressed_by_provider';
  return [ev];
}

/** Tag values the webhook routes on: the channel account id (see app.ingest_inbound_event). */
export function resendRoute(payload: unknown): {
  accountId: string | null;
  dedupeKey: string | null;
  topic: string | null;
} {
  const p = payload as {
    type?: unknown;
    data?: { email_id?: unknown; tags?: Record<string, unknown> };
  } | null;
  const accountId =
    typeof p?.data?.tags?.channel_account_id === 'string' ? p.data.tags.channel_account_id : null;
  const emailId = typeof p?.data?.email_id === 'string' ? p.data.email_id : null;
  const topic = typeof p?.type === 'string' ? p.type.slice(0, 60) : null;
  return { accountId, topic, dedupeKey: emailId && topic ? `${topic}:${emailId}` : null };
}

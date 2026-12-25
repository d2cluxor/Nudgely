/**
 * Outbound webhooks (doc 06 §6, FR-API webhooks). Pure rules shared by the database layer, the
 * worker and the UI: the event catalogue, the retry schedule with jitter, how a response is
 * classified, and which addresses may receive deliveries (SSRF guard).
 */

/** Events an endpoint can subscribe to (the P1 subset that has data behind it today). */
export const WEBHOOK_EVENT_TYPES = [
  { type: 'checkout.abandoned', label: 'Cart abandoned', group: 'Carts' },
  { type: 'checkout.recovered', label: 'Cart recovered (order placed)', group: 'Carts' },
  { type: 'order.cod_confirmed', label: 'COD order confirmed', group: 'COD' },
  { type: 'order.cod_cancelled', label: 'COD order: customer asked to cancel', group: 'COD' },
  { type: 'order.cod_unconfirmed', label: 'COD order: no reply in time', group: 'COD' },
  { type: 'cod_confirmation.state_changed', label: 'Any COD confirmation change', group: 'COD' },
  { type: 'payment_link.paid', label: 'COD order paid online instead', group: 'COD' },
  { type: 'whatsapp_payment.paid', label: 'Customer paid inside WhatsApp', group: 'Payments' },
  { type: 'consent.granted', label: 'Consent granted', group: 'Consent' },
  { type: 'consent.withdrawn', label: 'Consent withdrawn (incl. STOP)', group: 'Consent' },
  { type: 'inbound.button_reply', label: 'Customer tapped a button', group: 'Replies' },
  { type: 'inbound.text', label: 'Customer sent a message', group: 'Replies' },
  { type: 'inbound.order', label: 'Customer sent a cart from the catalog', group: 'Replies' },
  { type: 'inbound.form_submitted', label: 'Customer filled in a form', group: 'Replies' },
  { type: 'inbound.opt_out', label: 'Customer opted out by keyword', group: 'Replies' },
  { type: 'contact.erased', label: 'Contact data erased', group: 'Contacts' },
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number]['type'] | 'ping';
export const WEBHOOK_TYPE_SET: ReadonlySet<string> = new Set(
  WEBHOOK_EVENT_TYPES.map((e) => e.type),
);

export const WEBHOOK_API_VERSION = '2027-01-01';
export const WEBHOOK_MAX_ATTEMPTS = 12;
export const WEBHOOK_TIMEOUT_MS = 10_000;
export const WEBHOOK_HEADERS = {
  id: 'Nudgely-Webhook-Id',
  timestamp: 'Nudgely-Webhook-Timestamp',
  signature: 'Nudgely-Signature',
} as const;
export const WEBHOOK_USER_AGENT = 'Nudgely-Webhooks/1.0';

/** Delay before attempt n+1 after attempt n failed (doc 06 §6.4), before jitter. */
const SCHEDULE_SECONDS = [30, 120, 300, 900, 1800, 3600, 7200, 10800, 14400, 18000, 28800];

/**
 * When to try again after `attempt` (1-based) failed, or null when attempts are used up.
 * `random` is in [0, 1); the delay is multiplied by a factor in [0.8, 1.2].
 */
export function nextRetryDelayMs(
  attempt: number,
  random: number,
  retryAfterMs?: number | null,
): number | null {
  if (attempt >= WEBHOOK_MAX_ATTEMPTS) return null;
  const base = SCHEDULE_SECONDS[Math.max(attempt - 1, 0)]! * 1000;
  const jittered = Math.round(base * (0.8 + 0.4 * random));
  // 429 Retry-After is honoured up to an hour, but never sooner than the schedule.
  if (retryAfterMs && retryAfterMs > 0)
    return Math.max(jittered, Math.min(retryAfterMs, 3_600_000));
  return jittered;
}

export type AttemptOutcome = 'succeeded' | 'retry' | 'gone';

/** Any 2xx succeeds; 410 Gone disables the endpoint; everything else is retried. */
export function classifyResponse(status: number | null): AttemptOutcome {
  if (status != null && status >= 200 && status < 300) return 'succeeded';
  if (status === 410) return 'gone';
  return 'retry';
}

/** Retry-After as seconds or an HTTP date, in milliseconds. */
export function parseRetryAfter(v: string | null | undefined, now = Date.now()): number | null {
  if (!v) return null;
  if (/^\d+$/.test(v.trim())) return Number(v.trim()) * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.max(t - now, 0);
}

export type UrlProblem = { ok: true; url: URL } | { ok: false; message: string };

/** Endpoint URL as typed by the merchant: https, a host name, port 443 or 8443, no credentials. */
export function checkEndpointUrl(raw: string, opts: { allowPrivate?: boolean } = {}): UrlProblem {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, message: 'Enter a full address starting with https://' };
  }
  if (url.protocol !== 'https:')
    return { ok: false, message: 'The address must start with https://' };
  if (url.username || url.password)
    return { ok: false, message: 'Leave the user name and password out of the address.' };
  if (url.href.length > 2000) return { ok: false, message: 'The address is too long.' };
  if (!opts.allowPrivate) {
    if (url.port && !['443', '8443'].includes(url.port))
      return { ok: false, message: 'Use port 443 or 8443.' };
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (
      isIpLiteral(host)
        ? !isPublicIp(host)
        : /(^|\.)(localhost|local|internal|localdomain)$/i.test(host)
    )
      return { ok: false, message: 'The address must be reachable on the public internet.' };
  }
  return { ok: true, url };
}

function isIpLiteral(h: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':');
}

/** False for loopback, private, link-local, CGNAT, multicast and reserved ranges (v4 and v6). */
export function isPublicIp(ip: string): boolean {
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v4)) {
    const [a, b] = v4.split('.').map(Number) as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
    if (a === 169 && b === 254) return false; // link-local, cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && (b === 168 || b === 0)) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    return true;
  }
  const h = ip.toLowerCase();
  if (h === '::' || h === '::1') return false;
  if (/^f[cd]/.test(h)) return false; // unique local
  if (/^fe[89ab]/.test(h)) return false; // link-local
  if (h.startsWith('ff')) return false; // multicast
  if (h.startsWith('64:ff9b:')) return false; // NAT64 can reach private v4
  return true;
}

/** The JSON body a receiver gets (doc 06 §6.2). `id` is the event id, stable across retries. */
export function webhookEnvelope(e: {
  eventId: string;
  type: string;
  createdAt: Date;
  workspaceId: string;
  object: Record<string, unknown>;
  livemode: boolean;
}): Record<string, unknown> {
  return {
    id: e.eventId,
    type: e.type,
    api_version: WEBHOOK_API_VERSION,
    created_at: e.createdAt.toISOString(),
    workspace_id: e.workspaceId,
    livemode: e.livemode,
    data: { object: e.object },
  };
}

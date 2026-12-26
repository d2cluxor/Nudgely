import { createHash } from 'node:crypto';
import type { Ingest } from './ingest';

/**
 * SMS delivery reports (BUILD-PLAN C2): `POST|GET /webhooks/sms/<provider>/<key>`.
 *
 * Aggregators such as MSG91 do not sign their webhooks, so each sender has its own long random
 * key in the URL (shown in Settings → Channels → SMS); app.ingest_inbound_event routes the key to
 * the brand, and an unknown key is parked, never processed. The body (JSON, form or query string)
 * is stored as it came; the worker parses it with the provider's adapter.
 */
const MAX_BODY_BYTES = 512 * 1024;
const PROVIDERS = new Set(['msg91', 'sandbox']);
const KEY_RE = /^[A-Za-z0-9_-]{20,64}$/;

export interface SmsWebhookDeps {
  ingest: Ingest;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

export async function handleSmsWebhook(
  request: Request,
  params: { provider: string; key: string },
  deps: SmsWebhookDeps,
): Promise<Response> {
  const log = deps.log ?? (() => undefined);
  if (!PROVIDERS.has(params.provider) || !KEY_RE.test(params.key)) return json(404, 'not_found');
  if (Number(request.headers.get('content-length') ?? '0') > MAX_BODY_BYTES)
    return json(413, 'payload_too_large');
  let body: unknown;
  let raw: string;
  if (request.method === 'GET') {
    const q = Object.fromEntries(new URL(request.url).searchParams);
    raw = JSON.stringify(q);
    body = q;
  } else {
    raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return json(413, 'payload_too_large');
    body = parseBody(raw, request.headers.get('content-type') ?? '');
  }
  if (body == null || (typeof body === 'object' && !Object.keys(body).length))
    return json(400, 'empty_body');
  const dedupeKey = `dlr:${createHash('sha256').update(raw).digest('hex').slice(0, 40)}`;
  try {
    const outcome = await deps.ingest({
      provider: 'sms_aggregator',
      externalAccountId: params.key,
      topic: 'delivery_report',
      dedupeKey,
      headers: {},
      payload: { provider: params.provider === 'msg91' ? 'sms_msg91' : 'sms_sandbox', body },
    });
    log('sms.ingested', { provider: params.provider, outcome });
  } catch (err) {
    log('sms.ingest_failed', { error: err instanceof Error ? err.message.slice(0, 120) : 'error' });
    return json(503, 'temporarily_unavailable');
  }
  // Unknown keys get the same answer, so the URL cannot be probed.
  return Response.json({ received: true });
}

function parseBody(raw: string, type: string): unknown {
  const text = raw.trim();
  if (!text) return null;
  if (type.includes('json') || text.startsWith('{') || text.startsWith('[')) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  }
  return Object.fromEntries(new URLSearchParams(text));
}

function json(status: number, error: string) {
  return Response.json({ error }, { status });
}

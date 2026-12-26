import { createHash } from 'node:crypto';
import { LOYALTY_SECRET_HEADER } from '@nudgely/core';
import type { Ingest } from './ingest';

/**
 * Loyalty webhooks (BUILD-PLAN C4): `POST /webhooks/loyalty/nector/<key>`.
 *
 * Nector does not document how its webhook secret signs requests, so each brand gets a long
 * random key in the address plus a secret it adds in Nector as the `x-nudgely-secret` header.
 * The key routes the event (app.ingest_inbound_event); only a hash of the header value is stored,
 * and the worker compares it with the brand's secret before using the event. Unknown keys get
 * the same answer as known ones, so the address cannot be probed.
 */
const MAX_BODY_BYTES = 256 * 1024;
const PROVIDERS = new Set(['nector']);
const KEY_RE = /^[A-Za-z0-9_-]{24,64}$/;
const TOPIC_HEADERS = ['x-nector-topic', 'x-topic', 'x-event-topic', 'x-webhook-topic'];

export interface LoyaltyWebhookDeps {
  ingest: Ingest;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

export async function handleLoyaltyWebhook(
  request: Request,
  params: { provider: string; key: string },
  deps: LoyaltyWebhookDeps,
): Promise<Response> {
  const log = deps.log ?? (() => undefined);
  if (!PROVIDERS.has(params.provider) || !KEY_RE.test(params.key)) return json(404, 'not_found');
  if (Number(request.headers.get('content-length') ?? '0') > MAX_BODY_BYTES)
    return json(413, 'payload_too_large');
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return json(413, 'payload_too_large');
  let body: unknown;
  try {
    body = JSON.parse(raw) as unknown;
  } catch {
    return json(400, 'invalid_json');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json(400, 'invalid_json');
  const secret = request.headers.get(LOYALTY_SECRET_HEADER)?.trim() ?? '';
  const topicHeader =
    TOPIC_HEADERS.map((h) => request.headers.get(h)).find((v) => v && v.length <= 100) ?? null;
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 40);
  try {
    const outcome = await deps.ingest({
      provider: 'nector',
      externalAccountId: params.key,
      topic: 'webhook',
      dedupeKey: `nector:${digest}`,
      headers: {},
      payload: {
        provider: params.provider,
        key: params.key,
        body,
        topic_header: topicHeader,
        secret_sha256: secret ? createHash('sha256').update(secret).digest('hex') : null,
      },
    });
    log('loyalty.ingested', { provider: params.provider, outcome });
  } catch (err) {
    log('loyalty.ingest_failed', {
      error: err instanceof Error ? err.message.slice(0, 120) : 'error',
    });
    return json(503, 'temporarily_unavailable');
  }
  return Response.json({ received: true });
}

function json(status: number, error: string) {
  return Response.json({ error }, { status });
}

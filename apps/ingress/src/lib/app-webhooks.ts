import { createHash } from 'node:crypto';
import { INTEGRATION_KEY_RE } from '@nudgely/core';
import type { Ingest } from './ingest';

/**
 * App integration webhooks (BUILD-PLAN C5): `POST /webhooks/apps/<key>` from Shiprocket,
 * GoKwik, Shopflo and Judge.me. The key (40 hex characters) routes the event to the brand and
 * app (app.ingest_inbound_event); the worker decides what it is. Credential-looking headers are
 * stored only as hashes: Shiprocket sends our token unchanged in x-api-key (or Authorization).
 * Unknown keys get the same answer as known ones, and the answer is fast (Shiprocket allows 5s).
 */
const MAX_BODY_BYTES = 256 * 1024;
const TOKEN_HEADERS = ['x-api-key', 'authorization', 'x-nudgely-secret', 'token'];

export interface AppWebhookDeps {
  ingest: Ingest;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

export async function handleAppWebhook(
  request: Request,
  params: { key: string },
  deps: AppWebhookDeps,
): Promise<Response> {
  const log = deps.log ?? (() => undefined);
  if (!INTEGRATION_KEY_RE.test(params.key)) return json(404, 'not_found');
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
  const tokens = new Set<string>();
  for (const h of TOKEN_HEADERS) {
    const v = request.headers.get(h)?.trim();
    if (!v || v.length > 1100) continue;
    tokens.add(sha256(v));
    const bare = v.replace(/^(bearer|token)\s+/i, '');
    if (bare !== v) tokens.add(sha256(bare));
  }
  try {
    const outcome = await deps.ingest({
      provider: 'app_webhook',
      externalAccountId: params.key,
      topic: 'webhook',
      dedupeKey: `app:${params.key.slice(0, 8)}:${sha256(raw).slice(0, 40)}`,
      headers: {},
      payload: { key: params.key, body, token_sha256: [...tokens] },
    });
    log('app_webhook.ingested', { outcome });
  } catch (err) {
    log('app_webhook.ingest_failed', {
      error: err instanceof Error ? err.message.slice(0, 120) : 'error',
    });
    return json(503, 'temporarily_unavailable');
  }
  return Response.json({ received: true });
}

function json(status: number, error: string) {
  return Response.json({ error }, { status });
}

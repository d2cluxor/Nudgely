import { createHash } from 'node:crypto';
import type { Ingest } from './ingest';

/**
 * RCS (Google RBM) webhooks (BUILD-PLAN C2 part 2): `POST /webhooks/rcs/<provider>/<key>`.
 *
 * - Verification: Google posts `{clientToken, secret}` with `X-Goog-Webhook-Type: verification`;
 *   we answer 200 with the secret.
 * - Events: a Pub/Sub-style envelope `{message: {data: base64, messageId}}` with X-Goog-Signature
 *   (base64 HMAC-SHA512 of the decoded data with the agent's client token). The client token is
 *   in the vault, which the ingress cannot read, so the data and signature are stored as they came
 *   and the worker checks the signature before using the event. The long random key in the URL
 *   routes it to the brand; an unknown key is parked, never processed.
 */
const MAX_BODY_BYTES = 256 * 1024;
const PROVIDERS = new Set(['google', 'sandbox']);
const KEY_RE = /^[A-Za-z0-9_-]{24,64}$/;

export interface RcsWebhookDeps {
  ingest: Ingest;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

export async function handleRcsWebhook(
  request: Request,
  params: { provider: string; key: string },
  deps: RcsWebhookDeps,
): Promise<Response> {
  const log = deps.log ?? (() => undefined);
  if (request.method !== 'POST') return json(405, 'method_not_allowed');
  if (!PROVIDERS.has(params.provider) || !KEY_RE.test(params.key)) return json(404, 'not_found');
  if (Number(request.headers.get('content-length') ?? '0') > MAX_BODY_BYTES)
    return json(413, 'payload_too_large');
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return json(413, 'payload_too_large');
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return json(400, 'bad_json');
  }
  if (!body || typeof body !== 'object') return json(400, 'bad_json');

  if (
    request.headers.get('x-goog-webhook-type') === 'verification' ||
    (typeof body.secret === 'string' && typeof body.clientToken === 'string' && !body.message)
  ) {
    const secret = typeof body.secret === 'string' ? body.secret : '';
    if (!secret || secret.length > 512) return json(400, 'no_secret');
    log('rcs.verification', { provider: params.provider });
    return new Response(secret, { status: 200, headers: { 'content-type': 'text/plain' } });
  }

  const message = body.message as { data?: unknown; messageId?: unknown } | undefined;
  const data = typeof message?.data === 'string' ? message.data : null;
  if (!data || !/^[A-Za-z0-9+/=_-]+$/.test(data)) return json(400, 'no_data');
  const id =
    typeof message?.messageId === 'string' && message.messageId.length <= 200
      ? message.messageId
      : createHash('sha256').update(data).digest('hex').slice(0, 40);
  try {
    const outcome = await deps.ingest({
      provider: 'google_rbm',
      externalAccountId: params.key,
      topic: request.headers.get('x-goog-webhook-type') ?? 'message_callback',
      dedupeKey: `rbm:${id}`,
      headers: {},
      payload: {
        provider: params.provider === 'google' ? 'rcs_google' : 'rcs_sandbox',
        key: params.key,
        data,
        signature: request.headers.get('x-goog-signature'),
      },
    });
    log('rcs.ingested', { provider: params.provider, outcome });
  } catch (err) {
    log('rcs.ingest_failed', { error: err instanceof Error ? err.message.slice(0, 120) : 'error' });
    return json(503, 'temporarily_unavailable');
  }
  return Response.json({ received: true });
}

function json(status: number, error: string) {
  return Response.json({ error }, { status });
}

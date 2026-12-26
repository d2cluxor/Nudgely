import { routeInstagramWebhook } from '@nudgely/core';
import { verifyHmacSha256 } from '@nudgely/crypto';
import type { Ingest } from './ingest';
import { MAX_BODY_BYTES } from './whatsapp';

/**
 * /webhooks/instagram (Instagram API with Instagram Login, BUILD-PLAN C1).
 *  GET  — subscription check, same as WhatsApp (handleWhatsAppVerify).
 *  POST — verify X-Hub-Signature-256 with the Instagram app secret before parsing; split into one
 *         event per message, comment, read or reaction (routed by the professional account id);
 *         store; answer 200 fast. Database trouble → 503 so Meta retries.
 */
export interface InstagramWebhookDeps {
  appSecrets: string[];
  ingest: Ingest;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

export async function handleInstagramWebhook(
  request: Request,
  deps: InstagramWebhookDeps,
): Promise<Response> {
  const log = deps.log ?? (() => undefined);
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) return problem(413, 'payload_too_large');
  const raw = Buffer.from(await request.arrayBuffer());
  if (raw.length > MAX_BODY_BYTES) return problem(413, 'payload_too_large');

  const header = request.headers.get('x-hub-signature-256') ?? '';
  const sig = header.startsWith('sha256=') ? header.slice(7) : '';
  const secrets = deps.appSecrets.filter(Boolean);
  if (
    !/^[0-9a-f]{64}$/i.test(sig) ||
    !secrets.length ||
    !secrets.some((s) => verifyHmacSha256(s, raw, sig, 'hex'))
  ) {
    log('instagram.bad_signature', { hasSignature: Boolean(header) });
    return problem(401, 'invalid_signature');
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    return problem(400, 'invalid_json');
  }
  const slices = routeInstagramWebhook(payload);
  const counts: Record<string, number> = {};
  try {
    for (const s of slices) {
      const outcome = await deps.ingest({
        provider: 'meta_instagram',
        externalAccountId: s.externalAccountId,
        topic: s.topic,
        dedupeKey: s.dedupeKey,
        headers: {},
        payload: s.slice,
      });
      counts[outcome] = (counts[outcome] ?? 0) + 1;
    }
  } catch (err) {
    log('instagram.ingest_failed', { error: err instanceof Error ? err.message : String(err) });
    return problem(503, 'temporarily_unavailable');
  }
  log('instagram.ingested', { slices: slices.length, ...counts });
  return Response.json({ received: true });
}

function problem(status: number, code: string): Response {
  return Response.json({ error: code }, { status });
}

import { timingSafeEqual } from 'node:crypto';
import { routeMetaWebhook } from '@nudgely/core';
import { verifyHmacSha256 } from '@nudgely/crypto';
import type { Ingest } from './ingest';

/**
 * /webhooks/whatsapp (Meta Cloud API, doc 06 §7).
 *  GET  — Meta's subscription check: echo hub.challenge when hub.verify_token matches.
 *  POST — verify X-Hub-Signature-256 (hex HMAC-SHA256 of the raw body with the Meta app secret)
 *         before parsing; split the batch into one event per message/status/update (routed by
 *         phone number id, or WABA id for template and account updates); store; answer 200 fast.
 *         Database trouble → 503 so Meta retries.
 */
export const MAX_BODY_BYTES = 3_000_000;

export interface WhatsAppWebhookDeps {
  /** Current app secret first; during rotation also the previous one. */
  appSecrets: string[];
  verifyToken: string;
  ingest: Ingest;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

const sameText = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function handleWhatsAppVerify(request: Request, verifyToken: string): Response {
  const url = new URL(request.url);
  const mode = url.searchParams.get('hub.mode');
  const token = url.searchParams.get('hub.verify_token') ?? '';
  const challenge = url.searchParams.get('hub.challenge') ?? '';
  if (
    mode === 'subscribe' &&
    verifyToken &&
    sameText(token, verifyToken) &&
    /^[\w-]{1,200}$/.test(challenge)
  ) {
    return new Response(challenge, { status: 200, headers: { 'content-type': 'text/plain' } });
  }
  return new Response('forbidden', { status: 403 });
}

export async function handleWhatsAppWebhook(
  request: Request,
  deps: WhatsAppWebhookDeps,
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
    log('whatsapp.bad_signature', { hasSignature: Boolean(header) });
    return problem(401, 'invalid_signature');
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    return problem(400, 'invalid_json');
  }

  const slices = routeMetaWebhook(payload);
  const counts: Record<string, number> = {};
  try {
    for (const s of slices) {
      const outcome = await deps.ingest({
        provider: 'meta_whatsapp',
        externalAccountId: s.externalAccountId,
        topic: s.topic,
        dedupeKey: s.dedupeKey,
        headers: {},
        payload: s.slice,
      });
      counts[outcome] = (counts[outcome] ?? 0) + 1;
    }
  } catch (err) {
    log('whatsapp.ingest_failed', { error: err instanceof Error ? err.message : String(err) });
    return problem(503, 'temporarily_unavailable');
  }
  log('whatsapp.ingested', { slices: slices.length, ...counts });
  return Response.json({ received: true });
}

function problem(status: number, code: string): Response {
  return Response.json({ error: code }, { status });
}

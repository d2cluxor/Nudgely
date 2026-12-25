import { liveFormInit, parseFormDefinition } from '@nudgely/core';
import {
  FlowDecryptError,
  decryptFlowRequest,
  encryptFlowResponse,
  isEncryptedFlowRequest,
  openFlowPrivateKey,
  verifyHmacSha256,
} from '@nudgely/crypto';

/**
 * POST /flows/<channel account id>: the data endpoint of live WhatsApp forms (B8.4).
 *
 * Meta signs the raw body with the app secret (X-Hub-Signature-256) and encrypts the payload
 * for this number's public key. We answer:
 *  - ping            → { data: { status: 'active' } } (Meta's health check)
 *  - error reports   → { data: { acknowledged: true } }
 *  - INIT / BACK     → the first page with the customer's name and in-stock catalog products
 *  - data_exchange   → the screen it came from (our forms do not exchange data mid-way)
 * HTTP 421 tells Meta to fetch our public key again (cannot decrypt), 432 a bad signature,
 * 427 a flow token we do not know (WhatsApp then asks the customer to start again).
 */
export const MAX_BODY_BYTES = 64 * 1024;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface FlowInitRow {
  definition: unknown;
  firstName: string | null;
  lastName: string | null;
  products: Array<{ id: string; name: string; price: string | null }>;
}

export interface FlowEndpointDeps {
  appSecrets: string[];
  /** FLOW_KEYS_SECRET; null when the server has none (every request then gets 421). */
  secret: Buffer | null;
  key: (accountId: string) => Promise<{ workspaceId: string; sealed: Buffer } | null>;
  init: (accountId: string, flowToken: string) => Promise<FlowInitRow | null>;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

const plain = (status: number, body = '') =>
  new Response(body, {
    status,
    headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' },
  });

export async function handleFlowEndpoint(
  request: Request,
  accountId: string,
  deps: FlowEndpointDeps,
): Promise<Response> {
  const log = deps.log ?? (() => undefined);
  if (request.method !== 'POST') return plain(405);
  if (!UUID_RE.test(accountId)) return plain(404);
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) return plain(413);
  const raw = Buffer.from(await request.arrayBuffer());
  if (raw.length > MAX_BODY_BYTES) return plain(413);

  const header = request.headers.get('x-hub-signature-256') ?? '';
  const sig = header.startsWith('sha256=') ? header.slice(7) : '';
  const secrets = deps.appSecrets.filter(Boolean);
  if (!/^[0-9a-f]{64}$/i.test(sig) || !secrets.some((s) => verifyHmacSha256(s, raw, sig, 'hex'))) {
    log('flows.bad_signature', { hasSignature: Boolean(header) });
    return plain(432);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    return plain(400);
  }
  if (!isEncryptedFlowRequest(payload)) return plain(400);

  const key = deps.secret ? await deps.key(accountId.toLowerCase()) : null;
  if (!key || !deps.secret) {
    log('flows.no_key', { accountId });
    return plain(421);
  }
  let req: ReturnType<typeof decryptFlowRequest>;
  try {
    req = decryptFlowRequest(
      payload,
      openFlowPrivateKey(deps.secret, accountId.toLowerCase(), key.sealed),
    );
  } catch (err) {
    if (err instanceof FlowDecryptError) {
      log('flows.decrypt_failed', { accountId, reason: err.message });
      return plain(421);
    }
    throw err;
  }

  const body = req.body;
  const answer = (o: unknown) => plain(200, encryptFlowResponse(o, req.aesKey, req.iv));
  const action = typeof body.action === 'string' ? body.action : '';
  if (action === 'ping') return answer({ data: { status: 'active' } });
  const data =
    body.data && typeof body.data === 'object' ? (body.data as Record<string, unknown>) : {};
  if ('error' in data || 'error_message' in data) {
    log('flows.client_error', {
      accountId,
      error: typeof data.error === 'string' ? data.error.slice(0, 100) : null,
    });
    return answer({ data: { acknowledged: true } });
  }
  const token = typeof body.flow_token === 'string' ? body.flow_token : '';
  const row = token ? await deps.init(accountId.toLowerCase(), token) : null;
  if (!row) {
    log('flows.unknown_token', { accountId });
    return plain(427);
  }
  const screen =
    typeof body.screen === 'string' && /^PAGE_[A-Z]$/.test(body.screen) ? body.screen : null;
  if (action === 'data_exchange' && screen && screen !== 'PAGE_A')
    return answer({ screen, data: {} });
  const def = parseFormDefinition(row.definition);
  return answer(
    liveFormInit(def, { firstName: row.firstName, lastName: row.lastName, products: row.products }),
  );
}

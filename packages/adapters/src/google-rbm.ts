import { createHmac, createSign, timingSafeEqual } from 'node:crypto';
import {
  ProviderError,
  type AdapterContext,
  type RcsProvider,
  type RcsSendRequest,
} from '@nudgely/core/ports';

/**
 * Google RCS Business Messaging (RBM) API v1 [developers.google.com/business-communications/rcs-business-messaging].
 * - OAuth: service-account JWT (RS256) exchanged at the key file's token_uri, scope rcsbusinessmessaging.
 * - capabilities: GET /v1/phones/{E.164}/capabilities?requestId=&agentId= (404 = not reachable)
 * - send: POST /v1/phones/{E.164}/agentMessages?messageId=&agentId=
 * - revoke: DELETE /v1/phones/{E.164}/agentMessages/{messageId}?agentId= (404 = already delivered;
 *   checked 2 Jan 2027: developers.google.com/business-communications/rcs-business-messaging/reference/rest/v1/phones.agentMessages/delete)
 * The regional host (e.g. asia-) comes from RBM_BASE_URL; the default is the global host.
 */
export const RBM_SCOPE = 'https://www.googleapis.com/auth/rcsbusinessmessaging';

export interface RbmSecret {
  serviceAccount: { client_email: string; private_key: string; token_uri?: string };
  clientToken: string;
}

export function parseRbmSecret(raw: string): RbmSecret | null {
  try {
    const v = JSON.parse(raw) as Partial<RbmSecret>;
    const sa = v.serviceAccount;
    if (
      !sa ||
      typeof sa.client_email !== 'string' ||
      typeof sa.private_key !== 'string' ||
      !sa.private_key.includes('PRIVATE KEY')
    )
      return null;
    if (typeof v.clientToken !== 'string' || v.clientToken.length < 8) return null;
    return { serviceAccount: sa, clientToken: v.clientToken };
  } catch {
    return null;
  }
}

/** X-Goog-Signature: base64 HMAC-SHA512 of the decoded message data, keyed with the client token. */
export function verifyRbmSignature(
  data: Buffer,
  signature: string | null | undefined,
  clientToken: string,
): boolean {
  if (!signature) return false;
  const want = createHmac('sha512', clientToken).update(data).digest();
  let got: Buffer;
  try {
    got = Buffer.from(signature, 'base64');
  } catch {
    return false;
  }
  return got.length === want.length && timingSafeEqual(got, want);
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export interface GoogleRbmOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

export class GoogleRbmProvider implements RcsProvider {
  readonly id = 'rcs_google' as const;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #timeout: number;
  readonly #now: () => number;
  readonly #tokens = new Map<string, { token: string; exp: number }>();

  constructor(opts: GoogleRbmOptions = {}) {
    this.#base = (opts.baseUrl ?? 'https://rcsbusinessmessaging.googleapis.com').replace(
      /\/+$/,
      '',
    );
    this.#fetch = opts.fetch ?? fetch;
    this.#timeout = opts.timeoutMs ?? 15_000;
    this.#now = opts.now ?? Date.now;
  }

  async #token(secret: RbmSecret): Promise<string> {
    const sa = secret.serviceAccount;
    const hit = this.#tokens.get(sa.client_email);
    const now = Math.floor(this.#now() / 1000);
    if (hit && hit.exp - 60 > now) return hit.token;
    const aud = sa.token_uri || 'https://oauth2.googleapis.com/token';
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(
      JSON.stringify({ iss: sa.client_email, scope: RBM_SCOPE, aud, iat: now, exp: now + 3600 }),
    );
    let sig: string;
    try {
      sig = createSign('RSA-SHA256')
        .update(`${head}.${claims}`)
        .sign(sa.private_key)
        .toString('base64url');
    } catch {
      throw new ProviderError('auth_expired', false, 'bad_private_key');
    }
    let res: Response;
    try {
      res = await this.#fetch(aud, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: `${head}.${claims}.${sig}`,
        }).toString(),
        signal: AbortSignal.timeout(this.#timeout),
      });
    } catch {
      throw new ProviderError('provider_unavailable', true, 'token_network');
    }
    const body = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!res.ok || !body.access_token)
      throw new ProviderError('auth_expired', false, `token_${res.status}`);
    this.#tokens.set(sa.client_email, {
      token: body.access_token,
      exp: now + (body.expires_in ?? 3600),
    });
    return body.access_token;
  }

  async #call(
    ctx: AdapterContext,
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<Response> {
    return ctx.credentials.use(async (buf) => {
      const secret = parseRbmSecret(buf.toString('utf8'));
      if (!secret) throw new ProviderError('auth_expired', false, 'bad_key_file');
      const token = await this.#token(secret);
      try {
        return await this.#fetch(`${this.#base}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(this.#timeout),
        });
      } catch {
        throw new ProviderError('provider_unavailable', true, 'network');
      }
    });
  }

  #fail(res: Response, code: string): never {
    if (res.status === 401 || res.status === 403)
      throw new ProviderError('auth_expired', false, `${code}_${res.status}`);
    if (res.status === 429) throw new ProviderError('rate_limited', true, `${code}_429`);
    if (res.status >= 500)
      throw new ProviderError('provider_unavailable', true, `${code}_${res.status}`);
    if (res.status === 404) throw new ProviderError('invalid_recipient', false, `${code}_404`);
    throw new ProviderError('bad_request', false, `${code}_${res.status}`);
  }

  async reachable(ctx: AdapterContext, agentId: string, to: string) {
    const q = new URLSearchParams({ requestId: crypto.randomUUID(), agentId });
    const res = await this.#call(
      ctx,
      'GET',
      `/v1/phones/${encodeURIComponent(to)}/capabilities?${q}`,
    );
    if (res.status === 404) return { reachable: false, richCards: false };
    if (!res.ok) this.#fail(res, 'capabilities');
    const body = (await res.json().catch(() => ({}))) as { features?: string[] };
    return { reachable: true, richCards: (body.features ?? []).includes('RICHCARD_STANDALONE') };
  }

  async send(ctx: AdapterContext, req: RcsSendRequest) {
    const q = new URLSearchParams({ messageId: req.messageId, agentId: req.agentId });
    const res = await this.#call(
      ctx,
      'POST',
      `/v1/phones/${encodeURIComponent(req.to)}/agentMessages?${q}`,
      req.body,
    );
    // 409: this messageId was already sent (a retry), so it is ours.
    if (!res.ok && res.status !== 409) this.#fail(res, 'send');
    return { providerMessageId: req.messageId };
  }

  async revoke(ctx: AdapterContext, agentId: string, to: string, messageId: string) {
    const q = new URLSearchParams({ agentId });
    const res = await this.#call(
      ctx,
      'DELETE',
      `/v1/phones/${encodeURIComponent(to)}/agentMessages/${encodeURIComponent(messageId)}?${q}`,
    );
    if (res.ok) return 'revoked' as const;
    if (res.status === 404) return 'delivered' as const;
    this.#fail(res, 'revoke');
  }

  async checkCredentials(raw: string, _agentId: string) {
    const secret = parseRbmSecret(raw);
    if (!secret) return { ok: false, error: 'bad_key_file' };
    try {
      this.#tokens.delete(secret.serviceAccount.client_email);
      await this.#token(secret);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof ProviderError ? (err.providerCode ?? err.kind) : 'unknown',
      };
    }
  }
}

/**
 * A test agent: numbers ending 2222 have no RCS, 3333 get the card but never open it (so the
 * card expires and the SMS goes), everyone else gets it delivered at once.
 */
export function sandboxRcsBehaviour(to: string): 'unreachable' | 'never_delivered' | 'delivered' {
  if (to.endsWith('2222')) return 'unreachable';
  if (to.endsWith('3333')) return 'never_delivered';
  return 'delivered';
}

export class SandboxRcsProvider implements RcsProvider {
  readonly id = 'rcs_sandbox' as const;
  async reachable(_ctx: AdapterContext, _agentId: string, to: string) {
    const ok = sandboxRcsBehaviour(to) !== 'unreachable';
    return { reachable: ok, richCards: ok };
  }
  async send(_ctx: AdapterContext, req: RcsSendRequest) {
    if (sandboxRcsBehaviour(req.to) === 'unreachable')
      throw new ProviderError('invalid_recipient', false, 'send_404');
    return { providerMessageId: req.messageId };
  }
  async revoke(_ctx: AdapterContext, _agentId: string, to: string) {
    return sandboxRcsBehaviour(to) === 'delivered' ? ('delivered' as const) : ('revoked' as const);
  }
  async checkCredentials() {
    return { ok: true };
  }
}

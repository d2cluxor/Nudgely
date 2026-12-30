import {
  authorizationServerMetadata,
  oauthUrls,
  parseClientRegistration,
  protectedResourceMetadata,
  type OAuthClientMetadata,
} from '@nudgely/core';
import type {
  OAuthClient,
  OAuthTokenResponse,
  RateLimitResult,
  RateLimitRule,
  RegisteredClient,
} from '@nudgely/db';

/**
 * The OAuth 2.1 endpoints for MCP connectors, as plain Request → Response functions with their
 * database calls passed in (tests use fakes; lib/oauth/index.ts has the real ones):
 *   GET  /.well-known/oauth-authorization-server        RFC 8414
 *   GET  /.well-known/oauth-protected-resource[/mcp]    RFC 9728
 *   POST /oauth/register                                 RFC 7591 (DCR, for older clients)
 *   POST /oauth/token                                    authorization_code (PKCE S256), refresh_token
 *   POST /oauth/revoke                                   RFC 7009
 * /oauth/authorize is the consent page (a Next page, not here). Tokens are never logged.
 */
export interface OAuthDeps {
  /** APP_BASE_URL / BETTER_AUTH_URL: the issuer, and `${base}/mcp` is the resource. */
  baseUrl: string;
  register(meta: OAuthClientMetadata): Promise<RegisteredClient>;
  authenticateClient(input: {
    clientId: string | null;
    clientSecret: string | null;
    method: ClientAuthMethod;
  }): Promise<OAuthClient>;
  exchangeCode(
    client: OAuthClient,
    input: {
      code: string | null;
      codeVerifier: string | null;
      redirectUri: string | null;
      resource: string | null;
      expectedResource: string;
    },
  ): Promise<OAuthTokenResponse>;
  refresh(
    client: OAuthClient,
    input: {
      refreshToken: string | null;
      scope: string | null;
      resource: string | null;
      expectedResource: string;
    },
  ): Promise<OAuthTokenResponse>;
  revoke(client: OAuthClient, token: string | null): Promise<void>;
  rateLimit(scope: string, key: string, rule: RateLimitRule): Promise<RateLimitResult>;
  clientIp(headers: Headers): string | null;
  /** Unexpected failures (message only; never request bodies). */
  logError?(where: string, err: unknown): void;
}

export type ClientAuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';

const CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version',
  'access-control-max-age': '600',
};
const NO_STORE = { 'cache-control': 'no-store', pragma: 'no-cache' };

export const OAUTH_LIMITS = {
  registerPerIp: { limit: 20, windowSeconds: 3600 },
  registerAll: { limit: 1000, windowSeconds: 3600 },
  tokenPerIp: { limit: 60, windowSeconds: 60 },
  tokenPerClient: { limit: 120, windowSeconds: 60 },
  revokePerIp: { limit: 60, windowSeconds: 60 },
} as const satisfies Record<string, RateLimitRule>;

const MAX_FORM = 10_000;
const MAX_JSON = 20_000;

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...CORS, ...headers },
  });
}

/** RFC 6749 §5.2 error. invalid_client is 401 (with a Basic challenge when Basic was tried). */
export function oauthError(
  error: string,
  description: string,
  opts: { status?: number; basic?: boolean; headers?: Record<string, string> } = {},
): Response {
  const status = opts.status ?? (error === 'invalid_client' ? 401 : 400);
  return json(
    status,
    { error, error_description: description },
    {
      'access-control-allow-methods': 'POST, OPTIONS',
      ...NO_STORE,
      ...(opts.basic ? { 'www-authenticate': 'Basic realm="nudgely-oauth"' } : {}),
      ...opts.headers,
    },
  );
}

export function preflight(methods: string): Response {
  return new Response(null, {
    status: 204,
    headers: { ...CORS, 'access-control-allow-methods': methods },
  });
}

// -- metadata -----------------------------------------------------------------------------------

export function serverMetadataResponse(baseUrl: string): Response {
  return json(200, authorizationServerMetadata(baseUrl), {
    'cache-control': 'public, max-age=3600',
    'access-control-allow-methods': 'GET, OPTIONS',
  });
}

export function resourceMetadataResponse(baseUrl: string): Response {
  return json(200, protectedResourceMetadata(baseUrl), {
    'cache-control': 'public, max-age=3600',
    'access-control-allow-methods': 'GET, OPTIONS',
  });
}

// -- helpers ------------------------------------------------------------------------------------

async function readBody(req: Request, max: number): Promise<string | null> {
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > max) return null;
  const text = await req.text();
  return text.length > max ? null : text;
}

type Form = { get(k: string): string | null; dup: string | null };

async function readForm(req: Request): Promise<Form | Response> {
  const type = (req.headers.get('content-type') ?? '').toLowerCase();
  if (!type.startsWith('application/x-www-form-urlencoded'))
    return oauthError('invalid_request', 'Send the request as application/x-www-form-urlencoded.');
  const text = await readBody(req, MAX_FORM);
  if (text === null)
    return oauthError('invalid_request', 'The request is too large.', { status: 413 });
  const params = new URLSearchParams(text);
  const seen = new Set<string>();
  let dup: string | null = null;
  for (const k of params.keys()) {
    if (seen.has(k)) dup ??= k;
    seen.add(k);
  }
  return { get: (k) => params.get(k) || null, dup };
}

/** Basic credentials are form-urlencoded before base64 (RFC 6749 §2.3.1). */
function basicCredentials(header: string | null): { id: string; secret: string } | null | 'bad' {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header ?? '');
  if (!header || !/^Basic\s/i.test(header)) return null;
  if (!m) return 'bad';
  const raw = Buffer.from(m[1]!, 'base64').toString('utf8');
  const i = raw.indexOf(':');
  if (i < 1) return 'bad';
  try {
    const dec = (s: string) => decodeURIComponent(s.replace(/\+/g, ' '));
    return { id: dec(raw.slice(0, i)), secret: dec(raw.slice(i + 1)) };
  } catch {
    return 'bad';
  }
}

function clientCredentials(
  req: Request,
  form: Form,
): { clientId: string | null; clientSecret: string | null; method: ClientAuthMethod } | Response {
  const basic = basicCredentials(req.headers.get('authorization'));
  if (basic === 'bad')
    return oauthError('invalid_client', 'Client authentication failed.', { basic: true });
  const bodyId = form.get('client_id');
  const bodySecret = form.get('client_secret');
  if (basic) {
    if (bodySecret) return oauthError('invalid_request', 'Use one way to authenticate the client.');
    if (bodyId && bodyId !== basic.id)
      return oauthError('invalid_client', 'Client authentication failed.', { basic: true });
    return { clientId: basic.id, clientSecret: basic.secret, method: 'client_secret_basic' };
  }
  return {
    clientId: bodyId,
    clientSecret: bodySecret,
    method: bodySecret ? 'client_secret_post' : 'none',
  };
}

async function limited(
  deps: OAuthDeps,
  scope: string,
  key: string,
  rule: RateLimitRule,
): Promise<Response | null> {
  const r = await deps.rateLimit(scope, key, rule);
  if (r.allowed) return null;
  return oauthError(
    'temporarily_unavailable',
    `Too many requests. Try again in ${r.resetSeconds} s.`,
    {
      status: 429,
      headers: { 'retry-after': String(r.resetSeconds) },
    },
  );
}

function knownError(err: unknown): Response | null {
  const e = err as { name?: string; code?: string; message?: string; basic?: boolean };
  if (e?.name !== 'OAuthError' || !e.code) return null;
  const code = e.code === 'not_found' || e.code === 'access_denied' ? 'invalid_request' : e.code;
  return oauthError(code, e.message ?? 'The request failed.');
}

function serverError(deps: OAuthDeps, where: string, err: unknown): Response {
  deps.logError?.(where, err);
  return oauthError('server_error', 'Something went wrong on our side. Try again.', {
    status: 500,
  });
}

// -- /oauth/register ----------------------------------------------------------------------------

export async function handleRegister(req: Request, deps: OAuthDeps): Promise<Response> {
  if (req.method === 'OPTIONS') return preflight('POST, OPTIONS');
  if (req.method !== 'POST')
    return oauthError('invalid_request', 'Use POST.', {
      status: 405,
      headers: { allow: 'POST, OPTIONS' },
    });
  try {
    const ip = deps.clientIp(req.headers) ?? 'unknown';
    const hit =
      (await limited(deps, 'oauth-register', ip, OAUTH_LIMITS.registerPerIp)) ??
      (await limited(deps, 'oauth-register', 'all', OAUTH_LIMITS.registerAll));
    if (hit) return hit;
    if (!(req.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json'))
      return oauthError('invalid_client_metadata', 'Send the client metadata as application/json.');
    const text = await readBody(req, MAX_JSON);
    if (text === null)
      return oauthError('invalid_client_metadata', 'The client metadata is too large.', {
        status: 413,
      });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return oauthError('invalid_client_metadata', 'The client metadata is not valid JSON.');
    }
    const parsed = parseClientRegistration(body);
    if (!parsed.ok) return oauthError(parsed.error, parsed.description);
    const { client, clientSecret, issuedAt } = await deps.register(parsed.value);
    return json(
      201,
      {
        client_id: client.clientId,
        client_id_issued_at: Math.floor(issuedAt.getTime() / 1000),
        ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
        client_name: client.name,
        redirect_uris: client.redirectUris,
        grant_types: client.grantTypes,
        response_types: ['code'],
        token_endpoint_auth_method: client.tokenEndpointAuthMethod,
        ...(client.logoUrl ? { logo_uri: client.logoUrl } : {}),
        ...(client.clientUri ? { client_uri: client.clientUri } : {}),
        ...(parsed.value.softwareId ? { software_id: parsed.value.softwareId } : {}),
        ...(parsed.value.softwareVersion ? { software_version: parsed.value.softwareVersion } : {}),
      },
      { ...NO_STORE, 'access-control-allow-methods': 'POST, OPTIONS' },
    );
  } catch (err) {
    return serverError(deps, 'oauth register', err);
  }
}

// -- /oauth/token -------------------------------------------------------------------------------

export async function handleToken(req: Request, deps: OAuthDeps): Promise<Response> {
  if (req.method === 'OPTIONS') return preflight('POST, OPTIONS');
  if (req.method !== 'POST')
    return oauthError('invalid_request', 'Use POST.', {
      status: 405,
      headers: { allow: 'POST, OPTIONS' },
    });
  try {
    const ip = deps.clientIp(req.headers) ?? 'unknown';
    const ipHit = await limited(deps, 'oauth-token', ip, OAUTH_LIMITS.tokenPerIp);
    if (ipHit) return ipHit;
    const form = await readForm(req);
    if (form instanceof Response) return form;
    if (form.dup) return oauthError('invalid_request', `${form.dup} was sent more than once.`);
    const creds = clientCredentials(req, form);
    if (creds instanceof Response) return creds;
    if (!creds.clientId) return oauthError('invalid_client', 'Send client_id.');
    const clientHit = await limited(
      deps,
      'oauth-token-client',
      creds.clientId,
      OAUTH_LIMITS.tokenPerClient,
    );
    if (clientHit) return clientHit;

    const grantType = form.get('grant_type');
    if (grantType !== 'authorization_code' && grantType !== 'refresh_token')
      return oauthError(
        grantType ? 'unsupported_grant_type' : 'invalid_request',
        grantType ? 'Only authorization_code and refresh_token are supported.' : 'Send grant_type.',
      );

    let client: OAuthClient;
    try {
      client = await deps.authenticateClient(creds);
    } catch (err) {
      const known = knownError(err);
      if (known)
        return creds.method === 'client_secret_basic'
          ? oauthError('invalid_client', 'Client authentication failed.', { basic: true })
          : known;
      throw err;
    }
    const expectedResource = oauthUrls(deps.baseUrl).resource;
    try {
      const tokens =
        grantType === 'authorization_code'
          ? await deps.exchangeCode(client, {
              code: form.get('code'),
              codeVerifier: form.get('code_verifier'),
              redirectUri: form.get('redirect_uri'),
              resource: form.get('resource'),
              expectedResource,
            })
          : await deps.refresh(client, {
              refreshToken: form.get('refresh_token'),
              scope: form.get('scope'),
              resource: form.get('resource'),
              expectedResource,
            });
      return json(200, tokens, { ...NO_STORE, 'access-control-allow-methods': 'POST, OPTIONS' });
    } catch (err) {
      const known = knownError(err);
      if (known) return known;
      throw err;
    }
  } catch (err) {
    return serverError(deps, 'oauth token', err);
  }
}

// -- /oauth/revoke ------------------------------------------------------------------------------

export async function handleRevoke(req: Request, deps: OAuthDeps): Promise<Response> {
  if (req.method === 'OPTIONS') return preflight('POST, OPTIONS');
  if (req.method !== 'POST')
    return oauthError('invalid_request', 'Use POST.', {
      status: 405,
      headers: { allow: 'POST, OPTIONS' },
    });
  try {
    const hit = await limited(
      deps,
      'oauth-revoke',
      deps.clientIp(req.headers) ?? 'unknown',
      OAUTH_LIMITS.revokePerIp,
    );
    if (hit) return hit;
    const form = await readForm(req);
    if (form instanceof Response) return form;
    if (form.dup) return oauthError('invalid_request', `${form.dup} was sent more than once.`);
    const creds = clientCredentials(req, form);
    if (creds instanceof Response) return creds;
    if (!form.get('token')) return oauthError('invalid_request', 'Send the token to revoke.');
    let client: OAuthClient;
    try {
      client = await deps.authenticateClient(creds);
    } catch (err) {
      if (knownError(err))
        return oauthError('invalid_client', 'Client authentication failed.', {
          basic: creds.method === 'client_secret_basic',
        });
      throw err;
    }
    // RFC 7009 §2.2: 200 whether or not the token was known; token_type_hint is not needed.
    await deps.revoke(client, form.get('token'));
    return new Response(null, {
      status: 200,
      headers: { ...CORS, ...NO_STORE, 'access-control-allow-methods': 'POST, OPTIONS' },
    });
  } catch (err) {
    return serverError(deps, 'oauth revoke', err);
  }
}

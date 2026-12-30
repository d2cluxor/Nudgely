import type { ApiScope } from './api-scopes';
import { scopesBeyondRole } from './rbac';
import type { WorkspaceRole } from './tenancy';

/**
 * OAuth 2.1 for the MCP server (/mcp), so claude.ai and ChatGPT connectors can connect by signing
 * in instead of pasting an API key. Pure rules only: scopes, redirect URI matching, PKCE, the
 * request checks for /oauth/authorize and /oauth/register, Client ID Metadata Document (CIMD)
 * checks, token formats and the SSRF address rules for fetching CIMD documents. Storage is in
 * @nudgely/db (oauth.ts), endpoints in apps/web.
 *
 * Follows the MCP authorization spec 2026-07-28: OAuth 2.1 with PKCE S256, RFC 9728 protected
 * resource metadata, RFC 8414 server metadata, CIMD (preferred) and RFC 7591 DCR (kept for older
 * clients), RFC 8707 resource indicators and RFC 9207 `iss` in authorization responses.
 */

// -- scopes -------------------------------------------------------------------------------------

/**
 * The API scopes a connector may ask for: what the MCP tools use, read-only extras the tools show
 * when present (orders), and campaigns:read. Never campaigns:send or messages:send: anything sent
 * through MCP still needs a person in Nudgely to approve it.
 */
export const MCP_OAUTH_API_SCOPES = [
  'contacts:read',
  'orders:read',
  'segments:read',
  'segments:write',
  'templates:read',
  'campaigns:read',
  'campaigns:write',
  'analytics:read',
  'journeys:read',
  'messages:read',
] as const satisfies readonly ApiScope[];
export type McpOAuthApiScope = (typeof MCP_OAUTH_API_SCOPES)[number];

/** Asks for a refresh token. Nudgely issues one either way; the scope is accepted for clients that send it. */
export const OFFLINE_ACCESS = 'offline_access';

/** Every scope /oauth/authorize accepts (server metadata scopes_supported). */
export const MCP_OAUTH_SCOPES = [...MCP_OAUTH_API_SCOPES, OFFLINE_ACCESS] as const;
export type McpOAuthScope = (typeof MCP_OAUTH_SCOPES)[number];

export function isMcpOAuthScope(s: string): s is McpOAuthScope {
  return (MCP_OAUTH_SCOPES as readonly string[]).includes(s);
}

const SCOPE_LABELS: Record<McpOAuthScope, string> = {
  'contacts:read': 'See your contacts, including names, phone numbers and emails',
  'orders:read': 'See the orders of a contact',
  'segments:read': 'See your segments',
  'segments:write': 'Create segments',
  'templates:read': 'See your message templates',
  'campaigns:read': 'See your campaigns and their results',
  'campaigns:write':
    'Draft campaigns (an owner or admin must still approve before anything is sent)',
  'analytics:read': 'See your analytics',
  'journeys:read': 'See your journeys',
  'messages:read': 'See recent messages and chats',
  offline_access: 'Stay connected until you disconnect it',
};

/** Plain words for the consent page and Connected apps. Unknown scopes are shown as they are. */
export function scopeLabel(scope: string): string {
  return isMcpOAuthScope(scope) ? SCOPE_LABELS[scope] : scope;
}

export interface ParsedScopes {
  /** Known scopes in MCP_OAUTH_SCOPES order, without duplicates. */
  scopes: McpOAuthScope[];
  /** Scopes we do not offer (ignored, per RFC 6749 §3.3 the server may grant less). */
  unknown: string[];
}

/**
 * The `scope` parameter (space separated). Empty or missing = every API scope (the client asked
 * for nothing in particular; the consent page still shows each one and the role still caps them).
 */
export function parseScopeParam(value: string | null | undefined): ParsedScopes {
  const parts = (value ?? '').split(/[ +]+/).filter(Boolean);
  if (!parts.length) return { scopes: [...MCP_OAUTH_API_SCOPES], unknown: [] };
  const set = new Set(parts);
  return {
    scopes: MCP_OAUTH_SCOPES.filter((s) => set.has(s)),
    unknown: [...set].filter((s) => !isMcpOAuthScope(s)).slice(0, 20),
  };
}

export function formatScopes(scopes: readonly string[]): string {
  return scopes.join(' ');
}

/** Only the API scopes (drops offline_access). */
export function apiScopesOf(scopes: readonly string[]): McpOAuthApiScope[] {
  return MCP_OAUTH_API_SCOPES.filter((s) => scopes.includes(s));
}

/**
 * What a member may grant: owners and admins everything asked for; others only the scopes their
 * own role allows (the same rule as API keys). offline_access is always kept.
 */
export function capScopesToRole(role: WorkspaceRole, scopes: readonly string[]): McpOAuthScope[] {
  const api = apiScopesOf(scopes);
  const beyond = new Set<string>(scopesBeyondRole(role, api));
  return MCP_OAUTH_SCOPES.filter((s) => scopes.includes(s) && !beyond.has(s));
}

/** The scopes the role does not allow, for "you can't give …" notes on the consent page. */
export function scopesRoleCannotGrant(
  role: WorkspaceRole,
  scopes: readonly string[],
): McpOAuthApiScope[] {
  return scopesBeyondRole(role, apiScopesOf(scopes)) as McpOAuthApiScope[];
}

// -- URLs ---------------------------------------------------------------------------------------

/** APP_BASE_URL (or BETTER_AUTH_URL) without a trailing slash. */
export function oauthBaseUrl(raw: string | null | undefined): string {
  return (raw || 'http://localhost:3000').trim().replace(/\/+$/, '');
}

export interface OAuthUrls {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
  revocationEndpoint: string;
  /** The MCP server: the `resource` every token is bound to (RFC 8707 audience). */
  resource: string;
  /** RFC 9728 metadata for /mcp (path-inserted form; WWW-Authenticate resource_metadata). */
  resourceMetadata: string;
  /** RFC 9728 metadata at the root, same document. */
  resourceMetadataRoot: string;
  serverMetadata: string;
  documentation: string;
}

export function oauthUrls(base: string): OAuthUrls {
  const b = oauthBaseUrl(base);
  return {
    issuer: b,
    authorizationEndpoint: `${b}/oauth/authorize`,
    tokenEndpoint: `${b}/oauth/token`,
    registrationEndpoint: `${b}/oauth/register`,
    revocationEndpoint: `${b}/oauth/revoke`,
    resource: `${b}/mcp`,
    resourceMetadata: `${b}/.well-known/oauth-protected-resource/mcp`,
    resourceMetadataRoot: `${b}/.well-known/oauth-protected-resource`,
    serverMetadata: `${b}/.well-known/oauth-authorization-server`,
    documentation: `${b}/developers#mcp`,
  };
}

export const OAUTH_TOKEN_AUTH_METHODS = [
  'none',
  'client_secret_basic',
  'client_secret_post',
] as const;
export type OAuthTokenAuthMethod = (typeof OAUTH_TOKEN_AUTH_METHODS)[number];

/** RFC 8414 authorization server metadata (/.well-known/oauth-authorization-server). */
export function authorizationServerMetadata(base: string) {
  const u = oauthUrls(base);
  return {
    issuer: u.issuer,
    authorization_endpoint: u.authorizationEndpoint,
    token_endpoint: u.tokenEndpoint,
    registration_endpoint: u.registrationEndpoint,
    revocation_endpoint: u.revocationEndpoint,
    scopes_supported: [...MCP_OAUTH_SCOPES],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: [...OAUTH_TOKEN_AUTH_METHODS],
    revocation_endpoint_auth_methods_supported: [...OAUTH_TOKEN_AUTH_METHODS],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    service_documentation: u.documentation,
  };
}

/**
 * RFC 9728 protected resource metadata for /mcp. offline_access is left out (MCP spec: it is not
 * a resource requirement); Claude adds it itself because the server metadata lists it.
 */
export function protectedResourceMetadata(base: string) {
  const u = oauthUrls(base);
  return {
    resource: u.resource,
    authorization_servers: [u.issuer],
    scopes_supported: [...MCP_OAUTH_API_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'Nudgely',
    resource_documentation: u.documentation,
  };
}

/** `WWW-Authenticate` for a 401 from /mcp (RFC 6750 + RFC 9728 §5.1). */
export function mcpBearerChallenge(
  base: string,
  opts: {
    error?: 'invalid_token' | 'insufficient_scope';
    scope?: readonly string[];
    description?: string;
  } = {},
): string {
  const parts = [`resource_metadata="${oauthUrls(base).resourceMetadata}"`];
  if (opts.error) parts.push(`error="${opts.error}"`);
  if (opts.scope?.length) parts.push(`scope="${opts.scope.join(' ')}"`);
  if (opts.description)
    parts.push(`error_description="${opts.description.replace(/["\\\r\n]/g, ' ')}"`);
  return `Bearer ${parts.join(', ')}`;
}

/**
 * RFC 8707 resource check. The client must name our MCP server; uppercase scheme/host and a
 * trailing slash are accepted (MCP spec: SHOULD accept for robustness).
 */
export function resourceMatches(requested: string, resource: string): boolean {
  const norm = (s: string) => {
    try {
      const u = new URL(s);
      if (u.hash || u.username || u.password) return null;
      return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}${u.search}`;
    } catch {
      return null;
    }
  };
  const a = norm(requested);
  return a !== null && a === norm(resource);
}

// -- redirect URIs ------------------------------------------------------------------------------

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isLoopbackRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

/**
 * A redirect URI a client may register: https, or http on a loopback address (native apps, RFC
 * 8252). No fragment, no user info, at most 2000 characters. Custom schemes are refused (MCP spec:
 * redirect URIs MUST be localhost or https).
 */
export function isAllowedRedirectUri(uri: string): boolean {
  if (typeof uri !== 'string' || uri.length > 2000 || /[\s<>"]/.test(uri)) return false;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || uri.includes('#') || u.username || u.password) return false;
  if (u.protocol === 'https:') return !!u.hostname && !LOOPBACK_HOSTS.has(u.hostname);
  return isLoopbackRedirect(uri);
}

/**
 * Exact match against the registered list (OAuth 2.1 §2.3.1), except loopback URIs, which match
 * with any port (RFC 8252 §7.3; Claude Code needs it for localhost as well as 127.0.0.1).
 */
export function redirectUriMatches(registered: readonly string[], requested: string): boolean {
  if (!isAllowedRedirectUri(requested)) return false;
  if (registered.includes(requested)) return true;
  if (!isLoopbackRedirect(requested)) return false;
  const want = new URL(requested);
  return registered.some((r) => {
    if (!isLoopbackRedirect(r)) return false;
    const have = new URL(r);
    return (
      have.hostname === want.hostname &&
      have.pathname === want.pathname &&
      have.search === want.search
    );
  });
}

/** Only loopback redirect URIs: the consent page should warn (MCP spec, localhost impersonation). */
export function onlyLoopbackRedirects(registered: readonly string[]): boolean {
  return registered.length > 0 && registered.every(isLoopbackRedirect);
}

/**
 * The URL to send the browser back to: the client's redirect URI with `code` (or `error`),
 * `state` when the client sent one, and `iss` always (RFC 9207; the metadata promises it on
 * success and error alike).
 */
export function authorizationRedirectUrl(
  redirectUri: string,
  issuer: string,
  params:
    | { code: string; state?: string | null }
    | { error: OAuthAuthorizeError; errorDescription?: string; state?: string | null },
): string {
  const u = new URL(redirectUri);
  if ('code' in params) u.searchParams.set('code', params.code);
  else {
    u.searchParams.set('error', params.error);
    if (params.errorDescription)
      u.searchParams.set('error_description', params.errorDescription.slice(0, 200));
  }
  if (params.state) u.searchParams.set('state', params.state);
  u.searchParams.set('iss', issuer);
  return u.toString();
}

// -- PKCE ---------------------------------------------------------------------------------------

const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

export function isCodeVerifier(v: unknown): v is string {
  return typeof v === 'string' && VERIFIER_RE.test(v);
}

export function isS256Challenge(v: unknown): v is string {
  return typeof v === 'string' && CHALLENGE_RE.test(v);
}

function base64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** BASE64URL(SHA256(verifier)) — RFC 7636 §4.2. */
export async function pkceS256(verifier: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(verifier),
  );
  return base64url(new Uint8Array(digest));
}

export async function verifyPkce(verifier: string, challenge: string): Promise<boolean> {
  if (!isCodeVerifier(verifier) || !isS256Challenge(challenge)) return false;
  const got = await pkceS256(verifier);
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ challenge.charCodeAt(i);
  return diff === 0 && got.length === challenge.length;
}

// -- tokens -------------------------------------------------------------------------------------

export const OAUTH_CODE_TTL_SECONDS = 60;
export const OAUTH_ACCESS_TTL_SECONDS = 3600;
export const OAUTH_REFRESH_TTL_SECONDS = 30 * 24 * 3600;

/** Token kinds and their prefixes: easy to spot in a leak scan and to tell apart from API keys. */
export const OAUTH_TOKEN_PREFIX = {
  access: 'nma_',
  refresh: 'nmr_',
  code: 'nmc_',
  clientId: 'nmcl_',
  clientSecret: 'nmcs_',
} as const;
export type OAuthTokenKind = keyof typeof OAUTH_TOKEN_PREFIX;

const TOKEN_RE: Record<OAuthTokenKind, RegExp> = {
  access: /^nma_[A-Za-z0-9_-]{43}$/,
  refresh: /^nmr_[A-Za-z0-9_-]{43}$/,
  code: /^nmc_[A-Za-z0-9_-]{43}$/,
  clientId: /^nmcl_[A-Za-z0-9_-]{22}$/,
  clientSecret: /^nmcs_[A-Za-z0-9_-]{43}$/,
};

/** A new random token: 32 random bytes (16 for client ids), base64url, with its prefix. */
export function generateOAuthToken(kind: OAuthTokenKind): string {
  const bytes = new Uint8Array(kind === 'clientId' ? 16 : 32);
  globalThis.crypto.getRandomValues(bytes);
  return `${OAUTH_TOKEN_PREFIX[kind]}${base64url(bytes)}`;
}

export function isOAuthToken(kind: OAuthTokenKind, value: unknown): value is string {
  return typeof value === 'string' && TOKEN_RE[kind].test(value);
}

/** `Authorization: Bearer nma_…` → the access token, or null (an API key or anything else). */
export function parseOAuthBearer(header: string | null | undefined): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(header?.trim() ?? '');
  return m && isOAuthToken('access', m[1]) ? m[1]! : null;
}

// -- client ids ---------------------------------------------------------------------------------

/**
 * A client_id that is a CIMD URL: https, a host name (not an IP literal or localhost), a path
 * other than "/", no fragment, user info, or "." / ".." segments, default port only. At most 512
 * characters.
 */
export function isCimdClientId(value: string): boolean {
  if (typeof value !== 'string' || value.length > 512 || !value.startsWith('https://'))
    return false;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  if (
    u.protocol !== 'https:' ||
    u.hash ||
    value.includes('#') ||
    u.username ||
    u.password ||
    u.port
  )
    return false;
  if (u.pathname === '/' || /(^|\/)\.\.?(\/|$)/.test(value.slice(8 + u.host.length))) return false;
  if (u.toString() !== value) return false; // only the normalised form, so one client has one id
  const host = u.hostname;
  if (!host.includes('.') || host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host)) return false;
  return !/(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/i.test(host);
}

export type OAuthClientKind = 'cimd' | 'dcr';

export function oauthClientKind(clientId: string): OAuthClientKind | null {
  if (isCimdClientId(clientId)) return 'cimd';
  if (isOAuthToken('clientId', clientId)) return 'dcr';
  return null;
}

/** The host to show on the consent page for a client (its CIMD host, else its client_uri host). */
export function clientDisplayHost(client: {
  clientId: string;
  clientUri: string | null;
  kind: OAuthClientKind;
}): string | null {
  const from = client.kind === 'cimd' ? client.clientId : client.clientUri;
  try {
    return from ? new URL(from).hostname : null;
  } catch {
    return null;
  }
}

// -- client metadata (DCR body and CIMD document) ----------------------------------------------

export interface OAuthClientMetadata {
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: OAuthTokenAuthMethod;
  grantTypes: Array<'authorization_code' | 'refresh_token'>;
  logoUri: string | null;
  clientUri: string | null;
  softwareId: string | null;
  softwareVersion: string | null;
}

export type ClientMetadataResult =
  | { ok: true; value: OAuthClientMetadata }
  | { ok: false; error: 'invalid_redirect_uri' | 'invalid_client_metadata'; description: string };

const MAX_REDIRECTS = 10;
const cleanText = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null;
  const s = v
    // Control characters and bidi/zero-width marks (names that fake other names).
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s ? s.slice(0, max) : null;
};
const httpsUrl = (v: unknown): string | null => {
  if (typeof v !== 'string' || v.length > 2000) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
};

function commonMetadata(
  body: Record<string, unknown>,
  defaults: { method: OAuthTokenAuthMethod },
): ClientMetadataResult {
  const redirects = body.redirect_uris;
  if (!Array.isArray(redirects) || !redirects.length)
    return {
      ok: false,
      error: 'invalid_redirect_uri',
      description: 'redirect_uris must list at least one redirect URI.',
    };
  if (redirects.length > MAX_REDIRECTS)
    return {
      ok: false,
      error: 'invalid_redirect_uri',
      description: `At most ${MAX_REDIRECTS} redirect URIs.`,
    };
  const bad = redirects.find((r) => typeof r !== 'string' || !isAllowedRedirectUri(r));
  if (bad !== undefined)
    return {
      ok: false,
      error: 'invalid_redirect_uri',
      description:
        'Redirect URIs must be https, or http on localhost / 127.0.0.1 for apps on your computer, with no fragment.',
    };

  const method = body.token_endpoint_auth_method ?? defaults.method;
  if (
    typeof method !== 'string' ||
    !(OAUTH_TOKEN_AUTH_METHODS as readonly string[]).includes(method)
  )
    return {
      ok: false,
      error: 'invalid_client_metadata',
      description:
        'token_endpoint_auth_method must be none, client_secret_basic or client_secret_post.',
    };

  const grants = body.grant_types ?? ['authorization_code'];
  if (
    !Array.isArray(grants) ||
    !grants.length ||
    grants.some((g) => g !== 'authorization_code' && g !== 'refresh_token')
  )
    return {
      ok: false,
      error: 'invalid_client_metadata',
      description: 'grant_types may only be authorization_code and refresh_token.',
    };
  if (!grants.includes('authorization_code'))
    return {
      ok: false,
      error: 'invalid_client_metadata',
      description: 'grant_types must include authorization_code.',
    };
  const responses = body.response_types ?? ['code'];
  if (!Array.isArray(responses) || responses.some((r) => r !== 'code'))
    return {
      ok: false,
      error: 'invalid_client_metadata',
      description: 'response_types may only be code.',
    };

  return {
    ok: true,
    value: {
      clientName: cleanText(body.client_name, 100) ?? 'Unnamed app',
      redirectUris: [...new Set(redirects as string[])],
      tokenEndpointAuthMethod: method as OAuthTokenAuthMethod,
      grantTypes: [...new Set(grants as Array<'authorization_code' | 'refresh_token'>)],
      logoUri: httpsUrl(body.logo_uri),
      clientUri: httpsUrl(body.client_uri),
      softwareId: cleanText(body.software_id, 100),
      softwareVersion: cleanText(body.software_version, 40),
    },
  };
}

/**
 * An RFC 7591 registration request. As the RFC says, a missing token_endpoint_auth_method means
 * client_secret_basic (a secret is issued); MCP clients normally ask for "none".
 */
export function parseClientRegistration(body: unknown): ClientMetadataResult {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return {
      ok: false,
      error: 'invalid_client_metadata',
      description: 'Send the client metadata as a JSON object.',
    };
  return commonMetadata(body as Record<string, unknown>, { method: 'client_secret_basic' });
}

export const CIMD_MAX_BYTES = 5 * 1024;

/**
 * A fetched Client ID Metadata Document (draft-ietf-oauth-client-id-metadata-document-00): JSON
 * object, client_id equal to the URL it came from, client_name and redirect_uris present, and no
 * shared secret (CIMD clients are public: token_endpoint_auth_method "none"; private_key_jwt is
 * not supported here).
 */
export function validateCimdDocument(doc: unknown, url: string): ClientMetadataResult {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc))
    return {
      ok: false,
      error: 'invalid_client_metadata',
      description: 'The client metadata document is not a JSON object.',
    };
  const d = doc as Record<string, unknown>;
  if (d.client_id !== url)
    return {
      ok: false,
      error: 'invalid_client_metadata',
      description: 'client_id in the document does not match its URL.',
    };
  if (typeof d.client_name !== 'string' || !cleanText(d.client_name, 100))
    return {
      ok: false,
      error: 'invalid_client_metadata',
      description: 'The document has no client_name.',
    };
  if ('client_secret' in d || 'client_secret_expires_at' in d)
    return {
      ok: false,
      error: 'invalid_client_metadata',
      description: 'A client metadata document must not contain a client secret.',
    };
  // A document may list several methods it can use (ChatGPT): we need "none" among them.
  const methods = Array.isArray(d.token_endpoint_auth_methods_supported)
    ? d.token_endpoint_auth_methods_supported
    : null;
  const method = d.token_endpoint_auth_method ?? 'none';
  if (method !== 'none' && !(methods && methods.includes('none')))
    return {
      ok: false,
      error: 'invalid_client_metadata',
      description: 'Only public clients (token_endpoint_auth_method "none") are supported.',
    };
  return commonMetadata({ ...d, token_endpoint_auth_method: 'none' }, { method: 'none' });
}

/**
 * How long to keep a CIMD document: Cache-Control max-age, clamped to 5 minutes … 24 hours;
 * 1 hour when absent; 5 minutes for no-store / no-cache.
 */
export function cimdCacheSeconds(cacheControl: string | null | undefined): number {
  const cc = (cacheControl ?? '').toLowerCase();
  if (/\b(no-store|no-cache)\b/.test(cc)) return 300;
  const m = /\bmax-age=(\d+)/.exec(cc);
  const age = m ? Number(m[1]) : 3600;
  return Math.min(Math.max(age, 300), 86_400);
}

// -- /oauth/authorize request -------------------------------------------------------------------

export type OAuthAuthorizeError =
  | 'invalid_request'
  | 'unauthorized_client'
  | 'access_denied'
  | 'unsupported_response_type'
  | 'invalid_scope'
  | 'server_error'
  | 'temporarily_unavailable'
  | 'invalid_target';

export interface AuthorizeClient {
  redirectUris: readonly string[];
}

export interface AuthorizeRequest {
  clientId: string;
  redirectUri: string;
  scopes: McpOAuthScope[];
  unknownScopes: string[];
  codeChallenge: string;
  resource: string;
  state: string | null;
}

export type AuthorizeCheck =
  | { ok: true; value: AuthorizeRequest }
  /** Show the error on our own page: the redirect URI cannot be trusted (never redirect). */
  | { ok: false; redirect: false; error: OAuthAuthorizeError; description: string }
  /** Send the error back to the client's (verified) redirect URI with authorizationRedirectUrl. */
  | {
      ok: false;
      redirect: true;
      redirectUri: string;
      state: string | null;
      error: OAuthAuthorizeError;
      description: string;
    };

/**
 * Checks an authorization request against the client (from getOAuthClient). The client and the
 * redirect URI are checked first; until both are good, errors are shown on our page, never sent
 * to the redirect URI (OAuth 2.1 §4.1.2.1). `resource` defaults to our MCP server when missing.
 */
export function checkAuthorizeRequest(
  params: URLSearchParams,
  client: AuthorizeClient | null,
  resource: string,
): AuthorizeCheck {
  const one = (k: string) => {
    const all = params.getAll(k);
    return all.length === 1 ? all[0]! : all.length ? undefined : null;
  };
  const clientId = one('client_id');
  if (!clientId || !client)
    return {
      ok: false,
      redirect: false,
      error: 'invalid_request',
      description: 'This app is not known to Nudgely, or its details could not be loaded.',
    };
  const redirectUri = one('redirect_uri');
  if (!redirectUri && client.redirectUris.length !== 1)
    return {
      ok: false,
      redirect: false,
      error: 'invalid_request',
      description: 'The app did not say where to send you back.',
    };
  const target = redirectUri ?? client.redirectUris[0]!;
  if (!redirectUriMatches(client.redirectUris, target))
    return {
      ok: false,
      redirect: false,
      error: 'invalid_request',
      description: 'The app asked to send you back to an address it has not registered.',
    };

  const stateRaw = one('state');
  const state = typeof stateRaw === 'string' && stateRaw.length <= 1000 ? stateRaw : null;
  const fail = (error: OAuthAuthorizeError, description: string): AuthorizeCheck => ({
    ok: false,
    redirect: true,
    redirectUri: target,
    state,
    error,
    description,
  });
  for (const k of [
    'response_type',
    'code_challenge',
    'code_challenge_method',
    'scope',
    'resource',
    'state',
  ])
    if (one(k) === undefined) return fail('invalid_request', `${k} was sent more than once.`);
  if (one('response_type') !== 'code')
    return fail('unsupported_response_type', 'Only response_type=code is supported.');
  const challenge = one('code_challenge');
  if (!challenge)
    return fail(
      'invalid_request',
      'PKCE is required: send code_challenge with code_challenge_method=S256.',
    );
  if ((one('code_challenge_method') ?? 'plain') !== 'S256')
    return fail('invalid_request', 'Only code_challenge_method=S256 is supported.');
  if (!isS256Challenge(challenge))
    return fail('invalid_request', 'code_challenge is not a valid S256 challenge.');
  const res = one('resource');
  if (res && !resourceMatches(res, resource))
    return fail('invalid_target', `This server only issues tokens for ${resource}.`);
  const { scopes, unknown } = parseScopeParam(one('scope'));
  if (!apiScopesOf(scopes).length)
    return fail('invalid_scope', 'None of the requested scopes are offered.');
  return {
    ok: true,
    value: {
      clientId,
      redirectUri: target,
      scopes,
      unknownScopes: unknown,
      codeChallenge: challenge,
      resource,
      state,
    },
  };
}

// -- SSRF rules for fetching CIMD documents -----------------------------------------------------

function parseIpv4(s: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p <= 255) ? parts : null;
}

function parseIpv6(input: string): number[] | null {
  let s = input.replace(/^\[|\]$/g, '').toLowerCase();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (!/^[0-9a-f:.]+$/.test(s)) return null;
  // An embedded IPv4 tail (::ffff:1.2.3.4).
  const v4m = /:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (v4m) {
    const v4 = parseIpv4(v4m[1]!);
    if (!v4) return null;
    s = `${s.slice(0, -v4m[1]!.length)}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill('0'), ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

/**
 * True only for public unicast addresses. Refuses loopback, private (RFC 1918, ULA), link-local,
 * CGNAT, multicast, broadcast, documentation, benchmarking, "this network", reserved ranges,
 * IPv4-mapped/compatible and NAT64/6to4/Teredo forms of those, and anything unparseable.
 */
export function isPublicIpAddress(address: string): boolean {
  const v4 = parseIpv4(address);
  if (v4) return isPublicV4(v4);
  const v6 = parseIpv6(address);
  if (!v6) return false;
  const [a, b] = v6 as [number, number];
  const embedded = (hi: number, lo: number) => [hi >> 8, hi & 255, lo >> 8, lo & 255];
  if (v6.slice(0, 5).every((g) => g === 0) && (v6[5] === 0xffff || v6[5] === 0))
    return v6[5] === 0xffff ? isPublicV4(embedded(v6[6]!, v6[7]!)) : false; // mapped / compatible / ::, ::1
  if (a === 0x64 && b === 0xff9b) return isPublicV4(embedded(v6[6]!, v6[7]!)); // NAT64
  if (a === 0x2002) return isPublicV4(embedded(b, v6[2]!)); // 6to4
  if (a === 0x2001 && b === 0) return false; // Teredo
  if (a === 0x2001 && b === 0xdb8) return false; // documentation
  if (a === 0x2001 && b < 0x200) return false; // IETF protocol assignments (benchmarking, ORCHID…)
  if ((a & 0xfe00) === 0xfc00) return false; // ULA fc00::/7
  if ((a & 0xffc0) === 0xfe80 || (a & 0xffc0) === 0xfec0) return false; // link-local, site-local
  if ((a & 0xff00) === 0xff00) return false; // multicast
  if (a === 0x100 && v6.slice(1, 4).every((g) => g === 0)) return false; // discard-only 100::/64
  return (a & 0xe000) === 0x2000; // global unicast 2000::/3 only
}

function isPublicV4([a, b, c]: number[]): boolean {
  if (a === 0 || a === 10 || a === 127 || a! >= 224) return false; // this-net, private, loopback, multicast + reserved + broadcast
  if (a === 100 && b! >= 64 && b! <= 127) return false; // CGNAT
  if (a === 169 && b === 254) return false; // link-local (cloud metadata)
  if (a === 172 && b! >= 16 && b! <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  return true;
}

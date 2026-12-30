import { createHash } from 'node:crypto';
import {
  ApiError,
  OAUTH_ACCESS_TTL_SECONDS,
  OAUTH_CODE_TTL_SECONDS,
  OAUTH_REFRESH_TTL_SECONDS,
  apiScopesOf,
  can,
  capScopesToRole,
  cimdCacheSeconds,
  generateOAuthToken,
  isCodeVerifier,
  isMcpOAuthScope,
  isOAuthToken,
  isS256Challenge,
  oauthClientKind,
  parseOAuthBearer,
  pkceS256,
  redirectUriMatches,
  resourceMatches,
  validateCimdDocument,
  type ApiScope,
  type McpOAuthScope,
  type OAuthClientKind,
  type OAuthClientMetadata,
  type OAuthTokenAuthMethod,
  type WorkspaceRole,
} from '@nudgely/core';
import type { ApiPrincipal } from './api-keys';
import { fetchClientMetadataDocument, type CimdDocument } from './oauth-fetch';
import { hitRateLimit } from './rate-limit';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * OAuth 2.1 authorization server storage for the MCP server (migration 101). Clients (CIMD and
 * DCR), consent grants, authorization codes and tokens. Codes and tokens are random 256-bit values
 * stored as sha-256 hashes only; token and code checks run in SECURITY DEFINER functions before
 * the brand is known. The consent page and Connected apps run as the member under RLS.
 */

// -- errors and helpers -------------------------------------------------------------------------

export type OAuthErrorCode =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'invalid_scope'
  | 'invalid_target'
  | 'unauthorized_client'
  | 'access_denied'
  | 'not_found';

/** An RFC 6749 error with a plain-words description (safe to show and to send to the client). */
export class OAuthError extends Error {
  constructor(
    public readonly code: OAuthErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'OAuthError';
  }
}

/** sha-256 over a domain-separated token. Tokens are 256-bit random, so no pepper is needed. */
export function oauthTokenHash(token: string): Buffer {
  return createHash('sha256').update(`nudgely-oauth\0${token}`, 'utf8').digest();
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const inSeconds = (s: number) => new Date(Date.now() + s * 1000);
const asUser = <T>(pool: Pool, fn: (db: Queryable) => Promise<T>) => withRole(pool, 'app_user', fn);

// -- clients ------------------------------------------------------------------------------------

export interface OAuthClient {
  /** Internal row id. */
  id: string;
  clientId: string;
  name: string;
  logoUrl: string | null;
  clientUri: string | null;
  redirectUris: string[];
  kind: OAuthClientKind;
  tokenEndpointAuthMethod: OAuthTokenAuthMethod;
  grantTypes: string[];
}

interface ClientRow {
  id: string;
  client_id: string;
  kind: OAuthClientKind;
  client_name: string;
  logo_uri: string | null;
  client_uri: string | null;
  redirect_uris: string[];
  grant_types: string[];
  token_endpoint_auth_method: OAuthTokenAuthMethod;
  expires_at: Date | null;
}

const CLIENT_COLS = `id, client_id, kind, client_name, logo_uri, client_uri, redirect_uris, grant_types, token_endpoint_auth_method, expires_at`;
const clientOut = (r: ClientRow): OAuthClient => ({
  id: r.id,
  clientId: r.client_id,
  name: r.client_name,
  logoUrl: r.logo_uri,
  clientUri: r.client_uri,
  redirectUris: r.redirect_uris,
  kind: r.kind,
  tokenEndpointAuthMethod: r.token_endpoint_auth_method,
  grantTypes: r.grant_types,
});

async function clientRow(pool: Pool, clientId: string): Promise<ClientRow | null> {
  const r = await asUser(pool, (db) => db.query<ClientRow>(`select ${CLIENT_COLS} from oauth_clients where client_id = $1`, [clientId]));
  return r.rows[0] ?? null;
}

/** A stale CIMD document may still be used this long after it expired when a refetch fails. */
const CIMD_STALE_GRACE_MS = 24 * 3600 * 1000;
/** Fetches of one host's documents per minute (shared by every process). */
const CIMD_FETCH_LIMIT = { limit: 20, windowSeconds: 60 };

export interface GetOAuthClientOptions {
  /** Replaces the network fetch of CIMD documents (tests). */
  fetchDocument?: (clientId: string) => Promise<CimdDocument>;
  /** Called with the reason when a CIMD document could not be (re)loaded. Never gets tokens. */
  onCimdError?: (clientId: string, reason: string) => void;
}

/**
 * The client for a client_id: a registered (DCR) client, or a CIMD URL, whose document is fetched
 * (SSRF-safe), checked and cached here as its Cache-Control allows (5 min … 24 h). Null when it is
 * unknown or its document is missing or invalid.
 */
export async function getOAuthClient(pool: Pool, clientId: string, opts: GetOAuthClientOptions = {}): Promise<OAuthClient | null> {
  const kind = typeof clientId === 'string' ? oauthClientKind(clientId) : null;
  if (!kind) return null;
  const row = await clientRow(pool, clientId);
  if (kind === 'dcr') return row && row.kind === 'dcr' ? clientOut(row) : null;
  if (row && row.kind !== 'cimd') return null;
  if (row && row.expires_at && row.expires_at.getTime() > Date.now()) return clientOut(row);

  const stale = row && row.expires_at && row.expires_at.getTime() > Date.now() - CIMD_STALE_GRACE_MS ? clientOut(row) : null;
  const fail = (reason: string) => {
    opts.onCimdError?.(clientId, reason);
    return stale;
  };
  const host = new URL(clientId).hostname;
  const rl = await hitRateLimit(pool, 'oauth-cimd', host, CIMD_FETCH_LIMIT);
  if (!rl.allowed) return fail('rate limited');
  let doc: CimdDocument;
  try {
    doc = await (opts.fetchDocument ?? ((id) => fetchClientMetadataDocument(id)))(clientId);
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'fetch failed');
  }
  const v = validateCimdDocument(doc.body, clientId);
  if (!v.ok) return fail(v.description);
  const m = v.value;
  const r = await asUser(pool, (db) =>
    db.query<{ id: string | null }>(`select app.oauth_upsert_cimd_client($1, $2, $3, $4, $5, $6, $7, $8) as id`, [
      clientId,
      m.clientName,
      m.logoUri,
      m.clientUri,
      m.redirectUris,
      m.grantTypes,
      JSON.stringify(doc.body).length <= 20_000 ? doc.body : null,
      inSeconds(cimdCacheSeconds(doc.cacheControl)),
    ]),
  );
  if (!r.rows[0]?.id) return fail('client id taken by another kind');
  const fresh = await clientRow(pool, clientId);
  return fresh ? clientOut(fresh) : null;
}

export interface RegisteredClient {
  client: OAuthClient;
  /** Only for confidential clients; shown once. */
  clientSecret: string | null;
  issuedAt: Date;
}

/** RFC 7591 dynamic registration (already validated with parseClientRegistration). */
export async function registerOAuthClient(pool: Pool, meta: OAuthClientMetadata): Promise<RegisteredClient> {
  const clientId = generateOAuthToken('clientId');
  const secret = meta.tokenEndpointAuthMethod === 'none' ? null : generateOAuthToken('clientSecret');
  await asUser(pool, (db) =>
    db.query(`select app.oauth_register_client($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, [
      clientId,
      meta.clientName,
      meta.logoUri,
      meta.clientUri,
      meta.redirectUris,
      meta.grantTypes,
      meta.tokenEndpointAuthMethod,
      secret ? oauthTokenHash(secret) : null,
      meta.softwareId,
      meta.softwareVersion,
    ]),
  );
  const row = await clientRow(pool, clientId);
  return { client: clientOut(row!), clientSecret: secret, issuedAt: new Date() };
}

/**
 * Client authentication at /oauth/token and /oauth/revoke. Public clients send only client_id;
 * confidential DCR clients must send their secret the way they registered (basic or post).
 * CIMD clients are loaded (and fetched if their cache ran out) on the way.
 */
export async function authenticateOAuthClient(
  pool: Pool,
  input: { clientId: string | null; clientSecret: string | null; method: 'none' | 'client_secret_basic' | 'client_secret_post' },
  opts: GetOAuthClientOptions = {},
): Promise<OAuthClient> {
  const bad = () => new OAuthError('invalid_client', 'Client authentication failed.');
  if (!input.clientId) throw bad();
  const client = await getOAuthClient(pool, input.clientId, opts);
  if (!client) throw bad();
  if (client.tokenEndpointAuthMethod === 'none') {
    // A public client must not pretend to have a secret it was never given.
    if (input.method !== 'none') throw bad();
    return client;
  }
  if (input.method !== client.tokenEndpointAuthMethod || !input.clientSecret || !isOAuthToken('clientSecret', input.clientSecret)) throw bad();
  const r = await asUser(pool, (db) =>
    db.query<{ secret_ok: boolean }>(`select secret_ok from app.oauth_client_auth($1, $2)`, [client.clientId, oauthTokenHash(input.clientSecret!)]),
  );
  if (!r.rows[0]?.secret_ok) throw bad();
  return client;
}

// -- consent → authorization code -------------------------------------------------------------

export interface CreateAuthorizationCodeInput {
  clientId: string;
  userId: string;
  workspaceId: string;
  redirectUri: string;
  scopes: readonly string[];
  codeChallenge: string;
  resource: string;
  /** Not stored: the consent page puts it on the redirect itself. Accepted for the contract. */
  state?: string | null;
}

/**
 * The member approved: record (or update) the grant and issue a single-use code (60 s). The
 * member's membership and role are checked here again, and scopes are capped by the role. Call it
 * only from the consent form's server action after checking the session and CSRF.
 */
export async function createAuthorizationCode(pool: Pool, input: CreateAuthorizationCodeInput): Promise<{ code: string; grantId: string; scopes: McpOAuthScope[] }> {
  if (!UUID.test(input.userId) || !UUID.test(input.workspaceId)) throw new OAuthError('invalid_request', 'Pick a brand you belong to.');
  if (!isS256Challenge(input.codeChallenge)) throw new OAuthError('invalid_request', 'The app did not send a valid PKCE challenge.');
  const row = await clientRow(pool, input.clientId);
  if (!row) throw new OAuthError('invalid_client', 'This app is not known to Nudgely.');
  const client = clientOut(row);
  if (!redirectUriMatches(client.redirectUris, input.redirectUri)) throw new OAuthError('invalid_request', 'The app asked to send you back to an address it has not registered.');
  const requested = input.scopes.filter(isMcpOAuthScope);
  if (input.resource.length > 500) throw new OAuthError('invalid_target', 'The resource is too long.');

  const code = generateOAuthToken('code');
  return withWorkspace(pool, { workspaceId: input.workspaceId, userId: input.userId, actorType: 'user' }, async (db) => {
    const m = await db.query<{ role: WorkspaceRole }>(`select role from workspace_members where user_id = $1 and status = 'active'`, [input.userId]);
    const role = m.rows[0]?.role;
    if (!role) throw new OAuthError('access_denied', 'You are not a member of this brand.');
    const scopes = capScopesToRole(role, requested);
    if (!apiScopesOf(scopes).length) throw new OAuthError('access_denied', 'Your role cannot give this app any of the permissions it asked for.');

    const existing = await db.query<{ id: string; scopes: string[] }>(
      `select id, scopes from oauth_grants where client_ref = $1 and user_id = $2 and revoked_at is null for update`,
      [client.id, input.userId],
    );
    let grantId: string;
    const changed = !existing.rows[0] || [...existing.rows[0].scopes].sort().join(' ') !== [...scopes].sort().join(' ');
    if (existing.rows[0]) {
      grantId = existing.rows[0].id;
      await db.query(`update oauth_grants set scopes = $2, client_name = $3, resource = $4, updated_at = now() where id = $1`, [grantId, scopes, client.name, input.resource]);
    } else {
      const ins = await db.query<{ id: string }>(
        `insert into oauth_grants (workspace_id, client_ref, client_name, user_id, scopes, resource) values ($1, $2, $3, $4, $5, $6) returning id`,
        [input.workspaceId, client.id, client.name, input.userId, scopes, input.resource],
      );
      grantId = ins.rows[0]!.id;
    }
    if (changed)
      await auditGrant(db, input.workspaceId, { userId: input.userId }, existing.rows[0] ? 'oauth.app_updated' : 'oauth.app_connected', grantId, {
        client_name: client.name,
        client_id: client.clientId,
        scopes,
      });
    await db.query(
      `insert into oauth_codes (workspace_id, grant_id, code_hash, client_ref, redirect_uri, code_challenge, scopes, resource, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [input.workspaceId, grantId, oauthTokenHash(code), client.id, input.redirectUri, input.codeChallenge, scopes, input.resource, inSeconds(OAUTH_CODE_TTL_SECONDS)],
    );
    return { code, grantId, scopes };
  });
}

async function auditGrant(db: Queryable, workspaceId: string, who: { userId: string } | 'system', action: string, grantId: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, $2::actor_type, $3, case when $3::uuid is null then 'Nudgely' else (select email::text from users where id = $3) end, $4, 'oauth_grants', $5, $6)`,
    [workspaceId, who === 'system' ? 'system' : 'user', who === 'system' ? null : who.userId, action, grantId, after],
  );
}

async function auditSystemRevoke(pool: Pool, workspaceId: string, grantId: string, reason: string) {
  await withWorkspace(pool, { workspaceId, actorType: 'system' }, async (db) => {
    const g = await db.query<{ client_name: string }>(`select client_name from oauth_grants where id = $1`, [grantId]);
    await auditGrant(db, workspaceId, 'system', 'oauth.app_revoked', grantId, { client_name: g.rows[0]?.client_name ?? null, reason });
  });
}

// -- token endpoint -----------------------------------------------------------------------------

export interface OAuthTokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

function tokenPair() {
  const access = generateOAuthToken('access');
  const refresh = generateOAuthToken('refresh');
  return { access, refresh, accessExpires: inSeconds(OAUTH_ACCESS_TTL_SECONDS), refreshExpires: inSeconds(OAUTH_REFRESH_TTL_SECONDS) };
}

interface ExchangeRow {
  status: 'ok' | 'invalid_grant' | 'code_reused' | 'refresh_reused' | 'invalid_scope';
  grant_id: string | null;
  workspace_id: string | null;
  scopes: string[] | null;
}

/**
 * grant_type=authorization_code. A refresh token is always issued (offline_access is accepted
 * but not needed): connectors otherwise lose access every hour.
 */
export async function exchangeAuthorizationCode(
  pool: Pool,
  client: OAuthClient,
  input: { code: string | null; codeVerifier: string | null; redirectUri: string | null; resource: string | null; expectedResource: string },
): Promise<OAuthTokenResponse> {
  if (!input.code || !isOAuthToken('code', input.code)) throw new OAuthError('invalid_grant', 'The authorization code is not valid.');
  if (!input.codeVerifier || !isCodeVerifier(input.codeVerifier)) throw new OAuthError('invalid_request', 'Send the PKCE code_verifier.');
  if (input.resource && !resourceMatches(input.resource, input.expectedResource)) throw new OAuthError('invalid_target', `This server only issues tokens for ${input.expectedResource}.`);
  if (!client.grantTypes.includes('authorization_code')) throw new OAuthError('unauthorized_client', 'This app may not use authorization codes.');
  const t = tokenPair();
  const challenge = await pkceS256(input.codeVerifier);
  const r = await asUser(pool, (db) =>
    db.query<ExchangeRow>(`select status, grant_id, workspace_id, scopes from app.oauth_exchange_code($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [
      oauthTokenHash(input.code!),
      client.id,
      challenge,
      input.redirectUri,
      // The resource on the code is stored as the consent page got it; compare after the lenient match above.
      null,
      oauthTokenHash(t.access),
      t.accessExpires,
      oauthTokenHash(t.refresh),
      t.refreshExpires,
    ]),
  );
  const row = r.rows[0];
  if (row?.status === 'code_reused' && row.workspace_id && row.grant_id) await auditSystemRevoke(pool, row.workspace_id, row.grant_id, 'code_reuse');
  if (row?.status !== 'ok' || !row.scopes) throw new OAuthError('invalid_grant', 'The authorization code is not valid, has expired or was already used.');
  return { access_token: t.access, token_type: 'Bearer', expires_in: OAUTH_ACCESS_TTL_SECONDS, refresh_token: t.refresh, scope: row.scopes.join(' ') };
}

/** grant_type=refresh_token, with rotation. `scope` may narrow, never widen. */
export async function refreshOAuthTokens(
  pool: Pool,
  client: OAuthClient,
  input: { refreshToken: string | null; scope: string | null; resource: string | null; expectedResource: string },
): Promise<OAuthTokenResponse> {
  if (!input.refreshToken || !isOAuthToken('refresh', input.refreshToken)) throw new OAuthError('invalid_grant', 'The refresh token is not valid.');
  if (input.resource && !resourceMatches(input.resource, input.expectedResource)) throw new OAuthError('invalid_target', `This server only issues tokens for ${input.expectedResource}.`);
  let scopes: string[] | null = null;
  if (input.scope?.trim()) {
    scopes = [...new Set(input.scope.trim().split(/ +/))];
    if (scopes.some((s) => !isMcpOAuthScope(s))) throw new OAuthError('invalid_scope', 'A requested scope was not granted.');
  }
  const t = tokenPair();
  const r = await asUser(pool, (db) =>
    db.query<ExchangeRow>(`select status, grant_id, workspace_id, scopes from app.oauth_refresh($1, $2, $3, $4, $5, $6, $7, $8)`, [
      oauthTokenHash(input.refreshToken!),
      client.id,
      scopes,
      null,
      oauthTokenHash(t.access),
      t.accessExpires,
      oauthTokenHash(t.refresh),
      t.refreshExpires,
    ]),
  );
  const row = r.rows[0];
  if (row?.status === 'refresh_reused' && row.workspace_id && row.grant_id) await auditSystemRevoke(pool, row.workspace_id, row.grant_id, 'refresh_reuse');
  if (row?.status === 'invalid_scope') throw new OAuthError('invalid_scope', 'A requested scope was not granted.');
  if (row?.status !== 'ok' || !row.scopes) throw new OAuthError('invalid_grant', 'The refresh token is not valid, has expired or was revoked. Connect the app again.');
  return { access_token: t.access, token_type: 'Bearer', expires_in: OAUTH_ACCESS_TTL_SECONDS, refresh_token: t.refresh, scope: row.scopes.join(' ') };
}

/** RFC 7009. Unknown tokens are fine (the endpoint answers 200 either way). */
export async function revokeOAuthToken(pool: Pool, client: OAuthClient, token: string | null): Promise<void> {
  if (!token || !(isOAuthToken('access', token) || isOAuthToken('refresh', token))) return;
  const r = await asUser(pool, (db) =>
    db.query<{ grant_id: string; workspace_id: string; kind: string }>(`select grant_id, workspace_id, kind from app.oauth_revoke_token($1, $2)`, [oauthTokenHash(token), client.id]),
  );
  const row = r.rows[0];
  if (row?.kind === 'refresh') await auditSystemRevoke(pool, row.workspace_id, row.grant_id, 'client');
}

// -- resource server: /mcp ----------------------------------------------------------------------

/**
 * An OAuth caller as an ApiPrincipal, so every API v1 / MCP function works unchanged. apiKeyId
 * carries the grant id (a uuid: audit rows and the MCP rate limit key on it); keyWho() in
 * api-v1-manage stores the grant (approval_requested_grant), never approval_requested_key, for OAuth callers.
 */
export interface OAuthPrincipal extends ApiPrincipal {
  via: 'mcp';
  environment: 'live';
  keyId: null;
  oauthGrantId: string;
  clientId: string;
  clientName: string;
  userId: string;
  resource: string;
}

const invalidToken = () => new ApiError('authentication_error', 'invalid_token', 'The access token is not valid, has expired or was revoked.');

/**
 * `Authorization: Bearer nma_…` → principal, or ApiError 401. Scopes are re-capped by the member's
 * current role (a demoted member's apps lose what the new role cannot do). With `resource`, the
 * token must have been issued for it (RFC 8707 audience).
 */
export async function verifyOAuthAccessToken(pool: Pool, bearer: string | null, opts: { resource?: string } = {}): Promise<OAuthPrincipal> {
  const token = parseOAuthBearer(bearer) ?? (bearer && isOAuthToken('access', bearer) ? bearer : null);
  if (!token) throw invalidToken();
  const r = await asUser(pool, (db) =>
    db.query<{ grant_id: string; workspace_id: string; user_id: string; role: WorkspaceRole; client_id: string | null; client_name: string; scopes: string[]; resource: string }>(
      `select grant_id, workspace_id, user_id, role, client_id, client_name, scopes, resource from app.oauth_authenticate($1)`,
      [oauthTokenHash(token)],
    ),
  );
  const row = r.rows[0];
  if (!row) throw invalidToken();
  if (opts.resource && !resourceMatches(row.resource, opts.resource)) throw invalidToken();
  const scopes = apiScopesOf(capScopesToRole(row.role, row.scopes)) as ApiScope[];
  return {
    apiKeyId: row.grant_id,
    prefix: 'oauth',
    label: `${row.client_name} via MCP`,
    workspaceId: row.workspace_id,
    scopes,
    environment: 'live',
    via: 'mcp',
    keyId: null,
    oauthGrantId: row.grant_id,
    clientId: row.client_id ?? '',
    clientName: row.client_name,
    userId: row.user_id,
    resource: row.resource,
  };
}

// -- Connected apps -----------------------------------------------------------------------------

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const userCtx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });

export interface OAuthGrantRow {
  id: string;
  clientId: string | null;
  clientName: string;
  logoUrl: string | null;
  clientUri: string | null;
  kind: OAuthClientKind | null;
  userId: string;
  /** Name or email of the member who approved it. */
  approvedBy: string | null;
  scopes: McpOAuthScope[];
  createdAt: Date;
  updatedAt: Date;
  lastUsedAt: Date | null;
}

/** Live grants: all of them for members who manage API keys, otherwise the member's own. */
export async function listOAuthGrants(pool: Pool, actor: Actor): Promise<OAuthGrantRow[]> {
  const all = can(actor.role, 'api_keys.manage');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{
      id: string; client_id: string | null; client_name: string; logo_uri: string | null; client_uri: string | null; kind: OAuthClientKind | null;
      user_id: string; by: string | null; scopes: McpOAuthScope[]; created_at: Date; updated_at: Date; last_used_at: Date | null;
    }>(
      `select g.id, c.client_id, g.client_name, c.logo_uri, c.client_uri, c.kind, g.user_id, coalesce(u.name, u.email::text) as by,
              g.scopes, g.created_at, g.updated_at, g.last_used_at
         from oauth_grants g
         left join oauth_clients c on c.id = g.client_ref
         left join users u on u.id = g.user_id
        where g.revoked_at is null and ($1::boolean or g.user_id = $2)
        order by g.last_used_at desc nulls last, g.created_at desc
        limit 200`,
      [all, actor.userId],
    );
    return r.rows.map((x) => ({
      id: x.id, clientId: x.client_id, clientName: x.client_name, logoUrl: x.logo_uri, clientUri: x.client_uri, kind: x.kind, userId: x.user_id,
      approvedBy: x.by, scopes: x.scopes, createdAt: x.created_at, updatedAt: x.updated_at, lastUsedAt: x.last_used_at,
    }));
  });
}

/** Disconnect an app: the grant and all its tokens stop working at once. Audit-logged. */
export async function revokeOAuthGrant(pool: Pool, actor: Actor, grantId: string): Promise<void> {
  if (!UUID.test(grantId)) throw new OAuthError('not_found', 'Connected app not found.');
  const all = can(actor.role, 'api_keys.manage');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ client_name: string; user_id: string }>(
      `update oauth_grants set revoked_at = now(), revoked_by = $2, revoked_reason = 'member', updated_at = now()
        where id = $1 and revoked_at is null and ($3::boolean or user_id = $2)
       returning client_name, user_id`,
      [grantId, actor.userId, all],
    );
    const g = r.rows[0];
    if (!g) throw new OAuthError('not_found', 'Connected app not found or already disconnected.');
    await db.query(`update oauth_tokens set revoked_at = now() where grant_id = $1 and revoked_at is null`, [grantId]);
    await auditGrant(db, actor.workspaceId, { userId: actor.userId }, 'oauth.app_revoked', grantId, { client_name: g.client_name, reason: 'member', approved_by: g.user_id });
  });
}

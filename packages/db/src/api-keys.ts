import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  ApiError,
  assertCan,
  generateApiKey,
  isApiScope,
  parseBearerKey,
  scopesBeyondRole,
  type ApiEnvironment,
  type ApiScope,
  type WorkspaceRole,
} from '@nudgely/core';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * API keys for the public REST API (BUILD-PLAN B5, doc 06 §3). Only HMAC-SHA256(pepper, key) is
 * stored; the full key is shown once. Lookup runs through app.authenticate_api_key (SECURITY
 * DEFINER) before the workspace is known.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });

export class ApiKeyError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'scope_not_allowed',
    message: string,
  ) {
    super(message);
    this.name = 'ApiKeyError';
  }
}

export const API_KEYS_MAX = 25;

export function apiKeyHash(pepper: Buffer, key: string): Buffer {
  if (pepper.length < 32) throw new Error('API key pepper must be at least 32 bytes');
  return createHmac('sha256', pepper).update(key, 'utf8').digest();
}

export interface ApiKeyRow {
  id: string;
  name: string;
  prefix: string;
  environment: ApiEnvironment;
  scopes: ApiScope[];
  createdAt: Date;
  createdBy: string | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  requests: number;
}

export async function listApiKeys(pool: Pool, actor: Actor): Promise<ApiKeyRow[]> {
  assertCan(actor.role, 'api_keys.manage');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string; name: string; key_prefix: string; environment: ApiEnvironment; scopes: ApiScope[]; created_at: Date;
      by: string | null; expires_at: Date | null; revoked_at: Date | null; last_used_at: Date | null; requests_total: string | null;
    }>(
      `select k.id, k.name, k.key_prefix, k.environment, k.scopes, k.created_at, coalesce(u.name, u.email::text) as by,
              k.expires_at, k.revoked_at, s.last_used_at, s.requests_total
         from api_keys k
         left join users u on u.id = k.created_by
         left join api_key_usage s on s.api_key_id = k.id
        order by k.revoked_at nulls first, k.created_at desc`,
    );
    return r.rows.map((x) => ({
      id: x.id, name: x.name, prefix: x.key_prefix, environment: x.environment, scopes: x.scopes, createdAt: x.created_at,
      createdBy: x.by, expiresAt: x.expires_at, revokedAt: x.revoked_at, lastUsedAt: x.last_used_at, requests: Number(x.requests_total ?? 0),
    }));
  });
}

/** Make a key. The full key is in the result only; it cannot be shown again. */
export async function createApiKey(
  pool: Pool,
  actor: Actor,
  pepper: Buffer,
  input: { name: string; scopes: string[]; environment: ApiEnvironment; expiresInDays?: number | null },
): Promise<{ id: string; prefix: string; key: string }> {
  assertCan(actor.role, 'api_keys.manage');
  const name = input.name.trim().slice(0, 80);
  if (!name) throw new ApiKeyError('invalid', 'Give the key a name, for example “Shopify app” or “Order system”.');
  const scopes = [...new Set(input.scopes)];
  if (!scopes.length) throw new ApiKeyError('invalid', 'Pick at least one permission.');
  const bad = scopes.filter((s) => !isApiScope(s));
  if (bad.length) throw new ApiKeyError('invalid', `Unknown permission: ${bad[0]}.`);
  const beyond = scopesBeyondRole(actor.role, scopes as ApiScope[]);
  if (beyond.length)
    throw new ApiKeyError('scope_not_allowed', `Your role cannot give a key “${beyond.join(', ')}”. Ask an owner or admin to make this key.`);
  if (input.environment !== 'live' && input.environment !== 'test') throw new ApiKeyError('invalid', 'Choose live or test.');
  const days = input.expiresInDays ?? null;
  if (days !== null && (!Number.isInteger(days) || days < 1 || days > 730)) throw new ApiKeyError('invalid', 'Expiry must be 1 to 730 days.');
  const { prefix, key } = generateApiKey(input.environment);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const n = await db.query<{ n: string }>(`select count(*) as n from api_keys where revoked_at is null`);
    if (Number(n.rows[0]!.n) >= API_KEYS_MAX) throw new ApiKeyError('invalid', `A workspace can have ${API_KEYS_MAX} active keys. Revoke one you no longer use.`);
    const r = await db.query<{ id: string }>(
      `insert into api_keys (workspace_id, name, environment, key_prefix, key_hash, scopes, created_by, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7, case when $8::int is null then null else now() + make_interval(days => $8::int) end)
       returning id`,
      [actor.workspaceId, name, input.environment, prefix, apiKeyHash(pepper, key), scopes, actor.userId, days],
    );
    return { id: r.rows[0]!.id, prefix, key };
  });
}

export async function revokeApiKey(pool: Pool, actor: Actor, keyId: string): Promise<void> {
  assertCan(actor.role, 'api_keys.manage');
  if (!/^[0-9a-f-]{36}$/i.test(keyId)) throw new ApiKeyError('not_found', 'Key not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query(`update api_keys set revoked_at = now() where id = $1 and revoked_at is null`, [keyId]);
    if (!r.rowCount) throw new ApiKeyError('not_found', 'Key not found or already revoked.');
  });
}

// -- request handling ----------------------------------------------------------------------

export interface ApiPrincipal {
  apiKeyId: string;
  workspaceId: string;
  scopes: ApiScope[];
  environment: ApiEnvironment;
  prefix: string;
  /** Set when the call comes through the MCP server (/mcp): audit labels say "via MCP". */
  via?: 'mcp';
  /** OAuth callers (oauth.ts): the grant (also in apiKeyId) and the audit label ("Claude via MCP"). */
  oauthGrantId?: string;
  label?: string;
}

/** Bearer key → principal, or an ApiError (401). */
export async function authenticateApiKey(pool: Pool, pepper: Buffer, authorization: string | null, ip?: string | null): Promise<ApiPrincipal> {
  const parsed = parseBearerKey(authorization);
  if (!parsed)
    throw new ApiError('authentication_error', 'invalid_api_key', 'Send your key as “Authorization: Bearer pk_live_…”.');
  const hash = apiKeyHash(pepper, parsed.key);
  const r = await withRole(pool, 'app_user', (db) =>
    db.query<{ api_key_id: string; workspace_id: string; scopes: ApiScope[]; environment: ApiEnvironment }>(
      `select api_key_id, workspace_id, scopes, environment from app.authenticate_api_key($1, $2)`,
      [parsed.prefix, hash],
    ),
  );
  const row = r.rows[0];
  if (!row) throw new ApiError('authentication_error', 'invalid_api_key', 'This API key is not valid, has been revoked or has expired.');
  const p: ApiPrincipal = { apiKeyId: row.api_key_id, workspaceId: row.workspace_id, scopes: row.scopes, environment: row.environment, prefix: parsed.prefix };
  // Usage: one small upsert per request, outside api_keys (no audit row per request).
  await withWorkspace(pool, apiCtx(p), (db) =>
    db.query(
      `insert into api_key_usage (workspace_id, api_key_id, last_used_ip, requests_total) values ($1, $2, $3, 1)
       on conflict (workspace_id, api_key_id) do update
         set last_used_at = now(), last_used_ip = excluded.last_used_ip, requests_total = api_key_usage.requests_total + 1`,
      [p.workspaceId, p.apiKeyId, ip && /^[0-9a-f.:]{3,45}$/i.test(ip) ? ip : null],
    ),
  );
  return p;
}

export function apiCtx(p: ApiPrincipal, requestId?: string) {
  return { workspaceId: p.workspaceId, apiKeyId: p.apiKeyId, actorType: 'api_key' as const, ...(requestId ? { requestId } : {}) };
}

export function requireScope(p: ApiPrincipal, scope: ApiScope): void {
  if (!p.scopes.includes(scope))
    throw new ApiError('permission_error', 'insufficient_scope', `This key needs the “${scope}” permission.`, { required_scope: scope });
}

export interface RateState {
  limit: number;
  remaining: number;
  resetSeconds: number;
}

/** Fixed one-minute window per workspace, shared by all its keys. Throws 429 when spent. */
export async function consumeRateLimit(pool: Pool, p: ApiPrincipal, cost = 1): Promise<RateState> {
  return withWorkspace(pool, apiCtx(p), async (db) => {
    const r = await db.query<{ hits: number; rpm: number; reset: number }>(
      `with w as (select date_trunc('minute', now()) as s)
       insert into api_rate_counters (workspace_id, window_start, hits) select $1, w.s, $2 from w
       on conflict (workspace_id, window_start) do update set hits = api_rate_counters.hits + excluded.hits
       returning hits, app.workspace_api_rpm($1) as rpm,
                 ceil(extract(epoch from (window_start + interval '1 minute' - now())))::int as reset`,
      [p.workspaceId, cost],
    );
    const { hits, rpm, reset } = r.rows[0]!;
    // Old windows go now and then (cheap: primary key range).
    if (hits === cost) await db.query(`delete from api_rate_counters where workspace_id = $1 and window_start < now() - interval '1 hour'`, [p.workspaceId]);
    const state = { limit: rpm, remaining: Math.max(rpm - hits, 0), resetSeconds: Math.max(reset, 1) };
    if (hits > rpm) throw Object.assign(new ApiError('rate_limited', 'rate_limited', `Too many requests: ${rpm} a minute on your plan. Try again in ${state.resetSeconds} s.`), { rate: state });
    return state;
  });
}

// -- idempotency ---------------------------------------------------------------------------

export interface StoredResponse {
  status: number;
  body: unknown;
}

export function requestHash(method: string, path: string, body: string): Buffer {
  return createHash('sha256').update(`${method.toUpperCase()} ${path}\n${body}`).digest();
}

/**
 * Run `fn` once per Idempotency-Key (24 hours, per workspace and environment). A repeat with the
 * same request gets the stored answer; with a different request, 422; while the first is still
 * running, 409. Server errors are not stored, so a retry runs again.
 */
export async function withIdempotency(
  pool: Pool,
  p: ApiPrincipal,
  rawKey: string,
  hash: Buffer,
  fn: () => Promise<StoredResponse>,
): Promise<StoredResponse & { replayed: boolean }> {
  if (!/^[\x21-\x7e]{8,200}$/.test(rawKey))
    throw new ApiError('invalid_request', 'validation_failed', 'Idempotency-Key must be 8–200 visible characters (a UUID works well).', { param: 'Idempotency-Key' });
  const key = `${p.environment}:${rawKey}`;
  const claim = await withWorkspace(pool, apiCtx(p), async (db: Queryable) => {
    await db.query(`delete from idempotency_keys where scope = 'api' and key = $1 and expires_at < now()`, [key]);
    const ins = await db.query(
      `insert into idempotency_keys (workspace_id, scope, key, request_hash, locked_until) values ($1, 'api', $2, $3, now() + interval '2 minutes')
       on conflict (workspace_id, scope, key) do nothing`,
      [p.workspaceId, key, hash],
    );
    if (ins.rowCount) return { run: true as const };
    const r = await db.query<{ request_hash: Buffer | null; state: string; response_status: number | null; response_body: unknown; stale: boolean }>(
      `select request_hash, state, response_status, response_body, coalesce(locked_until < now(), true) as stale
         from idempotency_keys where scope = 'api' and key = $1 for update`,
      [key],
    );
    const row = r.rows[0]!;
    if (!row.request_hash || row.request_hash.length !== hash.length || !timingSafeEqual(row.request_hash, hash))
      throw new ApiError('unprocessable', 'idempotency_key_reused', 'This Idempotency-Key was already used for a different request.');
    if (row.state === 'completed') return { run: false as const, stored: { status: row.response_status ?? 200, body: row.response_body } };
    if (!row.stale) throw new ApiError('conflict', 'request_in_progress', 'The first request with this Idempotency-Key is still running. Retry in a few seconds.');
    await db.query(`update idempotency_keys set locked_until = now() + interval '2 minutes' where scope = 'api' and key = $1`, [key]);
    return { run: true as const };
  });
  if (!claim.run) return { ...claim.stored, replayed: true };
  const forget = () =>
    withWorkspace(pool, apiCtx(p), (db) => db.query(`delete from idempotency_keys where scope = 'api' and key = $1 and state = 'in_progress'`, [key]));
  const save = (res: StoredResponse) =>
    withWorkspace(pool, apiCtx(p), (db) =>
      db.query(
        `update idempotency_keys set state = 'completed', response_status = $2, response_body = $3, locked_until = null where scope = 'api' and key = $1`,
        [key, res.status, JSON.stringify(res.body)],
      ),
    );
  let res: StoredResponse;
  try {
    res = await fn();
  } catch (err) {
    if (err instanceof ApiError && err.status < 500 && err.status !== 429) {
      await save({ status: err.status, body: { error: { type: err.type, code: err.code, message: err.message, ...err.extra } } });
    } else await forget();
    throw err;
  }
  if (res.status >= 500) await forget();
  else await save(res);
  return { ...res, replayed: false };
}

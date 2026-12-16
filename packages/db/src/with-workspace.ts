import pg from 'pg';
import type { ActorType } from '@nudgely/core';

/**
 * Tenant-scoped database access (doc 04 §11, doc 10 §7.3).
 *
 * Every query from the app, public API and workers runs inside withWorkspace(), which opens a
 * transaction, switches to a NOBYPASSRLS application role with SET LOCAL ROLE, and sets the
 * tenant GUCs with set_config(..., true). Both end with the transaction, so this is safe with
 * Supavisor/pgBouncer transaction pooling. Session-level SET is never used.
 *
 * The SQL migrations (db/migrations) read: app.workspace_id, app.user_id, app.api_key_id,
 * app.actor_type, app.request_id.
 */

export const APP_DB_ROLES = ['app_user', 'app_ingress', 'app_admin'] as const;
export type AppDbRole = (typeof APP_DB_ROLES)[number];

export interface WorkspaceContext {
  workspaceId: string;
  actorType: ActorType;
  userId?: string;
  apiKeyId?: string;
  requestId?: string;
  /** Defaults to app_user. */
  role?: AppDbRole;
}

export type Queryable = Pick<pg.PoolClient, 'query'>;
export type Pool = pg.Pool;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createPool(connectionString: string, max = 10): pg.Pool {
  return new pg.Pool({ connectionString, max });
}

/**
 * For the few calls made before a workspace is known (ingress routing, API-key lookup).
 * Runs as the given role with no tenant GUC, so RLS hides every tenant row; only the
 * SECURITY DEFINER functions granted to that role are usable.
 */
export async function withRole<T>(pool: pg.Pool, role: AppDbRole, fn: (db: Queryable) => Promise<T>): Promise<T> {
  if (!APP_DB_ROLES.includes(role)) throw new Error(`withRole: role ${role} not allowed`);
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(`set local role ${role}`);
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (err) {
    await client.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Signed-in user, no workspace chosen yet (workspace switcher, invitation acceptance).
 * Runs as app_user with only app.user_id set: RLS shows the user's own row, their memberships
 * and the workspaces they belong to — nothing tenant-scoped.
 */
export async function withUser<T>(pool: pg.Pool, userId: string, fn: (db: Queryable) => Promise<T>): Promise<T> {
  if (!UUID_RE.test(userId)) throw new Error('withUser: userId must be a uuid');
  return withRole(pool, 'app_user', async (db) => {
    await db.query(
      "select set_config('app.user_id', $1, true), set_config('app.actor_type', 'user', true)",
      [userId],
    );
    return fn(db);
  });
}

export async function withWorkspace<T>(
  pool: pg.Pool,
  ctx: WorkspaceContext,
  fn: (db: Queryable) => Promise<T>,
): Promise<T> {
  if (!UUID_RE.test(ctx.workspaceId)) throw new Error('withWorkspace: workspaceId must be a uuid');
  for (const id of [ctx.userId, ctx.apiKeyId]) {
    if (id !== undefined && !UUID_RE.test(id)) throw new Error('withWorkspace: actor ids must be uuids');
  }
  const role = ctx.role ?? 'app_user';
  // Role names cannot be bound as parameters; only allow-listed identifiers reach the SQL.
  if (!APP_DB_ROLES.includes(role)) throw new Error(`withWorkspace: role ${role} not allowed`);

  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(`set local role ${role}`);
    await client.query(
      `select set_config('app.workspace_id', $1, true),
              set_config('app.user_id',      $2, true),
              set_config('app.api_key_id',   $3, true),
              set_config('app.actor_type',   $4, true),
              set_config('app.request_id',   $5, true)`,
      [ctx.workspaceId, ctx.userId ?? '', ctx.apiKeyId ?? '', ctx.actorType, ctx.requestId ?? ''],
    );
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (err) {
    await client.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

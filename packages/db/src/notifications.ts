import type { WorkspaceRole } from '@nudgely/core';
import { withWorkspace, type Pool } from './with-workspace';

/**
 * In-app notifications (doc 03 F-16, migration 011 §12). Rows are written per member by the
 * features that need someone's attention (erasure requests, store uninstalls, webhook trouble);
 * a member only ever sees their own rows (restrictive RLS policy), so there is no role check.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export interface NotificationRow {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  createdAt: Date;
  readAt: Date | null;
}

export const NOTIFICATION_PAGE = 50;
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export async function listNotifications(
  pool: Pool,
  actor: Actor,
  opts: { limit?: number } = {},
): Promise<{ unread: number; items: NotificationRow[] }> {
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), NOTIFICATION_PAGE);
  return withWorkspace(pool, ctx(actor), async (db) => {
    // Belt and braces: the policy already limits rows to this member.
    const items = await db.query<{ id: string; type: string; payload: Record<string, unknown>; created_at: Date; read_at: Date | null }>(
      `select id, type, payload, created_at, read_at from notifications
        where user_id = $1 order by created_at desc, id desc limit $2`,
      [actor.userId, limit],
    );
    const unread = await db.query<{ n: number }>(
      `select count(*)::int as n from (select 1 from notifications where user_id = $1 and read_at is null limit 100) x`,
      [actor.userId],
    );
    return {
      unread: unread.rows[0]!.n,
      items: items.rows.map((r) => ({ id: r.id, type: r.type, payload: r.payload, createdAt: r.created_at, readAt: r.read_at })),
    };
  });
}

/** Marks the given notifications, or all of this member's, as read. Returns how many changed. */
export async function markNotificationsRead(pool: Pool, actor: Actor, ids: string[] | 'all'): Promise<number> {
  if (ids !== 'all') {
    ids = ids.filter(isUuid).slice(0, NOTIFICATION_PAGE);
    if (!ids.length) return 0;
  }
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r =
      ids === 'all'
        ? await db.query('update notifications set read_at = now() where user_id = $1 and read_at is null', [actor.userId])
        : await db.query('update notifications set read_at = now() where user_id = $1 and read_at is null and id = any($2::uuid[])', [
            actor.userId,
            ids,
          ]);
    return r.rowCount ?? 0;
  });
}

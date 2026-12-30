import type { WorkspaceRole } from '@nudgely/core';
import { withUser, withWorkspace, type Pool } from './with-workspace';

/**
 * "View as brand" (migration 103): a Nudgely staff member opens a brand's dashboard as
 * themselves, for a reason, for at most 60 minutes. Read only by default; write mode only for
 * owner/developer staff while the brand's owner allows changes. Every page view and change is
 * logged in platform_audit_logs and in the brand's own audit log; a database trigger blocks
 * writes in read mode and blocks billing, credentials, keys, team, exports, erasure and sending
 * in write mode.
 */

export type ViewAsMode = 'read' | 'write';

export interface ViewAsSession {
  id: string;
  workspaceId: string;
  slug: string;
  name: string;
  /** What was asked for at the start. */
  mode: ViewAsMode;
  /** What applies now: write drops to read the moment the brand turns its switch off. */
  effectiveMode: ViewAsMode;
  reason: string;
  ticket: number | null;
  startedAt: string;
  expiresAt: string;
  endedAt: string | null;
  endReason: 'ended' | 'expired' | 'ended_by_brand' | 'staff_removed' | null;
  pageViews: number;
  writes: number;
  staff: string;
  level: string;
}

export interface ViewAsMembership extends ViewAsSession {
  brandStatus: string;
  trialEndsAt: string | null;
}

export class ViewAsError extends Error {
  constructor(
    public readonly code:
      | 'forbidden'
      | 'reason_required'
      | 'write_not_allowed'
      | 'write_not_granted'
      | 'already_member'
      | 'ticket_not_found'
      | 'session_active'
      | 'bad_input',
    message: string,
  ) {
    super(message);
    this.name = 'ViewAsError';
  }
}

/** SQLSTATEs raised by the write guard (app.view_as_guard). */
export const VIEW_AS_READ_ONLY = 'NV001';
export const VIEW_AS_BLOCKED = 'NV002';

/** True for an error thrown by the database because a staff view-as session may not write. */
export function isViewAsWriteBlocked(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === VIEW_AS_READ_ONLY || code === VIEW_AS_BLOCKED;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MESSAGES: Record<string, [ViewAsError['code'], string]> = {
  'not allowed': ['forbidden', 'You do not have access to that brand.'],
  'reason required': ['reason_required', 'Write a short reason (at least 8 characters).'],
  'bad mode': ['bad_input', 'Choose read only or make changes.'],
  'write not allowed': ['write_not_allowed', 'Only owner and developer staff can make changes while viewing a brand.'],
  'write not granted': ['write_not_granted', 'This brand has not allowed Nudgely support to make changes. Ask the brand owner to turn it on in Settings › Team › Access review.'],
  'already member': ['already_member', 'You are already a member of this brand (joined from the console). Leave it first, or open its dashboard directly.'],
  'ticket not found': ['ticket_not_found', 'No support ticket with that number for this brand.'],
  'session active': ['session_active', 'You already have a view-as session open. End it first.'],
};

function mapError(err: unknown): never {
  const { code, message } = err as { code?: string; message?: string };
  if ((code === '42501' || code === '22023') && message && MESSAGES[message]) {
    const [c, m] = MESSAGES[message];
    throw new ViewAsError(c, m);
  }
  throw err;
}

async function call<T>(pool: Pool, userId: string, sql: string, params: unknown[]): Promise<T> {
  try {
    return await withUser(pool, userId, async (db) => {
      const r = await db.query<{ v: T }>(`select ${sql} as v`, [userId, ...params]);
      return r.rows[0]!.v;
    });
  } catch (err) {
    mapError(err);
  }
}

/** Parses "#1042", "1042" or "" into a ticket number (null when empty). */
export function parseTicketNumber(raw: string | null | undefined): number | null {
  const s = (raw ?? '').trim().replace(/^#/, '');
  if (!s) return null;
  if (!/^\d{1,12}$/.test(s)) throw new ViewAsError('bad_input', 'A ticket number is digits only, like 1042.');
  return Number(s);
}

/** Starts a session; returns the brand slug to open. */
export async function startViewAs(
  pool: Pool,
  userId: string,
  input: { workspaceId: string; reason: string; mode?: ViewAsMode; ticket?: number | null; minutes?: number },
): Promise<{ id: string; slug: string; mode: ViewAsMode; expiresAt: string }> {
  if (!UUID_RE.test(input.workspaceId)) throw new ViewAsError('forbidden', 'Brand not found.');
  return call(pool, userId, 'app.view_as_start($1, $2, $3, $4, $5, $6)', [
    input.workspaceId,
    input.reason.trim().slice(0, 300),
    input.mode ?? 'read',
    input.ticket ?? null,
    input.minutes ?? 30,
  ]);
}

/** Ends the caller's active session (true when one was open). */
export function endViewAs(pool: Pool, userId: string): Promise<boolean> {
  return call(pool, userId, 'app.view_as_end($1)', []);
}

/** The caller's active session, or null. */
export function currentViewAs(pool: Pool, userId: string): Promise<ViewAsSession | null> {
  return call(pool, userId, 'app.view_as_current($1)', []);
}

/** Console brand page: the brand's switch and its last 20 sessions. */
export async function viewAsBrandHistory(
  pool: Pool,
  userId: string,
  workspaceId: string,
): Promise<{ allowChanges: boolean; sessions: ViewAsSession[] }> {
  if (!UUID_RE.test(workspaceId)) return { allowChanges: false, sessions: [] };
  const r = await call<{ allowChanges: boolean; sessions: ViewAsSession[] } | []>(
    pool,
    userId,
    'app.view_as_brand_history($1, $2)',
    [workspaceId],
  );
  return Array.isArray(r) ? { allowChanges: false, sessions: [] } : r;
}

/**
 * The membership stand-in for /w/[slug]: the session when the caller has an active one on this
 * brand, `{ expired }` when it just ran out, else null. Logs the page (or action) in both logs.
 */
export function viewAsMembership(
  pool: Pool,
  userId: string,
  slug: string,
  log: { path: string | null; kind: 'view' | 'action' },
): Promise<ViewAsMembership | { expired: true; workspaceId: string } | null> {
  return call(pool, userId, 'app.view_as_membership($1, $2, $3, $4)', [slug, log.path, log.kind]);
}

// ---------------------------------------------------------------------------------------------
// Brand side
// ---------------------------------------------------------------------------------------------
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export interface SupportAccessState {
  allowChanges: boolean;
  updatedAt: string | null;
  sessions: ViewAsSession[];
}

const SESSION_SQL = `
  select s.id, s.workspace_id, s.mode, s.reason, s.ticket_number, s.started_at, s.expires_at, s.ended_at, s.end_reason,
         s.page_views, s.writes, s.staff_label, s.staff_level
    from staff_view_sessions s`;

interface SessionRow {
  id: string;
  workspace_id: string;
  mode: ViewAsMode;
  reason: string;
  ticket_number: string | null;
  started_at: Date;
  expires_at: Date;
  ended_at: Date | null;
  end_reason: ViewAsSession['endReason'];
  page_views: number;
  writes: number;
  staff_label: string;
  staff_level: string;
}

/** The brand's "Allow Nudgely support to make changes" switch and past sessions (owners and admins). */
export function supportAccessState(pool: Pool, actor: Actor, limit = 50): Promise<SupportAccessState> {
  if (actor.role !== 'owner' && actor.role !== 'admin') throw new ViewAsError('forbidden', 'Only owners and admins can see support access.');
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const a = await db.query<{ allow_changes: boolean; updated_at: Date }>(
      'select allow_changes, updated_at from workspace_support_access where workspace_id = $1',
      [actor.workspaceId],
    );
    const r = await db.query<SessionRow>(`${SESSION_SQL} order by s.started_at desc limit $1`, [Math.min(Math.max(limit, 1), 200)]);
    const allow = a.rows[0]?.allow_changes ?? false;
    return {
      allowChanges: allow,
      updatedAt: a.rows[0]?.updated_at.toISOString() ?? null,
      sessions: r.rows.map((s) => ({
        id: s.id,
        workspaceId: s.workspace_id,
        slug: '',
        name: '',
        mode: s.mode,
        effectiveMode: s.mode === 'write' && allow ? 'write' : 'read',
        reason: s.reason,
        ticket: s.ticket_number === null ? null : Number(s.ticket_number),
        startedAt: s.started_at.toISOString(),
        expiresAt: s.expires_at.toISOString(),
        endedAt: s.ended_at?.toISOString() ?? null,
        endReason: s.end_reason,
        pageViews: s.page_views,
        writes: s.writes,
        staff: s.staff_label,
        level: s.staff_level,
      })),
    };
  });
}

/** Owner only: allow or stop Nudgely support making changes. Takes effect at once. */
export async function setSupportWriteAccess(pool: Pool, actor: Actor, allow: boolean): Promise<void> {
  if (actor.role !== 'owner') throw new ViewAsError('forbidden', 'Only the brand owner can change this.');
  await withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const prev = await db.query<{ allow_changes: boolean }>(
      'select allow_changes from workspace_support_access where workspace_id = $1',
      [actor.workspaceId],
    );
    if ((prev.rows[0]?.allow_changes ?? false) === allow) return;
    await db.query(
      `insert into workspace_support_access (workspace_id, allow_changes, updated_by, updated_at)
       values ($1, $2, $3, now())
       on conflict (workspace_id) do update set allow_changes = excluded.allow_changes, updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, allow, actor.userId],
    );
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, action, target_type, before, after)
       values ($1, 'user', $2, 'support_access.changed', 'workspace_support_access', $3, $4)`,
      [actor.workspaceId, actor.userId, { allow_changes: prev.rows[0]?.allow_changes ?? false }, { allow_changes: allow }],
    );
  });
}

/** Owner or admin: end a Nudgely support session on this brand now. */
export async function endViewAsByBrand(pool: Pool, actor: Actor, sessionId: string): Promise<boolean> {
  if (actor.role !== 'owner' && actor.role !== 'admin') throw new ViewAsError('forbidden', 'Only owners and admins can end support sessions.');
  if (!UUID_RE.test(sessionId)) return false;
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const r = await db.query<{ v: boolean }>('select app.view_as_end_by_brand($1) as v', [sessionId]);
    return r.rows[0]!.v;
  });
}

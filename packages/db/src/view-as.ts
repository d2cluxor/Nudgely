import type { WorkspaceRole } from '@nudgely/core';
import { withUser, withWorkspace, type Pool, type Queryable } from './with-workspace';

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
  /** 109: the brand lets support read the inbox (read only, never act in it). */
  inbox: boolean;
  /** 109: ...and see customers' phone numbers and emails there (else masked). */
  inboxContacts: boolean;
  /** 109: inbox and conversation views in this session. */
  inboxViews: number;
  /**
   * 113: this staff member's level may read brand chats (owner, developer, support; never sales).
   * Both this and `inbox` must be true for the inbox to open.
   */
  staffInbox: boolean;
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
/** 109: make-changes mode tried to start sending to customers (journey on, voice outbound, calls). */
export const VIEW_AS_NO_SEND = 'NV003';

/** True for an error thrown by the database because a staff view-as session may not write. */
export function isViewAsWriteBlocked(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === VIEW_AS_READ_ONLY || code === VIEW_AS_BLOCKED || code === VIEW_AS_NO_SEND;
}

/** 113: staff levels that may read brand chats in a view-as session (never sales). */
export const VIEW_AS_CHAT_LEVELS = ['owner', 'developer', 'support'] as const;

/** 113: true when this staff level may read brand chats (mirrors app.view_as_staff_reads_chats). */
export function staffReadsChats(level: string | null | undefined): boolean {
  return (VIEW_AS_CHAT_LEVELS as readonly string[]).includes(level ?? '');
}

/** True for the database refusing a view-as session to start sending to customers. */
export function isViewAsSendBlocked(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === VIEW_AS_NO_SEND;
}

/**
 * Inside a brand transaction: 'read' | 'write' when the current user is Nudgely staff viewing
 * this brand, else null. For page-view bookkeeping (cached scores, lazy defaults) that should
 * quietly skip itself during a session instead of failing or counting as a support change.
 */
export async function viewAsModeIn(db: Queryable): Promise<ViewAsMode | null> {
  const r = await db.query<{ m: ViewAsMode | null }>('select app.view_as_mode() as m');
  return r.rows[0]?.m ?? null;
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
): Promise<ViewAsBrandHistory> {
  const none: ViewAsBrandHistory = { allowChanges: false, allowInbox: false, inboxShowContacts: false, sessions: [] };
  if (!UUID_RE.test(workspaceId)) return none;
  const r = await call<ViewAsBrandHistory | []>(pool, userId, 'app.view_as_brand_history($1, $2)', [workspaceId]);
  return Array.isArray(r) ? none : r;
}

export interface ViewAsBrandHistory {
  allowChanges: boolean;
  /** 109: "Let support read the inbox". */
  allowInbox: boolean;
  /** 109: "Show customers' phone numbers and emails" (only with allowInbox). */
  inboxShowContacts: boolean;
  sessions: ViewAsSession[];
}

/**
 * 109: logs one inbox view in the caller's active session on this brand: the chat list
 * (contactId null) or one conversation. False when there is no session or the brand has not
 * let support read the inbox (then the page must not show it).
 */
export async function noteViewAsInbox(
  pool: Pool,
  userId: string,
  workspaceId: string,
  contactId: string | null,
): Promise<boolean> {
  if (!UUID_RE.test(workspaceId) || (contactId !== null && !UUID_RE.test(contactId))) return false;
  return call(pool, userId, 'app.view_as_note_inbox($1, $2, $3)', [workspaceId, contactId]);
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

export interface SupportConversationView {
  contactId: string;
  /** The customer's name, or their number, as the brand sees it. */
  label: string;
  at: string;
}

export interface SupportAccessSession extends ViewAsSession {
  /** 109: the conversations support opened in this session, newest first (at most 50). */
  conversations: SupportConversationView[];
}

export interface SupportAccessState {
  allowChanges: boolean;
  /** 109: "Let support read the inbox". */
  allowInbox: boolean;
  /** 109: "Show customers' phone numbers and emails" (stored even while the inbox is off). */
  inboxShowContacts: boolean;
  updatedAt: string | null;
  sessions: SupportAccessSession[];
}

const SESSION_SQL = `
  select s.id, s.workspace_id, s.mode, s.reason, s.ticket_number, s.started_at, s.expires_at, s.ended_at, s.end_reason,
         s.page_views, s.writes, s.staff_label, s.staff_level, s.inbox_views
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
  inbox_views: number;
}

/** The brand's "Allow Nudgely support to make changes" switch and past sessions (owners and admins). */
export function supportAccessState(pool: Pool, actor: Actor, limit = 50): Promise<SupportAccessState> {
  if (actor.role !== 'owner' && actor.role !== 'admin') throw new ViewAsError('forbidden', 'Only owners and admins can see support access.');
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const a = await db.query<{ allow_changes: boolean; allow_inbox: boolean; inbox_show_contacts: boolean; updated_at: Date }>(
      'select allow_changes, allow_inbox, inbox_show_contacts, updated_at from workspace_support_access where workspace_id = $1',
      [actor.workspaceId],
    );
    const r = await db.query<SessionRow>(`${SESSION_SQL} order by s.started_at desc limit $1`, [Math.min(Math.max(limit, 1), 200)]);
    const allow = a.rows[0]?.allow_changes ?? false;
    const allowInbox = a.rows[0]?.allow_inbox ?? false;
    const showContacts = a.rows[0]?.inbox_show_contacts ?? false;
    // Which conversations were opened (109), from the brand's own audit log.
    const ids = r.rows.filter((s) => s.inbox_views > 0).map((s) => s.id);
    const convs = new Map<string, SupportConversationView[]>();
    if (ids.length) {
      const c = await db.query<{ session_id: string; contact_id: string; at: Date; label: string | null }>(
        `select x.session_id, x.contact_id, x.at,
                coalesce(nullif(trim(concat_ws(' ', c.first_name, c.last_name)), ''), c.phone_e164, c.email::text) as label
           from (select l.target_id as session_id, (l.metadata->>'contact_id')::uuid as contact_id, l.occurred_at as at,
                        row_number() over (partition by l.target_id order by l.occurred_at desc) as n
                   from audit_logs l
                  where l.target_type = 'staff_view_session' and l.target_id = any($1::uuid[])
                    and l.action = 'support_view.conversation'
                    and l.metadata->>'contact_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') x
           left join contacts c on c.id = x.contact_id
          where x.n <= 50
          order by x.at desc`,
        [ids],
      );
      for (const x of c.rows) {
        const list = convs.get(x.session_id) ?? [];
        list.push({ contactId: x.contact_id, label: x.label ?? 'A deleted customer', at: x.at.toISOString() });
        convs.set(x.session_id, list);
      }
    }
    return {
      allowChanges: allow,
      allowInbox,
      inboxShowContacts: showContacts,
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
        inbox: allowInbox,
        inboxContacts: allowInbox && showContacts,
        inboxViews: s.inbox_views,
        staffInbox: staffReadsChats(s.staff_level),
        conversations: convs.get(s.id) ?? [],
      })),
    };
  });
}

/**
 * Owner only (109): "Let support read the inbox" and "Show customers' phone numbers and emails".
 * Takes effect on the next page support opens.
 */
export async function setSupportInboxAccess(
  pool: Pool,
  actor: Actor,
  input: { allowInbox: boolean; showContacts: boolean },
): Promise<void> {
  if (actor.role !== 'owner') throw new ViewAsError('forbidden', 'Only the brand owner can change this.');
  const next = { allow_inbox: input.allowInbox === true, inbox_show_contacts: input.showContacts === true };
  await withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const prev = await db.query<{ allow_inbox: boolean; inbox_show_contacts: boolean }>(
      'select allow_inbox, inbox_show_contacts from workspace_support_access where workspace_id = $1',
      [actor.workspaceId],
    );
    const before = { allow_inbox: prev.rows[0]?.allow_inbox ?? false, inbox_show_contacts: prev.rows[0]?.inbox_show_contacts ?? false };
    if (before.allow_inbox === next.allow_inbox && before.inbox_show_contacts === next.inbox_show_contacts) return;
    await db.query(
      `insert into workspace_support_access (workspace_id, allow_inbox, inbox_show_contacts, updated_by, updated_at)
       values ($1, $2, $3, $4, now())
       on conflict (workspace_id) do update set allow_inbox = excluded.allow_inbox, inbox_show_contacts = excluded.inbox_show_contacts,
                                                updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, next.allow_inbox, next.inbox_show_contacts, actor.userId],
    );
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, action, target_type, before, after)
       values ($1, 'user', $2, 'support_access.inbox_changed', 'workspace_support_access', $3, $4)`,
      [actor.workspaceId, actor.userId, before, next],
    );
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

/**
 * 113: true when this journey is on (status active). A view-as session may edit and save its
 * draft but not publish a new version onto it or apply a playbook update: the brand's team
 * publishes. The database refuses it too (NV003).
 */
export async function isJourneyLive(pool: Pool, actor: Pick<Actor, 'workspaceId' | 'userId'>, journeyId: string): Promise<boolean> {
  if (!UUID_RE.test(journeyId)) return false;
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const r = await db.query<{ status: string }>('select status::text as status from journeys where id = $1', [journeyId]);
    return r.rows[0]?.status === 'active';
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

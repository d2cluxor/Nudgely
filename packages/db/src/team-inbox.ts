import { WORKSPACE_ROLES, assertCan, can, type WorkspaceRole } from '@nudgely/core';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';
import { queuePushForAssignment } from './push';
import { queueConversationInsight } from './conversation-insights';

/**
 * Team inbox (BUILD-PLAN B3): who owns each chat, closing chats, internal notes, saved replies,
 * who is taking chats now, round-robin auto-assignment and a target time for the first reply.
 *
 * A chat is closed while `closed_at` is later than the customer's last message: their next
 * message reopens it, and auto-assignment then gives it to its owner again if they can still
 * take chats, otherwise to the next available teammate.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export class TeamInboxError extends Error {
  constructor(
    public readonly code: 'not_found' | 'invalid' | 'taken',
    message: string,
  ) {
    super(message);
    this.name = 'TeamInboxError';
  }
}

const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const isUuid = (v: string | null | undefined): v is string => !!v && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
/** Roles that can reply in the inbox, and so can own chats. */
export const INBOX_ROLES: WorkspaceRole[] = WORKSPACE_ROLES.filter((r) => can(r, 'inbox.reply'));
export const NOTE_MAX = 2000;
export const SAVED_REPLY_MAX = 1024;

async function audit(db: Queryable, actor: Actor, action: string, contactId: string | null, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'contacts', $4, $5)`,
    [actor.workspaceId, actor.userId, action, contactId, after],
  );
}

async function contactExists(db: Queryable, contactId: string): Promise<boolean> {
  return !!(await db.query(`select 1 from contacts where id = $1 and deleted_at is null`, [contactId])).rowCount;
}

export interface InboxMember {
  userId: string;
  name: string;
  email: string;
  role: WorkspaceRole;
  available: boolean;
  openChats: number;
}

/** Teammates who can own chats, with whether they take new chats and how many open chats they own. */
export async function listInboxMembers(pool: Pool, actor: Actor): Promise<InboxMember[]> {
  assertCan(actor.role, 'timeline.read');
  return withWorkspace(pool, ctx(actor), (db) => membersIn(db));
}

async function membersIn(db: Queryable): Promise<InboxMember[]> {
  {
    const r = await db.query<{ user_id: string; name: string | null; email: string; role: WorkspaceRole; available: boolean | null; open_chats: number }>(
      `select m.user_id, u.name, u.email::text as email, m.role, a.available,
              (select count(*)::int from conversation_states s
                 where s.assigned_user_id = m.user_id
                   and (s.closed_at is null or exists (select 1 from inbound_messages i where i.contact_id = s.contact_id and i.received_at > s.closed_at))
              ) as open_chats
         from workspace_members m join users u on u.id = m.user_id
         left join inbox_agents a on a.user_id = m.user_id
        where m.status = 'active' and m.role = any($1::workspace_role[])
        order by coalesce(u.name, u.email::text)`,
      [INBOX_ROLES],
    );
    return r.rows.map((x) => ({
      userId: x.user_id,
      name: x.name?.trim() || x.email.split('@')[0]!,
      email: x.email,
      role: x.role,
      available: x.available ?? true,
      openChats: x.open_chats,
    }));
  }
}

async function canOwn(db: Queryable, userId: string): Promise<boolean> {
  const r = await db.query(`select 1 from workspace_members where user_id = $1 and status = 'active' and role = any($2::workspace_role[])`, [userId, INBOX_ROLES]);
  return !!r.rowCount;
}

/** Give a chat to a teammate (or to nobody). Anyone who can reply can assign. */
export async function assignConversation(pool: Pool, actor: Actor, contactId: string, userId: string | null): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(contactId) || (userId !== null && !isUuid(userId))) throw new TeamInboxError('not_found', 'Chat not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    if (!(await contactExists(db, contactId))) throw new TeamInboxError('not_found', 'Chat not found.');
    if (userId && !(await canOwn(db, userId))) throw new TeamInboxError('invalid', 'That person cannot reply to chats.');
    const before = await db.query<{ assigned_user_id: string | null }>(`select assigned_user_id from conversation_states where contact_id = $1`, [contactId]);
    if ((before.rows[0]?.assigned_user_id ?? null) === userId) return;
    await db.query(
      `insert into conversation_states (workspace_id, contact_id, assigned_user_id, assigned_at, assigned_by, updated_at)
       values ($1, $2, $3, case when $3::uuid is null then null else now() end, $4, now())
       on conflict (workspace_id, contact_id) do update
         set assigned_user_id = excluded.assigned_user_id, assigned_at = excluded.assigned_at, assigned_by = excluded.assigned_by, updated_at = now()`,
      [actor.workspaceId, contactId, userId, actor.userId],
    );
    await audit(db, actor, userId ? 'inbox.assigned' : 'inbox.unassigned', contactId, { assigned_user_id: userId, previous: before.rows[0]?.assigned_user_id ?? null });
    if (userId) await queuePushForAssignment(db, actor.workspaceId, contactId, userId, actor.userId);
  });
}

/** Close a chat (done for now) or reopen it. The customer's next message reopens it anyway. */
export async function setConversationClosed(pool: Pool, actor: Actor, contactId: string, closed: boolean): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(contactId)) throw new TeamInboxError('not_found', 'Chat not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    if (!(await contactExists(db, contactId))) throw new TeamInboxError('not_found', 'Chat not found.');
    await db.query(
      `insert into conversation_states (workspace_id, contact_id, closed_at, closed_by, updated_at)
       values ($1, $2, case when $3 then now() end, case when $3 then $4::uuid end, now())
       on conflict (workspace_id, contact_id) do update
         set closed_at = excluded.closed_at, closed_by = excluded.closed_by, updated_at = now()`,
      [actor.workspaceId, contactId, closed, actor.userId],
    );
    await audit(db, actor, closed ? 'inbox.closed' : 'inbox.reopened', contactId, {});
    // Conversation analytics (A2): tag the conversation that just ended.
    if (closed) await queueConversationInsight(db, actor.workspaceId, contactId, 'closed');
  });
}

/** An internal note on a chat: only the team sees it, it is never sent. */
export async function addConversationNote(pool: Pool, actor: Actor, contactId: string, body: string): Promise<{ id: string }> {
  assertCan(actor.role, 'inbox.reply');
  const text = body.replace(/\r\n/g, '\n').trim();
  if (!text) throw new TeamInboxError('invalid', 'Write the note first.');
  if (text.length > NOTE_MAX) throw new TeamInboxError('invalid', `Keep notes under ${NOTE_MAX} characters.`);
  if (!isUuid(contactId)) throw new TeamInboxError('not_found', 'Chat not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    if (!(await contactExists(db, contactId))) throw new TeamInboxError('not_found', 'Chat not found.');
    const r = await db.query<{ id: string }>(
      `insert into conversation_notes (workspace_id, contact_id, author_id, body) values ($1, $2, $3, $4) returning id`,
      [actor.workspaceId, contactId, actor.userId, text],
    );
    await audit(db, actor, 'inbox.note_added', contactId, { note_id: r.rows[0]!.id, length: text.length });
    return { id: r.rows[0]!.id };
  });
}

/** Delete a note: its author, or an owner/admin. */
export async function deleteConversationNote(pool: Pool, actor: Actor, noteId: string): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(noteId)) throw new TeamInboxError('not_found', 'Note not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const n = await db.query<{ author_id: string | null; contact_id: string }>(`select author_id, contact_id from conversation_notes where id = $1`, [noteId]);
    const note = n.rows[0];
    if (!note) throw new TeamInboxError('not_found', 'Note not found.');
    if (note.author_id !== actor.userId && !can(actor.role, 'members.manage'))
      throw new TeamInboxError('invalid', 'Only the person who wrote it, or an owner or admin, can delete a note.');
    await db.query(`delete from conversation_notes where id = $1`, [noteId]);
    await audit(db, actor, 'inbox.note_deleted', note.contact_id, { note_id: noteId });
  });
}

export interface SavedReply {
  id: string;
  shortcut: string;
  title: string;
  body: string;
  useCount: number;
}

export async function listSavedReplies(pool: Pool, actor: Actor): Promise<SavedReply[]> {
  assertCan(actor.role, 'timeline.read');
  return withWorkspace(pool, ctx(actor), async (db) =>
    (
      await db.query<{ id: string; shortcut: string; title: string; body: string; use_count: number }>(
        `select id, shortcut, title, body, use_count from saved_replies order by use_count desc, shortcut limit 200`,
      )
    ).rows.map((r) => ({ id: r.id, shortcut: r.shortcut, title: r.title, body: r.body, useCount: r.use_count })),
  );
}

/** Create or update a saved reply. `{{first_name}}` is filled in when it is used. */
export async function saveSavedReply(
  pool: Pool,
  actor: Actor,
  input: { id?: string | null; shortcut: string; title: string; body: string },
): Promise<{ id: string }> {
  assertCan(actor.role, 'inbox.reply');
  const shortcut = input.shortcut.trim().replace(/^\//, '').toLowerCase();
  const title = input.title.trim();
  const body = input.body.replace(/\r\n/g, '\n').trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,29}$/.test(shortcut))
    throw new TeamInboxError('invalid', 'Shortcut: up to 30 lowercase letters, numbers, - or _, like "price" or "cod-info".');
  if (!title || title.length > 80) throw new TeamInboxError('invalid', 'Give it a name of up to 80 characters.');
  if (!body || body.length > SAVED_REPLY_MAX) throw new TeamInboxError('invalid', `The reply must be 1 to ${SAVED_REPLY_MAX} characters.`);
  if (input.id && !isUuid(input.id)) throw new TeamInboxError('not_found', 'Saved reply not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    try {
      const r = input.id
        ? await db.query<{ id: string }>(
            `update saved_replies set shortcut = $2, title = $3, body = $4, updated_at = now() where id = $1 returning id`,
            [input.id, shortcut, title, body],
          )
        : await db.query<{ id: string }>(
            `insert into saved_replies (workspace_id, shortcut, title, body, created_by) values ($1, $2, $3, $4, $5) returning id`,
            [actor.workspaceId, shortcut, title, body, actor.userId],
          );
      if (!r.rows[0]) throw new TeamInboxError('not_found', 'Saved reply not found.');
      await audit(db, actor, input.id ? 'inbox.saved_reply_updated' : 'inbox.saved_reply_created', null, { shortcut });
      return { id: r.rows[0].id };
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new TeamInboxError('taken', `There is already a saved reply /${shortcut}.`);
      throw err;
    }
  });
}

export async function deleteSavedReply(pool: Pool, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(id)) throw new TeamInboxError('not_found', 'Saved reply not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ shortcut: string }>(`delete from saved_replies where id = $1 returning shortcut`, [id]);
    if (!r.rows[0]) throw new TeamInboxError('not_found', 'Saved reply not found.');
    await audit(db, actor, 'inbox.saved_reply_deleted', null, { shortcut: r.rows[0].shortcut });
  });
}

/** Counted when a saved reply is sent (sorts the most used first). */
export async function countSavedReplyUse(pool: Pool, actor: Actor, id: string): Promise<void> {
  if (!isUuid(id)) return;
  await withWorkspace(pool, ctx(actor), (db) => db.query(`update saved_replies set use_count = use_count + 1 where id = $1`, [id]));
}

export interface InboxSettings {
  autoAssign: boolean;
  firstReplyMinutes: number;
}

export async function getInboxSettings(pool: Pool, actor: Actor): Promise<InboxSettings> {
  assertCan(actor.role, 'timeline.read');
  return withWorkspace(pool, ctx(actor), (db) => readSettings(db));
}

async function readSettings(db: Queryable): Promise<InboxSettings> {
  const r = await db.query<{ a: boolean; m: number }>(`select inbox_auto_assign as a, inbox_first_reply_minutes as m from workspace_settings limit 1`);
  return { autoAssign: r.rows[0]?.a ?? false, firstReplyMinutes: r.rows[0]?.m ?? 15 };
}

export async function saveInboxSettings(pool: Pool, actor: Actor, s: InboxSettings): Promise<void> {
  assertCan(actor.role, 'workspace.settings.edit');
  const minutes = Math.trunc(s.firstReplyMinutes);
  if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) throw new TeamInboxError('invalid', 'Pick a target between 1 minute and 24 hours.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `insert into workspace_settings (workspace_id, inbox_auto_assign, inbox_first_reply_minutes, updated_by) values ($1, $2, $3, $4)
       on conflict (workspace_id) do update
         set inbox_auto_assign = excluded.inbox_auto_assign, inbox_first_reply_minutes = excluded.inbox_first_reply_minutes,
             updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, s.autoAssign, minutes, actor.userId],
    );
    await audit(db, actor, 'inbox.settings_changed', null, { auto_assign: s.autoAssign, first_reply_minutes: minutes });
  });
}

/** Whether I take new chats now (round-robin skips people who are away). */
export async function setInboxAvailability(pool: Pool, actor: Actor, available: boolean, userId = actor.userId): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  if (userId !== actor.userId) assertCan(actor.role, 'members.manage');
  if (!isUuid(userId)) throw new TeamInboxError('not_found', 'Teammate not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    if (!(await canOwn(db, userId))) throw new TeamInboxError('invalid', 'That person cannot reply to chats.');
    await db.query(
      `insert into inbox_agents (workspace_id, user_id, available) values ($1, $2, $3)
       on conflict (workspace_id, user_id) do update set available = excluded.available, updated_at = now()`,
      [actor.workspaceId, userId, available],
    );
  });
}

/**
 * Inside the inbound transaction: when auto-assignment is on and the chat has no owner who can
 * still take it, give it to the available teammate who got a chat longest ago.
 */
export async function autoAssignConversation(db: Queryable, workspaceId: string, contactId: string): Promise<string | null> {
  const s = await readSettings(db);
  if (!s.autoAssign) return null;
  const cur = await db.query<{ assigned_user_id: string | null }>(`select assigned_user_id from conversation_states where contact_id = $1`, [contactId]);
  const owner = cur.rows[0]?.assigned_user_id ?? null;
  if (owner) {
    const ok = await db.query(
      `select 1 from workspace_members m left join inbox_agents a on a.user_id = m.user_id
        where m.user_id = $1 and m.status = 'active' and m.role = any($2::workspace_role[]) and coalesce(a.available, true)`,
      [owner, INBOX_ROLES],
    );
    if (ok.rowCount) return owner;
  }
  const pick = await db.query<{ user_id: string }>(
    `select m.user_id from workspace_members m left join inbox_agents a on a.user_id = m.user_id
      where m.status = 'active' and m.role = any($1::workspace_role[]) and coalesce(a.available, true)
      order by a.last_assigned_at nulls first, m.created_at
      limit 1`,
    [INBOX_ROLES],
  );
  const userId = pick.rows[0]?.user_id;
  if (!userId) return null;
  await db.query(
    `insert into conversation_states (workspace_id, contact_id, assigned_user_id, assigned_at, updated_at) values ($1, $2, $3, now(), now())
     on conflict (workspace_id, contact_id) do update set assigned_user_id = excluded.assigned_user_id, assigned_at = now(), assigned_by = null, updated_at = now()`,
    [workspaceId, contactId, userId],
  );
  await db.query(
    `insert into inbox_agents (workspace_id, user_id, last_assigned_at) values ($1, $2, now())
     on conflict (workspace_id, user_id) do update set last_assigned_at = now(), updated_at = now()`,
    [workspaceId, userId],
  );
  return userId;
}

export interface TeamMemberStats {
  userId: string;
  name: string;
  available: boolean;
  openChats: number;
  replies: number;
  chatsReplied: number;
  closed: number;
  /** Median minutes from the customer's first unanswered message to this person's reply. */
  medianFirstReplyMinutes: number | null;
  /** Share of first replies within the target time, 0..1. */
  withinTarget: number | null;
}

export interface TeamInboxReport {
  days: number;
  targetMinutes: number;
  now: { waiting: number; overdue: number; unassigned: number };
  members: TeamMemberStats[];
}

/** Agent report: replies, chats, closes and first-reply times per teammate over `days`. */
export async function teamInboxReport(pool: Pool, actor: Actor, opts: { days?: number } = {}): Promise<TeamInboxReport> {
  assertCan(actor.role, 'analytics.read');
  const days = Math.min(Math.max(Math.trunc(opts.days ?? 30), 1), 365);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const members = await membersIn(db);
    const s = await readSettings(db);
    const stats = await db.query<{ user_id: string; replies: number; chats: number; median: number | null; within: number | null; closed: number }>(
      `with replies as (
         select m.id, m.contact_id, m.created_at, (m.rendered->>'by')::uuid as user_id
           from messages m
          where m.idempotency_key like 'auto:agent:%' and m.rendered->>'by' ~ '^[0-9a-f-]{36}$'
            and m.created_at > now() - make_interval(days => $1)
       ), firsts as (
         select r.user_id,
                extract(epoch from (r.created_at - (
                  select min(i.received_at) from inbound_messages i
                   where i.contact_id = r.contact_id and not (i.payload ? 'imported') and i.received_at < r.created_at
                     and i.received_at > coalesce((select max(o.created_at) from messages o
                                                    where o.contact_id = r.contact_id and o.channel = 'whatsapp' and o.created_at < r.created_at), '-infinity')
                ))) / 60.0 as minutes
           from replies r
       )
       select u.user_id,
              (select count(*)::int from replies x where x.user_id = u.user_id) as replies,
              (select count(distinct x.contact_id)::int from replies x where x.user_id = u.user_id) as chats,
              (select percentile_cont(0.5) within group (order by f.minutes) from firsts f where f.user_id = u.user_id and f.minutes is not null) as median,
              (select avg(case when f.minutes <= $2 then 1.0 else 0.0 end) from firsts f where f.user_id = u.user_id and f.minutes is not null) as within,
              (select count(*)::int from conversation_states c where c.closed_by = u.user_id and c.closed_at > now() - make_interval(days => $1)) as closed
         from unnest($3::uuid[]) as u(user_id)`,
      [days, s.firstReplyMinutes, members.map((m) => m.userId)],
    );
    const now = await db.query<{ waiting: number; overdue: number; unassigned: number }>(
      `with lo as (
         select contact_id, max(created_at) as at from messages where channel = 'whatsapp' and contact_id is not null
            and created_at > now() - interval '30 days' group by contact_id
       ), w as (
         select i.contact_id, min(i.received_at) as since
           from inbound_messages i left join lo on lo.contact_id = i.contact_id
          where i.contact_id is not null and not (i.payload ? 'imported') and i.received_at > now() - interval '24 hours'
            and i.received_at > coalesce(lo.at, '-infinity')
          group by i.contact_id
       )
       select count(*)::int as waiting,
              count(*) filter (where w.since < now() - make_interval(mins => $1))::int as overdue,
              count(*) filter (where s.assigned_user_id is null)::int as unassigned
         from w left join conversation_states s on s.contact_id = w.contact_id
        where s.closed_at is null or s.closed_at < w.since`,
      [s.firstReplyMinutes],
    );
    const by = new Map(stats.rows.map((r) => [r.user_id, r]));
    return {
      days,
      targetMinutes: s.firstReplyMinutes,
      now: now.rows[0] ?? { waiting: 0, overdue: 0, unassigned: 0 },
      members: members.map((m) => {
        const x = by.get(m.userId);
        return {
          userId: m.userId,
          name: m.name,
          available: m.available,
          openChats: m.openChats,
          replies: x?.replies ?? 0,
          chatsReplied: x?.chats ?? 0,
          closed: x?.closed ?? 0,
          medianFirstReplyMinutes: x?.median === null || x?.median === undefined ? null : Math.round(Number(x.median) * 10) / 10,
          withinTarget: x?.within === null || x?.within === undefined ? null : Number(x.within),
        };
      }),
    };
  });
}

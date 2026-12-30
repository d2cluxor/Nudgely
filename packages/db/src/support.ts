import { createHash } from 'node:crypto';
import {
  SCREENSHOT_MAX_BYTES,
  SupportError,
  addBusinessMinutes,
  cleanReply,
  cleanTicket,
  firstReplySla,
  firstReplyTargetMinutes,
  safeFilename,
  sniffMime,
  type SlaState,
  type TicketCategory,
  type TicketInput,
  type TicketStatus,
  type WorkspaceRole,
} from '@nudgely/core';
import { withUser, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * In-app support tickets (F4, migration 092). Brand members open tickets from Help and reply in
 * a thread; Postgres hides staff internal notes from them (restrictive policy). Staff (owner,
 * developer, support) work every ticket through SECURITY DEFINER functions that check the staff
 * level and write each action to the console audit log.
 *
 * The first-reply target is set when the ticket opens: 4 business hours on a paid plan, 1
 * business day on the trial (IST 10:00–19:00, Monday to Saturday, minus holidays).
 */

interface Member {
  workspaceId: string;
  userId: string;
  role?: WorkspaceRole;
}
const ctx = (m: Member) => ({ workspaceId: m.workspaceId, userId: m.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface Screenshot {
  bytes: Uint8Array;
  name?: string | null;
}

const SCREENSHOT_EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/** Checks a screenshot by its bytes (the same sniffing as inbox files): JPG, PNG or WebP, 5 MB. */
export function checkScreenshot(file: Screenshot): { mime: string; filename: string } {
  if (!file.bytes.length) throw new SupportError('invalid', 'The screenshot is empty.');
  if (file.bytes.length > SCREENSHOT_MAX_BYTES) throw new SupportError('invalid', 'Screenshots can be up to 5 MB.');
  const mime = sniffMime(file.bytes);
  const ext = mime ? SCREENSHOT_EXT[mime] : undefined;
  if (!mime || !ext) throw new SupportError('invalid', 'Attach a JPG, PNG or WebP image.');
  const base = safeFilename(file.name, `screenshot.${ext}`).slice(0, 180);
  return { mime, filename: base.toLowerCase().endsWith(`.${ext}`) ? base : `${base}.${ext}` };
}

async function saveScreenshot(db: Queryable, m: Member, ticketId: string, file: Screenshot): Promise<string> {
  const c = checkScreenshot(file);
  const r = await db.query<{ id: string }>(
    `insert into support_attachments (workspace_id, ticket_id, mime, filename, size_bytes, sha256, bytes, uploaded_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
    [m.workspaceId, ticketId, c.mime, c.filename, file.bytes.length, createHash('sha256').update(file.bytes).digest('hex'), Buffer.from(file.bytes), m.userId],
  );
  return r.rows[0]!.id;
}

export interface TicketSummary {
  id: string;
  number: number;
  subject: string;
  category: TicketCategory;
  status: TicketStatus;
  planCode: string;
  createdAt: Date;
  lastMessageAt: Date;
  lastMessageBy: 'brand' | 'staff';
  firstReplyDueAt: Date;
  firstRepliedAt: Date | null;
  sla: SlaState;
}

export interface TicketMessage {
  id: string;
  authorType: 'brand' | 'staff';
  author: string | null;
  body: string;
  createdAt: Date;
  attachment: { id: string; filename: string; mime: string; sizeBytes: number } | null;
}

export interface TicketDetail extends TicketSummary {
  createdByEmail: string | null;
  messages: TicketMessage[];
}

type TicketRow = {
  id: string; number: string; subject: string; category: TicketCategory; status: TicketStatus; plan_code: string;
  created_at: Date; last_message_at: Date; last_message_by: 'brand' | 'staff'; first_reply_due_at: Date; first_replied_at: Date | null;
};
const TICKET_COLS = `id, number::text, subject, category, status, plan_code, created_at, last_message_at, last_message_by,
                     first_reply_due_at, first_replied_at`;
const toSummary = (r: TicketRow, now: Date): TicketSummary => ({
  id: r.id, number: Number(r.number), subject: r.subject, category: r.category, status: r.status, planCode: r.plan_code,
  createdAt: r.created_at, lastMessageAt: r.last_message_at, lastMessageBy: r.last_message_by,
  firstReplyDueAt: r.first_reply_due_at, firstRepliedAt: r.first_replied_at,
  sla: firstReplySla(r.first_reply_due_at, r.first_replied_at, now),
});

/** The plan that decides the first-reply target: the live paid plan, else 'trial'. */
async function brandPlan(db: Queryable): Promise<string> {
  const r = await db.query<{ code: string; status: string }>(
    `select p.code, s.status from subscriptions s join plans p on p.id = s.plan_id
      where s.status in ('trialing', 'active', 'past_due', 'paused') order by s.created_at desc limit 1`,
  );
  const s = r.rows[0];
  return !s || s.status === 'trialing' ? 'trial' : s.code;
}

/** Opens a ticket with its first message (and an optional screenshot). Any member may. */
export async function openTicket(
  pool: Pool,
  m: Member,
  input: TicketInput,
  opts: { screenshot?: Screenshot | null; holidays?: string[]; now?: Date } = {},
): Promise<string> {
  const t = cleanTicket(input);
  if (opts.screenshot?.bytes.length) checkScreenshot(opts.screenshot);
  const now = opts.now ?? new Date();
  return withWorkspace(pool, ctx(m), async (db) => {
    const plan = await brandPlan(db);
    const due = addBusinessMinutes(now, firstReplyTargetMinutes(plan), opts.holidays ?? []);
    const r = await db.query<{ id: string }>(
      `insert into support_tickets (workspace_id, subject, category, plan_code, first_reply_due_at, created_by, created_at, last_message_at)
       values ($1, $2, $3, $4, $5, $6, $7, $7) returning id`,
      [m.workspaceId, t.subject, t.category, plan, due, m.userId, now],
    );
    const id = r.rows[0]!.id;
    const att = opts.screenshot?.bytes.length ? await saveScreenshot(db, m, id, opts.screenshot) : null;
    await db.query(
      `insert into support_ticket_messages (workspace_id, ticket_id, author_type, author_user, body, attachment_id, created_at)
       values ($1, $2, 'brand', $3, $4, $5, $6)`,
      [m.workspaceId, id, m.userId, t.description, att, now],
    );
    return id;
  });
}

/** This brand's tickets, open ones first. */
export async function listMyTickets(pool: Pool, m: Member, now = new Date()): Promise<TicketSummary[]> {
  return withWorkspace(pool, ctx(m), async (db) =>
    (await db.query<TicketRow>(`select ${TICKET_COLS} from support_tickets order by (status = 'resolved'), last_message_at desc limit 200`)).rows.map(
      (r) => toSummary(r, now),
    ),
  );
}

/** One ticket and its thread (never the staff's internal notes). */
export async function getMyTicket(pool: Pool, m: Member, id: string, now = new Date()): Promise<TicketDetail | null> {
  if (!UUID_RE.test(id)) return null;
  return withWorkspace(pool, ctx(m), async (db) => {
    const r = await db.query<TicketRow & { created_by_email: string | null }>(
      `select ${TICKET_COLS}, (select email::text from users u where u.id = created_by) as created_by_email
         from support_tickets where id = $1`,
      [id],
    );
    if (!r.rows[0]) return null;
    const msgs = await db.query<{
      id: string; author_type: 'brand' | 'staff'; author: string | null; body: string; created_at: Date;
      att_id: string | null; filename: string | null; mime: string | null; size_bytes: number | null;
    }>(
      `select m.id, m.author_type, case when m.author_type = 'brand' then (select u.email::text from users u where u.id = m.author_user)
                                         else 'Nudgely support' end as author,
              m.body, m.created_at, a.id as att_id, a.filename, a.mime, a.size_bytes
         from support_ticket_messages m left join support_attachments a on a.id = m.attachment_id
        where m.ticket_id = $1 order by m.created_at`,
      [id],
    );
    return {
      ...toSummary(r.rows[0], now),
      createdByEmail: r.rows[0].created_by_email,
      messages: msgs.rows.map((x) => ({
        id: x.id, authorType: x.author_type, author: x.author, body: x.body, createdAt: x.created_at,
        attachment: x.att_id ? { id: x.att_id, filename: x.filename!, mime: x.mime!, sizeBytes: x.size_bytes! } : null,
      })),
    };
  });
}

/** A brand reply: the ticket waits on Nudgely again (a resolved ticket reopens). */
export async function replyMyTicket(pool: Pool, m: Member, id: string, body: string, screenshot?: Screenshot | null): Promise<void> {
  const text = cleanReply(body);
  if (!UUID_RE.test(id)) throw new SupportError('not_found', 'Ticket not found.');
  if (screenshot?.bytes.length) checkScreenshot(screenshot);
  await withWorkspace(pool, ctx(m), async (db) => {
    const t = await db.query(`select 1 from support_tickets where id = $1 for update`, [id]);
    if (!t.rowCount) throw new SupportError('not_found', 'Ticket not found.');
    const att = screenshot?.bytes.length ? await saveScreenshot(db, m, id, screenshot) : null;
    await db.query(
      `insert into support_ticket_messages (workspace_id, ticket_id, author_type, author_user, body, attachment_id)
       values ($1, $2, 'brand', $3, $4, $5)`,
      [m.workspaceId, id, m.userId, text, att],
    );
    await db.query(
      `update support_tickets set status = 'waiting_on_nudgely', resolved_at = null, last_message_at = now(),
              last_message_by = 'brand', updated_at = now() where id = $1`,
      [id],
    );
  });
}

/** The brand marks its own ticket solved. */
export async function resolveMyTicket(pool: Pool, m: Member, id: string): Promise<boolean> {
  if (!UUID_RE.test(id)) return false;
  return withWorkspace(pool, ctx(m), async (db) => {
    const r = await db.query(
      `update support_tickets set status = 'resolved', resolved_at = now(), updated_at = now() where id = $1 and status <> 'resolved'`,
      [id],
    );
    return Boolean(r.rowCount);
  });
}

/** A screenshot on one of this brand's tickets. */
export async function getMyAttachment(pool: Pool, m: Member, id: string): Promise<{ bytes: Uint8Array; mime: string; filename: string } | null> {
  if (!UUID_RE.test(id)) return null;
  return withWorkspace(pool, ctx(m), async (db) => {
    const r = await db.query<{ bytes: Buffer; mime: string; filename: string }>(`select bytes, mime, filename from support_attachments where id = $1`, [id]);
    const a = r.rows[0];
    return a ? { bytes: new Uint8Array(a.bytes), mime: a.mime, filename: a.filename } : null;
  });
}

/** Tickets waiting on the brand (for the Help badge). */
export async function myTicketsWaiting(pool: Pool, m: Member): Promise<number> {
  return withWorkspace(pool, ctx(m), async (db) =>
    Number((await db.query<{ n: string }>(`select count(*)::text as n from support_tickets where status = 'waiting_on_brand'`)).rows[0]!.n),
  );
}

// ---------------------------------------------------------------------------------------------
// Console
// ---------------------------------------------------------------------------------------------

export interface ConsoleTicket {
  id: string;
  number: number;
  subject: string;
  category: TicketCategory;
  status: TicketStatus;
  planCode: string;
  firstReplyDueAt: string;
  firstRepliedAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastMessageAt: string;
  lastMessageBy: 'brand' | 'staff';
  resolvedAt: string | null;
  overdue: boolean;
  assignedTo: string | null;
  assignedEmail: string | null;
  createdByEmail: string | null;
  brand: { id: string; name: string; slug: string; status: string; plan: string } | null;
}

export interface ConsoleTicketDetail extends ConsoleTicket {
  messages: Array<{
    id: string;
    authorType: 'brand' | 'staff';
    author: string | null;
    body: string;
    internal: boolean;
    createdAt: string;
    attachment: { id: string; filename: string; mime: string; sizeBytes: number } | null;
  }>;
  otherTickets: Array<{ id: string; number: number; subject: string; status: TicketStatus; createdAt: string }>;
}

export interface TicketQueue {
  counts: { open: number; overdue: number; waitingOnUs: number; unassigned: number; mine: number };
  items: ConsoleTicket[];
}

export interface TicketFilter {
  status?: TicketStatus | 'open_any' | null;
  plan?: string | null;
  overdue?: boolean;
  mine?: boolean;
  unassigned?: boolean;
  q?: string | null;
}

async function staffCall<T>(pool: Pool, userId: string, sql: string, params: unknown[]): Promise<T> {
  try {
    return await withUser(pool, userId, async (db) => (await db.query<{ v: T }>(`select ${sql} as v`, [userId, ...params])).rows[0]!.v);
  } catch (err) {
    const { code, message } = err as { code?: string; message?: string };
    if (code === '42501' && message === 'not allowed') throw new SupportError('forbidden', 'You do not have access to that.');
    if (code === 'P0002') throw new SupportError('not_found', 'Ticket not found.');
    if (code === '22023' || code === '23514' || code === '22P02') throw new SupportError('invalid', 'Some details are missing or not valid.');
    throw err;
  }
}

export async function supportQueue(pool: Pool, userId: string, filter: TicketFilter = {}): Promise<TicketQueue> {
  return staffCall(pool, userId, 'app.sup_list($1, $2)', [JSON.stringify({ ...filter, q: filter.q?.slice(0, 100) ?? null })]);
}

export function supportTicket(pool: Pool, userId: string, id: string): Promise<ConsoleTicketDetail | null> {
  if (!UUID_RE.test(id)) return Promise.resolve(null);
  return staffCall(pool, userId, 'app.sup_get($1, $2)', [id]);
}

export interface StaffReplyResult {
  ticketId: string;
  workspaceId: string;
  number: number;
  subject: string;
  brand: { name: string; slug: string };
  notify: Array<{ userId: string; email: string }>;
}

/**
 * A staff reply (also an in-app notification to whoever opened the ticket; the caller emails
 * them) or an internal note (internal: true; returns null, the brand never sees it).
 */
export async function staffReplyTicket(pool: Pool, userId: string, id: string, body: string, internal: boolean): Promise<StaffReplyResult | null> {
  const text = cleanReply(body);
  if (!UUID_RE.test(id)) throw new SupportError('not_found', 'Ticket not found.');
  const r = await staffCall<StaffReplyResult | null>(pool, userId, 'app.sup_reply($1, $2, $3, $4)', [id, text, internal]);
  if (r && r.notify.length)
    await withWorkspace(pool, sys(r.workspaceId), (db) =>
      db.query(
        `insert into notifications (workspace_id, user_id, type, payload) select $1, u, 'support_reply', $3 from unnest($2::uuid[]) u`,
        [r.workspaceId, r.notify.map((n) => n.userId), { ticket_id: r.ticketId, number: r.number, subject: r.subject }],
      ),
    );
  return r;
}

export async function setTicketStatus(pool: Pool, userId: string, id: string, status: TicketStatus): Promise<TicketStatus> {
  if (!UUID_RE.test(id)) throw new SupportError('not_found', 'Ticket not found.');
  return staffCall(pool, userId, 'app.sup_set_status($1, $2, $3)', [id, status]);
}

export async function assignTicket(pool: Pool, userId: string, id: string, staffId: string | null): Promise<boolean> {
  if (!UUID_RE.test(id) || (staffId !== null && !UUID_RE.test(staffId))) throw new SupportError('not_found', 'Not found.');
  return staffCall(pool, userId, 'app.sup_assign($1, $2, $3)', [id, staffId]);
}

export function supportStaffOptions(pool: Pool, userId: string): Promise<{ me: string; staff: Array<{ id: string; email: string; level: string }> }> {
  return staffCall(pool, userId, 'app.sup_staff_options($1)', []);
}

export async function staffTicketAttachment(pool: Pool, userId: string, id: string): Promise<{ bytes: Uint8Array; mime: string; filename: string } | null> {
  if (!UUID_RE.test(id)) return null;
  const r = await staffCall<{ mime: string; filename: string; data: string } | null>(pool, userId, 'app.sup_attachment($1, $2)', [id]);
  return r ? { bytes: new Uint8Array(Buffer.from(r.data, 'base64')), mime: r.mime, filename: r.filename } : null;
}

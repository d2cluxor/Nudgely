import { randomUUID } from 'node:crypto';
import { assertCan, can, instagramReplyWindow, maskPhone, mediaLabel, type InboundIntent, type WorkspaceRole } from '@nudgely/core';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * The shared inbox (doc 09 §5.6): one row per customer with WhatsApp activity, newest first, and
 * free-form replies from a team member inside the 24-hour customer-service window.
 *
 * A reply is queued like the keyword confirmations (idempotency key 'auto:agent:…'), so the
 * worker's journeys sweep sends it as a session message within about a minute and records
 * delivery and read like any other message.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });

export const CONVERSATION_FILTERS = ['all', 'mine', 'unassigned', 'waiting', 'overdue', 'needs_human', 'unread', 'closed', 'stop', 'buttons', 'free_text', 'instagram'] as const;
export type ConversationFilter = (typeof CONVERSATION_FILTERS)[number];

/** WhatsApp's customer-service window. */
export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const AGENT_REPLY_MAX = 4096;

export interface ConversationRow {
  contactId: string;
  name: string | null;
  /** Where they last wrote to us. */
  channel: 'whatsapp' | 'instagram';
  phone: string | null;
  lastAt: Date;
  /** Last message in the chat, as shown in the list ("You: …" when ours). */
  lastText: string | null;
  lastFromUs: boolean;
  lastStatus: string | null;
  lastIntent: InboundIntent | null;
  /** Customer messages since our last message. */
  unread: number;
  /** When the 24-hour window closes, or null if it is closed. */
  windowEndsAt: Date | null;
  /** The AI assistant handed this chat over and nobody on the team has replied since. */
  needsHuman: boolean;
  /** Team inbox: who owns the chat. */
  assignee: { userId: string; name: string } | null;
  /** Closed until the customer writes again. */
  closed: boolean;
  /** The customer's first message we have not answered yet (open chats inside the 24-hour window). */
  waitingSince: Date | null;
  /** Waiting longer than the first-reply target. */
  overdue: boolean;
}

export class InboxError extends Error {
  constructor(
    public readonly code: 'window_closed' | 'opted_out' | 'invalid' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'InboxError';
  }
}

export async function listConversations(
  pool: Pool,
  actor: Actor,
  opts: { filter?: ConversationFilter; search?: string; limit?: number } = {},
): Promise<ConversationRow[]> {
  assertCan(actor.role, 'timeline.read');
  const pii = can(actor.role, 'contacts.read_pii');
  const filter = opts.filter ?? 'all';
  const search = (opts.search ?? '').trim().toLowerCase().slice(0, 60);
  const limit = Math.min(Math.max(opts.limit ?? 60, 1), 200);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      contact_id: string; first_name: string | null; last_name: string | null; phone_e164: string | null;
      instagram_username: string | null; channel: string | null;
      in_at: Date | null; in_body: string | null; in_intent: InboundIntent | null; in_payload: Record<string, unknown> | null;
      out_at: Date | null; out_text: string | null; out_status: string | null; unread: number; needs_human: boolean;
      in_media_kind: string | null; in_media_voice: boolean | null; in_media_filename: string | null;
      assignee_id: string | null; assignee_name: string | null; closed: boolean; waiting_since: Date | null; overdue: boolean;
    }>(
      `with li as (
         select distinct on (i.contact_id) i.contact_id, i.received_at, i.body, i.intent, i.payload, i.media_file_id, ca.channel::text as channel
           from inbound_messages i join channel_accounts ca on ca.id = i.channel_account_id
          where i.contact_id is not null
          order by i.contact_id, i.received_at desc),
       lo as (
         select distinct on (m.contact_id) m.contact_id, coalesce(m.sent_at, m.created_at) as at, m.status::text as status,
                coalesce(m.rendered->>'text', t.name) as text
           from messages m left join templates t on t.id = m.template_id
          where m.contact_id is not null and m.channel in ('whatsapp', 'instagram') and m.created_at > now() - interval '180 days'
          order by m.contact_id, m.created_at desc),
       ids as (select contact_id from li union select contact_id from lo),
       hh as (
         select s.contact_id from ai_chat_state s
          where s.handoff_at is not null and s.paused_until > now()
            and not exists (select 1 from messages m where m.contact_id = s.contact_id
                              and m.idempotency_key like 'auto:agent:%' and m.created_at > s.handoff_at)),
       target as (select coalesce((select inbox_first_reply_minutes from workspace_settings limit 1), 15) as minutes),
       base as (
       select c.id as contact_id, c.first_name, c.last_name, c.phone_e164, c.instagram_username, li.channel,
              li.received_at as in_at, li.body as in_body, li.intent as in_intent, li.payload as in_payload,
              lo.at as out_at, lo.text as out_text, lo.status as out_status,
              lf.kind as in_media_kind, lf.voice as in_media_voice, lf.filename as in_media_filename,
              (select count(*) from inbound_messages i where i.contact_id = c.id and not (i.payload ? 'imported')
                 and i.received_at > coalesce(lo.at, '-infinity'))::int as unread,
              (hh.contact_id is not null) as needs_human,
              cs.assigned_user_id as assignee_id, coalesce(nullif(trim(au.name), ''), split_part(au.email::text, '@', 1)) as assignee_name,
              (cs.closed_at is not null and cs.closed_at >= coalesce(li.received_at, '-infinity')) as closed,
              (select min(i.received_at) from inbound_messages i where i.contact_id = c.id and not (i.payload ? 'imported')
                 and i.received_at > coalesce(lo.at, '-infinity') and i.received_at > now() - interval '24 hours') as waiting_since,
              li.received_at as li_at, lo.at as lo_at
         from ids join contacts c on c.id = ids.contact_id and c.deleted_at is null
         left join li on li.contact_id = c.id
         left join media_files lf on lf.id = li.media_file_id
         left join lo on lo.contact_id = c.id
         left join hh on hh.contact_id = c.id
         left join conversation_states cs on cs.contact_id = c.id
         left join users au on au.id = cs.assigned_user_id
       )
       select b.*, (b.waiting_since is not null and not b.closed
                    and b.waiting_since < now() - make_interval(mins => (select minutes from target))) as overdue
         from base b
        where ($1 = 'all'
               or ($1 = 'mine' and b.assignee_id = $5 and not b.closed)
               or ($1 = 'unassigned' and b.assignee_id is null and not b.closed)
               or ($1 = 'waiting' and b.waiting_since is not null and not b.closed)
               or ($1 = 'overdue' and b.waiting_since is not null and not b.closed
                   and b.waiting_since < now() - make_interval(mins => (select minutes from target)))
               or ($1 = 'closed' and b.closed)
               or ($1 = 'needs_human' and b.needs_human)
               or ($1 = 'unread' and b.li_at > coalesce(b.lo_at, '-infinity'))
               or ($1 = 'stop' and b.in_intent = 'stop')
               or ($1 = 'buttons' and b.in_intent in ('button_reply', 'quick_reply'))
               or ($1 = 'free_text' and b.in_intent in ('free_text', 'other'))
               or ($1 = 'instagram' and b.channel = 'instagram'))
          and ($2 = '' or lower(coalesce(b.first_name, '') || ' ' || coalesce(b.last_name, '') || ' ' || coalesce(b.instagram_username, '')) like '%' || $2 || '%'
               or ($4 and coalesce(b.phone_e164, '') like '%' || $2 || '%'))
        order by case when $1 in ('waiting', 'overdue') then b.waiting_since end asc nulls last,
                 greatest(coalesce(b.li_at, '-infinity'), coalesce(b.lo_at, '-infinity')) desc
        limit $3`,
      [filter, search, limit, pii, actor.userId],
    );
    return r.rows.map((x) => {
      const inAt = x.in_at?.getTime() ?? -Infinity;
      const outAt = x.out_at?.getTime() ?? -Infinity;
      const fromUs = outAt >= inAt;
      const typed = x.in_intent === 'free_text' || x.in_intent === 'other';
      const media = x.in_media_kind
        ? mediaLabel(x.in_media_kind, { voice: x.in_media_voice ?? false, filename: pii ? x.in_media_filename : null })
        : null;
      const inText = media
        ? pii && x.in_body
          ? `${media.split(' ')[0]} ${x.in_body}`
          : media
        : typed && !pii
          ? 'Message'
          : (x.in_body ?? (x.in_payload?.button_payload as string | undefined) ?? null);
      const ig = x.channel === 'instagram';
      const windowEnd = x.in_at ? x.in_at.getTime() + (ig ? 7 * SERVICE_WINDOW_MS : SERVICE_WINDOW_MS) : 0;
      return {
        contactId: x.contact_id,
        name: [x.first_name, x.last_name].filter(Boolean).join(' ') || (x.instagram_username ? `@${x.instagram_username}` : null),
        channel: ig ? ('instagram' as const) : ('whatsapp' as const),
        phone: x.phone_e164 ? (pii ? x.phone_e164 : maskPhone(x.phone_e164)) : null,
        lastAt: new Date(Math.max(inAt, outAt)),
        lastText: fromUs ? x.out_text : inText,
        lastFromUs: fromUs,
        lastStatus: fromUs ? x.out_status : null,
        lastIntent: x.in_intent,
        unread: x.unread,
        windowEndsAt: windowEnd > Date.now() ? new Date(windowEnd) : null,
        needsHuman: x.needs_human,
        assignee: x.assignee_id ? { userId: x.assignee_id, name: x.assignee_name ?? 'Teammate' } : null,
        closed: x.closed,
        waitingSince: x.closed ? null : x.waiting_since,
        overdue: x.overdue,
      };
    });
  });
}

/** Whether a team member can type a reply to this contact now, and why not. */
export interface ReplyWindow {
  open: boolean;
  endsAt: Date | null;
  reason: 'open' | 'window_closed' | 'opted_out' | 'no_number';
  /** The channel the reply goes out on: where they last wrote to us. */
  channel: 'whatsapp' | 'instagram';
  /** Instagram, past 24 hours: only a person may answer (sent with the human-agent tag). */
  humanAgent: boolean;
}

export async function replyWindow(pool: Pool, actor: Actor, contactId: string): Promise<ReplyWindow> {
  assertCan(actor.role, 'timeline.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const { channelAccountId: _a, to: _t, ...w } = await windowFor(db, contactId, { anyChannel: true });
    return w;
  });
}

/**
 * The reply window for a contact. By default WhatsApp only (templates, forms, payments and the AI
 * assistant are WhatsApp features); `anyChannel` answers on the channel they last used.
 */
export async function windowFor(
  db: Queryable,
  contactId: string,
  opts: { anyChannel?: boolean } = {},
): Promise<ReplyWindow & { channelAccountId: string | null; to: string | null }> {
  const r = await db.query<{ received_at: Date; channel_account_id: string; channel: 'whatsapp' | 'instagram'; account_ok: boolean; phone: string | null; igsid: string | null; opted_out: boolean }>(
    `select i.received_at, i.channel_account_id, a.channel::text as channel, a.status = 'active' as account_ok, c.phone_e164 as phone, c.instagram_id as igsid,
            coalesce((select k.status = 'withdrawn' from consents k where k.contact_id = c.id and k.channel = 'whatsapp' and k.purpose = 'transactional'), false) as opted_out
       from contacts c
       join inbound_messages i on i.contact_id = c.id
       join channel_accounts a on a.id = i.channel_account_id
      where c.id = $1 and a.channel = any($2::channel_type[]) order by i.received_at desc limit 1`,
    [contactId, opts.anyChannel ? ['whatsapp', 'instagram'] : ['whatsapp']],
  );
  const row = r.rows[0];
  if (!row) return { open: false, endsAt: null, reason: 'window_closed', channel: 'whatsapp', humanAgent: false, channelAccountId: null, to: null };
  if (row.channel === 'instagram') {
    const ig = instagramReplyWindow(row.received_at);
    const base = { endsAt: ig.endsAt, channelAccountId: row.channel_account_id, to: row.igsid, channel: 'instagram' as const, humanAgent: ig.humanAgent };
    if (!row.igsid || !row.account_ok) return { ...base, open: false, reason: 'no_number' };
    if (!ig.open) return { ...base, open: false, reason: 'window_closed' };
    return { ...base, open: true, reason: 'open' };
  }
  const endsAt = new Date(row.received_at.getTime() + SERVICE_WINDOW_MS);
  const base = { endsAt: endsAt.getTime() > Date.now() ? endsAt : null, channelAccountId: row.channel_account_id, to: row.phone, channel: 'whatsapp' as const, humanAgent: false };
  if (row.opted_out) return { ...base, open: false, reason: 'opted_out' };
  if (!row.phone || !row.account_ok) return { ...base, open: false, reason: 'no_number' };
  if (!base.endsAt) return { ...base, open: false, reason: 'window_closed' };
  return { ...base, open: true, reason: 'open' };
}

/** Queue a free-form reply. Fails outside the 24-hour window or after an opt-out from all WhatsApp. */
export async function sendAgentReply(pool: Pool, actor: Actor, contactId: string, text: string): Promise<{ messageId: string }> {
  assertCan(actor.role, 'inbox.reply');
  const body = text.replace(/\r\n/g, '\n').trim();
  if (!body) throw new InboxError('invalid', 'Type a message first.');
  if (body.length > AGENT_REPLY_MAX) throw new InboxError('invalid', `Keep it under ${AGENT_REPLY_MAX} characters.`);
  if (!/^[0-9a-f-]{36}$/i.test(contactId)) throw new InboxError('not_found', 'Conversation not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const w = await windowFor(db, contactId, { anyChannel: true });
    const ig = w.channel === 'instagram';
    if (w.reason === 'opted_out') throw new InboxError('opted_out', 'They opted out of all WhatsApp messages, so you cannot reply.');
    if (w.reason === 'no_number')
      throw new InboxError('not_found', ig ? 'This chat has no connected Instagram account to reply from.' : 'This chat has no working WhatsApp number to reply from.');
    if (!w.open)
      throw new InboxError(
        'window_closed',
        ig
          ? 'More than 7 days since their last message. Instagram does not allow a reply now; wait for them to write again.'
          : 'More than 24 hours since their last message. WhatsApp only allows an approved template now.',
      );
    if (ig && body.length > 1000) throw new InboxError('invalid', 'Instagram messages can be up to 1000 characters.');
    const r = await db.query<{ id: string }>(
      `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, pricing_category, rendered)
       values ($1, $7::channel_type, $2, $3, $4, 'service', $5, 'queued', 'service', $6) returning id`,
      [actor.workspaceId, w.channelAccountId, contactId, w.to, `auto:agent:${randomUUID()}`,
       { kind: 'agent_reply', text: body, by: actor.userId, ...(w.humanAgent ? { human_agent: true } : {}) }, w.channel],
    );
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'inbox.reply_sent', 'contacts', $3, $4)`,
      [actor.workspaceId, actor.userId, contactId, { message_id: r.rows[0]!.id, length: body.length }],
    );
    return { messageId: r.rows[0]!.id };
  });
}

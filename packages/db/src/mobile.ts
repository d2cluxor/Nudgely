import { createHmac, randomBytes } from 'node:crypto';
import {
  MOBILE_MAX_DAYS,
  MOBILE_PLATFORMS,
  MOBILE_TOKEN_PREFIX,
  PAIR_CODE_TTL_SECONDS,
  assertCan,
  can,
  isExpoPushToken,
  normalizePairCode,
  pairCodeFromBytes,
  parseMobileToken,
  type MobileChat,
  type MobileConversation,
  type MobileFilter,
  type MobileHome,
  type MobileMessage,
  type MobilePlatform,
  type WorkspaceRole,
} from '@nudgely/core';
import { listConversations, replyWindow, type ConversationRow } from './conversations';
import { getContact } from './contacts';
import { contactTimeline, type TimelineItem } from './timeline';
import { listMyWorkspaces } from './workspaces';
import { withRole, withUser, withWorkspace, type Pool } from './with-workspace';

/**
 * Phone app (BUILD-PLAN C10, migration 077). Pairing codes and device tokens are stored as
 * HMAC-SHA256 hashes with the same pepper as API keys. A phone session belongs to a user; every
 * brand call goes through the user's membership, so roles and row-level rules apply as on the web.
 */
export class MobileError extends Error {
  constructor(
    public code: 'unauthorized' | 'invalid' | 'not_found' | 'forbidden' | 'rate_limited',
    message: string,
  ) {
    super(message);
    this.name = 'MobileError';
  }
}

export interface MobileActor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export interface MobilePrincipal {
  sessionId: string;
  userId: string;
  device: string;
  expiresAt: Date;
}

export interface MobileSessionRow {
  id: string;
  device: string;
  platform: MobilePlatform;
  appVersion: string | null;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
}

const hash = (pepper: Buffer, kind: 'pair' | 'token', value: string) => {
  if (pepper.length < 32) throw new Error('mobile pepper must be at least 32 bytes');
  return createHmac('sha256', pepper).update(`${kind}:${value}`, 'utf8').digest();
};

const cleanDevice = (d: unknown) =>
  String(d ?? '')
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60) || 'Phone';

// ---------------------------------------------------------------------------
// Pairing and sessions
// ---------------------------------------------------------------------------

/** A one-time code for Settings → Phone app (valid 5 minutes). Older unused codes stop working. */
export async function createMobilePairing(pool: Pool, pepper: Buffer, userId: string): Promise<{ code: string; expiresAt: Date }> {
  const code = pairCodeFromBytes(randomBytes(8));
  const expiresAt = new Date(Date.now() + PAIR_CODE_TTL_SECONDS * 1000);
  await withUser(pool, userId, async (db) => {
    const recent = await db.query<{ n: number }>(
      `select count(*)::int as n from mobile_pairings where user_id = $1 and created_at > now() - interval '1 hour'`,
      [userId],
    );
    if ((recent.rows[0]?.n ?? 0) >= 20) throw new MobileError('invalid', 'Too many codes in the last hour. Try again later.');
    await db.query(`insert into mobile_pairings (user_id, code_hash, expires_at) values ($1, $2, $3)`, [userId, hash(pepper, 'pair', code), expiresAt]);
  });
  return { code, expiresAt };
}

/** The phone trades a code for a token (shown once). */
export async function redeemMobilePairing(
  pool: Pool,
  pepper: Buffer,
  input: { code?: unknown; device?: unknown; platform?: unknown; appVersion?: unknown },
  clientIp = 'unknown',
): Promise<{ token: string; principal: MobilePrincipal }> {
  const code = normalizePairCode(String(input.code ?? ''));
  if (!code) throw new MobileError('invalid', 'Type the 8-character code shown on Settings → Phone app.');
  const platform = (MOBILE_PLATFORMS as readonly string[]).includes(String(input.platform)) ? (String(input.platform) as MobilePlatform) : 'android';
  const appVersion = input.appVersion ? String(input.appVersion).slice(0, 20) : null;
  const device = cleanDevice(input.device);
  const token = MOBILE_TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const r = await withRole(pool, 'app_user', (db) =>
    db.query<{ session_id: string | null; user_id: string; expires_at: Date; limited: boolean }>(
      `select session_id, user_id, expires_at, limited from app.redeem_mobile_pairing($1, $2, $3, $4, $5, $6)`,
      [hash(pepper, 'pair', code), hash(pepper, 'token', token), device, platform, appVersion, hash(pepper, 'pair', `ip:${clientIp}`)],
    ),
  );
  const row = r.rows[0];
  if (row?.limited) throw new MobileError('rate_limited', 'Too many wrong codes. Wait 10 minutes and try again.');
  if (!row || !row.session_id) throw new MobileError('invalid', 'This code is wrong, used or expired. Show a new code on Settings → Phone app.');
  return { token, principal: { sessionId: row.session_id, userId: row.user_id, device, expiresAt: row.expires_at } };
}

/** "Bearer nmt_…" → the phone's session, or MobileError('unauthorized'). Disabled users are refused. */
export async function authenticateMobile(pool: Pool, pepper: Buffer, authorization: string | null): Promise<MobilePrincipal> {
  const token = parseMobileToken(authorization);
  if (!token) throw new MobileError('unauthorized', 'Link this phone again from Settings → Phone app.');
  const r = await withRole(pool, 'app_user', (db) =>
    db.query<{ session_id: string; user_id: string; device: string; expires_at: Date }>(
      `select session_id, user_id, device, expires_at from app.authenticate_mobile($1)`,
      [hash(pepper, 'token', token)],
    ),
  );
  const row = r.rows[0];
  if (!row) throw new MobileError('unauthorized', 'This phone was signed out. Link it again from Settings → Phone app.');
  const ok = await withUser(pool, row.user_id, (db) => db.query(`select 1 from users where id = $1 and disabled_at is null`, [row.user_id]));
  if (!ok.rowCount) throw new MobileError('unauthorized', 'This account is switched off.');
  return { sessionId: row.session_id, userId: row.user_id, device: row.device, expiresAt: row.expires_at };
}

export async function listMobileSessions(pool: Pool, userId: string): Promise<MobileSessionRow[]> {
  return withUser(pool, userId, async (db) => {
    const r = await db.query<{ id: string; device: string; platform: MobilePlatform; app_version: string | null; created_at: Date; last_seen_at: Date; expires_at: Date }>(
      `select id, device, platform, app_version, created_at, last_seen_at, expires_at from mobile_sessions
        where user_id = $1 and expires_at > now() order by last_seen_at desc`,
      [userId],
    );
    return r.rows.map((x) => ({ id: x.id, device: x.device, platform: x.platform, appVersion: x.app_version, createdAt: x.created_at, lastSeenAt: x.last_seen_at, expiresAt: x.expires_at }));
  });
}

/** Signs a phone out (its push registrations go with it). */
export async function revokeMobileSession(pool: Pool, userId: string, id: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
  const r = await withUser(pool, userId, (db) => db.query(`delete from mobile_sessions where id = $1 and user_id = $2`, [id, userId]));
  return Boolean(r.rowCount);
}

/** The user's profile, with whether their email is verified (needed before replying). */
export async function mobileUser(pool: Pool, userId: string): Promise<{ id: string; name: string | null; email: string; emailVerified: boolean }> {
  const r = await withUser(pool, userId, (db) =>
    db.query<{ id: string; name: string | null; email: string; email_verified: boolean }>(`select id, name, email::text as email, email_verified from users where id = $1`, [userId]),
  );
  const u = r.rows[0];
  if (!u) throw new MobileError('unauthorized', 'Account not found.');
  return { id: u.id, name: u.name, email: u.email, emailVerified: u.email_verified };
}

/** The user's brands where they are an active member. */
export async function mobileBrands(pool: Pool, userId: string) {
  const ms = await listMyWorkspaces(pool, userId);
  return ms.filter((m) => m.status !== 'suspended' && m.status !== 'deleted');
}

// ---------------------------------------------------------------------------
// Brand screens
// ---------------------------------------------------------------------------

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

function conversationView(c: ConversationRow): MobileConversation {
  return {
    contactId: c.contactId,
    name: c.name,
    phone: c.phone,
    channel: c.channel,
    lastAt: c.lastAt.toISOString(),
    lastText: c.lastText,
    lastFromUs: c.lastFromUs,
    unread: c.unread,
    windowEndsAt: iso(c.windowEndsAt),
    needsHuman: c.needsHuman,
    assignee: c.assignee,
    closed: c.closed,
    overdue: c.overdue,
  };
}

export async function mobileConversations(pool: Pool, actor: MobileActor, filter: MobileFilter, search?: string): Promise<MobileConversation[]> {
  const rows = await listConversations(pool, actor, { filter, search, limit: 100 });
  return rows.map(conversationView);
}

export async function mobileHome(pool: Pool, actor: MobileActor): Promise<MobileHome> {
  const rows = await listConversations(pool, actor, { filter: 'all', limit: 200 });
  const counts = { mine: 0, unassigned: 0, waiting: 0, overdue: 0, needsHuman: 0 };
  for (const c of rows) {
    if (c.closed) continue;
    if (c.assignee?.userId === actor.userId) counts.mine++;
    if (!c.assignee) counts.unassigned++;
    if (c.waitingSince) counts.waiting++;
    if (c.overdue) counts.overdue++;
    if (c.needsHuman) counts.needsHuman++;
  }
  const orders = can(actor.role, 'stores.read');
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const r = await db.query<{ name: string; slug: string; available: boolean | null; received: number; replied: number; orders: number; revenue: string }>(
      `with z as (select coalesce(nullif(timezone, ''), 'Asia/Kolkata') as tz, name, slug from workspaces where id = app.current_workspace_id()),
            d as (select (date_trunc('day', now() at time zone z.tz) at time zone z.tz) as start from z)
       select z.name, z.slug,
              (select available from inbox_agents where user_id = $1) as available,
              (select count(*)::int from inbound_messages i, d where i.received_at >= d.start and not (i.payload ? 'imported')) as received,
              (select count(*)::int from messages m, d where m.created_at >= d.start and m.rendered->>'kind' = 'agent_reply') as replied,
              case when $2 then (select count(*)::int from orders o, d where o.placed_at >= d.start and not o.is_test and o.cancelled_at is null) else 0 end as orders,
              case when $2 then (select coalesce(sum(o.total), 0)::text from orders o, d where o.placed_at >= d.start and not o.is_test and o.cancelled_at is null and o.currency = 'INR') else '0' end as revenue
         from z`,
      [actor.userId, orders],
    );
    const x = r.rows[0]!;
    return {
      brand: { slug: x.slug, name: x.name },
      available: x.available ?? true,
      counts,
      today: { received: x.received, replied: x.replied, orders: x.orders, revenueInr: Math.round(Number(x.revenue)) },
    };
  });
}

function sourceLabel(s: Extract<TimelineItem, { kind: 'sent' }>['source']): string {
  switch (s.type) {
    case 'agent':
      return s.name ? `Sent by ${s.name}` : 'Sent by your team';
    case 'ai':
      return s.name ? `${s.name} (AI)` : 'AI assistant';
    case 'campaign':
      return s.name ? `Campaign: ${s.name}` : 'Campaign';
    case 'journey':
      return s.name ? `Journey: ${s.name}` : 'Journey';
    case 'auto_reply':
      return 'Auto-reply';
    default:
      return s.name ?? 'Nudgely';
  }
}

function messageView(t: TimelineItem): MobileMessage | null {
  const at = t.at.toISOString();
  switch (t.kind) {
    case 'sent':
      return { kind: 'out', id: t.id, at, text: t.text, template: t.template, status: t.status, source: sourceLabel(t.source), problem: t.problem };
    case 'received':
      return { kind: 'in', id: t.id, at, text: t.text, hidden: t.hidden, button: t.button, media: t.media ? (t.media.filename ?? t.media.kind) : null };
    case 'note':
      return { kind: 'note', id: t.id, at, text: t.body, author: t.author };
    case 'order':
      return { kind: 'event', id: t.id, at, text: `Order ${t.number ?? ''} · ₹${t.total}${t.cancelled ? ' · cancelled' : ''}`.replace('  ', ' ') };
    case 'journey_started':
      return { kind: 'event', id: `${t.id}:s`, at, text: `Started journey “${t.journey}”` };
    case 'journey_ended':
      return { kind: 'event', id: `${t.id}:e`, at, text: `Left journey “${t.journey}”` };
    case 'cod_decision':
      return { kind: 'event', id: t.id, at, text: `COD order ${t.number ?? ''} ${t.decision} by the team`.replace('  ', ' ') };
    case 'voice_call':
      return { kind: 'event', id: t.id, at, text: t.summary };
    default:
      return null;
  }
}

export async function mobileChat(pool: Pool, actor: MobileActor, contactId: string, before?: string | null): Promise<MobileChat> {
  assertCan(actor.role, 'timeline.read');
  const contact = await getContact(pool, actor, contactId);
  if (!contact) throw new MobileError('not_found', 'Chat not found.');
  const [timeline, window, state] = await Promise.all([
    contactTimeline(pool, actor, contactId, { before, limit: 50 }),
    replyWindow(pool, actor, contactId),
    withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, (db) =>
      db.query<{ assigned_user_id: string | null; name: string | null; closed: boolean }>(
        `select s.assigned_user_id, coalesce(nullif(trim(u.name), ''), split_part(u.email::text, '@', 1)) as name, s.closed_at is not null as closed
           from conversation_states s left join users u on u.id = s.assigned_user_id where s.contact_id = $1`,
        [contactId],
      ),
    ),
  ]);
  const st = state.rows[0];
  const name = [contact.firstName, contact.lastName].filter(Boolean).join(' ') || null;
  const messages = timeline.items
    .map(messageView)
    .filter((m): m is MobileMessage => m !== null)
    .sort((a, b) => a.at.localeCompare(b.at));
  return {
    contact: { id: contact.id, name, phone: contact.phone, optedOut: window.reason === 'opted_out' },
    window: { open: window.open, endsAt: iso(window.endsAt) },
    assignee: st?.assigned_user_id ? { userId: st.assigned_user_id, name: st.name ?? 'Teammate' } : null,
    closed: st?.closed ?? false,
    messages,
    olderCursor: timeline.nextBefore,
    canReply: can(actor.role, 'inbox.reply'),
  };
}

// ---------------------------------------------------------------------------
// Native push registration (one row per phone and brand)
// ---------------------------------------------------------------------------

export async function setMobilePush(pool: Pool, actor: MobileActor, sessionId: string, token: string | null): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  if (token !== null && !isExpoPushToken(token)) throw new MobileError('invalid', 'The phone sent a notification token we could not read.');
  await withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    await db.query(`delete from push_subscriptions where mobile_session_id = $1 and user_id = $2`, [sessionId, actor.userId]);
    if (token === null) return;
    // The token now belongs to this phone session only (someone else may have used the phone before).
    await db.query(`select app.release_expo_token($1, $2)`, [token, sessionId]);
    const dev = await withUser(pool, actor.userId, (u) => u.query<{ device: string }>(`select device from mobile_sessions where id = $1`, [sessionId]));
    await db.query(
      `insert into push_subscriptions (workspace_id, user_id, endpoint, p256dh, auth, device, kind, mobile_session_id)
       values ($1, $2, $3, '', '', $4, 'expo', $5)
       on conflict (workspace_id, user_id, endpoint) do update
         set device = excluded.device, mobile_session_id = excluded.mobile_session_id, kind = 'expo', failures = 0, last_error = null`,
      [actor.workspaceId, actor.userId, token, `${dev.rows[0]?.device ?? 'Phone'} (app)`.slice(0, 60), sessionId],
    );
  });
}

export async function mobilePushOn(pool: Pool, actor: MobileActor, sessionId: string): Promise<boolean> {
  const r = await withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, (db) =>
    db.query(`select 1 from push_subscriptions where mobile_session_id = $1 and user_id = $2`, [sessionId, actor.userId]),
  );
  return Boolean(r.rowCount);
}

/** Absolute limit, for the app's "linked until" line. */
export const MOBILE_SESSION_MAX_DAYS = MOBILE_MAX_DAYS;

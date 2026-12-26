import { randomInt, randomUUID } from 'node:crypto';
import {
  COMMENT_RULE_LIMITS,
  INSTAGRAM_ID,
  assertCan,
  can,
  canPrivateReply,
  cleanCommentRule,
  fillCommentReply,
  instagramAttachmentLabel,
  matchCommentRule,
  parseInstagramSlice,
  type CommentRule,
  type CommentRuleInput,
  type InstagramEvent,
  type WorkspaceRole,
} from '@nudgely/core';
import type { CredentialVault } from './credentials';
import { ChannelError } from './channels';
import { queuePushForInbound } from './push';
import { MAX_INBOUND_ATTEMPTS } from './shopify-sync';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Instagram Direct and comment-to-DM (BUILD-PLAN C1).
 *
 * - An Instagram professional account is a channel account (channel 'instagram'); its token is
 *   in the credential vault. A test account (provider 'instagram_sandbox') sends nothing.
 * - Ingress stores each webhook slice as an inbound event (provider meta_instagram);
 *   `processInstagramEvents` applies them: DMs become inbound messages on a contact found by
 *   their Instagram-scoped id, so they show in the shared inbox; our own replies typed in the
 *   Instagram app (echoes) are recorded as sent; comments are matched against the rules.
 * - A matching comment queues ONE private reply (a DM to the comment, 'auto:igc:<comment>') that
 *   the journeys sweep sends with the other queued replies, and optionally a public reply that
 *   the Instagram task posts.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export class InstagramError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'exists' | 'limit',
    message: string,
  ) {
    super(message);
    this.name = 'InstagramError';
  }
}

export interface InstagramAccount {
  id: string;
  provider: 'meta_instagram' | 'instagram_sandbox';
  username: string | null;
  displayName: string;
  igUserId: string;
  status: string;
  connectedAt: Date | null;
  stats: { chats7d: number; comments7d: number; dms7d: number };
}

async function audit(db: Queryable, actor: Actor, action: string, targetType: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, $4, $5, $6)`,
    [actor.workspaceId, actor.userId, action, targetType, id, after],
  );
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------
export async function listInstagramAccounts(pool: Pool, actor: Actor): Promise<InstagramAccount[]> {
  assertCan(actor.role, 'channels.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string; provider: InstagramAccount['provider']; instagram_username: string | null; display_name: string; instagram_user_id: string;
      status: string; connected_at: Date | null; chats: number; comments: number; dms: number;
    }>(
      `select a.id, a.provider, a.instagram_username, a.display_name, a.instagram_user_id, a.status, a.connected_at,
              (select count(distinct i.contact_id) from inbound_messages i where i.channel_account_id = a.id and i.received_at > now() - interval '7 days')::int as chats,
              (select count(*) from instagram_comments c where c.channel_account_id = a.id and c.commented_at > now() - interval '7 days')::int as comments,
              (select count(*) from instagram_comments c where c.channel_account_id = a.id and c.dm_message_id is not null and c.commented_at > now() - interval '7 days')::int as dms
         from channel_accounts a
        where a.channel = 'instagram' and a.status <> 'disconnected'
        order by a.created_at`,
    );
    return r.rows.map((x) => ({
      id: x.id, provider: x.provider, username: x.instagram_username, displayName: x.display_name, igUserId: x.instagram_user_id,
      status: x.status, connectedAt: x.connected_at, stats: { chats7d: x.chats, comments7d: x.comments, dms7d: x.dms },
    }));
  });
}

export interface ConnectInstagramInput {
  /** From MetaInstagramProvider.describeAccount, checked before saving. */
  igUserId: string;
  username: string;
  name: string | null;
  token: string;
}

export async function connectInstagram(pool: Pool, vault: CredentialVault, actor: Actor, input: ConnectInstagramInput): Promise<string> {
  assertCan(actor.role, 'channels.manage');
  if (!INSTAGRAM_ID.test(input.igUserId)) throw new InstagramError('invalid', 'That token is not for an Instagram professional account.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const cred = await vault.store(db, actor.workspaceId, { provider: 'meta_instagram', purpose: 'instagram_user_token', secret: input.token.trim() });
    try {
      const r = await db.query<{ id: string }>(
        `insert into channel_accounts (workspace_id, channel, provider, display_name, status, credential_id, instagram_user_id, instagram_username, connected_at, last_health_check_at, config)
         values ($1, 'instagram', 'meta_instagram', $2, 'active', $3, $4, $5, now(), now(), '{}') returning id`,
        [actor.workspaceId, (input.name || `@${input.username}`).slice(0, 120), cred.id, input.igUserId, input.username.slice(0, 60)],
      );
      const id = r.rows[0]!.id;
      await audit(db, actor, 'channel.instagram_connected', 'channel_accounts', id, { username: input.username, ig_user_id: input.igUserId });
      return id;
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new InstagramError('exists', 'This Instagram account is already connected to a workspace.');
      throw err;
    }
  });
}

/** A test account: DMs and comments are simulated from the Instagram page; nothing is sent. */
export async function addSandboxInstagram(pool: Pool, actor: Actor): Promise<string> {
  assertCan(actor.role, 'channels.manage');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const existing = await db.query(`select 1 from channel_accounts where provider = 'instagram_sandbox' and status <> 'disconnected'`);
    if (existing.rowCount) throw new ChannelError('exists', 'This workspace already has a test Instagram account.');
    const igUserId = `178419${String(randomInt(10 ** 10)).padStart(11, '0')}`;
    const r = await db.query<{ id: string }>(
      `insert into channel_accounts (workspace_id, channel, provider, display_name, status, instagram_user_id, instagram_username, connected_at, config)
       values ($1, 'instagram', 'instagram_sandbox', 'Test Instagram account', 'active', $2, 'test.brand', now(), '{"sandbox": true}') returning id`,
      [actor.workspaceId, igUserId],
    );
    await audit(db, actor, 'channel.instagram_sandbox_added', 'channel_accounts', r.rows[0]!.id, {});
    return r.rows[0]!.id;
  });
}

// ---------------------------------------------------------------------------
// Applying events
// ---------------------------------------------------------------------------
interface Account {
  id: string;
  igUserId: string;
}

/** Find or create the contact for an Instagram-scoped id. */
async function contactFor(db: Queryable, workspaceId: string, igsid: string, username: string | null): Promise<string> {
  const found = await db.query<{ id: string; instagram_username: string | null }>(
    `select id, instagram_username from contacts where instagram_id = $1 and deleted_at is null limit 1`,
    [igsid],
  );
  const row = found.rows[0];
  if (row) {
    if (username && row.instagram_username !== username)
      await db.query(`update contacts set instagram_username = $2, updated_at = now() where id = $1`, [row.id, username.slice(0, 60)]);
    return row.id;
  }
  const r = await db.query<{ id: string }>(
    `insert into contacts (workspace_id, instagram_id, instagram_username, source, last_seen_at)
     values ($1, $2, $3, 'instagram', now())
     on conflict (workspace_id, instagram_id) where instagram_id is not null and deleted_at is null
     do update set instagram_username = coalesce(excluded.instagram_username, contacts.instagram_username)
     returning id`,
    [workspaceId, igsid, username?.slice(0, 60) ?? null],
  );
  return r.rows[0]!.id;
}

export type ApplyOutcome = 'processed' | 'ignored';

/** Apply one parsed Instagram event inside a workspace transaction. */
export async function applyInstagramEvent(db: Queryable, workspaceId: string, account: Account, ev: InstagramEvent): Promise<ApplyOutcome> {
  switch (ev.kind) {
    case 'message':
    case 'postback': {
      const contactId = await contactFor(db, workspaceId, ev.from, null);
      const isMsg = ev.kind === 'message';
      const att = isMsg ? ev.attachments : [];
      const body = isMsg ? (ev.text ?? (att[0] ? instagramAttachmentLabel(att[0].type) : null)) : (ev.title ?? ev.payload);
      const intent = isMsg ? (ev.quickReplyPayload ? 'quick_reply' : 'free_text') : 'button_reply';
      const payload: Record<string, unknown> = { channel: 'instagram' };
      if (isMsg && att.length) payload.attachments = att.slice(0, 5);
      if (isMsg && ev.quickReplyPayload) payload.button_payload = ev.quickReplyPayload;
      if (isMsg && ev.storyUrl) payload.story_url = ev.storyUrl;
      if (!isMsg && ev.payload) payload.button_payload = ev.payload;
      const ins = await db.query<{ id: string }>(
        `insert into inbound_messages (workspace_id, channel_account_id, contact_id, from_address, provider_message_id, message_type, body, payload,
                                       context_provider_message_id, intent, received_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         on conflict (workspace_id, channel_account_id, provider_message_id) do nothing returning id`,
        [workspaceId, account.id, contactId, `ig:${ev.from}`, ev.mid, isMsg ? (ev.text ? 'text' : (att[0]?.type ?? 'text')).slice(0, 32) : 'postback',
         body?.slice(0, 4096) ?? null, payload, isMsg ? ev.replyToMid : null, intent, ev.at],
      );
      const id = ins.rows[0]?.id;
      if (!id) return 'ignored';
      await db.query(`update contacts set last_seen_at = greatest(coalesce(last_seen_at, '-infinity'), $2), updated_at = now() where id = $1`, [contactId, ev.at]);
      await queuePushForInbound(db, workspaceId, { inboundId: id, contactId, aiQueued: false });
      return 'processed';
    }
    case 'echo': {
      // Sent by us through the API: already recorded. Typed in the Instagram app: record it.
      const mine = await db.query(`select 1 from messages where provider_message_id = $1 and channel = 'instagram' limit 1`, [ev.mid]);
      if (mine.rowCount) return 'ignored';
      const c = await db.query<{ id: string }>(`select id from contacts where instagram_id = $1 and deleted_at is null limit 1`, [ev.to]);
      if (!c.rows[0]) return 'ignored';
      await db.query(
        `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, provider_message_id,
                               pricing_category, rendered, sent_at, created_at)
         values ($1, 'instagram', $2, $3, $4, 'service', $5, 'sent', $6, 'service', $7, $8, $8)`,
        [workspaceId, account.id, c.rows[0].id, ev.to, `ig:echo:${ev.mid}`, ev.mid, { kind: 'echo', text: ev.text ?? 'Message sent from Instagram' }, ev.at],
      );
      return 'processed';
    }
    case 'read': {
      const r = await db.query(
        `with c as (select id from contacts where instagram_id = $1 and deleted_at is null limit 1)
         update messages m set status = 'read', read_at = coalesce(m.read_at, $2), delivered_at = coalesce(m.delivered_at, $2), updated_at = now()
           from c where m.contact_id = c.id and m.channel = 'instagram' and m.channel_account_id = $3
            and m.status in ('sent', 'delivered') and coalesce(m.sent_at, m.created_at) <= $2`,
        [ev.from, ev.at, account.id],
      );
      return r.rowCount ? 'processed' : 'ignored';
    }
    case 'comment':
      return applyComment(db, workspaceId, account, ev);
    default:
      return 'ignored';
  }
}

interface RuleRow extends CommentRule {
  publicCount: number;
}

async function rulesFor(db: Queryable, accountId: string): Promise<RuleRow[]> {
  const r = await db.query<{
    id: string; name: string; active: boolean; match: 'keyword' | 'any'; keywords: string[]; media_ids: string[]; dm_text: string;
    button_title: string | null; button_url: string | null; public_replies: string[]; public_count: number;
  }>(
    `select r.*, (select count(*) from instagram_comments c where c.rule_id = r.id and c.public_reply_text is not null)::int as public_count
       from instagram_comment_rules r where r.channel_account_id = $1 and r.active order by r.position, r.created_at`,
    [accountId],
  );
  return r.rows.map((x) => ({
    id: x.id, name: x.name, active: x.active, match: x.match, keywords: x.keywords, mediaIds: x.media_ids, dmText: x.dm_text,
    buttonTitle: x.button_title, buttonUrl: x.button_url, publicReplies: x.public_replies, publicCount: x.public_count,
  }));
}

async function applyComment(db: Queryable, workspaceId: string, account: Account, ev: Extract<InstagramEvent, { kind: 'comment' }>): Promise<ApplyOutcome> {
  const seen = await db.query(`select 1 from instagram_comments where channel_account_id = $1 and comment_id = $2`, [account.id, ev.commentId]);
  if (seen.rowCount) return 'ignored';
  const contactId = ev.from && INSTAGRAM_ID.test(ev.from) ? await contactFor(db, workspaceId, ev.from, ev.username) : null;
  const rule = matchCommentRule(await rulesFor(db, account.id), ev);
  let outcome: 'matched' | 'no_match' | 'skipped' = rule ? 'matched' : 'no_match';
  let skip: string | null = null;
  let dmId: string | null = null;
  if (rule) {
    if (!contactId || !ev.from) skip = 'no_commenter';
    else if (!canPrivateReply(ev.at, ev.live)) skip = 'too_old';
    else {
      // One DM per person per rule a day: three comments in a row do not get three DMs.
      const recent = await db.query(
        `select 1 from instagram_comments where rule_id = $1 and contact_id = $2 and dm_message_id is not null and commented_at > $3::timestamptz - interval '24 hours' limit 1`,
        [rule.id, contactId, ev.at],
      );
      if (recent.rowCount) skip = 'already_sent_today';
    }
    if (skip) outcome = 'skipped';
    else {
      const text = fillCommentReply(rule.dmText, { username: ev.username });
      const m = await db.query<{ id: string }>(
        `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, pricing_category, rendered)
         values ($1, 'instagram', $2, $3, $4, 'service', $5, 'queued', 'service', $6)
         on conflict do nothing returning id`,
        [workspaceId, account.id, contactId, `comment:${ev.commentId}`, `auto:igc:${ev.commentId}`,
         { kind: 'comment_reply', text, rule_id: rule.id, comment_id: ev.commentId,
           ...(rule.buttonTitle && rule.buttonUrl ? { button: { title: rule.buttonTitle, url: rule.buttonUrl } } : {}) }],
      );
      dmId = m.rows[0]?.id ?? null;
    }
  }
  const replies = rule && !skip ? rule.publicReplies : [];
  const publicText = replies.length ? fillCommentReply(replies[rule!.publicCount % replies.length]!, { username: ev.username }).slice(0, 300) : null;
  await db.query(
    `insert into instagram_comments (workspace_id, channel_account_id, comment_id, media_id, media_type, parent_id, text, from_igsid, from_username,
                                     contact_id, rule_id, outcome, skip_reason, dm_message_id, public_reply_text, public_reply_status, live, commented_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
     on conflict (workspace_id, channel_account_id, comment_id) do nothing`,
    [workspaceId, account.id, ev.commentId, ev.mediaId?.slice(0, 40) ?? null, ev.mediaType?.slice(0, 20) ?? null, ev.parentId, ev.text,
     ev.from && INSTAGRAM_ID.test(ev.from) ? ev.from : null, ev.username?.slice(0, 60) ?? null, contactId, rule?.id ?? null, outcome, skip, dmId,
     publicText, publicText ? 'queued' : null, ev.live, ev.at],
  );
  return 'processed';
}

const PENDING = `provider = 'meta_instagram' and (status = 'received' or (status = 'failed' and attempts < ${MAX_INBOUND_ATTEMPTS}
  and coalesce(processed_at, received_at) <= now() - make_interval(mins => attempts * attempts)))`;

export interface InstagramProcessSummary {
  processed: number;
  ignored: number;
  failed: number;
  /** Comments that queued a DM or a public reply: the worker sends them now. */
  replies: number;
}

/** Worker: apply stored Instagram webhook events, oldest first. */
export async function processInstagramEvents(pool: Pool, workspaceId: string, limit = 200): Promise<InstagramProcessSummary> {
  const sum: InstagramProcessSummary = { processed: 0, ignored: 0, failed: 0, replies: 0 };
  const events = await withWorkspace(pool, sys(workspaceId), (db) =>
    db.query<{ id: string; external_account_id: string; payload: unknown }>(
      `select id, external_account_id, payload from inbound_events where ${PENDING} order by received_at, id limit $1`,
      [Math.min(Math.max(limit, 1), 1000)],
    ),
  );
  for (const e of events.rows) {
    let status: 'processed' | 'ignored' | 'failed' = 'processed';
    let note: string | null = null;
    try {
      await withWorkspace(pool, sys(workspaceId), async (db) => {
        const a = await db.query<{ id: string }>(
          `select id from channel_accounts where instagram_user_id = $1 and channel = 'instagram' and status <> 'disconnected'
            order by created_at desc limit 1`,
          [e.external_account_id],
        );
        if (!a.rows[0]) {
          status = 'ignored';
          note = 'no connected account';
          return;
        }
        const ev = parseInstagramSlice(e.payload, e.external_account_id);
        if (ev.kind === 'ignore') note = ev.reason;
        status = await applyInstagramEvent(db, workspaceId, { id: a.rows[0].id, igUserId: e.external_account_id }, ev);
        if (ev.kind === 'comment' && status === 'processed') sum.replies++;
      });
    } catch (err) {
      status = 'failed';
      note = err instanceof Error ? `error: ${err.message}` : 'error';
    }
    await withWorkspace(pool, sys(workspaceId), (db) =>
      db.query(
        `update inbound_events set status = $2::inbound_status, attempts = attempts + 1, processed_at = now(), last_error = $3 where id = $1`,
        [e.id, status, note?.slice(0, 500) ?? null],
      ),
    );
    sum[status]++;
  }
  return sum;
}

export async function workspacesWithPendingInstagram(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_pending_inbound('meta_instagram', $1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

export async function workspacesWithInstagramWork(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_instagram_work($1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

// ---------------------------------------------------------------------------
// Worker: public replies and profiles
// ---------------------------------------------------------------------------
export interface PublicReplyJob {
  id: string;
  accountId: string;
  provider: string;
  commentId: string;
  text: string;
}

/** Claim queued public replies (marked 'sent' optimistically; failures are recorded after). */
export async function claimPublicReplies(pool: Pool, workspaceId: string, limit = 20): Promise<PublicReplyJob[]> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    // Older than 7 days: Instagram would refuse; give up.
    await db.query(
      `update instagram_comments set public_reply_status = 'failed', public_reply_error = 'expired'
        where public_reply_status = 'queued' and commented_at < now() - interval '7 days'`,
    );
    const r = await db.query<{ id: string; channel_account_id: string; provider: string; comment_id: string; public_reply_text: string }>(
      `with c as (select id from instagram_comments where public_reply_status = 'queued' order by commented_at limit $1 for update skip locked)
       update instagram_comments x set public_reply_status = 'sent'
         from c, channel_accounts a
        where x.id = c.id and a.id = x.channel_account_id and a.status = 'active'
       returning x.id, x.channel_account_id, a.provider, x.comment_id, x.public_reply_text`,
      [Math.min(Math.max(limit, 1), 100)],
    );
    return r.rows.map((x) => ({ id: x.id, accountId: x.channel_account_id, provider: x.provider, commentId: x.comment_id, text: x.public_reply_text }));
  });
}

export async function recordPublicReply(pool: Pool, workspaceId: string, id: string, r: { ok: true; replyId: string } | { ok: false; error: string; retry: boolean }) {
  await withWorkspace(pool, sys(workspaceId), (db) =>
    r.ok
      ? db.query(`update instagram_comments set public_reply_id = $2, public_reply_error = null where id = $1`, [id, r.replyId.slice(0, 80)])
      : db.query(`update instagram_comments set public_reply_status = $2, public_reply_error = $3 where id = $1`, [id, r.retry ? 'queued' : 'failed', r.error.slice(0, 80)]),
  );
}

/** Contacts who wrote on Instagram and have no name yet (fetched once from their profile). */
export async function instagramProfilesToFetch(pool: Pool, workspaceId: string, limit = 20): Promise<Array<{ contactId: string; igsid: string; accountId: string; provider: string }>> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ contact_id: string; igsid: string; account_id: string; provider: string }>(
      `select distinct on (c.id) c.id as contact_id, c.instagram_id as igsid, a.id as account_id, a.provider
         from contacts c
         join inbound_messages i on i.contact_id = c.id
         join channel_accounts a on a.id = i.channel_account_id and a.channel = 'instagram' and a.status = 'active'
        where c.instagram_id is not null and c.first_name is null and c.deleted_at is null and c.pseudonymised_at is null
          and not (c.attributes ? 'ig_profile_checked')
        order by c.id, i.received_at desc limit $1`,
      [Math.min(Math.max(limit, 1), 100)],
    );
    return r.rows.map((x) => ({ contactId: x.contact_id, igsid: x.igsid, accountId: x.account_id, provider: x.provider }));
  });
}

export async function setInstagramProfile(pool: Pool, workspaceId: string, contactId: string, p: { name: string | null; username: string | null }) {
  const [first, ...rest] = (p.name ?? '').trim().split(/\s+/).filter(Boolean);
  await withWorkspace(pool, sys(workspaceId), (db) =>
    db.query(
      `update contacts set first_name = coalesce(first_name, $2), last_name = coalesce(last_name, $3),
              instagram_username = coalesce($4, instagram_username),
              attributes = attributes || '{"ig_profile_checked": true}'::jsonb, updated_at = now()
        where id = $1`,
      [contactId, first?.slice(0, 80) ?? null, rest.join(' ').slice(0, 80) || null, p.username?.slice(0, 60) ?? null],
    ),
  );
}

// ---------------------------------------------------------------------------
// Comment rules
// ---------------------------------------------------------------------------
export interface CommentRuleView extends CommentRule {
  position: number;
  stats: { comments: number; dms: number; skipped: number; lastAt: Date | null };
}

export interface CommentView {
  id: string;
  commentId: string;
  text: string | null;
  username: string | null;
  contactId: string | null;
  mediaId: string | null;
  ruleName: string | null;
  outcome: 'matched' | 'no_match' | 'skipped';
  skipReason: string | null;
  dmStatus: string | null;
  publicReply: { text: string; status: string } | null;
  at: Date;
}

async function accountOf(db: Queryable, accountId: string) {
  if (!isUuid(accountId)) throw new InstagramError('not_found', 'Instagram account not found.');
  const a = await db.query<{ id: string; provider: string }>(`select id, provider from channel_accounts where id = $1 and channel = 'instagram' and status <> 'disconnected'`, [accountId]);
  if (!a.rows[0]) throw new InstagramError('not_found', 'Instagram account not found.');
  return a.rows[0];
}

export async function listCommentRules(pool: Pool, actor: Actor, accountId: string): Promise<CommentRuleView[]> {
  assertCan(actor.role, 'journeys.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    await accountOf(db, accountId);
    const r = await db.query<{
      id: string; name: string; active: boolean; position: number; match: 'keyword' | 'any'; keywords: string[]; media_ids: string[]; dm_text: string;
      button_title: string | null; button_url: string | null; public_replies: string[]; comments: number; dms: number; skipped: number; last_at: Date | null;
    }>(
      `select r.*, coalesce(s.comments, 0) as comments, coalesce(s.dms, 0) as dms, coalesce(s.skipped, 0) as skipped, s.last_at
         from instagram_comment_rules r
         left join lateral (
           select count(*)::int as comments, count(*) filter (where c.dm_message_id is not null)::int as dms,
                  count(*) filter (where c.outcome = 'skipped')::int as skipped, max(c.commented_at) as last_at
             from instagram_comments c where c.rule_id = r.id) s on true
        where r.channel_account_id = $1 order by r.position, r.created_at`,
      [accountId],
    );
    return r.rows.map((x) => ({
      id: x.id, name: x.name, active: x.active, position: x.position, match: x.match, keywords: x.keywords, mediaIds: x.media_ids, dmText: x.dm_text,
      buttonTitle: x.button_title, buttonUrl: x.button_url, publicReplies: x.public_replies,
      stats: { comments: x.comments, dms: x.dms, skipped: x.skipped, lastAt: x.last_at },
    }));
  });
}

/** Create (id null) or update a rule. */
export async function saveCommentRule(pool: Pool, actor: Actor, accountId: string, id: string | null, input: CommentRuleInput): Promise<string> {
  assertCan(actor.role, 'journeys.write');
  const c = cleanCommentRule(input);
  if (!c.ok) throw new InstagramError('invalid', c.message);
  const r = c.rule;
  return withWorkspace(pool, ctx(actor), async (db) => {
    await accountOf(db, accountId);
    if (id) {
      if (!isUuid(id)) throw new InstagramError('not_found', 'Rule not found.');
      const u = await db.query(
        `update instagram_comment_rules set name = $3, active = $4, match = $5, keywords = $6, media_ids = $7, dm_text = $8,
                button_title = $9, button_url = $10, public_replies = $11, updated_at = now()
          where id = $1 and channel_account_id = $2`,
        [id, accountId, r.name, r.active, r.match, r.keywords, r.mediaIds, r.dmText, r.buttonTitle, r.buttonUrl, r.publicReplies],
      );
      if (!u.rowCount) throw new InstagramError('not_found', 'Rule not found.');
      return id;
    }
    const n = await db.query<{ n: number; pos: number }>(
      `select count(*)::int as n, coalesce(max(position) + 1, 0)::int as pos from instagram_comment_rules where channel_account_id = $1`,
      [accountId],
    );
    if (n.rows[0]!.n >= COMMENT_RULE_LIMITS.rules) throw new InstagramError('limit', `An account can have up to ${COMMENT_RULE_LIMITS.rules} rules.`);
    const ins = await db.query<{ id: string }>(
      `insert into instagram_comment_rules (workspace_id, channel_account_id, name, active, position, match, keywords, media_ids, dm_text,
                                            button_title, button_url, public_replies, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) returning id`,
      [actor.workspaceId, accountId, r.name, r.active, n.rows[0]!.pos, r.match, r.keywords, r.mediaIds, r.dmText, r.buttonTitle, r.buttonUrl, r.publicReplies, actor.userId],
    );
    return ins.rows[0]!.id;
  });
}

export async function setCommentRuleActive(pool: Pool, actor: Actor, id: string, active: boolean): Promise<void> {
  assertCan(actor.role, 'journeys.write');
  if (!isUuid(id)) throw new InstagramError('not_found', 'Rule not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const u = await db.query(`update instagram_comment_rules set active = $2, updated_at = now() where id = $1`, [id, active]);
    if (!u.rowCount) throw new InstagramError('not_found', 'Rule not found.');
  });
}

export async function deleteCommentRule(pool: Pool, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, 'journeys.write');
  if (!isUuid(id)) throw new InstagramError('not_found', 'Rule not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const u = await db.query(`delete from instagram_comment_rules where id = $1`, [id]);
    if (!u.rowCount) throw new InstagramError('not_found', 'Rule not found.');
  });
}

/** Recent comments and what happened to each (newest first). Comment text needs PII access. */
export async function recentComments(pool: Pool, actor: Actor, accountId: string, limit = 50): Promise<CommentView[]> {
  assertCan(actor.role, 'journeys.read');
  const pii = can(actor.role, 'contacts.read_pii');
  return withWorkspace(pool, ctx(actor), async (db) => {
    await accountOf(db, accountId);
    const r = await db.query<{
      id: string; comment_id: string; text: string | null; from_username: string | null; contact_id: string | null; media_id: string | null;
      rule_name: string | null; outcome: CommentView['outcome']; skip_reason: string | null; dm_status: string | null;
      public_reply_text: string | null; public_reply_status: string | null; commented_at: Date;
    }>(
      `select c.id, c.comment_id, c.text, c.from_username, c.contact_id, c.media_id, r.name as rule_name, c.outcome, c.skip_reason,
              m.status::text as dm_status, c.public_reply_text, c.public_reply_status, c.commented_at
         from instagram_comments c
         left join instagram_comment_rules r on r.id = c.rule_id
         left join messages m on m.id = c.dm_message_id
        where c.channel_account_id = $1
        order by c.commented_at desc limit $2`,
      [accountId, Math.min(Math.max(limit, 1), 200)],
    );
    return r.rows.map((x) => ({
      id: x.id, commentId: x.comment_id, text: pii ? x.text : x.text ? 'Comment' : null, username: x.from_username, contactId: x.contact_id,
      mediaId: x.media_id, ruleName: x.rule_name, outcome: x.outcome, skipReason: x.skip_reason, dmStatus: x.dm_status,
      publicReply: x.public_reply_text ? { text: x.public_reply_text, status: x.public_reply_status ?? 'queued' } : null, at: x.commented_at,
    }));
  });
}

// ---------------------------------------------------------------------------
// Test account: simulate a customer
// ---------------------------------------------------------------------------
export interface SimulateInput {
  kind: 'dm' | 'comment';
  text: string;
  /** The made-up customer (an IGSID); a new one when empty. */
  from?: string | null;
  username?: string | null;
  mediaId?: string | null;
}

/** Test accounts only: pretend a customer sent a DM or commented on a post. */
export async function simulateInstagram(pool: Pool, actor: Actor, accountId: string, input: SimulateInput): Promise<{ from: string; contactId: string | null }> {
  assertCan(actor.role, 'inbox.reply');
  const text = input.text.trim().slice(0, 1000);
  if (!text) throw new InstagramError('invalid', 'Type what the customer writes.');
  const username = (input.username ?? '').trim().replace(/^@/, '').slice(0, 30) || null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    // The same made-up username is the same person every time, so the once-a-day rule and the chat line up.
    const known = username && !input.from
      ? await db.query<{ instagram_id: string }>(`select instagram_id from contacts where instagram_username = $1 and instagram_id is not null and deleted_at is null limit 1`, [username])
      : null;
    const from = input.from && INSTAGRAM_ID.test(input.from) ? input.from : (known?.rows[0]?.instagram_id ?? `90${String(randomInt(10 ** 12)).padStart(13, '0')}`);
    const a = await accountOf(db, accountId);
    if (a.provider !== 'instagram_sandbox') throw new InstagramError('invalid', 'Only a test account can pretend to be a customer.');
    const ig = await db.query<{ instagram_user_id: string }>(`select instagram_user_id from channel_accounts where id = $1`, [accountId]);
    const account = { id: accountId, igUserId: ig.rows[0]!.instagram_user_id };
    const id = randomUUID().replace(/-/g, '');
    const ev: InstagramEvent =
      input.kind === 'dm'
        ? { kind: 'message', from, mid: `sim_${id}`, text, attachments: [], quickReplyPayload: null, replyToMid: null, storyUrl: null, at: new Date() }
        : { kind: 'comment', commentId: `sim_${id}`, from, username, text, mediaId: input.mediaId?.trim() || '18000000000000001', mediaType: 'FEED', parentId: null, live: false, at: new Date() };
    await applyInstagramEvent(db, actor.workspaceId, account, ev);
    const c = await db.query<{ id: string }>(`select id from contacts where instagram_id = $1 and deleted_at is null`, [from]);
    return { from, contactId: c.rows[0]?.id ?? null };
  });
}

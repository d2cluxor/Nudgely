import { createHash, randomUUID } from 'node:crypto';
import {
  assertCan,
  buildSendComponents,
  can,
  checkGroupPicture,
  checkGroupPost,
  checkOutgoingMedia,
  extractUrls,
  groupErrorText,
  groupMarketingCapBlock,
  groupPricingCategory,
  groupWindowEndsAt,
  inQuietHours,
  inviteOverrides,
  isInviteLink,
  istDay,
  membersSeries,
  newAutoSlug,
  participantKey,
  replaceUrls,
  resolveSendMedia,
  shortLinkSlugOf,
  validateGroupInput,
  GROUP_INVITE_BATCH_MAX,
  GROUP_INVITE_RESEND_DAYS,
  GROUP_MAX_PARTICIPANTS,
  GROUP_PURPOSE_INFO,
  type GroupEvent,
  type GroupInput,
  type GroupMemberEventKind,
  type GroupParticipantRef,
  type GroupPurpose,
  type InviteSkip,
  type JoinApprovalMode,
  type MemberPoint,
  type WorkspaceRole,
} from '@nudgely/core';
import { ProviderError, type AdapterContext, type GroupMessageBody, type WhatsAppGroupsProvider } from '@nudgely/core/ports';
import { approvedTemplate, messagingPolicies } from './campaigns';
import type { CredentialVault } from './credentials';
import { accountHeldOutSql } from './holdouts';
import { groupPostCostFacts, recordGroupCharge, recordGroupEstimate, type GroupPostCostFacts } from './wa-group-billing';
import { MEDIA_JSON, mediaRefFrom, recordInboundMedia, type MediaRef } from './media';
import { queueTemplateMessage } from './reviews';
import { LIVE_CONTACT, segmentAudienceWhere } from './segments';
import { sendAccount } from './whatsapp';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * WhatsApp Groups for brands (H3, migration 106). Rules live in packages/core/src/wa-groups.ts;
 * the API calls go through a WhatsAppGroupsProvider (Meta or the sandbox) handed in by the caller,
 * because this package never imports adapters.
 *
 * Flow: the app records what the brand asked for (a group, a post, a removal) and queues an
 * operation in wa_group_ops; runWaGroupOps (worker every minute, and straight after the click)
 * makes the call. Meta answers most calls through webhooks (group_lifecycle_update,
 * group_participants_update, group_settings_update, group_status_update, and group messages and
 * statuses on the messages field); processWhatsAppEvents hands those to applyWaGroupEvents.
 *
 * Consent: a join through the invite link is written to wa_group_events (append-only) as group
 * membership consent. It is never written to consent_events and never makes anyone eligible for
 * 1:1 marketing.
 *
 * Permissions: see and read groups with campaigns.read (member phones need contacts.read_pii);
 * create, edit, moderate with campaigns.write; post and invite with campaigns.send; read and reply
 * in the group conversation with timeline.read / inbox.reply.
 */

export class WaGroupError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'forbidden' | 'not_allowed',
    message: string,
  ) {
    super(message);
    this.name = 'WaGroupError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

const OP_MAX_ATTEMPTS = 5;
const OP_LEASE_MINUTES = 5;

async function audit(db: Queryable, actor: Actor, action: string, targetId: string | null, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'wa_groups', $4, $5)`,
    [actor.workspaceId, actor.userId, action, targetId, after],
  );
}

async function queueOp(db: Queryable, workspaceId: string, groupId: string, kind: string, payload: Record<string, unknown>, by: string | null) {
  await db.query(
    `insert into wa_group_ops (workspace_id, group_id, kind, payload, created_by) values ($1, $2, $3, $4, $5)`,
    [workspaceId, groupId, kind, payload, by],
  );
}

async function workspaceSuspended(db: Queryable, workspaceId: string): Promise<boolean> {
  const r = await db.query<{ status: string }>(`select status::text from workspaces where id = $1`, [workspaceId]);
  return r.rows[0]?.status === 'suspended' || r.rows[0]?.status === 'closed';
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------
export type WaGroupStatus = 'creating' | 'active' | 'failed' | 'deleting' | 'deleted' | 'suspended';

export interface WaGroupView {
  id: string;
  purpose: GroupPurpose;
  purposeLabel: string;
  subject: string;
  description: string;
  joinApprovalMode: JoinApprovalMode;
  status: WaGroupStatus;
  error: string | null;
  inviteLink: string | null;
  channelAccountId: string;
  numberName: string | null;
  sandbox: boolean;
  members: number;
  requests: number;
  pictureFileId: string | null;
  inviteTemplateId: string | null;
  lastInboundAt: Date | null;
  unread: number;
  lastText: string | null;
  lastAt: Date | null;
  createdAt: Date;
}

interface GroupRow {
  id: string;
  purpose: GroupPurpose;
  subject: string;
  description: string;
  join_approval_mode: JoinApprovalMode;
  status: WaGroupStatus;
  error: string | null;
  invite_link: string | null;
  channel_account_id: string;
  number_name: string | null;
  provider: string;
  members: number;
  requests: number;
  picture_file_id: string | null;
  invite_template_id: string | null;
  last_inbound_at: Date | null;
  unread: number;
  last_text: string | null;
  last_at: Date | null;
  created_at: Date;
}

const GROUP_SELECT = `
  select g.id, g.purpose, g.subject, g.description, g.join_approval_mode, g.status, g.error, g.invite_link,
         g.channel_account_id, a.display_name as number_name, a.provider, g.picture_file_id, g.invite_template_id,
         g.last_inbound_at, g.created_at,
         (select count(*)::int from wa_group_participants p where p.group_id = g.id and p.status in ('member', 'removing')) as members,
         (select count(*)::int from wa_group_participants p where p.group_id = g.id and p.status = 'requested') as requests,
         (select count(*)::int from wa_group_messages m where m.group_id = g.id and m.direction = 'in'
             and m.created_at > coalesce(g.team_read_at, '-infinity')) as unread,
         lm.body as last_text, lm.created_at as last_at
    from wa_groups g
    join channel_accounts a on a.id = g.channel_account_id
    left join lateral (select m.body, m.created_at from wa_group_messages m where m.group_id = g.id
                        order by m.created_at desc limit 1) lm on true`;

const groupView = (r: GroupRow): WaGroupView => ({
  id: r.id,
  purpose: r.purpose,
  purposeLabel: GROUP_PURPOSE_INFO[r.purpose]?.label ?? 'Group',
  subject: r.subject,
  description: r.description,
  joinApprovalMode: r.join_approval_mode,
  status: r.status,
  error: r.error,
  inviteLink: r.invite_link,
  channelAccountId: r.channel_account_id,
  numberName: r.number_name,
  sandbox: r.provider === 'sandbox',
  members: r.members,
  requests: r.requests,
  pictureFileId: r.picture_file_id,
  inviteTemplateId: r.invite_template_id,
  lastInboundAt: r.last_inbound_at,
  unread: r.unread,
  lastText: r.last_text,
  lastAt: r.last_at,
  createdAt: r.created_at,
});

export interface GroupNumberOption {
  id: string;
  name: string;
  phone: string | null;
  sandbox: boolean;
  /** Why groups are not possible on this number, or null. */
  blocked: string | null;
}

export interface GroupTemplateOption {
  id: string;
  name: string;
  language: string;
  category: string;
}

export interface WaGroupsPage {
  groups: WaGroupView[];
  numbers: GroupNumberOption[];
  templates: GroupTemplateOption[];
  canEdit: boolean;
  canSend: boolean;
}

async function numberOptions(db: Queryable): Promise<GroupNumberOption[]> {
  const r = await db.query<{ id: string; name: string | null; phone: string | null; provider: string; coexistence: boolean }>(
    `select id, display_name as name, phone_e164 as phone, provider, coalesce(coexistence, false) as coexistence
       from channel_accounts where channel = 'whatsapp' and status = 'active' order by created_at`,
  );
  return r.rows.map((x) => ({
    id: x.id,
    name: x.name ?? x.phone ?? 'WhatsApp number',
    phone: x.phone,
    sandbox: x.provider === 'sandbox',
    blocked:
      x.provider !== 'meta_cloud' && x.provider !== 'sandbox'
        ? 'Groups need a number on the WhatsApp Cloud API.'
        : x.coexistence
          ? 'This number also uses the WhatsApp Business app. Meta does not allow groups on such numbers.'
          : null,
  }));
}

async function templateOptions(db: Queryable): Promise<GroupTemplateOption[]> {
  const r = await db.query<GroupTemplateOption>(
    `select id, name, language, category::text as category from templates
      where channel = 'whatsapp' and status in ('approved', 'submitted') and category::text <> 'authentication'
      order by name limit 300`,
  );
  return r.rows;
}

export async function listWaGroups(pool: Pool, actor: Actor): Promise<WaGroupsPage> {
  assertCan(actor.role, 'campaigns.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const g = await db.query<GroupRow>(`${GROUP_SELECT} where g.deleted_at is null order by g.created_at desc limit 200`);
    return {
      groups: g.rows.map(groupView),
      numbers: await numberOptions(db),
      templates: await templateOptions(db),
      canEdit: can(actor.role, 'campaigns.write'),
      canSend: can(actor.role, 'campaigns.send'),
    };
  });
}

/** Groups for the inbox list (team members who can read chats). */
export async function groupInboxList(pool: Pool, actor: Actor): Promise<WaGroupView[]> {
  if (!can(actor.role, 'timeline.read')) return [];
  return withWorkspace(pool, ctx(actor), async (db) => {
    const g = await db.query<GroupRow>(
      `${GROUP_SELECT} where g.deleted_at is null and g.status in ('active', 'suspended')
        order by coalesce(lm.created_at, g.created_at) desc limit 50`,
    );
    return g.rows.map(groupView);
  });
}

export interface GroupMemberView {
  id: string;
  name: string;
  /** Masked unless the role may see personal data. */
  phone: string | null;
  username: string | null;
  contactId: string | null;
  status: 'member' | 'requested' | 'left' | 'removed' | 'rejected' | 'removing';
  joinedAt: Date | null;
  leftAt: Date | null;
  messageCount: number;
  lastMessageAt: Date | null;
}

export interface GroupMessageView {
  id: string;
  direction: 'in' | 'out';
  sender: string;
  participantId: string | null;
  type: string;
  text: string | null;
  media: MediaRef | null;
  templateName: string | null;
  status: string;
  error: string | null;
  deliveredCount: number;
  readCount: number;
  clicks: number;
  at: Date;
}

export interface GroupEventView {
  id: string;
  kind: GroupMemberEventKind;
  who: string;
  reason: string | null;
  initiatedBy: string | null;
  at: Date;
}

export interface WaGroupDetail {
  group: WaGroupView;
  members: GroupMemberView[];
  messages: GroupMessageView[];
  events: GroupEventView[];
  windowEndsAt: Date | null;
  pendingOps: number;
  templates: GroupTemplateOption[];
  canEdit: boolean;
  canSend: boolean;
  canReply: boolean;
  /** What a post costs now, per kind of post (114): "About ₹X to send to N members". */
  postCost: GroupPostCostFacts;
  /** Cost record of recent posts: charge in paise by message id (null until sent). */
  postCharges: Record<string, { members: number | null; chargeMinor: number | null; estimateMinor: number | null }>;
}

const mask = (phone: string | null) => (phone ? `${phone.slice(0, 3)}••••••${phone.slice(-2)}` : null);

export async function getWaGroup(pool: Pool, actor: Actor, id: string): Promise<WaGroupDetail | null> {
  if (!can(actor.role, 'campaigns.read') && !can(actor.role, 'timeline.read')) assertCan(actor.role, 'campaigns.read');
  if (!isUuid(id)) return null;
  const pii = can(actor.role, 'contacts.read_pii');
  const chats = can(actor.role, 'timeline.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const g = await db.query<GroupRow>(`${GROUP_SELECT} where g.id = $1 and g.deleted_at is null`, [id]);
    const row = g.rows[0];
    if (!row) return null;
    const m = await db.query<{
      id: string; display_name: string | null; username: string | null; phone_e164: string | null; contact_id: string | null;
      first_name: string | null; last_name: string | null; status: GroupMemberView['status']; joined_at: Date | null;
      left_at: Date | null; message_count: number; last_message_at: Date | null;
    }>(
      `select p.id, p.display_name, p.username, p.phone_e164, p.contact_id, c.first_name, c.last_name, p.status, p.joined_at,
              p.left_at, p.message_count, p.last_message_at
         from wa_group_participants p left join contacts c on c.id = p.contact_id
        where p.group_id = $1
        order by (p.status = 'requested') desc, (p.status in ('member', 'removing')) desc, p.joined_at desc nulls last limit 200`,
      [id],
    );
    const nameOf = (x: { first_name: string | null; last_name: string | null; display_name: string | null; username: string | null; phone_e164: string | null }) =>
      [x.first_name, x.last_name].filter(Boolean).join(' ') || x.display_name || (x.username ? `@${x.username}` : null) ||
      (pii ? x.phone_e164 : mask(x.phone_e164)) || 'WhatsApp user';
    const members: GroupMemberView[] = m.rows.map((x) => ({
      id: x.id,
      name: nameOf(x),
      phone: pii ? x.phone_e164 : mask(x.phone_e164),
      username: x.username,
      contactId: x.contact_id,
      status: x.status,
      joinedAt: x.joined_at,
      leftAt: x.left_at,
      messageCount: x.message_count,
      lastMessageAt: x.last_message_at,
    }));
    const byId = new Map(members.map((x) => [x.id, x.name]));
    let messages: GroupMessageView[] = [];
    if (chats || can(actor.role, 'campaigns.read')) {
      const r = await db.query<{
        id: string; direction: 'in' | 'out'; participant_id: string | null; sender_name: string | null; type: string; body: string | null;
        media: unknown; template_name: string | null; status: string; error_text: string | null; error_code: string | null;
        delivered_count: number; read_count: number; clicks: number; created_at: Date; sent_by_name: string | null;
      }>(
        `select m.id, m.direction, m.participant_id, m.sender_name, m.type, m.body,
                (select ${MEDIA_JSON} from media_files f where f.id = m.media_file_id) as media,
                t.name as template_name, m.status, m.error_text, m.error_code, m.delivered_count, m.read_count,
                coalesce((select count(*)::int from wa_group_post_links pl join custom_link_clicks k on k.link_id = pl.link_id
                           where pl.message_id = m.id and not k.bot_suspected and k.occurred_at >= m.created_at), 0) as clicks,
                m.created_at, u.name as sent_by_name
           from wa_group_messages m
           left join templates t on t.id = m.template_id
           left join users u on u.id = m.sent_by
          where m.group_id = $1 order by m.created_at desc limit 200`,
        [id],
      );
      messages = r.rows.map((x) => ({
        id: x.id,
        direction: x.direction,
        sender:
          x.direction === 'out'
            ? x.sent_by_name ?? 'Your team'
            : (x.participant_id ? byId.get(x.participant_id) : null) ?? x.sender_name ?? 'Member',
        participantId: x.participant_id,
        type: x.type,
        // Without timeline.read, members' own words stay hidden (counts still show).
        text: x.direction === 'in' && !chats ? null : x.body,
        media: x.direction === 'in' && !chats ? null : mediaRefFrom(x.media),
        templateName: x.template_name,
        status: x.status,
        error: x.error_text ?? (x.error_code ? groupErrorText(x.error_code) : null),
        deliveredCount: x.delivered_count,
        readCount: x.read_count,
        clicks: x.clicks,
        at: x.created_at,
      }));
    }
    const e = await db.query<{ id: string; kind: GroupMemberEventKind; participant_id: string | null; reason: string | null; initiated_by: string | null; occurred_at: Date }>(
      `select id, kind, participant_id, reason, initiated_by, occurred_at from wa_group_events where group_id = $1 order by occurred_at desc limit 100`,
      [id],
    );
    const ops = await db.query<{ n: number }>(`select count(*)::int as n from wa_group_ops where group_id = $1 and status in ('pending', 'running')`, [id]);
    return {
      group: groupView(row),
      members,
      messages,
      events: e.rows.map((x) => ({
        id: x.id,
        kind: x.kind,
        who: (x.participant_id ? byId.get(x.participant_id) : null) ?? 'Someone',
        reason: x.reason,
        initiatedBy: x.initiated_by,
        at: x.occurred_at,
      })),
      windowEndsAt: groupWindowEndsAt(row.last_inbound_at),
      pendingOps: ops.rows[0]?.n ?? 0,
      templates: await templateOptions(db),
      canEdit: can(actor.role, 'campaigns.write'),
      canSend: can(actor.role, 'campaigns.send'),
      canReply: can(actor.role, 'inbox.reply'),
      postCost: await groupPostCostFacts(db, row),
      postCharges: Object.fromEntries(
        (
          await db.query<{ id: string; members_at_send: number | null; charge_minor: string | null; estimate_minor: string | null }>(
            `select id, members_at_send, charge_minor::text, estimate_minor::text from wa_group_messages
              where group_id = $1 and direction = 'out' and pricing_category is not null order by created_at desc limit 100`,
            [id],
          )
        ).rows.map((x) => [
          x.id,
          { members: x.members_at_send, chargeMinor: x.charge_minor === null ? null : Number(x.charge_minor), estimateMinor: x.estimate_minor === null ? null : Number(x.estimate_minor) },
        ]),
      ),
    };
  });
}

/** The team has seen the group chat up to now (unread badge). Best effort. */
export async function markWaGroupRead(pool: Pool, actor: Actor, id: string): Promise<void> {
  if (!isUuid(id) || !can(actor.role, 'inbox.reply')) return;
  await withWorkspace(pool, ctx(actor), (db) => db.query(`update wa_groups set team_read_at = now() where id = $1`, [id]));
}

/** The group's picture bytes (served to the team only). */
export async function waGroupPicture(pool: Pool, actor: Actor, id: string): Promise<{ bytes: Uint8Array; mime: string } | null> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(id)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ bytes: Buffer | null; mime: string | null }>(
      `select f.bytes, f.mime from wa_groups g join media_files f on f.id = g.picture_file_id where g.id = $1`,
      [id],
    );
    const x = r.rows[0];
    return x?.bytes ? { bytes: new Uint8Array(x.bytes), mime: x.mime ?? 'image/jpeg' } : null;
  });
}

// ---------------------------------------------------------------------------
// Managing groups
// ---------------------------------------------------------------------------
async function loadGroup(db: Queryable, id: string, lock = false) {
  if (!isUuid(id)) throw new WaGroupError('not_found', 'Group not found.');
  const r = await db.query<{ id: string; status: WaGroupStatus; subject: string; external_group_id: string | null; invite_link: string | null; channel_account_id: string; provider: string; last_inbound_at: Date | null }>(
    `select g.id, g.status, g.subject, g.external_group_id, g.invite_link, g.channel_account_id, a.provider, g.last_inbound_at
       from wa_groups g join channel_accounts a on a.id = g.channel_account_id
      where g.id = $1 and g.deleted_at is null ${lock ? 'for update of g' : ''}`,
    [id],
  );
  const g = r.rows[0];
  if (!g) throw new WaGroupError('not_found', 'Group not found.');
  return g;
}

function requireActive(g: { status: WaGroupStatus }) {
  if (g.status === 'creating') throw new WaGroupError('not_allowed', 'WhatsApp is still creating this group. Try again in a minute.');
  if (g.status === 'suspended') throw new WaGroupError('not_allowed', 'WhatsApp has suspended this group, so nothing can be sent.');
  if (g.status !== 'active') throw new WaGroupError('not_allowed', 'This group is not active.');
}

export interface CreateGroupInput extends GroupInput {
  channelAccountId: string;
  inviteTemplateId?: string | null;
}

export async function createWaGroup(pool: Pool, actor: Actor, input: CreateGroupInput): Promise<{ id: string }> {
  assertCan(actor.role, 'campaigns.write');
  const v = validateGroupInput(input);
  if (!v.ok) throw new WaGroupError('invalid', v.error);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const nums = await numberOptions(db);
    const n = nums.find((x) => x.id === input.channelAccountId) ?? (input.channelAccountId ? undefined : nums.find((x) => !x.blocked));
    if (!n) throw new WaGroupError('invalid', 'Choose one of your connected WhatsApp numbers.');
    if (n.blocked) throw new WaGroupError('not_allowed', n.blocked);
    const tpl = isUuid(input.inviteTemplateId) ? input.inviteTemplateId : null;
    const r = await db.query<{ id: string }>(
      `insert into wa_groups (workspace_id, channel_account_id, purpose, subject, description, join_approval_mode, invite_template_id, created_by)
       values ($1, $2, $3, $4, $5, $6, (select id from templates where id = $7), $8) returning id`,
      [actor.workspaceId, n.id, v.value.purpose, v.value.subject, v.value.description, v.value.joinApprovalMode, tpl, actor.userId],
    );
    const id = r.rows[0]!.id;
    await queueOp(db, actor.workspaceId, id, 'create', {}, actor.userId);
    await audit(db, actor, 'wa_group.created', id, { subject: v.value.subject, purpose: v.value.purpose, join_approval_mode: v.value.joinApprovalMode });
    return { id };
  });
}

export async function updateWaGroup(
  pool: Pool,
  actor: Actor,
  id: string,
  input: { subject: string; description: string; joinApprovalMode?: string | null; inviteTemplateId?: string | null },
): Promise<void> {
  assertCan(actor.role, 'campaigns.write');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const g = await loadGroup(db, id, true);
    const cur = await db.query<{ purpose: string; subject: string; description: string; join_approval_mode: string }>(
      `select purpose, subject, description, join_approval_mode from wa_groups where id = $1`,
      [id],
    );
    const before = cur.rows[0]!;
    const v = validateGroupInput({ purpose: before.purpose, subject: input.subject, description: input.description, joinApprovalMode: before.join_approval_mode });
    if (!v.ok) throw new WaGroupError('invalid', v.error);
    await db.query(
      `update wa_groups set subject = $2, description = $3, invite_template_id = (select id from templates where id = $4), updated_at = now() where id = $1`,
      [id, v.value.subject, v.value.description, isUuid(input.inviteTemplateId) ? input.inviteTemplateId : null],
    );
    const changed: Record<string, string> = {};
    if (v.value.subject !== before.subject) changed.subject = v.value.subject;
    if (v.value.description !== before.description) changed.description = v.value.description;
    // Join approval is chosen at creation; Update group settings takes only subject, description
    // and picture (checked 2 Jan 2027: .../whatsapp/groups/reference).
    if (Object.keys(changed).length && g.status === 'active') await queueOp(db, actor.workspaceId, id, 'update', changed, actor.userId);
    await audit(db, actor, 'wa_group.updated', id, { ...changed, invite_template_id: input.inviteTemplateId ?? null });
  });
}

export async function setWaGroupPicture(pool: Pool, actor: Actor, id: string, bytes: Uint8Array): Promise<void> {
  assertCan(actor.role, 'campaigns.write');
  const check = checkGroupPicture(bytes);
  if (!check.ok) throw new WaGroupError('invalid', check.error);
  await withWorkspace(pool, ctx(actor), async (db) => {
    const g = await loadGroup(db, id, true);
    const f = await db.query<{ id: string }>(
      `insert into media_files (workspace_id, direction, kind, mime, filename, size_bytes, sha256, bytes, status, stored_at, created_by, purpose)
       values ($1, 'out', 'image', 'image/jpeg', 'group.jpg', $2, $3, $4, 'stored', now(), $5, 'template') returning id`,
      [actor.workspaceId, bytes.length, createHash('sha256').update(bytes).digest('hex'), Buffer.from(bytes), actor.userId],
    );
    await db.query(`update wa_groups set picture_file_id = $2, updated_at = now() where id = $1`, [id, f.rows[0]!.id]);
    if (g.status === 'active' || g.status === 'creating')
      await queueOp(db, actor.workspaceId, id, 'picture', { fileId: f.rows[0]!.id }, actor.userId);
    await audit(db, actor, 'wa_group.picture_changed', id, { size_bytes: bytes.length });
  });
}

export async function resetWaGroupInvite(pool: Pool, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, 'campaigns.write');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const g = await loadGroup(db, id, true);
    requireActive(g);
    await queueOp(db, actor.workspaceId, id, 'reset_link', {}, actor.userId);
    await audit(db, actor, 'wa_group.invite_reset', id, {});
  });
}

export async function deleteWaGroup(pool: Pool, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, 'campaigns.write');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const g = await loadGroup(db, id, true);
    if (g.status === 'deleted' || g.status === 'deleting') return;
    await db.query(`update wa_groups set status = case when external_group_id is null then 'deleted' else 'deleting' end,
                           deleted_at = case when external_group_id is null then now() end, updated_at = now() where id = $1`, [id]);
    await db.query(`update wa_group_ops set status = 'failed', last_error = 'Group deleted' where group_id = $1 and status = 'pending'`, [id]);
    if (g.external_group_id) await queueOp(db, actor.workspaceId, id, 'delete', {}, actor.userId);
    await audit(db, actor, 'wa_group.deleted', id, { subject: g.subject });
  });
}

/** Moderation: remove one member (WhatsApp tells them they were removed). */
export async function removeWaGroupMember(pool: Pool, actor: Actor, groupId: string, participantId: string): Promise<void> {
  assertCan(actor.role, 'campaigns.write');
  if (!isUuid(participantId)) throw new WaGroupError('not_found', 'Member not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const g = await loadGroup(db, groupId, true);
    requireActive(g);
    const p = await db.query(
      `update wa_group_participants set status = 'removing', updated_at = now() where id = $1 and group_id = $2 and status = 'member' returning id`,
      [participantId, groupId],
    );
    if (!p.rowCount) throw new WaGroupError('not_found', 'That person is not in the group.');
    await queueOp(db, actor.workspaceId, groupId, 'remove', { participantId }, actor.userId);
    await audit(db, actor, 'wa_group.member_removed', groupId, { participant_id: participantId });
  });
}

/** Groups with join approval: approve or reject someone who asked to join. */
export async function decideWaGroupJoin(pool: Pool, actor: Actor, groupId: string, participantId: string, decision: 'approve' | 'reject'): Promise<void> {
  assertCan(actor.role, 'campaigns.write');
  if (!isUuid(participantId)) throw new WaGroupError('not_found', 'Request not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const g = await loadGroup(db, groupId, true);
    requireActive(g);
    if (decision === 'approve') {
      const n = await db.query<{ n: number }>(`select count(*)::int as n from wa_group_participants where group_id = $1 and status in ('member', 'removing')`, [groupId]);
      if ((n.rows[0]?.n ?? 0) >= GROUP_MAX_PARTICIPANTS) throw new WaGroupError('not_allowed', `The group is full (${GROUP_MAX_PARTICIPANTS} people). Remove someone first.`);
    }
    const p = await db.query<{ join_request_id: string | null }>(
      `select join_request_id from wa_group_participants where id = $1 and group_id = $2 and status = 'requested'`,
      [participantId, groupId],
    );
    if (!p.rows[0]?.join_request_id) throw new WaGroupError('not_found', 'That request is no longer open.');
    await queueOp(db, actor.workspaceId, groupId, decision, { participantId, joinRequestId: p.rows[0].join_request_id }, actor.userId);
    await audit(db, actor, decision === 'approve' ? 'wa_group.join_approved' : 'wa_group.join_rejected', groupId, { participant_id: participantId });
  });
}

// ---------------------------------------------------------------------------
// Posting
// ---------------------------------------------------------------------------
export interface GroupPostInput {
  type: 'text' | 'media' | 'template';
  text?: string | null;
  templateId?: string | null;
  file?: { bytes: Uint8Array; name?: string | null } | null;
  /** Turn web links in the text into short links, to count clicks. */
  trackLinks?: boolean;
  /** The short-link domain's base URL (https://go.nudgely.app). */
  linkBase?: string | null;
  /** Reply in the conversation (inbox) rather than a broadcast post. */
  reply?: boolean;
}

export async function postToWaGroup(pool: Pool, actor: Actor, groupId: string, input: GroupPostInput): Promise<{ messageId: string; members: number; estimateMinor: number }> {
  assertCan(actor.role, input.reply ? 'inbox.reply' : 'campaigns.send');
  return withWorkspace(pool, ctx(actor), async (db) => {
    if (await workspaceSuspended(db, actor.workspaceId))
      throw new WaGroupError('not_allowed', 'This account is suspended, so nothing can be sent. Contact Nudgely support.');
    const g = await loadGroup(db, groupId, true);
    requireActive(g);
    const windowOpen = groupWindowEndsAt(g.last_inbound_at) !== null;
    let text = (input.text ?? '').replace(/\r\n/g, '\n').trim();
    let type: string = input.type === 'text' ? 'text' : input.type;
    let fileId: string | null = null;
    let templateId: string | null = null;
    let category: string | null = null;
    if (input.type === 'media') {
      const check = input.file ? checkOutgoingMedia(input.file) : { ok: false as const, error: 'Choose a file to send.' };
      if (!check.ok) throw new WaGroupError('invalid', check.error);
      if (check.kind === 'sticker') throw new WaGroupError('invalid', 'Send a photo, video or PDF to the group.');
      type = check.kind;
      const f = await db.query<{ id: string }>(
        `insert into media_files (workspace_id, direction, kind, mime, filename, size_bytes, sha256, bytes, status, stored_at, created_by, purpose)
         values ($1, 'out', $2, $3, $4, $5, $6, $7, 'stored', now(), $8, 'template') returning id`,
        [actor.workspaceId, check.kind, check.mime, check.filename, input.file!.bytes.length,
         createHash('sha256').update(input.file!.bytes).digest('hex'), Buffer.from(input.file!.bytes), actor.userId],
      );
      fileId = f.rows[0]!.id;
    }
    if (input.type === 'template') {
      const t = isUuid(input.templateId) ? await approvedTemplate(db, input.templateId) : null;
      if (!t?.approved) throw new WaGroupError('invalid', 'Choose an approved template.');
      templateId = t.approved.templateId;
      category = t.approved.category;
      text = '';
      // Business-started posts respect the brand's quiet hours like campaigns do.
      const pol = await messagingPolicies(db);
      if (inQuietHours(new Date(), pol.quiet))
        throw new WaGroupError('not_allowed', `It is quiet hours (${pol.quiet.start}–${pol.quiet.end} IST). Post the template after ${pol.quiet.end}.`);
    }
    const check = checkGroupPost({ type, text, templateCategory: category, windowOpen });
    if (!check.ok) throw new WaGroupError('not_allowed', check.error);
    // Billing and limits (114): the same standing campaigns respect, the frequency caps for
    // marketing posts, and the cost (Meta charges each member it reaches).
    const pricingCategory = groupPricingCategory(type, category);
    const standing = (await db.query<{ s: string }>(`select app.workspace_send_standing($1) as s`, [actor.workspaceId])).rows[0]?.s;
    if (standing === 'paused')
      throw new WaGroupError('not_allowed', 'Sending is paused for this account. If your plan is unpaid, pay in Settings → Billing and sending starts again at once.');
    if (standing === 'marketing_paused' && pricingCategory === 'group_marketing')
      throw new WaGroupError('not_allowed', 'Marketing is paused until your plan is paid (Settings → Billing). Utility templates and replies still go out.');
    if (pricingCategory === 'group_marketing') {
      const pol = await messagingPolicies(db);
      const n = await db.query<{ day: number; week: number }>(
        `select count(*) filter (where created_at > now() - interval '24 hours')::int as day, count(*)::int as week
           from wa_group_messages where group_id = $1 and direction = 'out' and pricing_category = 'group_marketing'
            and status in ('queued', 'sending', 'sent', 'delivered', 'read') and created_at > now() - interval '7 days'`,
        [groupId],
      );
      const capped = groupMarketingCapBlock({ postsLastDay: n.rows[0]!.day, postsLastWeek: n.rows[0]!.week, cap: pol.cap, weeklyCap: pol.weeklyCap });
      if (capped) throw new WaGroupError('not_allowed', capped);
    }
    const cost = await groupPostCostFacts(db, g);
    const estimate = cost.estimates[pricingCategory];
    if (cost.members === 0) throw new WaGroupError('not_allowed', 'Nobody has joined this group yet. Share the invite link first.');
    const linkIds: string[] = [];
    if (text && input.linkBase) {
      const host = new URL(input.linkBase).host;
      const map: Record<string, string> = {};
      for (const url of extractUrls(text)) {
        const slug = shortLinkSlugOf(url, host);
        if (slug) {
          const l = await db.query<{ id: string }>(`select id from custom_links where slug = $1 and deleted_at is null`, [slug]);
          if (l.rows[0]) linkIds.push(l.rows[0].id);
        } else if (input.trackLinks) {
          const made = await makeTrackedLink(db, actor, g.subject, url);
          if (made) {
            map[url] = `${input.linkBase.replace(/\/+$/, '')}/${made.slug}`;
            linkIds.push(made.id);
          }
        }
      }
      text = replaceUrls(text, map);
    }
    const m = await db.query<{ id: string }>(
      `insert into wa_group_messages (workspace_id, group_id, direction, type, body, media_file_id, template_id, status, sent_by,
                                      pricing_category, members_at_send, expected_billable, estimate_minor, markup_percent)
       values ($1, $2, 'out', $3, $4, $5, $6, 'queued', $7, $8, $9, $10, $11, $12) returning id`,
      [actor.workspaceId, groupId, type, text || null, fileId, templateId, actor.userId,
       pricingCategory, estimate.members, estimate.billableMembers, estimate.totalMinor, cost.markupPercent],
    );
    const messageId = m.rows[0]!.id;
    await recordGroupEstimate(db, actor.workspaceId, messageId, estimate);
    for (const linkId of [...new Set(linkIds)])
      await db.query(`insert into wa_group_post_links (workspace_id, message_id, link_id) values ($1, $2, $3) on conflict do nothing`, [actor.workspaceId, messageId, linkId]);
    await queueOp(db, actor.workspaceId, groupId, 'post', { messageId }, actor.userId);
    await audit(db, actor, input.reply ? 'wa_group.replied' : 'wa_group.posted', groupId, {
      message_id: messageId, type, links: linkIds.length, pricing_category: pricingCategory, members: estimate.members, estimate_minor: estimate.totalMinor,
    });
    return { messageId, members: estimate.members, estimateMinor: estimate.totalMinor };
  });
}

async function makeTrackedLink(db: Queryable, actor: Actor, subject: string, url: string): Promise<{ id: string; slug: string } | null> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const slug = newAutoSlug();
    const r = await db.query<{ id: string }>(
      `insert into custom_links (workspace_id, slug, custom_slug, name, kind, target_url, utm, destination_url, created_by)
       values ($1, $2, false, $3, 'url', $4, $5, $4, $6) on conflict (domain, slug) do nothing returning id`,
      [actor.workspaceId, slug, `Group: ${subject}`.slice(0, 80), parsed.toString(), {}, actor.userId],
    );
    if (r.rows[0]) return { id: r.rows[0].id, slug };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Invites (1:1 template with the invite link) — consented contacts only
// ---------------------------------------------------------------------------
export interface InviteResult {
  queued: number;
  skipped: Partial<Record<InviteSkip, number>>;
  /** More people matched than one click sends. */
  more: boolean;
}

export async function inviteToWaGroup(
  pool: Pool,
  actor: Actor,
  groupId: string,
  input: { templateId: string; contactIds?: string[]; segmentId?: string | null },
): Promise<InviteResult> {
  assertCan(actor.role, 'campaigns.send');
  return withWorkspace(pool, ctx(actor), async (db) => {
    if (await workspaceSuspended(db, actor.workspaceId))
      throw new WaGroupError('not_allowed', 'This account is suspended, so nothing can be sent. Contact Nudgely support.');
    const g = await loadGroup(db, groupId);
    requireActive(g);
    if (!g.invite_link || !isInviteLink(g.invite_link)) throw new WaGroupError('not_allowed', 'The group has no invite link yet. Try again in a minute.');
    const t = isUuid(input.templateId) ? await approvedTemplate(db, input.templateId) : null;
    if (!t?.approved) throw new WaGroupError('invalid', 'Choose an approved invite template.');
    const pol = await messagingPolicies(db);
    if (inQuietHours(new Date(), pol.quiet))
      throw new WaGroupError('not_allowed', `It is quiet hours (${pol.quiet.start}–${pol.quiet.end} IST). Send invites after ${pol.quiet.end}.`);
    const params: unknown[] = [];
    let where: string;
    if (input.segmentId) {
      const s = await segmentAudienceWhere(db, input.segmentId, params);
      if (!s) throw new WaGroupError('invalid', 'Choose a segment that is not archived.');
      where = s.where;
    } else {
      const ids = (input.contactIds ?? []).filter(isUuid).slice(0, GROUP_INVITE_BATCH_MAX);
      if (!ids.length) throw new WaGroupError('invalid', 'Choose who to invite.');
      params.push(ids);
      where = `c.id = any($${params.length}::uuid[])`;
    }
    params.push(groupId, GROUP_INVITE_RESEND_DAYS, pol.cap, pol.weeklyCap, GROUP_INVITE_BATCH_MAX + 1);
    const gp = params.length - 4;
    // Same gate as a marketing campaign: number, suppression, marketing consent, account holdout,
    // frequency caps; plus not already in the group and not invited in the last week. Group
    // membership itself never counts as consent.
    const rows = await db.query<{ id: string; phone: string | null; first_name: string | null; last_name: string | null; skip: InviteSkip | null }>(
      `select c.id, c.phone_e164 as phone, c.first_name, c.last_name,
              case
                when c.phone_e164 is null then 'no_phone'
                when coalesce((select k.status = 'withdrawn' from consents k where k.contact_id = c.id and k.channel = 'whatsapp' and k.purpose = 'transactional'), false) then 'opted_out'
                when exists (select 1 from contact_identities i join suppression_list s on s.address_hmac = i.value_hmac and s.channel = 'whatsapp'
                               and (s.expires_at is null or s.expires_at > now())
                              where i.contact_id = c.id and i.type = 'phone' and i.value = c.phone_e164) then 'suppressed'
                when coalesce((select k.status::text from consents k where k.contact_id = c.id and k.channel = 'whatsapp' and k.purpose = 'marketing'), '') <> 'granted' then 'no_consent'
                when ${accountHeldOutSql('c.id')} then 'held_out'
                when exists (select 1 from wa_group_participants p where p.group_id = $${gp} and p.contact_id = c.id and p.status in ('member', 'removing', 'requested')) then 'already_member'
                when exists (select 1 from wa_group_invites v where v.group_id = $${gp} and v.contact_id = c.id and v.status = 'queued'
                               and v.created_at > now() - make_interval(days => $${gp + 1}::int)) then 'invited_recently'
                when coalesce((select ($${gp + 2}::int > 0 and count(*) filter (where x.created_at > now() - interval '24 hours') >= $${gp + 2}::int)
                                   or ($${gp + 3}::int > 0 and count(*) >= $${gp + 3}::int)
                                from messages x where x.contact_id = c.id and x.channel = 'whatsapp' and x.purpose = 'marketing'
                                 and x.status in ('queued', 'sending', 'sent', 'delivered', 'read') and x.created_at > now() - interval '7 days'), false) then 'frequency_cap'
              end as skip
         from contacts c where ${LIVE_CONTACT} and (${where})
        order by c.created_at limit $${gp + 4}`,
      params,
    );
    const more = rows.rows.length > GROUP_INVITE_BATCH_MAX;
    const result: InviteResult = { queued: 0, skipped: {}, more };
    const shop = await db.query<{ name: string }>(`select name from workspaces where id = $1`, [actor.workspaceId]);
    const overrides = inviteOverrides(t.approved.draft, g.invite_link);
    for (const c of rows.rows.slice(0, GROUP_INVITE_BATCH_MAX)) {
      let skip: string | null = c.skip;
      let messageId: string | null = null;
      if (!skip) {
        const q = await queueTemplateMessage(db, actor.workspaceId, {
          templateId: t.approved.templateId,
          channelAccountId: g.channel_account_id,
          contactId: c.id,
          to: c.phone!,
          key: `group-invite:${groupId}:${c.id}:${randomUUID()}`,
          purpose: 'marketing',
          values: { firstName: c.first_name, fullName: [c.first_name, c.last_name].filter(Boolean).join(' ') || null, shopName: shop.rows[0]?.name ?? null, overrides },
          extra: { wa_group_id: groupId },
          preview: `Invite to the WhatsApp group “${g.subject}”`,
        });
        if ('id' in q) messageId = q.id;
        else skip = q.reason === 'template_values_missing' ? 'template_values_missing' : q.reason;
      }
      await db.query(
        `insert into wa_group_invites (workspace_id, group_id, contact_id, message_id, status, skip_reason, created_by) values ($1, $2, $3, $4, $5, $6, $7)`,
        [actor.workspaceId, groupId, c.id, messageId, messageId ? 'queued' : 'skipped', skip?.slice(0, 40) ?? null, actor.userId],
      );
      if (messageId) result.queued++;
      else if (skip === 'template_values_missing')
        throw new WaGroupError('invalid', 'The template has a variable we cannot fill. Use a website button to https://chat.whatsapp.com/{{1}} or a variable whose sample says “invite link”.');
      else result.skipped[(skip as InviteSkip) ?? 'no_consent'] = (result.skipped[(skip as InviteSkip) ?? 'no_consent'] ?? 0) + 1;
    }
    await audit(db, actor, 'wa_group.invites_sent', groupId, { queued: result.queued, skipped: result.skipped, template_id: t.approved.templateId });
    return result;
  });
}

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------
export interface WaGroupAnalytics {
  members: MemberPoint[];
  messagesByDay: Array<{ day: string; fromMembers: number; fromBrand: number }>;
  totals: { joins: number; leaves: number; posts: number; memberMessages: number; clicks: number; invitesSent: number; inviteJoinRate: number | null };
  posts: Array<{ id: string; text: string | null; at: Date; delivered: number; read: number; clicks: number }>;
}

export async function waGroupAnalytics(pool: Pool, actor: Actor, groupId: string, days = 30): Promise<WaGroupAnalytics | null> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(groupId)) return null;
  const n = Math.min(Math.max(Math.floor(days), 7), 180);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const g = await db.query(`select 1 from wa_groups where id = $1`, [groupId]);
    if (!g.rowCount) return null;
    const ev = await db.query<{ kind: string; occurred_at: Date }>(
      `select kind, occurred_at from wa_group_events where group_id = $1 and kind in ('joined', 'left', 'removed') order by occurred_at`,
      [groupId],
    );
    const members = membersSeries(ev.rows.map((e) => ({ at: e.occurred_at, delta: e.kind === 'joined' ? 1 : -1 })), n);
    const msgs = await db.query<{ direction: 'in' | 'out'; created_at: Date }>(
      `select direction, created_at from wa_group_messages where group_id = $1 and created_at > now() - make_interval(days => $2)`,
      [groupId, n],
    );
    const per = new Map<string, { fromMembers: number; fromBrand: number }>();
    for (const p of members) per.set(p.day, { fromMembers: 0, fromBrand: 0 });
    for (const m of msgs.rows) {
      const d = per.get(istDay(m.created_at));
      if (d) d[m.direction === 'in' ? 'fromMembers' : 'fromBrand']++;
    }
    const posts = await db.query<{ id: string; body: string | null; created_at: Date; delivered_count: number; read_count: number; clicks: number }>(
      `select m.id, m.body, m.created_at, m.delivered_count, m.read_count,
              coalesce((select count(*)::int from wa_group_post_links pl join custom_link_clicks k on k.link_id = pl.link_id
                         where pl.message_id = m.id and not k.bot_suspected and k.occurred_at >= m.created_at), 0) as clicks
         from wa_group_messages m where m.group_id = $1 and m.direction = 'out' and m.status <> 'failed'
        order by m.created_at desc limit 50`,
      [groupId],
    );
    const inv = await db.query<{ sent: number; joined: number }>(
      `select count(*)::int as sent,
              count(*) filter (where exists (select 1 from wa_group_events e where e.group_id = v.group_id and e.contact_id = v.contact_id
                                                and e.kind = 'joined' and e.occurred_at >= v.created_at))::int as joined
         from wa_group_invites v where v.group_id = $1 and v.status = 'queued'`,
      [groupId],
    );
    const counts = await db.query<{ joins: number; leaves: number; posts: number; member_messages: number }>(
      `select (select count(*)::int from wa_group_events where group_id = $1 and kind = 'joined') as joins,
              (select count(*)::int from wa_group_events where group_id = $1 and kind in ('left', 'removed')) as leaves,
              (select count(*)::int from wa_group_messages where group_id = $1 and direction = 'out' and status <> 'failed') as posts,
              (select count(*)::int from wa_group_messages where group_id = $1 and direction = 'in') as member_messages`,
      [groupId],
    );
    const c = counts.rows[0]!;
    const sent = inv.rows[0]?.sent ?? 0;
    return {
      members,
      messagesByDay: [...per.entries()].map(([day, v]) => ({ day, ...v })),
      totals: {
        joins: c.joins,
        leaves: c.leaves,
        posts: c.posts,
        memberMessages: c.member_messages,
        clicks: posts.rows.reduce((s, p) => s + p.clicks, 0),
        invitesSent: sent,
        inviteJoinRate: sent ? Math.round(((inv.rows[0]?.joined ?? 0) / sent) * 1000) / 10 : null,
      },
      posts: posts.rows.map((p) => ({ id: p.id, text: p.body, at: p.created_at, delivered: p.delivered_count, read: p.read_count, clicks: p.clicks })),
    };
  });
}

// ---------------------------------------------------------------------------
// Webhooks (as system)
// ---------------------------------------------------------------------------
async function contactFor(db: Queryable, p: GroupParticipantRef): Promise<string | null> {
  const r = await db.query<{ id: string }>(
    `select id from contacts c where ${LIVE_CONTACT} and ((c.whatsapp_bsuid is not null and c.whatsapp_bsuid = $1) or (c.phone_e164 is not null and c.phone_e164 = $2))
      order by (c.whatsapp_bsuid = $1) desc nulls last limit 1`,
    [p.userId, p.phone],
  );
  return r.rows[0]?.id ?? null;
}

async function upsertParticipant(
  db: Queryable,
  workspaceId: string,
  groupId: string,
  p: GroupParticipantRef,
  status: 'member' | 'requested' | 'left' | 'removed' | 'rejected',
  at: Date,
  extra: { displayName?: string | null; joinRequestId?: string | null } = {},
): Promise<{ id: string; contactId: string | null; was: string | null } | null> {
  const key = participantKey(p);
  if (!key) return null;
  const contactId = await contactFor(db, p);
  const prev = await db.query<{ status: string }>(`select status from wa_group_participants where group_id = $1 and member_key = $2`, [groupId, key]);
  const r = await db.query<{ id: string; contact_id: string | null }>(
    `insert into wa_group_participants (workspace_id, group_id, contact_id, member_key, phone_e164, user_id, username, display_name, status,
                                        join_request_id, joined_at, left_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, case when $9 = 'member' then $11::timestamptz end,
             case when $9 in ('left', 'removed') then $11::timestamptz end)
     on conflict (workspace_id, group_id, member_key) do update set
        contact_id = coalesce(excluded.contact_id, wa_group_participants.contact_id),
        phone_e164 = coalesce(excluded.phone_e164, wa_group_participants.phone_e164),
        user_id = coalesce(excluded.user_id, wa_group_participants.user_id),
        username = coalesce(excluded.username, wa_group_participants.username),
        display_name = coalesce(excluded.display_name, wa_group_participants.display_name),
        status = excluded.status,
        join_request_id = case when excluded.status = 'requested' then excluded.join_request_id else wa_group_participants.join_request_id end,
        joined_at = case when excluded.status = 'member' and wa_group_participants.status <> 'member' then excluded.joined_at else wa_group_participants.joined_at end,
        left_at = case when excluded.status in ('left', 'removed') then excluded.left_at when excluded.status = 'member' then null else wa_group_participants.left_at end,
        updated_at = now()
     returning id, contact_id`,
    [workspaceId, groupId, contactId, key, p.phone, p.userId, p.username, extra.displayName ?? null, status, extra.joinRequestId ?? null, at],
  );
  const row = r.rows[0]!;
  return { id: row.id, contactId: row.contact_id, was: prev.rows[0]?.status ?? null };
}

async function memberEvent(
  db: Queryable,
  workspaceId: string,
  groupId: string,
  who: { id: string; contactId: string | null },
  kind: GroupMemberEventKind,
  e: { reason?: string | null; initiatedBy?: 'participant' | 'business' | null; at: Date; evidence?: Record<string, unknown> },
) {
  await db.query(
    `insert into wa_group_events (workspace_id, group_id, participant_id, contact_id, kind, reason, initiated_by, occurred_at, evidence)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [workspaceId, groupId, who.id, who.contactId, kind, e.reason ?? null, e.initiatedBy ?? null, e.at, e.evidence ?? {}],
  );
}

async function groupByExternal(db: Queryable, externalGroupId: string | null) {
  if (!externalGroupId) return null;
  const r = await db.query<{ id: string; subject: string; channel_account_id: string }>(
    `select id, subject, channel_account_id from wa_groups where external_group_id = $1 limit 1`,
    [externalGroupId],
  );
  return r.rows[0] ?? null;
}

export type GroupApplyResult = 'applied' | 'ignored' | 'retry';

/**
 * Apply webhook events for one brand (system actor), inside one transaction. `externalAccountId`
 * is the phone number id (or WABA id) the webhook was routed by. 'retry' means a status or
 * message arrived before the post or group it belongs to was stored.
 */
export async function applyWaGroupEvents(pool: Pool, workspaceId: string, externalAccountId: string, events: GroupEvent[]): Promise<GroupApplyResult> {
  return withWorkspace(pool, sys(workspaceId), (db) => applyWaGroupEventsIn(db, workspaceId, externalAccountId, events));
}

export async function applyWaGroupEventsIn(db: Queryable, workspaceId: string, externalAccountId: string, events: GroupEvent[]): Promise<GroupApplyResult> {
  let result: GroupApplyResult = 'ignored';
  const hit = () => {
    if (result !== 'retry') result = 'applied';
  };
  for (const e of events) {
    if (e.kind === 'group_created' || e.kind === 'group_create_failed') {
      // Match on Meta's request id, else the oldest group still being created on that number with the same name.
      const r = await db.query<{ id: string }>(
        `select g.id from wa_groups g join channel_accounts a on a.id = g.channel_account_id
          where g.deleted_at is null and (
                ($1::text is not null and g.request_id = $1) or ($2::text is not null and g.external_group_id = $2)
             or (g.status = 'creating' and g.subject = $3 and (a.phone_number_id = $4 or a.waba_id = $4)))
          order by ($1::text is not null and g.request_id = $1) desc, g.created_at limit 1`,
        [e.requestId, e.groupId, e.subject, externalAccountId],
      );
      const id = r.rows[0]?.id;
      if (!id) continue;
      if (e.kind === 'group_created')
        await db.query(
          `update wa_groups set external_group_id = $2, invite_link = coalesce($3, invite_link),
                  invite_link_at = case when $3::text is not null then now() else invite_link_at end,
                  join_approval_mode = coalesce($4, join_approval_mode),
                  status = case when status = 'creating' or status = 'failed' then 'active' else status end, error = null, updated_at = now()
            where id = $1`,
          [id, e.groupId, e.inviteLink, e.joinApprovalMode],
        );
      else
        await db.query(`update wa_groups set status = 'failed', error = $2, updated_at = now() where id = $1 and status = 'creating'`, [
          id,
          groupErrorText(e.error.code, e.error.message),
        ]);
      hit();
      continue;
    }
    if (e.kind === 'group_message_status') {
      const r = await db.query(
        `update wa_group_messages set
            status = case when $2 = 'failed' then 'failed'
                          when array_position(array['queued','sending','sent','delivered','read'], status) < array_position(array['queued','sending','sent','delivered','read'], $2) then $2
                          else status end,
            delivered_count = case when $2 in ('delivered', 'read') then greatest(delivered_count, $3) else delivered_count end,
            read_count = case when $2 = 'read' then greatest(read_count, $3) else read_count end,
            error_code = case when $2 = 'failed' then $4 else error_code end,
            sent_at = coalesce(sent_at, $5)
            , billable = coalesce($6::boolean, billable),
            pricing_type = coalesce($7, pricing_type)
          where provider_message_id = $1 and direction = 'out' returning id`,
        [e.providerMessageId, e.status, e.count, e.errorCode, e.at, e.pricing?.billable ?? null, e.pricing?.type ?? null],
      );
      // What the post costs follows the members Meta reports it reached (114).
      for (const row of r.rows as Array<{ id: string }>) await recordGroupCharge(db, workspaceId, row.id);
      if (r.rowCount) hit();
      else if (Date.now() - e.at.getTime() < 10 * 60_000) result = 'retry';
      continue;
    }
    const g = await groupByExternal(db, e.groupId);
    if (!g) continue;
    switch (e.kind) {
      case 'group_deleted':
        if (e.error)
          await db.query(`update wa_groups set status = 'active', error = $2, updated_at = now() where id = $1 and status = 'deleting'`, [g.id, groupErrorText(e.error.code, e.error.message)]);
        else await db.query(`update wa_groups set status = 'deleted', deleted_at = coalesce(deleted_at, now()), updated_at = now() where id = $1`, [g.id]);
        break;
      case 'group_suspended':
      case 'group_unsuspended':
        await db.query(`update wa_groups set status = $2, updated_at = now() where id = $1 and status in ('active', 'suspended')`, [
          g.id,
          e.kind === 'group_suspended' ? 'suspended' : 'active',
        ]);
        break;
      case 'settings_updated': {
        const failed = [e.subject, e.description, e.picture].some((x) => x && !x.ok) || e.error;
        await db.query(`update wa_groups set error = $2, updated_at = now() where id = $1`, [g.id, failed ? groupErrorText(e.error?.code, e.error?.message ?? 'WhatsApp did not accept a settings change.') : null]);
        break;
      }
      case 'participants_added':
        for (const p of e.participants) {
          const who = await upsertParticipant(db, workspaceId, g.id, p, 'member', e.at);
          if (!who || who.was === 'member') continue;
          if (who.was === 'requested') await memberEvent(db, workspaceId, g.id, who, 'join_approved', { reason: e.reason, initiatedBy: 'business', at: e.at });
          // The customer's own choice to join this group: group consent only, never 1:1 marketing consent.
          await memberEvent(db, workspaceId, g.id, who, 'joined', {
            reason: e.reason ?? 'invite_link',
            initiatedBy: 'participant',
            at: e.at,
            evidence: { source: 'whatsapp_webhook', group_subject: g.subject, consent_kind: 'whatsapp_group_membership' },
          });
        }
        break;
      case 'participants_removed':
        for (const p of e.participants) {
          const status = e.initiatedBy === 'business' ? 'removed' : 'left';
          const who = await upsertParticipant(db, workspaceId, g.id, p, status, e.at);
          if (!who || who.was === 'left' || who.was === 'removed') continue;
          await memberEvent(db, workspaceId, g.id, who, status, { initiatedBy: e.initiatedBy, at: e.at, evidence: { source: 'whatsapp_webhook' } });
        }
        // A removal Meta refused: the person stays a member.
        for (const p of e.failed) {
          const key = participantKey(p);
          if (key) await db.query(`update wa_group_participants set status = 'member', updated_at = now() where group_id = $1 and member_key = $2 and status = 'removing'`, [g.id, key]);
        }
        break;
      case 'join_request': {
        const who = await upsertParticipant(db, workspaceId, g.id, e.participant, e.state === 'created' ? 'requested' : 'left', e.at, { joinRequestId: e.joinRequestId });
        if (who && !(e.state === 'created' && who.was === 'requested'))
          await memberEvent(db, workspaceId, g.id, who, e.state === 'created' ? 'join_requested' : 'join_request_revoked', { initiatedBy: 'participant', at: e.at });
        break;
      }
      case 'group_message': {
        const who = await upsertParticipant(db, workspaceId, g.id, e.from, 'member', e.at, { displayName: e.profileName });
        let fileId: string | null = null;
        if (e.media)
          fileId = await recordInboundMedia(db, workspaceId, { contactId: who?.contactId ?? null, channelAccountId: g.channel_account_id, media: e.media });
        const ins = await db.query(
          `insert into wa_group_messages (workspace_id, group_id, direction, participant_id, contact_id, sender_name, type, body, media_file_id,
                                          provider_message_id, context_provider_message_id, status, created_at)
           values ($1, $2, 'in', $3, $4, $5, $6, $7, $8, $9, $10, 'received', $11)
           on conflict (workspace_id, provider_message_id) where provider_message_id is not null do nothing`,
          [workspaceId, g.id, who?.id ?? null, who?.contactId ?? null, e.profileName, e.type, e.text, fileId, e.providerMessageId, e.contextProviderMessageId, e.at],
        );
        if (ins.rowCount) {
          if (who) await db.query(`update wa_group_participants set message_count = message_count + 1, last_message_at = greatest(coalesce(last_message_at, $2), $2) where id = $1`, [who.id, e.at]);
          // A member's message opens (or refreshes) the group's service window.
          await db.query(`update wa_groups set last_inbound_at = greatest(coalesce(last_inbound_at, $2), $2) where id = $1`, [g.id, e.at]);
        }
        break;
      }
    }
    hit();
  }
  return result;
}

// ---------------------------------------------------------------------------
// Sandbox simulation (local runs and demos)
// ---------------------------------------------------------------------------
export async function simulateWaGroupEvent(
  pool: Pool,
  actor: Actor,
  groupId: string,
  sim: { kind: 'join' | 'leave' | 'message' | 'request'; phone: string; name?: string | null; text?: string | null },
): Promise<void> {
  assertCan(actor.role, 'campaigns.send');
  const phone = sim.phone.replace(/[^\d+]/g, '');
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) throw new WaGroupError('invalid', 'Type a phone number with country code, like +919812345678.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const g = await loadGroup(db, groupId);
    if (g.provider !== 'sandbox') throw new WaGroupError('not_allowed', 'Only test groups on the sandbox number can be simulated.');
    requireActive(g);
    const p: GroupParticipantRef = { phone, userId: null, username: null, input: null };
    const at = new Date();
    if (sim.kind === 'join') {
      const n = await db.query<{ n: number }>(`select count(*)::int as n from wa_group_participants where group_id = $1 and status in ('member', 'removing')`, [groupId]);
      if ((n.rows[0]?.n ?? 0) >= GROUP_MAX_PARTICIPANTS) throw new WaGroupError('not_allowed', `The group is full (${GROUP_MAX_PARTICIPANTS} people).`);
    }
    const ev: GroupEvent =
      sim.kind === 'join'
        ? { kind: 'participants_added', groupId: g.external_group_id!, reason: 'invite_link', participants: [p], at }
        : sim.kind === 'leave'
          ? { kind: 'participants_removed', groupId: g.external_group_id!, requestId: null, initiatedBy: 'participant', participants: [p], failed: [], error: null, at }
          : sim.kind === 'request'
            ? { kind: 'join_request', groupId: g.external_group_id!, state: 'created', joinRequestId: `sbxjr${randomUUID().slice(0, 8)}`, participant: p, at }
            : {
                kind: 'group_message',
                groupId: g.external_group_id!,
                providerMessageId: `wamid.sbxin.${randomUUID()}`,
                from: p,
                profileName: sim.name?.trim().slice(0, 100) || null,
                type: 'text',
                text: (sim.text ?? '').trim().slice(0, 4096) || 'Hello!',
                media: null,
                contextProviderMessageId: null,
                at,
              };
    await applyWaGroupEventsIn(db, actor.workspaceId, '', [ev]);
  });
}

// ---------------------------------------------------------------------------
// Worker: API calls
// ---------------------------------------------------------------------------
export interface WaGroupOpsDeps {
  vault: CredentialVault;
  providerFor: (provider: string) => WhatsAppGroupsProvider;
}

export async function workspacesWithWaGroupWork(pool: Pool, limit = 500): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) =>
    (await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_wa_group_work($1)`, [limit])).rows.map((x) => x.out_workspace_id),
  );
}

interface OpRow {
  id: string;
  group_id: string;
  kind: string;
  payload: Record<string, unknown>;
  attempts: number;
}

/** Run due group operations of one brand. Each op is claimed with a lease, so two runners never double-send. */
export async function runWaGroupOps(pool: Pool, workspaceId: string, deps: WaGroupOpsDeps, limit = 25): Promise<{ done: number; failed: number; retrying: number }> {
  const out = { done: 0, failed: 0, retrying: 0 };
  const claimed = await withWorkspace(pool, sys(workspaceId), async (db) =>
    (
      await db.query<OpRow>(
        `with c as (select id from wa_group_ops where status in ('pending', 'running') and next_at <= now()
                     order by created_at limit $1 for update skip locked)
         update wa_group_ops o set status = 'running', attempts = attempts + 1, next_at = now() + make_interval(mins => $2)
           from c where o.id = c.id
         returning o.id, o.group_id, o.kind, o.payload, o.attempts`,
        [Math.min(Math.max(limit, 1), 100), OP_LEASE_MINUTES],
      )
    ).rows,
  );
  for (const op of claimed) {
    try {
      await runOne(pool, workspaceId, deps, op);
      await withWorkspace(pool, sys(workspaceId), (db) =>
        db.query(`update wa_group_ops set status = 'done', done_at = now(), last_error = null where id = $1`, [op.id]),
      );
      out.done++;
    } catch (err) {
      const pe = err instanceof ProviderError ? err : null;
      const code = pe ? (pe.providerCode === 'not_eligible' ? 'not_eligible' : pe.kind) : err instanceof WaGroupError ? 'invalid' : 'unknown';
      const text = err instanceof WaGroupError ? err.message : groupErrorText(code, null);
      const retry = (pe ? pe.retryable : !(err instanceof WaGroupError)) && op.attempts < OP_MAX_ATTEMPTS;
      await withWorkspace(pool, sys(workspaceId), async (db) => {
        await db.query(
          `update wa_group_ops set status = $2, last_error = $3, next_at = now() + make_interval(mins => $4) where id = $1`,
          [op.id, retry ? 'pending' : 'failed', `${code}: ${text}`.slice(0, 300), op.attempts * op.attempts],
        );
        if (!retry) await opFailed(db, op, code, text);
      });
      if (retry) out.retrying++;
      else out.failed++;
    }
  }
  return out;
}

async function opFailed(db: Queryable, op: OpRow, code: string, text: string) {
  if (op.kind === 'create') await db.query(`update wa_groups set status = 'failed', error = $2, updated_at = now() where id = $1 and status = 'creating'`, [op.group_id, text]);
  else if (op.kind === 'post')
    await db.query(`update wa_group_messages set status = 'failed', error_code = $2, error_text = $3 where id = $1 and status in ('queued', 'sending')`, [
      op.payload.messageId,
      code.slice(0, 60),
      text.slice(0, 300),
    ]);
  else if (op.kind === 'remove')
    await db.query(`update wa_group_participants set status = 'member', updated_at = now() where id = $1 and status = 'removing'`, [op.payload.participantId]);
  else if (op.kind === 'delete') await db.query(`update wa_groups set status = 'active', error = $2, deleted_at = null, updated_at = now() where id = $1 and status = 'deleting'`, [op.group_id, text]);
  else await db.query(`update wa_groups set error = $2, updated_at = now() where id = $1`, [op.group_id, text]);
}

async function runOne(pool: Pool, workspaceId: string, deps: WaGroupOpsDeps, op: OpRow): Promise<void> {
  const g = await withWorkspace(pool, sys(workspaceId), async (db) =>
    (
      await db.query<{ id: string; status: WaGroupStatus; subject: string; description: string; join_approval_mode: JoinApprovalMode; external_group_id: string | null; channel_account_id: string; picture_file_id: string | null }>(
        `select id, status, subject, description, join_approval_mode, external_group_id, channel_account_id, picture_file_id from wa_groups where id = $1`,
        [op.group_id],
      )
    ).rows[0],
  );
  if (!g) return;
  const acc = await sendAccount(pool, deps.vault, workspaceId, g.channel_account_id);
  if (!acc) throw new WaGroupError('invalid', 'The WhatsApp number of this group is no longer connected.');
  const provider = deps.providerFor(acc.provider);
  const sandbox = acc.provider === 'sandbox';
  const actx: AdapterContext = {
    workspaceId,
    channelAccountId: acc.id,
    requestId: randomUUID(),
    account: { wabaId: acc.wabaId, phoneNumberId: acc.phoneNumberId },
    credentials: acc.token
      ? { use: (fn) => fn(Buffer.from(acc.token!, 'utf8')) }
      : sandbox
        ? { use: (fn) => fn(Buffer.from('sandbox', 'utf8')) }
        : { use: () => Promise.reject(new ProviderError('auth_expired', false, 'token_missing')) },
  };
  const apply = (events: GroupEvent[]) => withWorkspace(pool, sys(workspaceId), (db) => applyWaGroupEventsIn(db, workspaceId, acc.phoneNumberId ?? '', events));
  const ext = g.external_group_id;
  const needExt = () => {
    if (!ext) throw new ProviderError('unknown', true, 'group_not_created_yet');
    return ext;
  };

  switch (op.kind) {
    case 'create': {
      if (ext || g.status !== 'creating') return;
      const r = await provider.createGroup(actx, { subject: g.subject, description: g.description, joinApprovalMode: g.join_approval_mode });
      await withWorkspace(pool, sys(workspaceId), (db) => db.query(`update wa_groups set request_id = $2, updated_at = now() where id = $1`, [g.id, r.requestId]));
      if (r.groupId) {
        let link = r.inviteLink ?? null;
        if (!link) link = await provider.getInviteLink(actx, r.groupId).catch(() => null);
        await apply([{ kind: 'group_created', groupId: r.groupId, requestId: r.requestId, subject: g.subject, inviteLink: link, joinApprovalMode: g.join_approval_mode, at: new Date() }]);
      }
      // A picture chosen before the group existed goes up once it does (queued as its own op).
      return;
    }
    case 'update':
      await provider.updateGroup(actx, needExt(), {
        ...(typeof op.payload.subject === 'string' ? { subject: op.payload.subject } : {}),
        ...(typeof op.payload.description === 'string' ? { description: op.payload.description } : {}),
      });
      return;
    case 'picture': {
      const fileId = String(op.payload.fileId ?? '');
      const bytes = await withWorkspace(pool, sys(workspaceId), async (db) =>
        (await db.query<{ bytes: Buffer | null }>(`select bytes from media_files where id = $1`, [isUuid(fileId) ? fileId : null])).rows[0]?.bytes ?? null,
      );
      if (!bytes) return;
      await provider.updateGroup(actx, needExt(), { picture: { bytes: new Uint8Array(bytes), mime: 'image/jpeg' } });
      return;
    }
    case 'reset_link': {
      const link = await provider.resetInviteLink(actx, needExt());
      await withWorkspace(pool, sys(workspaceId), (db) =>
        db.query(`update wa_groups set invite_link = $2, invite_link_at = now(), updated_at = now() where id = $1`, [g.id, link]),
      );
      return;
    }
    case 'remove': {
      const p = await withWorkspace(pool, sys(workspaceId), async (db) =>
        (await db.query<{ phone_e164: string | null; user_id: string | null; status: string }>(`select phone_e164, user_id, status from wa_group_participants where id = $1`, [op.payload.participantId])).rows[0],
      );
      if (!p || p.status !== 'removing') return;
      const r = await provider.removeParticipants(actx, needExt(), [{ phone: p.phone_e164, userId: p.user_id }]);
      if (sandbox)
        await apply([{ kind: 'participants_removed', groupId: ext!, requestId: r.requestId, initiatedBy: 'business', participants: [{ phone: p.phone_e164, userId: p.user_id, username: null, input: null }], failed: [], error: null, at: new Date() }]);
      return;
    }
    case 'approve':
    case 'reject': {
      const joinRequestId = String(op.payload.joinRequestId ?? '');
      const r = await provider.decideJoinRequests(actx, needExt(), op.kind, [joinRequestId]);
      if (!r.done.includes(joinRequestId)) throw new WaGroupError('invalid', 'WhatsApp did not accept the decision (the request may have been withdrawn).');
      const p = await withWorkspace(pool, sys(workspaceId), async (db) => {
        const row = (await db.query<{ id: string; contact_id: string | null; phone_e164: string | null; user_id: string | null }>(`select id, contact_id, phone_e164, user_id from wa_group_participants where id = $1`, [op.payload.participantId])).rows[0];
        if (row && op.kind === 'reject') {
          await db.query(`update wa_group_participants set status = 'rejected', updated_at = now() where id = $1 and status = 'requested'`, [row.id]);
          await memberEvent(db, workspaceId, g.id, { id: row.id, contactId: row.contact_id }, 'join_rejected', { initiatedBy: 'business', at: new Date() });
        }
        return row;
      });
      if (sandbox && op.kind === 'approve' && p)
        await apply([{ kind: 'participants_added', groupId: ext!, reason: 'invite_link', participants: [{ phone: p.phone_e164, userId: p.user_id, username: null, input: null }], at: new Date() }]);
      return;
    }
    case 'post': {
      const m = await withWorkspace(pool, sys(workspaceId), async (db) => {
        const r = await db.query<{ id: string; type: string; body: string | null; media_file_id: string | null; template_id: string | null; status: string }>(
          `update wa_group_messages set status = 'sending' where id = $1 and status in ('queued', 'sending') returning id, type, body, media_file_id, template_id, status`,
          [op.payload.messageId],
        );
        return r.rows[0];
      });
      if (!m) return;
      const groupId = needExt();
      let body: GroupMessageBody;
      if (m.type === 'text') body = { type: 'text', text: m.body ?? '', previewUrl: true };
      else if (m.type === 'template') {
        const t = await withWorkspace(pool, sys(workspaceId), async (db) => {
          const a = m.template_id ? await approvedTemplate(db, m.template_id) : null;
          const shop = await db.query<{ name: string }>(`select name from workspaces where id = $1`, [workspaceId]);
          return a?.approved ? { a: a.approved, shop: shop.rows[0]?.name ?? null } : null;
        });
        if (!t) throw new WaGroupError('invalid', 'The template is no longer approved.');
        const built = buildSendComponents(t.a.draft, { shopName: t.shop, firstName: null });
        if (built.missing.length) throw new WaGroupError('invalid', 'The template has personal variables (like a first name) that a group post cannot fill. Use a template without them.');
        const components = await resolveSendMedia(built.components, async (fileId) => {
          const f = await withWorkspace(pool, sys(workspaceId), async (db) =>
            (await db.query<{ bytes: Buffer | null; mime: string | null }>(`select bytes, mime from media_files where id = $1`, [fileId])).rows[0],
          );
          if (!f?.bytes || !f.mime) throw new WaGroupError('invalid', 'A file in the template is missing.');
          return (await provider.uploadMedia(actx, { bytes: new Uint8Array(f.bytes), mime: f.mime })).mediaId;
        });
        body = { type: 'template', templateName: t.a.name, language: t.a.language, components };
      } else {
        const f = await withWorkspace(pool, sys(workspaceId), async (db) =>
          (await db.query<{ bytes: Buffer | null; mime: string | null; filename: string | null }>(`select bytes, mime, filename from media_files where id = $1`, [m.media_file_id])).rows[0],
        );
        if (!f?.bytes || !f.mime) throw new WaGroupError('invalid', 'The file is missing.');
        const up = await provider.uploadMedia(actx, { bytes: new Uint8Array(f.bytes), mime: f.mime });
        body = { type: m.type as 'image' | 'video' | 'document' | 'audio', mediaId: up.mediaId, caption: m.body, filename: f.filename };
      }
      const sent = await provider.sendGroupMessage(actx, { groupId, body, clientReference: m.id });
      await withWorkspace(pool, sys(workspaceId), async (db) => {
        await db.query(
          `update wa_group_messages set status = 'sent', provider_message_id = $2, sent_at = now(), error_code = null, error_text = null where id = $1`,
          [m.id, sent.providerMessageId],
        );
        if (sandbox) {
          // The sandbox "delivers" to every member at once.
          await db.query(
            `update wa_group_messages set status = 'delivered',
                    delivered_count = (select count(*)::int from wa_group_participants where group_id = $2 and status = 'member') where id = $1`,
            [m.id, g.id],
          );
        }
        // Charged for members at send time until Meta reports who it reached (114).
        await recordGroupCharge(db, workspaceId, m.id);
      });
      return;
    }
    case 'delete':
      await provider.deleteGroup(actx, needExt());
      if (sandbox) await apply([{ kind: 'group_deleted', groupId: ext!, requestId: null, error: null, at: new Date() }]);
      return;
  }
}

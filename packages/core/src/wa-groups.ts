import { META_PLANNING_RATE_INR } from './campaigns';
import { messagesCostMinor } from './agency-markup';
import { metaPhoneToE164, cleanBsuid } from './meta-whatsapp';

/**
 * WhatsApp Groups for brands (Cloud API Groups, H3). Pure rules: limits, validation, webhook
 * parsing, link tracking, analytics series and the plain-words labels. No network, no SQL.
 *
 * Checked against Meta's Groups docs on 31 Dec 2026
 * (https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/):
 *  - Only an Official Business Account (blue tick) on the Cloud API can use groups. Numbers that
 *    also use the WhatsApp Business app (coexistence) cannot.
 *  - Up to 8 participants per group (overview page, checked 2 Jan 2027; Meta may raise it).
 *  - Up to 10,000 groups per business number; one Cloud API business per group.
 *  - Invite-only: people join with the group invite link. The business cannot add people.
 *  - Allowed: text, media, text and media templates. Not allowed: interactive, commerce, auth,
 *    calling, disappearing or view-once messages. Edit and delete are not supported.
 *  - Subject up to 128 characters, description up to 2048. join_approval_mode is
 *    `auto_approve` (default) or `approval_required`.
 *  - Group picture: JPEG only, up to 5 MB, square, at least 192 × 192.
 *  - Remove up to 8 participants per request.
 *  - A member's message opens a customer service window with the whole group; billable messages
 *    are charged once per member they reach.
 *  - There is no "only admins can send messages" setting in the API (moderation is removing
 *    participants and approving join requests): Update group settings takes only subject,
 *    description and picture (checked 2 Jan 2027: .../whatsapp/groups/reference).
 */

export const GROUP_MAX_PARTICIPANTS = 8;
export const GROUP_MAX_PER_NUMBER = 10_000;
export const GROUP_SUBJECT_MAX = 128;
export const GROUP_DESCRIPTION_MAX = 2048;
export const GROUP_REMOVE_BATCH_MAX = 8;
export const GROUP_PICTURE_MAX_BYTES = 5 * 1024 * 1024;
export const GROUP_PICTURE_MIN_PX = 192;
export const GROUP_TEXT_MAX = 4096;
export const GROUP_CAPTION_MAX = 1024;
/** Customer service window of a group, from the last member message: 24 h as for 1:1 (checked 2 Jan 2027: .../whatsapp/groups/pricing). */
export const GROUP_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Invites one person can get for the same group (a resend after a week is allowed). */
export const GROUP_INVITE_RESEND_DAYS = 7;
/** Most invites one click sends (the rest wait for the next click). */
export const GROUP_INVITE_BATCH_MAX = 200;

export const GROUP_PURPOSES = ['vip', 'launch', 'workshop', 'community', 'other'] as const;
export type GroupPurpose = (typeof GROUP_PURPOSES)[number];

export const GROUP_PURPOSE_INFO: Record<
  GroupPurpose,
  { label: string; hint: string; subject: string; description: string }
> = {
  vip: {
    label: 'VIP / loyalty community',
    hint: 'Your best customers get early access, member prices and a direct line to the team.',
    subject: 'VIP Club',
    description:
      'Early access, member-only prices and first look at new launches. Be kind, no spam.',
  },
  launch: {
    label: 'Launch or drop',
    hint: 'People who want to hear the moment a new product or restock goes live.',
    subject: 'Launch Drop Alerts',
    description: 'Be the first to know when the drop goes live. Naye launch sabse pehle yahin.',
  },
  workshop: {
    label: 'Workshop or course',
    hint: 'One group per batch: joining links, reminders, notes and Q&A.',
    subject: 'Workshop Batch',
    description: 'Session links, reminders and notes for this batch. Ask your questions here.',
  },
  community: {
    label: 'Community',
    hint: 'A small circle of fans who share tips and feedback.',
    subject: 'Community',
    description: 'Tips, feedback and behind-the-scenes from our team.',
  },
  other: { label: 'Something else', hint: '', subject: '', description: '' },
};

export type JoinApprovalMode = 'auto_approve' | 'approval_required';

export interface GroupInput {
  purpose: string;
  subject: string;
  description?: string | null;
  joinApprovalMode?: string | null;
}

export interface GroupDraft {
  purpose: GroupPurpose;
  subject: string;
  description: string;
  joinApprovalMode: JoinApprovalMode;
}

// Control characters (except tab/newline in descriptions) are never sent to Meta.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export function validateGroupInput(
  input: GroupInput,
): { ok: true; value: GroupDraft } | { ok: false; error: string } {
  const purpose = (GROUP_PURPOSES as readonly string[]).includes(input.purpose)
    ? (input.purpose as GroupPurpose)
    : null;
  if (!purpose) return { ok: false, error: 'Choose what the group is for.' };
  const subject = input.subject.replace(/\s+/g, ' ').trim();
  if (!subject) return { ok: false, error: 'Give the group a name.' };
  if (subject.length > GROUP_SUBJECT_MAX)
    return { ok: false, error: `Keep the name under ${GROUP_SUBJECT_MAX} characters.` };
  if (CONTROL.test(subject) || /[\r\n\t]/.test(input.subject.trim()))
    return { ok: false, error: 'The name has characters WhatsApp does not allow.' };
  const description = (input.description ?? '').replace(/\r\n/g, '\n').trim();
  if (description.length > GROUP_DESCRIPTION_MAX)
    return { ok: false, error: `Keep the description under ${GROUP_DESCRIPTION_MAX} characters.` };
  if (CONTROL.test(description))
    return { ok: false, error: 'The description has characters WhatsApp does not allow.' };
  const mode =
    input.joinApprovalMode === 'approval_required' ? 'approval_required' : 'auto_approve';
  return { ok: true, value: { purpose, subject, description, joinApprovalMode: mode } };
}

/** Reads width and height from a JPEG's start-of-frame marker; null when it is not a JPEG. */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1]!;
    if (marker === 0xff) {
      i++;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = (bytes[i + 2]! << 8) | bytes[i + 3]!;
    if (len < 2) return null;
    // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = (bytes[i + 5]! << 8) | bytes[i + 6]!;
      const width = (bytes[i + 7]! << 8) | bytes[i + 8]!;
      return width && height ? { width, height } : null;
    }
    if (marker === 0xda || marker === 0xd9) return null;
    i += 2 + len;
  }
  return null;
}

/** Meta's rules for a group picture: JPEG, up to 5 MB, square, at least 192 × 192. */
export function checkGroupPicture(
  bytes: Uint8Array,
): { ok: true; width: number } | { ok: false; error: string } {
  if (!bytes.length) return { ok: false, error: 'Choose a picture.' };
  if (bytes.length > GROUP_PICTURE_MAX_BYTES)
    return { ok: false, error: 'The picture must be 5 MB or smaller.' };
  const size = jpegSize(bytes);
  if (!size) return { ok: false, error: 'WhatsApp only takes JPG pictures for groups.' };
  if (size.width !== size.height)
    return {
      ok: false,
      error: `The picture must be square (this one is ${size.width} × ${size.height}).`,
    };
  if (size.width < GROUP_PICTURE_MIN_PX)
    return {
      ok: false,
      error: `The picture must be at least ${GROUP_PICTURE_MIN_PX} × ${GROUP_PICTURE_MIN_PX} pixels.`,
    };
  return { ok: true, width: size.width };
}

// ---------------------------------------------------------------------------
// What may be posted
// ---------------------------------------------------------------------------
export const GROUP_POST_TYPES = [
  'text',
  'image',
  'video',
  'document',
  'audio',
  'template',
] as const;
export type GroupPostType = (typeof GROUP_POST_TYPES)[number];
/** Message types Meta refuses in groups (shown in the composer's help). */
export const GROUP_BLOCKED_TYPES = [
  'interactive',
  'commerce',
  'authentication templates',
  'calls',
  'disappearing',
  'view once',
] as const;

export interface GroupPostCheck {
  type: string;
  text?: string | null;
  /** Template posts only: the template's category. */
  templateCategory?: string | null;
  /** A member wrote in the last 24 hours (the group's customer service window is open). */
  windowOpen: boolean;
}

/**
 * Whether a post may go out. Free-form text and files only inside the group's service window
 * (a member wrote in the last 24 hours); outside it, an approved text or media template.
 */
export function checkGroupPost(p: GroupPostCheck): { ok: true } | { ok: false; error: string } {
  if (!(GROUP_POST_TYPES as readonly string[]).includes(p.type))
    return {
      ok: false,
      error:
        'WhatsApp groups take text, photos, videos, documents, audio and templates only. Buttons, lists and catalogs are not allowed.',
    };
  const text = (p.text ?? '').trim();
  if (p.type === 'template') {
    if (p.templateCategory === 'authentication')
      return {
        ok: false,
        error: 'Login code (authentication) templates cannot be sent to groups.',
      };
    return { ok: true };
  }
  if (p.type === 'text' && !text) return { ok: false, error: 'Write a message first.' };
  if (p.type === 'text' && text.length > GROUP_TEXT_MAX)
    return { ok: false, error: `Keep the message under ${GROUP_TEXT_MAX} characters.` };
  if (p.type !== 'text' && text.length > GROUP_CAPTION_MAX)
    return { ok: false, error: `Keep the caption under ${GROUP_CAPTION_MAX} characters.` };
  if (!p.windowOpen)
    return {
      ok: false,
      error:
        'No member has written in the last 24 hours, so WhatsApp only allows an approved template now.',
    };
  return { ok: true };
}

export function groupWindowEndsAt(lastInboundAt: Date | null, now = new Date()): Date | null {
  if (!lastInboundAt) return null;
  const end = new Date(lastInboundAt.getTime() + GROUP_WINDOW_MS);
  return end.getTime() > now.getTime() ? end : null;
}

// ---------------------------------------------------------------------------
// Link tracking in posts (existing short links)
// ---------------------------------------------------------------------------
const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]}]/gi;

/** URLs in a post, in order, without repeats. */
export function extractUrls(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(URL_RE)) if (!out.includes(m[0])) out.push(m[0]);
  return out.slice(0, 10);
}

/** Replace each URL that has a mapping; leaves the rest. */
export function replaceUrls(text: string, map: Record<string, string>): string {
  return text.replace(URL_RE, (u) => map[u] ?? u);
}

/** The short link's ending if `url` is one of our short links on `linkHost` (https://go.x/diwali → diwali). */
export function shortLinkSlugOf(url: string, linkHost: string | null | undefined): string | null {
  if (!linkHost) return null;
  try {
    const u = new URL(url);
    if (u.host.toLowerCase() !== linkHost.toLowerCase()) return null;
    const slug = u.pathname.replace(/^\/+|\/+$/g, '');
    return /^[A-Za-z0-9_-]{1,64}$/.test(slug) ? slug : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Consent: joining a group is its own kind of consent
// ---------------------------------------------------------------------------
/**
 * Membership events we keep (append-only). A `joined` event with reason `invite_link` is the
 * customer's own choice to be in that one group: it is recorded as group consent and never
 * counts as marketing consent for 1:1 messages.
 */
export const GROUP_MEMBER_EVENTS = [
  'joined',
  'left',
  'removed',
  'join_requested',
  'join_request_revoked',
  'join_approved',
  'join_rejected',
] as const;
export type GroupMemberEventKind = (typeof GROUP_MEMBER_EVENTS)[number];
export const GROUP_CONSENT_KIND = 'whatsapp_group_membership';
export const GROUP_CONSENT_NOTE =
  'Joining a group with its invite link is the customer’s own choice for that group only. It is recorded as group membership consent and never counts as permission for 1:1 marketing messages.';

// ---------------------------------------------------------------------------
// Invites (1:1 template with the invite link)
// ---------------------------------------------------------------------------
export type InviteSkip =
  | 'no_phone'
  | 'suppressed'
  | 'no_consent'
  | 'held_out'
  | 'frequency_cap'
  | 'already_member'
  | 'invited_recently'
  | 'opted_out';
export const INVITE_SKIP_LABEL: Record<InviteSkip, string> = {
  no_phone: 'No WhatsApp number',
  suppressed: 'On the do-not-message list',
  no_consent: 'Has not agreed to promotional messages',
  held_out: 'In your holdout group',
  frequency_cap: 'Already got the most promotional messages allowed this week',
  already_member: 'Already in the group',
  invited_recently: `Invited in the last ${GROUP_INVITE_RESEND_DAYS} days`,
  opted_out: 'Opted out of WhatsApp',
};

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------
export interface GroupParticipantRef {
  /** E.164 phone when Meta sends one (it may be left out for users with a username). */
  phone: string | null;
  /** Business-scoped user id (BSUID); Meta asks to identify participants by this. */
  userId: string | null;
  username: string | null;
  /** What we sent in a remove request (phone digits or user id), echoed back by Meta. */
  input: string | null;
}

export interface GroupWebhookError {
  code: string | null;
  message: string;
}

export type GroupEvent =
  | {
      kind: 'group_created';
      groupId: string;
      requestId: string | null;
      subject: string | null;
      inviteLink: string | null;
      joinApprovalMode: JoinApprovalMode | null;
      at: Date;
    }
  | {
      kind: 'group_create_failed';
      groupId: string | null;
      requestId: string | null;
      subject: string | null;
      error: GroupWebhookError;
      at: Date;
    }
  | {
      kind: 'group_deleted';
      groupId: string;
      requestId: string | null;
      error: GroupWebhookError | null;
      at: Date;
    }
  | {
      kind: 'participants_added';
      groupId: string;
      reason: string | null;
      participants: GroupParticipantRef[];
      at: Date;
    }
  | {
      kind: 'participants_removed';
      groupId: string;
      requestId: string | null;
      initiatedBy: 'business' | 'participant';
      participants: GroupParticipantRef[];
      failed: GroupParticipantRef[];
      error: GroupWebhookError | null;
      at: Date;
    }
  | {
      kind: 'join_request';
      groupId: string;
      state: 'created' | 'revoked';
      joinRequestId: string;
      participant: GroupParticipantRef;
      at: Date;
    }
  | {
      kind: 'settings_updated';
      groupId: string;
      requestId: string | null;
      subject: { text: string | null; ok: boolean } | null;
      description: { text: string | null; ok: boolean } | null;
      picture: { ok: boolean } | null;
      error: GroupWebhookError | null;
      at: Date;
    }
  | { kind: 'group_suspended' | 'group_unsuspended'; groupId: string; at: Date }
  | {
      kind: 'group_message';
      groupId: string;
      providerMessageId: string;
      from: GroupParticipantRef;
      profileName: string | null;
      type: string;
      text: string | null;
      media: {
        kind: string;
        id: string;
        mime: string | null;
        filename: string | null;
        sha256: string | null;
        voice: boolean;
      } | null;
      contextProviderMessageId: string | null;
      at: Date;
    }
  | {
      kind: 'group_message_status';
      groupId: string | null;
      providerMessageId: string;
      status: 'sent' | 'delivered' | 'read' | 'failed';
      /** How many members this webhook covers (delivered and read come aggregated). */
      count: number;
      errorCode: string | null;
      /** Meta's pricing object, when this status carries one (delivered or read). */
      pricing: { billable: boolean | null; type: string | null; category: string | null } | null;
      at: Date;
    };

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : null;
const at = (v: unknown): Date => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : new Date();
};
const clip = (v: string | null, n: number) => (v ? v.slice(0, n) : null);
const groupIdOk = (v: string | null): string | null =>
  v && /^[A-Za-z0-9@._:-]{3,128}$/.test(v) ? v : null;

/** True when a `messages`-field message is a group message (it carries group_id). */
export function isGroupMessage(m: unknown): boolean {
  return groupIdOk(str(obj(m)?.group_id)) !== null;
}
/** True when a `messages`-field status is about a group message. */
export function isGroupStatus(s: unknown): boolean {
  return str(obj(s)?.recipient_type) === 'group';
}

export const GROUP_WEBHOOK_FIELDS = [
  'group_lifecycle_update',
  'group_participants_update',
  'group_settings_update',
  'group_status_update',
] as const;
export type GroupWebhookField = (typeof GROUP_WEBHOOK_FIELDS)[number];

/**
 * The items of one group webhook change: `value.groups[]` (checked 2 Jan 2027:
 * .../whatsapp/groups/webhooks), or the value itself as a fallback.
 */
export function groupWebhookItems(value: unknown): Obj[] {
  const v = obj(value);
  if (!v) return [];
  const list = arr(v.groups)
    .map(obj)
    .filter((x): x is Obj => x !== null);
  if (list.length) return list;
  return str(v.group_id) || str(v.type) ? [v] : [];
}

function participant(p: unknown): GroupParticipantRef | null {
  const o = obj(p);
  if (!o) return null;
  const phone = metaPhoneToE164(str(o.wa_id) ?? undefined);
  const userId = cleanBsuid(str(o.user_id) ?? undefined) ?? null;
  const input = clip(str(o.input), 128);
  if (!phone && !userId && !input) return null;
  return { phone, userId, username: clip(str(o.username), 100), input };
}
const participants = (v: unknown) =>
  arr(v)
    .map(participant)
    .filter((x): x is GroupParticipantRef => x !== null);

function firstError(...lists: unknown[]): GroupWebhookError | null {
  for (const l of lists) {
    const e = obj(arr(l)[0]);
    if (e) {
      const d = str(obj(e.error_data)?.details);
      return {
        code: str(e.code),
        message: (d ?? str(e.message) ?? str(e.title) ?? 'Error').slice(0, 300),
      };
    }
  }
  return null;
}

function settingPart(v: unknown): { text: string | null; ok: boolean } | null {
  const o = obj(v);
  if (!o) return null;
  return {
    text: clip(str(o.text), GROUP_DESCRIPTION_MAX),
    ok: o.update_successful !== false && !arr(o.errors).length,
  };
}

/** One group webhook item (group_lifecycle_update and friends) → events. Unknown shapes give []. */
export function parseGroupUpdate(field: string, item: unknown): GroupEvent[] {
  const g = obj(item);
  if (!g) return [];
  const type = str(g.type);
  const groupId = groupIdOk(str(g.group_id));
  const when = at(g.timestamp);
  const requestId = clip(str(g.request_id), 200);
  if (field === 'group_lifecycle_update' && type === 'group_create') {
    const error = firstError(g.errors);
    if (error)
      return [
        {
          kind: 'group_create_failed',
          groupId,
          requestId,
          subject: clip(str(g.subject), GROUP_SUBJECT_MAX),
          error,
          at: when,
        },
      ];
    if (!groupId) return [];
    const link = str(g.invite_link);
    const mode = str(g.join_approval_mode);
    return [
      {
        kind: 'group_created',
        groupId,
        requestId,
        subject: clip(str(g.subject), GROUP_SUBJECT_MAX),
        inviteLink: link && isInviteLink(link) ? link : null,
        joinApprovalMode: mode === 'approval_required' || mode === 'auto_approve' ? mode : null,
        at: when,
      },
    ];
  }
  if (!groupId) return [];
  if (field === 'group_lifecycle_update' && type === 'group_delete')
    return [{ kind: 'group_deleted', groupId, requestId, error: firstError(g.errors), at: when }];
  if (field === 'group_participants_update') {
    if (type === 'group_participants_add')
      return [
        {
          kind: 'participants_added',
          groupId,
          reason: clip(str(g.reason), 60),
          participants: participants(g.added_participants),
          at: when,
        },
      ];
    if (type === 'group_participants_remove')
      return [
        {
          kind: 'participants_removed',
          groupId,
          requestId,
          initiatedBy: str(g.initiated_by) === 'business' ? 'business' : 'participant',
          participants: participants(g.removed_participants),
          failed: participants(g.failed_participants),
          error: firstError(g.errors, obj(arr(g.failed_participants)[0])?.errors),
          at: when,
        },
      ];
    if (type === 'group_join_request_created' || type === 'group_join_request_revoked') {
      const id = clip(str(g.join_request_id), 200);
      const p = participant(g);
      if (!id || !p) return [];
      return [
        {
          kind: 'join_request',
          groupId,
          state: type.endsWith('created') ? 'created' : 'revoked',
          joinRequestId: id,
          participant: p,
          at: when,
        },
      ];
    }
  }
  if (field === 'group_settings_update' && type === 'group_settings_update') {
    const pic = obj(g.profile_picture);
    return [
      {
        kind: 'settings_updated',
        groupId,
        requestId,
        subject: settingPart(g.group_subject),
        description: settingPart(g.group_description),
        picture: pic ? { ok: pic.update_successful !== false && !arr(pic.errors).length } : null,
        error: firstError(g.errors),
        at: when,
      },
    ];
  }
  if (
    field === 'group_status_update' &&
    (type === 'group_suspend' || type === 'group_suspend_cleared')
  )
    return [
      {
        kind: type === 'group_suspend' ? 'group_suspended' : 'group_unsuspended',
        groupId,
        at: when,
      },
    ];
  return [];
}

const MEDIA_TYPES = ['image', 'video', 'audio', 'document', 'sticker'];

/** A group message from the `messages` field (with its contacts[]) → one event. */
export function parseGroupMessage(message: unknown, contacts: unknown[] = []): GroupEvent | null {
  const m = obj(message);
  const groupId = groupIdOk(str(m?.group_id));
  const id = clip(str(m?.id), 200);
  if (!m || !groupId || !id) return null;
  const userId = cleanBsuid(str(m.from_user_id) ?? undefined) ?? null;
  const phone = metaPhoneToE164(str(m.from) ?? undefined);
  const contact = contacts
    .map(obj)
    .find(
      (c) =>
        c &&
        ((userId && str(c.user_id) === userId) ||
          (phone && metaPhoneToE164(str(c.wa_id) ?? undefined) === phone)),
    );
  const type = str(m.type) ?? 'unknown';
  let text: string | null = null;
  let media: Extract<GroupEvent, { kind: 'group_message' }>['media'] = null;
  if (type === 'text') text = str(obj(m.text)?.body);
  else if (MEDIA_TYPES.includes(type)) {
    const md = obj(m[type]);
    const mid = str(md?.id);
    text = str(md?.caption);
    if (mid)
      media = {
        kind: type,
        id: mid,
        mime: str(md?.mime_type),
        filename: str(md?.filename),
        sha256: str(md?.sha256),
        voice: md?.voice === true,
      };
  } else if (type === 'reaction') text = str(obj(m.reaction)?.emoji);
  else if (type === 'button') text = str(obj(m.button)?.text);
  return {
    kind: 'group_message',
    groupId,
    providerMessageId: id,
    from: { phone, userId, username: clip(str(obj(contact?.profile)?.username), 100), input: null },
    profileName: clip(str(obj(contact?.profile)?.name), 100),
    type: type.slice(0, 30),
    text: clip(text, GROUP_TEXT_MAX),
    media,
    contextProviderMessageId: clip(str(obj(m.context)?.id), 200),
    at: at(m.timestamp),
  };
}

/** A status object's `pricing` ({ billable, pricing_model, type, category }), or null. */
function groupStatusPricing(
  v: unknown,
): { billable: boolean | null; type: string | null; category: string | null } | null {
  const p = obj(v);
  if (!p) return null;
  const type = clip(str(p.type), 60);
  const billable =
    typeof p.billable === 'boolean'
      ? p.billable
      : type === 'free_group_customer_service'
        ? false
        : type === 'regular'
          ? true
          : null;
  return { billable, type, category: clip(str(p.category), 40) };
}

/** Status objects of group messages, aggregated per message and status. */
export function parseGroupStatuses(statuses: unknown[]): GroupEvent[] {
  const byKey = new Map<string, Extract<GroupEvent, { kind: 'group_message_status' }>>();
  for (const s of statuses) {
    const o = obj(s);
    if (!o || !isGroupStatus(o)) continue;
    const id = clip(str(o.id), 200);
    const status = str(o.status);
    if (
      !id ||
      (status !== 'sent' && status !== 'delivered' && status !== 'read' && status !== 'failed')
    )
      continue;
    const key = `${id}:${status}`;
    const pricing = groupStatusPricing(o.pricing);
    const cur = byKey.get(key);
    if (cur) {
      cur.count++;
      if (!cur.pricing && pricing) cur.pricing = pricing;
      continue;
    }
    const err = obj(arr(o.errors)[0]);
    byKey.set(key, {
      kind: 'group_message_status',
      groupId: groupIdOk(str(o.recipient_id)),
      providerMessageId: id,
      status,
      count: 1,
      errorCode: err ? str(err.code) : null,
      pricing,
      at: at(o.timestamp),
    });
  }
  return [...byKey.values()];
}

/** A routed group slice (see routeMetaWebhook) → events. */
export function parseGroupSlice(slice: unknown): GroupEvent[] {
  const s = obj(slice);
  if (!s) return [];
  if (s.type === 'group_update') return parseGroupUpdate(str(s.field) ?? '', s.item);
  if (s.type === 'group_message') {
    const e = parseGroupMessage(s.message, arr(s.contacts));
    return e ? [e] : [];
  }
  if (s.type === 'group_status') return parseGroupStatuses(arr(s.statuses));
  return [];
}

export function isGroupSlice(slice: unknown): boolean {
  const t = obj(slice)?.type;
  return t === 'group_update' || t === 'group_message' || t === 'group_status';
}

/** https://chat.whatsapp.com/<code> only. */
export function isInviteLink(v: string): boolean {
  return /^https:\/\/chat\.whatsapp\.com\/[A-Za-z0-9_-]{6,64}$/.test(v);
}

/** Key we store a participant under: the BSUID when Meta sends one, else the phone. */
export function participantKey(p: Pick<GroupParticipantRef, 'phone' | 'userId'>): string | null {
  return p.userId ? `u:${p.userId}` : p.phone ? `p:${p.phone}` : null;
}

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------
const IST_MS = 330 * 60_000;
export const istDay = (d: Date): string =>
  new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);

export interface MemberPoint {
  day: string;
  members: number;
  joins: number;
  leaves: number;
}

/**
 * Members at the end of each IST day for the last `days` days, from join and leave events
 * (`delta` +1 for a join, −1 for a leave or removal). Days before the window seed the start.
 */
export function membersSeries(
  events: Array<{ at: Date; delta: 1 | -1 }>,
  days: number,
  now = new Date(),
): MemberPoint[] {
  const n = Math.min(Math.max(Math.floor(days), 1), 366);
  const keys: string[] = [];
  for (let i = n - 1; i >= 0; i--) keys.push(istDay(new Date(now.getTime() - i * 86_400_000)));
  const first = keys[0]!;
  let members = 0;
  const per = new Map<string, { joins: number; leaves: number }>();
  for (const e of events) {
    const d = istDay(e.at);
    if (d < first) {
      members += e.delta;
      continue;
    }
    const p = per.get(d) ?? { joins: 0, leaves: 0 };
    if (e.delta > 0) p.joins++;
    else p.leaves++;
    per.set(d, p);
  }
  return keys.map((day) => {
    const p = per.get(day) ?? { joins: 0, leaves: 0 };
    members = Math.max(0, members + p.joins - p.leaves);
    return { day, members, joins: p.joins, leaves: p.leaves };
  });
}

/** Plain words for a Meta Groups error code (checked 2 Jan 2027: .../whatsapp/groups/error-codes). */
export function groupErrorText(code: string | null | undefined, fallback?: string | null): string {
  switch (code) {
    case 'not_eligible':
    case '131215':
      return 'Groups need an Official Business Account (blue tick) on the Cloud API. Ask Meta for the blue tick first.';
    case 'group_full':
    case '131204':
      return `The group is full (${GROUP_MAX_PARTICIPANTS} people).`;
    case 'auth_expired':
      return 'The WhatsApp access token stopped working. Reconnect the number in Settings → Channels.';
    case 'rate_limited':
    case '131208':
      return 'WhatsApp is busy. We will try again in a minute.';
    case '131211':
      return `This number already has the most groups WhatsApp allows (${GROUP_MAX_PER_NUMBER.toLocaleString('en-IN')}). Delete a group you no longer use.`;
    case '131214':
      return 'WhatsApp has paused group creation for this number because of too many marketing messages sent in service windows over the past 7 days. Try again later.';
    case '131207':
      return 'WhatsApp suspended this group for breaking its policies.';
    default:
      return fallback?.trim()
        ? fallback.trim().slice(0, 300)
        : 'WhatsApp could not do this. Try again in a few minutes.';
  }
}

/**
 * Template values that carry the invite link. A website button whose URL is
 * https://chat.whatsapp.com/{{1}} gets the group's code; a body or header variable whose sample
 * (or fallback) mentions "invite" gets the whole link. Meta's own "group invite link" template from
 * the Template Library is NOT filled this way: it takes a body parameter
 * `{ type: 'group_id', group_id }` that Meta turns into the link (checked 2 Jan 2027:
 * .../whatsapp/groups/reference). Sending that template needs group_id parameter support in
 * the template send path, which we do not have yet.
 */
export function inviteOverrides(
  draft: {
    buttons: Array<{ type: string; url?: string }>;
    variables: Record<string, { fallback?: string; sample?: string } | undefined>;
  },
  inviteLink: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isInviteLink(inviteLink)) return out;
  const code = inviteLink.slice('https://chat.whatsapp.com/'.length);
  draft.buttons.forEach((b, i) => {
    if (b.type === 'url' && b.url && /\{\{\s*1\s*\}\}/.test(b.url))
      out[`button.${i}.1`] = /chat\.whatsapp\.com\/\{\{/.test(b.url) ? code : inviteLink;
  });
  for (const [slot, spec] of Object.entries(draft.variables))
    if (
      !slot.startsWith('button.') &&
      /invite/i.test(`${spec?.sample ?? ''} ${spec?.fallback ?? ''}`)
    )
      out[slot] = inviteLink;
  return out;
}

// ---------------------------------------------------------------------------
// What a group post costs (migration 114)
// ---------------------------------------------------------------------------
/**
 * Meta's Groups pricing (checked 31 Dec 2026,
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/pricing):
 *  - Charged once per member a billable message is DELIVERED to (5 members reached = 5 charges).
 *  - Rates are the same as 1:1 per-message rates. Categories: group_marketing (templates, always
 *    billable), group_utility (templates; from 1 Oct 2026 billable even inside the group's service
 *    window, before that free inside it), group_service (free-form text and files; from 1 Oct 2026
 *    free only while the number is inside its 1,000-a-month service free tier, shared with 1:1
 *    service messages; before that free inside the window).
 *  - Group utility messages get no volume-tier discounts.
 *  - Status webhooks carry `pricing` ({ billable, pricing_model, type, category }); `type` is
 *    `regular` for billable and `free_group_customer_service` for free deliveries.
 *  - Delivered and read statuses come as one aggregated webhook holding several status objects
 *    (one per member reached; checked 2 Jan 2027: .../whatsapp/groups/webhooks); `delivered` may be skipped when a
 *    member reads at once, so read counts as reached too.
 */
export type GroupPricingCategory = 'group_marketing' | 'group_utility' | 'group_service';
export const GROUP_PRICING_CATEGORIES: readonly GroupPricingCategory[] = [
  'group_marketing',
  'group_utility',
  'group_service',
];
/** Service (free-form) deliveries free per number per month, shared with 1:1 service messages. */
export const SERVICE_FREE_TIER_PER_MONTH = 1000;
/** When Meta's 1 Oct 2026 rules start (utility billable in the window, service free tier). */
export const GROUP_PRICING_2026_10 = new Date('2026-09-30T18:30:00Z'); // 1 Oct 2026, 00:00 IST
/**
 * Planning rate for a service message past the free tier, in INR. Meta's INR rate card is not on
 * the docs pages we can read; we plan with the utility rate until checked [VERIFY] — not in
 * public docs as of 2 Jan 2027 (the rate card is a download linked from .../whatsapp/pricing).
 */
export const SERVICE_PLANNING_RATE_INR = META_PLANNING_RATE_INR.utility;

export function groupPricingCategory(
  type: string,
  templateCategory?: string | null,
): GroupPricingCategory {
  if (type !== 'template') return 'group_service';
  return templateCategory === 'marketing' ? 'group_marketing' : 'group_utility';
}

/** Planning rate per delivered member in INR (before any agency markup). */
export function groupRateInr(category: GroupPricingCategory): number {
  if (category === 'group_marketing') return META_PLANNING_RATE_INR.marketing;
  if (category === 'group_utility') return META_PLANNING_RATE_INR.utility;
  return SERVICE_PLANNING_RATE_INR;
}

export interface GroupCostInput {
  category: GroupPricingCategory;
  members: number;
  /** A member wrote in the last 24 hours. */
  windowOpen: boolean;
  /** Service deliveries this number already used this month (group and 1:1). */
  serviceUsedThisMonth: number;
  /** Agency per-message markup in percent (E6), 0 when none. */
  markupPercent: number;
  at?: Date;
}

export interface GroupCostEstimate {
  category: GroupPricingCategory;
  members: number;
  /** Members whose delivery is expected to be charged. */
  billableMembers: number;
  perMemberInr: number;
  /** Meta's part, in paise. */
  metaMinor: number;
  /** The agency's markup on top, in paise (0 without an agency). */
  markupMinor: number;
  totalMinor: number;
}

/** What a post to `members` people is expected to cost under Meta's rules at `at`. */
export function estimateGroupPostCost(i: GroupCostInput): GroupCostEstimate {
  const at = i.at ?? new Date();
  const members = Math.max(0, Math.floor(i.members));
  const after = at.getTime() >= GROUP_PRICING_2026_10.getTime();
  let billable = members;
  if (i.category === 'group_utility' && !after && i.windowOpen) billable = 0;
  if (i.category === 'group_service') {
    if (!after)
      billable = 0; // free-form only goes out inside the window, which was free
    else {
      const freeLeft = Math.max(
        0,
        SERVICE_FREE_TIER_PER_MONTH - Math.max(0, i.serviceUsedThisMonth),
      );
      billable = Math.max(0, members - freeLeft);
    }
  }
  const rate = groupRateInr(i.category);
  const metaMinor = messagesCostMinor(rate, billable, 0);
  const totalMinor = messagesCostMinor(rate, billable, i.markupPercent);
  return {
    category: i.category,
    members,
    billableMembers: billable,
    perMemberInr: rate,
    metaMinor,
    markupMinor: totalMinor - metaMinor,
    totalMinor,
  };
}

/** "About ₹4.32 to send to 5 members" (or free). */
export function groupCostLine(e: Pick<GroupCostEstimate, 'members' | 'totalMinor'>): string {
  const who = `${e.members} member${e.members === 1 ? '' : 's'}`;
  if (e.totalMinor <= 0) return `Free to send to ${who}`;
  const rupees = (e.totalMinor / 100).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `About ₹${rupees} to send to ${who}`;
}

export interface GroupChargeInput {
  category: GroupPricingCategory;
  membersAtSend: number;
  /** Members reached so far (delivered or read status objects); null when none reported yet. */
  reached: number | null;
  /** From the webhook's pricing object: false = free (free_group_customer_service). */
  billable: boolean | null;
  /** What we expected to charge per member at post time (0 when expected free). */
  expectedBillableMembers: number;
  markupPercent: number;
  failed: boolean;
}

/**
 * What a sent post actually costs: members reached (from delivered/read statuses) when Meta has
 * reported any, otherwise members at send time. Meta's own `pricing.billable` wins over our guess.
 */
export function groupPostCharge(i: GroupChargeInput): {
  members: number;
  metaMinor: number;
  totalMinor: number;
} {
  // Meta charges per member actually reached, so reported deliveries win over the send-time count.
  const members = i.reached !== null && i.reached > 0 ? i.reached : Math.max(0, i.membersAtSend);
  if (i.failed && !(i.reached && i.reached > 0)) return { members: 0, metaMinor: 0, totalMinor: 0 };
  let billableMembers: number;
  if (i.billable === false) billableMembers = 0;
  else if (i.billable === true) billableMembers = members;
  else
    billableMembers = Math.min(
      members,
      i.membersAtSend > 0 ? Math.round((members * i.expectedBillableMembers) / i.membersAtSend) : 0,
    );
  const rate = groupRateInr(i.category);
  return {
    members,
    metaMinor: messagesCostMinor(rate, billableMembers, 0),
    totalMinor: messagesCostMinor(rate, billableMembers, i.markupPercent),
  };
}

/**
 * Marketing posts to one group count against the brand's frequency caps (per 24 hours and per 7
 * days), like a marketing message to each member would. Null when the post may go out.
 */
export function groupMarketingCapBlock(i: {
  postsLastDay: number;
  postsLastWeek: number;
  cap: number;
  weeklyCap: number;
}): string | null {
  if (i.cap > 0 && i.postsLastDay >= i.cap)
    return `This group already got ${i.postsLastDay} marketing post${i.postsLastDay === 1 ? '' : 's'} today, your limit per customer (Settings → Sending). Post again tomorrow.`;
  if (i.weeklyCap > 0 && i.postsLastWeek >= i.weeklyCap)
    return `This group already got ${i.postsLastWeek} marketing posts this week, your weekly limit per customer (Settings → Sending).`;
  return null;
}

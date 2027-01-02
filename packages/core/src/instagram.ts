/**
 * Instagram Direct and comment-to-DM (BUILD-PLAN C1, doc 07 §2 "Instagram DM").
 *
 * Meta's Instagram API with Instagram Login: one webhook (object "instagram") per professional
 * account carries direct messages (`entry[].messaging[]`) and comments (`entry[].changes[]`,
 * field "comments"). Rules we follow (checked 2 Jan 2027: developers.facebook.com/docs/instagram-platform
 * instagram-api-with-instagram-login/messaging-api and /private-replies):
 *
 * - A business may message someone only after they wrote first, inside 24 hours of their last
 *   message. A person on the team may answer up to 7 days later with the HUMAN_AGENT tag.
 * - A comment on a post or reel may get ONE private reply (a DM sent to the comment id) within
 *   7 days. It does not open the 24-hour window: only their answer does.
 * - No cold outreach and no bulk sends on Instagram.
 */

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : undefined;

export const INSTAGRAM_WINDOW_MS = 24 * 60 * 60 * 1000;
export const INSTAGRAM_HUMAN_AGENT_MS = 7 * 24 * 60 * 60 * 1000;
export const INSTAGRAM_PRIVATE_REPLY_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Instagram text messages are capped at 1000 bytes of UTF-8, not characters (checked 2 Jan 2027:
 * .../instagram-api-with-instagram-login/messaging-api). Hindi letters take 3 bytes each.
 */
export const INSTAGRAM_TEXT_MAX = 1000;

/** Size of a text as Instagram counts it (UTF-8 bytes). */
export function instagramTextBytes(text: string): number {
  return new TextEncoder().encode(text).length;
}
export const INSTAGRAM_ID = /^\d{5,30}$/;

export interface InstagramRouteSlice {
  /** The brand's Instagram professional account id (routes to the workspace). */
  externalAccountId: string;
  dedupeKey: string;
  topic: 'messages' | 'comments' | 'reads' | 'reactions' | 'postbacks';
  slice: Obj;
}

/** One webhook POST → one slice per message, comment, read or reaction (each deduped on its own). */
export function routeInstagramWebhook(payload: unknown): InstagramRouteSlice[] {
  const out: InstagramRouteSlice[] = [];
  const root = obj(payload);
  if (!root || root.object !== 'instagram') return out;
  for (const e of arr(root.entry)) {
    const entry = obj(e);
    const account = str(entry?.id);
    if (!account) continue;
    for (const m of arr(entry?.messaging)) {
      const ev = obj(m);
      if (!ev) continue;
      const message = obj(ev.message);
      const postback = obj(ev.postback);
      const read = obj(ev.read);
      const reaction = obj(ev.reaction);
      if (message && str(message.mid))
        out.push({
          externalAccountId: account,
          dedupeKey: `ig:msg:${str(message.mid)}`,
          topic: 'messages',
          slice: { type: 'message', event: ev },
        });
      else if (postback && str(postback.mid))
        out.push({
          externalAccountId: account,
          dedupeKey: `ig:pb:${str(postback.mid)}`,
          topic: 'postbacks',
          slice: { type: 'postback', event: ev },
        });
      else if (read && str(read.mid))
        out.push({
          externalAccountId: account,
          dedupeKey: `ig:read:${str(read.mid)}`,
          topic: 'reads',
          slice: { type: 'read', event: ev },
        });
      else if (reaction && str(reaction.mid))
        out.push({
          externalAccountId: account,
          dedupeKey: `ig:react:${str(reaction.mid)}:${str(reaction.action) ?? 'react'}:${str(ev.timestamp) ?? ''}`,
          topic: 'reactions',
          slice: { type: 'reaction', event: ev },
        });
    }
    for (const c of arr(entry?.changes)) {
      const change = obj(c);
      const value = obj(change?.value);
      if (!value || (change?.field !== 'comments' && change?.field !== 'live_comments')) continue;
      const id = str(value.id);
      if (id)
        out.push({
          externalAccountId: account,
          dedupeKey: `ig:comment:${id}`,
          topic: 'comments',
          slice: {
            type: 'comment',
            live: change.field === 'live_comments',
            value,
            time: entry?.time ?? null,
          },
        });
    }
  }
  return out;
}

export type InstagramEvent =
  | {
      kind: 'message';
      /** The customer's Instagram-scoped id (IGSID). */
      from: string;
      mid: string;
      text: string | null;
      /** Attachment kinds and links (image, video, audio, file, share, story_mention, ig_reel ...). */
      attachments: Array<{ type: string; url: string | null }>;
      quickReplyPayload: string | null;
      replyToMid: string | null;
      /** A story they replied to (their reply is the text). */
      storyUrl: string | null;
      at: Date;
    }
  | { kind: 'echo'; to: string; mid: string; text: string | null; at: Date }
  | {
      kind: 'postback';
      from: string;
      mid: string;
      title: string | null;
      payload: string | null;
      at: Date;
    }
  | { kind: 'read'; from: string; mid: string; at: Date }
  | {
      kind: 'reaction';
      from: string;
      mid: string;
      emoji: string | null;
      removed: boolean;
      at: Date;
    }
  | {
      kind: 'comment';
      commentId: string;
      from: string | null;
      username: string | null;
      text: string;
      mediaId: string | null;
      mediaType: string | null;
      parentId: string | null;
      live: boolean;
      at: Date;
    }
  | { kind: 'ignore'; reason: string };

const when = (ms: unknown): Date => {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return new Date();
  // Messaging timestamps are milliseconds; change `time` is seconds.
  return new Date(n < 1e12 ? n * 1000 : n);
};

/** Turns a stored slice into an event; `account` is the brand's own Instagram id. */
export function parseInstagramSlice(slice: unknown, account: string): InstagramEvent {
  const s = obj(slice);
  if (!s) return { kind: 'ignore', reason: 'malformed' };
  if (s.type === 'comment') {
    const v = obj(s.value);
    const id = str(v?.id);
    if (!v || !id) return { kind: 'ignore', reason: 'malformed' };
    const from = obj(v.from);
    const fromId = str(from?.id) ?? null;
    // Our own replies under the post come back as comments too.
    if (fromId && fromId === account) return { kind: 'ignore', reason: 'own_comment' };
    const media = obj(v.media);
    return {
      kind: 'comment',
      commentId: id,
      from: fromId,
      username: str(from?.username) ?? null,
      text: (str(v.text) ?? '').slice(0, 2200),
      mediaId: str(media?.id) ?? null,
      mediaType: str(media?.media_product_type) ?? null,
      parentId: str(v.parent_id) ?? null,
      live: s.live === true,
      at: when(s.time),
    };
  }
  const ev = obj(s.event);
  if (!ev) return { kind: 'ignore', reason: 'malformed' };
  const sender = str(obj(ev.sender)?.id);
  const recipient = str(obj(ev.recipient)?.id);
  const at = when(ev.timestamp);
  if (s.type === 'message') {
    const m = obj(ev.message)!;
    const mid = str(m.mid)!;
    if (m.is_deleted === true) return { kind: 'ignore', reason: 'deleted' };
    const text = str(m.text)?.slice(0, 4096) ?? null;
    if (m.is_echo === true || sender === account) {
      if (!recipient) return { kind: 'ignore', reason: 'malformed' };
      return { kind: 'echo', to: recipient, mid, text, at };
    }
    if (!sender) return { kind: 'ignore', reason: 'malformed' };
    const attachments = arr(m.attachments)
      .map((a) => obj(a))
      .filter((a): a is Obj => Boolean(a))
      .map((a) => ({ type: str(a.type) ?? 'file', url: str(obj(a.payload)?.url) ?? null }));
    const replyTo = obj(m.reply_to);
    return {
      kind: 'message',
      from: sender,
      mid,
      text,
      attachments,
      quickReplyPayload: str(obj(m.quick_reply)?.payload)?.slice(0, 256) ?? null,
      replyToMid: str(replyTo?.mid) ?? null,
      storyUrl: str(obj(replyTo?.story)?.url) ?? null,
      at,
    };
  }
  if (!sender || sender === account) return { kind: 'ignore', reason: 'own_event' };
  if (s.type === 'postback') {
    const p = obj(ev.postback)!;
    return {
      kind: 'postback',
      from: sender,
      mid: str(p.mid)!,
      title: str(p.title) ?? null,
      payload: str(p.payload)?.slice(0, 256) ?? null,
      at,
    };
  }
  if (s.type === 'read') return { kind: 'read', from: sender, mid: str(obj(ev.read)!.mid)!, at };
  if (s.type === 'reaction') {
    const r = obj(ev.reaction)!;
    return {
      kind: 'reaction',
      from: sender,
      mid: str(r.mid)!,
      emoji: str(r.emoji) ?? null,
      removed: r.action === 'unreact',
      at,
    };
  }
  return { kind: 'ignore', reason: 'unknown_type' };
}

/** A short text for the inbox when a message has no words ("Photo", "Shared a post" ...). */
export function instagramAttachmentLabel(type: string): string {
  switch (type) {
    case 'image':
      return 'Photo';
    case 'video':
      return 'Video';
    case 'audio':
      return 'Voice message';
    case 'share':
    case 'ig_post':
      return 'Shared a post';
    case 'ig_reel':
    case 'reel':
      return 'Shared a reel';
    case 'story_mention':
      return 'Mentioned you in their story';
    case 'animated_image':
      return 'GIF';
    default:
      return 'Attachment';
  }
}

export interface InstagramReplyWindow {
  open: boolean;
  /** Past 24 hours, inside 7 days: a person on the team may still answer (HUMAN_AGENT tag). */
  humanAgent: boolean;
  endsAt: Date | null;
}

/** Whether we may write to them now, from the time of their last message. */
export function instagramReplyWindow(
  lastInboundAt: Date | null,
  now = new Date(),
): InstagramReplyWindow {
  if (!lastInboundAt) return { open: false, humanAgent: false, endsAt: null };
  const age = now.getTime() - lastInboundAt.getTime();
  if (age < INSTAGRAM_WINDOW_MS)
    return {
      open: true,
      humanAgent: false,
      endsAt: new Date(lastInboundAt.getTime() + INSTAGRAM_HUMAN_AGENT_MS),
    };
  if (age < INSTAGRAM_HUMAN_AGENT_MS)
    return {
      open: true,
      humanAgent: true,
      endsAt: new Date(lastInboundAt.getTime() + INSTAGRAM_HUMAN_AGENT_MS),
    };
  return { open: false, humanAgent: false, endsAt: null };
}

export function canPrivateReply(commentAt: Date, live: boolean, now = new Date()): boolean {
  // Live comments can only be answered during the broadcast; we treat them as answerable for an hour.
  const limit = live ? 60 * 60 * 1000 : INSTAGRAM_PRIVATE_REPLY_MS;
  return now.getTime() - commentAt.getTime() < limit;
}

// ---------------------------------------------------------------------------
// Comment-to-DM rules
// ---------------------------------------------------------------------------
export const COMMENT_MATCH_MODES = ['keyword', 'any'] as const;
export type CommentMatchMode = (typeof COMMENT_MATCH_MODES)[number];

export const COMMENT_RULE_LIMITS = {
  rules: 30,
  keywords: 20,
  keywordLength: 40,
  posts: 50,
  dmText: INSTAGRAM_TEXT_MAX,
  publicReplies: 5,
  publicReplyLength: 300,
  name: 80,
  buttonTitle: 20,
} as const;

export interface CommentRule {
  id: string;
  name: string;
  active: boolean;
  /** 'keyword': the comment must contain one of the keywords; 'any': every comment. */
  match: CommentMatchMode;
  keywords: string[];
  /** Posts or reels this applies to; empty means all. */
  mediaIds: string[];
  /** The private reply (a DM) sent to the commenter. */
  dmText: string;
  /** Optional link button under the DM. */
  buttonTitle: string | null;
  buttonUrl: string | null;
  /** Public replies under the comment, picked in turn; empty means none. */
  publicReplies: string[];
}

/** Lower case, accents and extra spaces removed, so "PRICE?" matches "price". */
export function normalizeCommentText(t: string): string {
  return t
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function keywordHit(text: string, keyword: string): boolean {
  const k = normalizeCommentText(keyword);
  if (!k) return false;
  // Whole words for plain words ("link" does not match "linked"); emoji and symbols anywhere.
  if (/^[\p{L}\p{N} ]+$/u.test(k)) {
    const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^\\p{L}\\p{N}])${esc}($|[^\\p{L}\\p{N}])`, 'u').test(text);
  }
  return text.includes(k);
}

/** The first active rule this comment triggers (rules in their saved order), or null. */
export function matchCommentRule<R extends CommentRule>(
  rules: R[],
  c: { text: string; mediaId: string | null; parentId?: string | null },
): R | null {
  // Replies inside a thread are conversations between people, not new requests.
  if (c.parentId) return null;
  const text = normalizeCommentText(c.text);
  for (const r of rules) {
    if (!r.active) continue;
    if (r.mediaIds.length && (!c.mediaId || !r.mediaIds.includes(c.mediaId))) continue;
    if (r.match === 'any') return r;
    if (r.keywords.some((k) => keywordHit(text, k))) return r;
  }
  return null;
}

/** Fill {{username}} in a reply. */
export function fillCommentReply(text: string, vars: { username: string | null }): string {
  return text
    .replace(/\{\{\s*username\s*\}\}/gi, vars.username ? `@${vars.username}` : 'there')
    .trim();
}

export type CommentRuleInput = Partial<Omit<CommentRule, 'id'>>;

/** Validate and tidy a rule from a form. Returns the clean rule or a message for the person. */
export function cleanCommentRule(
  input: CommentRuleInput,
): { ok: true; rule: Omit<CommentRule, 'id'> } | { ok: false; message: string } {
  const L = COMMENT_RULE_LIMITS;
  const name = (input.name ?? '').trim().slice(0, L.name);
  if (!name) return { ok: false, message: 'Give the rule a name.' };
  const match: CommentMatchMode = input.match === 'any' ? 'any' : 'keyword';
  const keywords = [
    ...new Set(
      (input.keywords ?? [])
        .map((k) => k.trim().replace(/\s+/g, ' ').slice(0, L.keywordLength))
        .filter(Boolean),
    ),
  ].slice(0, L.keywords);
  if (match === 'keyword' && !keywords.length)
    return { ok: false, message: 'Add at least one keyword, such as "price" or "link".' };
  const mediaIds = [
    ...new Set((input.mediaIds ?? []).map((m) => m.trim()).filter((m) => INSTAGRAM_ID.test(m))),
  ].slice(0, L.posts);
  if ((input.mediaIds ?? []).some((m) => m.trim() && !INSTAGRAM_ID.test(m.trim())))
    return { ok: false, message: 'Post ids are long numbers. Leave it empty for all posts.' };
  const dmText = (input.dmText ?? '').replace(/\r\n/g, '\n').trim();
  if (!dmText) return { ok: false, message: 'Write the message they get in their DMs.' };
  if (instagramTextBytes(dmText) > L.dmText)
    return {
      ok: false,
      message: `The message is too long for Instagram (${L.dmText} bytes: about ${L.dmText} English or ${Math.floor(L.dmText / 3)} Hindi characters). Shorten it.`,
    };
  const buttonTitle = (input.buttonTitle ?? '').trim() || null;
  const buttonUrl = (input.buttonUrl ?? '').trim() || null;
  if (buttonTitle && buttonTitle.length > L.buttonTitle)
    return { ok: false, message: `Keep the button text under ${L.buttonTitle} characters.` };
  if (Boolean(buttonTitle) !== Boolean(buttonUrl))
    return { ok: false, message: 'A button needs both its text and a link.' };
  if (buttonUrl && !/^https:\/\/[^\s]+\.[^\s]+$/i.test(buttonUrl))
    return { ok: false, message: 'The button link must start with https://.' };
  const publicReplies = (input.publicReplies ?? [])
    .map((p) => p.trim())
    .filter(Boolean)
    .slice(0, L.publicReplies);
  if (publicReplies.some((p) => p.length > L.publicReplyLength))
    return {
      ok: false,
      message: `Keep each public reply under ${L.publicReplyLength} characters.`,
    };
  return {
    ok: true,
    rule: {
      name,
      active: input.active !== false,
      match,
      keywords: match === 'any' ? [] : keywords,
      mediaIds,
      dmText,
      buttonTitle,
      buttonUrl,
      publicReplies,
    },
  };
}

/** How a rule reads in a list: 'Comments with "price" or "link" on 2 posts'. */
export function describeCommentRule(
  r: Pick<CommentRule, 'match' | 'keywords' | 'mediaIds'>,
): string {
  const what =
    r.match === 'any'
      ? 'Every comment'
      : `Comments with ${r.keywords.map((k) => `“${k}”`).join(' or ')}`;
  const where = r.mediaIds.length
    ? ` on ${r.mediaIds.length === 1 ? '1 post' : `${r.mediaIds.length} posts`}`
    : ' on any post';
  return what + where;
}

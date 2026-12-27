/**
 * Phone app (BUILD-PLAN C10): pairing codes, device tokens, the JSON shapes of the phone API
 * (/api/mobile/*), and native push messages. The app imports these types only (`import type`),
 * so nothing here may depend on Node.
 */

// ---------------------------------------------------------------------------
// Pairing and tokens
// ---------------------------------------------------------------------------

/** Crockford base32 without I, L, O, U: easy to read aloud and type. */
export const PAIR_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const PAIR_CODE_LENGTH = 8;
/** A pairing code works once, for this long. */
export const PAIR_CODE_TTL_SECONDS = 5 * 60;
/** A phone stays signed in while used at least this often… */
export const MOBILE_IDLE_DAYS = 30;
/** …and at most this long before linking again. */
export const MOBILE_MAX_DAYS = 90;
export const MOBILE_MAX_DEVICES = 10;
export const MOBILE_TOKEN_PREFIX = 'nmt_';

/** "ab12-cd34" or "AB12CD34" → "AB12CD34"; null if it cannot be a code. Common misreads are fixed. */
export function normalizePairCode(raw: string): string | null {
  const s = raw.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (s.length !== PAIR_CODE_LENGTH) return null;
  for (const ch of s) if (!PAIR_ALPHABET.includes(ch)) return null;
  return s;
}

/** "AB12CD34" → "AB12-CD34". */
export const formatPairCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

/** Code from random bytes (one byte per character; 256 is a multiple of 32, so no bias). */
export function pairCodeFromBytes(bytes: Uint8Array): string {
  if (bytes.length < PAIR_CODE_LENGTH) throw new Error('need 8 random bytes');
  let out = '';
  for (let i = 0; i < PAIR_CODE_LENGTH; i++) out += PAIR_ALPHABET[bytes[i]! % 32];
  return out;
}

/** What the QR code on Settings → Phone app holds. */
export function pairLink(serverUrl: string, code: string): string {
  return `nudgely://pair?server=${encodeURIComponent(serverUrl.replace(/\/+$/, ''))}&code=${code}`;
}

/** Reads a scanned QR code (or a pasted link). Only https servers, or http on a local address for testing. */
export function parsePairLink(text: string): { server: string; code: string } | null {
  let u: URL;
  try {
    u = new URL(text.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'nudgely:') return null;
  const code = normalizePairCode(u.searchParams.get('code') ?? '');
  const server = normalizeServerUrl(u.searchParams.get('server') ?? '');
  return code && server ? { server, code } : null;
}

/** "app.nudgely.in" → "https://app.nudgely.in"; null when not usable. */
export function normalizeServerUrl(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  if (!/^[a-z]+:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash) return null;
  const local =
    /^(localhost|127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/.test(
      u.hostname,
    );
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
}

/** "Bearer nmt_…" → the token, or null. */
export function parseMobileToken(authorization: string | null | undefined): string | null {
  const m = /^Bearer (nmt_[A-Za-z0-9_-]{43})$/.exec(authorization ?? '');
  return m ? m[1]! : null;
}

export const MOBILE_PLATFORMS = ['ios', 'android', 'web'] as const;
export type MobilePlatform = (typeof MOBILE_PLATFORMS)[number];

/** Expo push tokens look like ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]. */
export function isExpoPushToken(t: string): boolean {
  return /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,200}\]$/.test(t);
}

// ---------------------------------------------------------------------------
// Phone API shapes (JSON; dates are ISO strings)
// ---------------------------------------------------------------------------

export interface MobileErrorBody {
  error: {
    code:
      | 'unauthorized'
      | 'forbidden'
      | 'not_found'
      | 'invalid'
      | 'rate_limited'
      | 'conflict'
      | 'server_error';
    message: string;
  };
}

export interface MobileBrand {
  slug: string;
  name: string;
  role: string;
  /** The role may reply in the inbox. */
  canReply: boolean;
}

export interface MobileMe {
  user: { id: string; name: string | null; email: string };
  brands: MobileBrand[];
  session: { id: string; device: string; expiresAt: string };
}

/** POST /api/mobile/pair  { code, device, platform, appVersion? } → */
export interface MobilePairResponse extends MobileMe {
  token: string;
}

export interface MobileHome {
  brand: { slug: string; name: string };
  /** Taking chats now (inbox switch). */
  available: boolean;
  counts: {
    mine: number;
    unassigned: number;
    waiting: number;
    overdue: number;
    needsHuman: number;
  };
  /** Today in the brand's time zone. */
  today: { received: number; replied: number; orders: number; revenueInr: number };
}

export const MOBILE_FILTERS = ['mine', 'unassigned', 'waiting', 'all', 'closed'] as const;
export type MobileFilter = (typeof MOBILE_FILTERS)[number];

export interface MobileConversation {
  contactId: string;
  name: string | null;
  /** Masked unless the role may see phone numbers. */
  phone: string | null;
  channel: 'whatsapp' | 'instagram';
  lastAt: string;
  lastText: string | null;
  lastFromUs: boolean;
  unread: number;
  windowEndsAt: string | null;
  needsHuman: boolean;
  assignee: { userId: string; name: string } | null;
  closed: boolean;
  overdue: boolean;
}

export type MobileMessage =
  | {
      kind: 'out';
      id: string;
      at: string;
      text: string | null;
      /** Template name when it was a template. */
      template: string | null;
      status: string;
      /** Who sent it: a teammate, the AI assistant, a campaign, a journey… */
      source: string;
      problem: string | null;
    }
  | {
      kind: 'in';
      id: string;
      at: string;
      text: string | null;
      hidden: boolean;
      button: string | null;
      media: string | null;
    }
  | { kind: 'note'; id: string; at: string; text: string; author: string | null }
  | { kind: 'event'; id: string; at: string; text: string };

export interface MobileChat {
  contact: { id: string; name: string | null; phone: string | null; optedOut: boolean };
  window: { open: boolean; endsAt: string | null };
  assignee: { userId: string; name: string } | null;
  closed: boolean;
  /** Oldest first. */
  messages: MobileMessage[];
  /** Pass as ?before= to load older messages; null when there are none. */
  olderCursor: string | null;
  canReply: boolean;
}

export interface MobileSavedReply {
  id: string;
  title: string;
  body: string;
}

export interface MobileMember {
  userId: string;
  name: string;
  available: boolean;
}

// Routes (all JSON, Authorization: Bearer nmt_… except /pair):
//   POST   /api/mobile/pair                                   → MobilePairResponse
//   GET    /api/mobile/me                                     → MobileMe
//   DELETE /api/mobile/session                                → { ok: true }   (sign out this phone)
//   GET    /api/mobile/w/:slug/home                           → MobileHome
//   GET    /api/mobile/w/:slug/conversations?filter=&q=       → { conversations: MobileConversation[] }
//   GET    /api/mobile/w/:slug/conversations/:id?before=      → MobileChat
//   POST   /api/mobile/w/:slug/conversations/:id/reply        { text }            → { ok: true, messageId }
//   POST   /api/mobile/w/:slug/conversations/:id/assign       { userId | null }   → { ok: true }   ("me" allowed)
//   POST   /api/mobile/w/:slug/conversations/:id/close        { closed }          → { ok: true }
//   POST   /api/mobile/w/:slug/conversations/:id/notes        { text }            → { ok: true }
//   GET    /api/mobile/w/:slug/saved-replies                  → { replies: MobileSavedReply[] }
//   GET    /api/mobile/w/:slug/members                        → { members: MobileMember[] }
//   POST   /api/mobile/w/:slug/availability                   { available }       → { ok: true }
//   PUT    /api/mobile/w/:slug/push                           { token }           → { ok: true }   (Expo push token)
//   DELETE /api/mobile/w/:slug/push                           → { ok: true }
//   GET    /api/mobile/w/:slug/push                           → { on: boolean }

// ---------------------------------------------------------------------------
// Native push (Expo push service)
// ---------------------------------------------------------------------------

export interface ExpoPushMessage {
  to: string;
  title: string;
  body: string;
  sound: 'default';
  priority: 'high';
  channelId: string;
  /** The app opens this chat on tap. */
  data: { slug: string; contactId: string | null; url: string; kind: string };
}

/** Web push payload → Expo message. `url` is the web path; the app reads slug and contact from it. */
export function expoPushMessage(
  to: string,
  p: { title: string; body: string; url: string; tag?: string },
): ExpoPushMessage {
  const m = /^\/w\/([a-z0-9-]+)\/inbox(?:\/calls)?(?:\?(?:.*&)?c=([0-9a-f-]{36}))?/.exec(p.url);
  const isCall = (p.tag ?? '').startsWith('call');
  return {
    to,
    title: p.title.slice(0, 100),
    body: p.body.slice(0, 240),
    sound: 'default',
    priority: 'high',
    channelId: isCall ? 'calls' : 'messages',
    data: {
      slug: m?.[1] ?? '',
      contactId: m?.[2] ?? null,
      url: p.url,
      kind: isCall ? 'call' : 'message',
    },
  };
}

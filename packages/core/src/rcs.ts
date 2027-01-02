import { SMS_TOKENS, SMS_TOKEN_KEYS, fillSms, type SmsPurpose } from './sms';

/**
 * RCS Business Messaging (BUILD-PLAN C2, part 2). RCS is an upgrade of an SMS: an SMS template can
 * carry a rich card (title, text, picture, up to 4 buttons). When the customer's phone has RCS, the
 * card goes out through Google's RBM API (which Jio, Airtel and Vi build on); when it does not, or
 * the card is not delivered within the wait, the plain DLT SMS goes instead.
 *
 * API facts (developers.google.com/business-communications/rcs-business-messaging):
 * - send: POST /v1/phones/{E.164}/agentMessages?messageId=&agentId=, body contentMessage.richCard.standaloneCard
 * - card title ≤ 200, description ≤ 2000, ≤ 4 suggestions, suggestion text ≤ 25, URLs http(s) ≤ 2048
 * - ttl 6 s – 15 days; on expiry Google revokes the message and sends TTL_EXPIRATION_REVOKED
 * - capability check: GET /v1/phones/{E.164}/capabilities?requestId=&agentId=, 404 = not reachable
 * - webhook: Pub/Sub-style envelope (message.data base64), X-Goog-Signature = base64 HMAC-SHA512(clientToken, data)
 */
export const RCS_LIMITS = {
  title: 200,
  description: 2000,
  buttons: 4,
  buttonText: 25,
  url: 2048,
  /** How long to wait for the card before sending the SMS instead. */
  waitSeconds: { min: 60, max: 3600, default: 300 },
} as const;

export const RCS_IMAGE_HEIGHTS = ['SHORT', 'MEDIUM', 'TALL'] as const;
export type RcsImageHeight = (typeof RCS_IMAGE_HEIGHTS)[number];

export type RcsButton =
  { kind: 'url'; text: string; url: string } | { kind: 'reply'; text: string };

export interface RcsCard {
  title: string;
  description: string;
  imageUrl?: string;
  imageHeight?: RcsImageHeight;
  buttons: RcsButton[];
}

const TOKEN_RE = /\{\{\s*([a-z_]+)\s*\}\}/g;
const urlLike = (v: string) => /^https:\/\/[^\s]+$/i.test(v) || /^\{\{\s*[a-z_]+\s*\}\}$/.test(v);

/** Check a card the brand wrote (tokens allowed in title, text and button links). */
export function cleanRcsCard(
  raw: unknown,
): { ok: true; value: RcsCard } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'The RCS card is empty.' };
  const r = raw as Record<string, unknown>;
  const title = String(r.title ?? '').trim();
  const description = String(r.description ?? '').trim();
  if (!title) return { ok: false, error: 'Give the RCS card a title.' };
  if (title.length > RCS_LIMITS.title)
    return { ok: false, error: `The card title is longer than ${RCS_LIMITS.title} characters.` };
  if (description.length > RCS_LIMITS.description)
    return {
      ok: false,
      error: `The card text is longer than ${RCS_LIMITS.description} characters.`,
    };
  for (const k of [...title.matchAll(TOKEN_RE), ...description.matchAll(TOKEN_RE)].map(
    (m) => m[1]!,
  ))
    if (!(SMS_TOKEN_KEYS as string[]).includes(k))
      return { ok: false, error: `Unknown field {{${k}}} in the RCS card.` };
  const card: RcsCard = { title, description, buttons: [] };
  const img = String(r.imageUrl ?? '').trim();
  if (img) {
    if (!/^https:\/\/[^\s]+$/i.test(img) || img.length > RCS_LIMITS.url)
      return { ok: false, error: 'The picture must be a public https:// link.' };
    card.imageUrl = img;
    card.imageHeight = (RCS_IMAGE_HEIGHTS as readonly string[]).includes(String(r.imageHeight))
      ? (r.imageHeight as RcsImageHeight)
      : 'MEDIUM';
  }
  const buttons = Array.isArray(r.buttons) ? r.buttons : [];
  if (buttons.length > RCS_LIMITS.buttons)
    return { ok: false, error: `A card can have at most ${RCS_LIMITS.buttons} buttons.` };
  for (const b of buttons) {
    const x = (b ?? {}) as Record<string, unknown>;
    const text = String(x.text ?? '').trim();
    if (!text) continue;
    if (text.length > RCS_LIMITS.buttonText)
      return {
        ok: false,
        error: `Button text "${text}" is longer than ${RCS_LIMITS.buttonText} characters.`,
      };
    if (x.kind === 'url') {
      const url = String(x.url ?? '').trim();
      if (!urlLike(url) || url.length > RCS_LIMITS.url)
        return {
          ok: false,
          error: `The link for "${text}" must start with https:// or be one link field, like {{tracking_url}}.`,
        };
      const tok = url.match(/^\{\{\s*([a-z_]+)\s*\}\}$/)?.[1];
      if (tok && (SMS_TOKENS as Record<string, { dlt: string }>)[tok]?.dlt !== '{#url#}')
        return { ok: false, error: `{{${tok}}} is not a link field.` };
      card.buttons.push({ kind: 'url', text, url });
    } else card.buttons.push({ kind: 'reply', text });
  }
  return { ok: true, value: card };
}

/** Fill the card's fields; links in buttons must be filled, or the button is dropped. */
export function fillRcsCard(
  card: RcsCard,
  values: Partial<Record<string, string | null | undefined>>,
): { card: RcsCard; missing: string[] } {
  const t = fillSms(card.title, values);
  const d = fillSms(card.description, values);
  const buttons: RcsButton[] = [];
  for (const b of card.buttons) {
    if (b.kind === 'reply') buttons.push(b);
    else {
      const u = fillSms(b.url, values);
      if (!u.missing.length && /^https?:\/\//i.test(u.text)) buttons.push({ ...b, url: u.text });
    }
  }
  return {
    card: { ...card, title: t.text, description: d.text, buttons },
    missing: [...new Set([...t.missing, ...d.missing])],
  };
}

/** Sample values, for previews. */
export function sampleRcsCard(card: RcsCard, brand?: string): RcsCard {
  return fillRcsCard(
    card,
    Object.fromEntries(
      SMS_TOKEN_KEYS.map((k) => [k, k === 'brand_name' && brand ? brand : SMS_TOKENS[k].sample]),
    ),
  ).card;
}

/** Postback data for a reply button: lets the webhook tell which button was tapped. */
export const rcsPostback = (i: number, text: string) =>
  `nudgely:${i}:${text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .slice(0, 40)}`;

/** The RBM AgentMessage body for a card (or plain text when there is no card). */
export function rbmAgentMessage(
  content: { card: RcsCard } | { text: string },
  opts: { purpose: SmsPurpose; ttlSeconds: number },
): Record<string, unknown> {
  const ttl = Math.min(Math.max(Math.round(opts.ttlSeconds), 6), 15 * 24 * 3600);
  const base = {
    messageTrafficType: opts.purpose === 'marketing' ? 'PROMOTION' : 'TRANSACTION',
    ttl: `${ttl}s`,
  };
  if ('text' in content) return { ...base, contentMessage: { text: content.text.slice(0, 3072) } };
  const c = content.card;
  const suggestions = c.buttons.map((b, i) =>
    b.kind === 'url'
      ? {
          action: {
            text: b.text,
            postbackData: rcsPostback(i, b.text),
            openUrlAction: { url: b.url },
          },
        }
      : { reply: { text: b.text, postbackData: rcsPostback(i, b.text) } },
  );
  const cardContent: Record<string, unknown> = { title: c.title, description: c.description };
  if (c.imageUrl)
    cardContent.media = {
      height: c.imageHeight ?? 'MEDIUM',
      contentInfo: { fileUrl: c.imageUrl, forceRefresh: false },
    };
  if (suggestions.length) cardContent.suggestions = suggestions;
  return {
    ...base,
    contentMessage: { richCard: { standaloneCard: { cardOrientation: 'VERTICAL', cardContent } } },
  };
}

export type RbmEvent =
  | {
      kind: 'status';
      agentId: string;
      phone: string;
      messageId: string;
      status: 'delivered' | 'read' | 'revoked';
      eventId: string;
      at: Date;
    }
  | {
      /** The user tapped Unsubscribe in their messaging app: withdraws SMS/RCS offers consent. */
      kind: 'unsubscribe';
      agentId: string;
      phone: string;
      messageId: string;
      eventId: string;
      at: Date;
    }
  | {
      kind: 'reply';
      agentId: string;
      phone: string;
      messageId: string;
      text: string;
      postback: string | null;
      at: Date;
    }
  | { kind: 'ignored'; agentId: string | null; reason: string };

const OPT_OUT = /^\s*(stop|unsubscribe|opt[\s-]?out|band karo|bandh)\s*[.!]*\s*$/i;
export const isRcsOptOut = (text: string) => OPT_OUT.test(text);

/**
 * One decoded RBM webhook payload (the JSON inside message.data). Field names follow the RBM
 * reference: user messages and user events carry senderPhoneNumber, messageId, agentId, eventType,
 * eventId, sendTime, text, suggestionResponse.postbackData; server events such as
 * TTL_EXPIRATION_REVOKED carry phoneNumber instead of senderPhoneNumber (checked 2 Jan 2027:
 * developers.google.com/business-communications/rcs-business-messaging/guides/build/events and
 * reference/rest/v1/ServerEvent). An UNSUBSCRIBE user event is an opt-out, like replying STOP;
 * SUBSCRIBE is ignored (consent is only given through the brand's own opt-in).
 */
export function parseRbmPayload(raw: unknown): RbmEvent {
  if (!raw || typeof raw !== 'object')
    return { kind: 'ignored', agentId: null, reason: 'not_object' };
  const p = raw as Record<string, unknown>;
  const agentId = typeof p.agentId === 'string' ? p.agentId : null;
  const phone =
    typeof p.senderPhoneNumber === 'string'
      ? p.senderPhoneNumber
      : typeof p.phoneNumber === 'string'
        ? p.phoneNumber
        : '';
  const messageId = typeof p.messageId === 'string' ? p.messageId : '';
  const at =
    typeof p.sendTime === 'string' && !Number.isNaN(Date.parse(p.sendTime))
      ? new Date(p.sendTime)
      : new Date();
  if (!agentId) return { kind: 'ignored', agentId, reason: 'no_agent' };
  if (p.eventType === 'UNSUBSCRIBE') {
    if (!phone) return { kind: 'ignored', agentId, reason: 'event_unsubscribe' };
    return {
      kind: 'unsubscribe',
      agentId,
      phone,
      messageId,
      eventId: typeof p.eventId === 'string' ? p.eventId : `${phone}:unsubscribe:${at.getTime()}`,
      at,
    };
  }
  if (typeof p.eventType === 'string') {
    const status = (
      { DELIVERED: 'delivered', READ: 'read', TTL_EXPIRATION_REVOKED: 'revoked' } as const
    )[p.eventType as 'READ'];
    if (!status || !messageId)
      return { kind: 'ignored', agentId, reason: `event_${p.eventType.toLowerCase()}` };
    return {
      kind: 'status',
      agentId,
      phone,
      messageId,
      status,
      eventId: typeof p.eventId === 'string' ? p.eventId : `${messageId}:${status}`,
      at,
    };
  }
  const sr = p.suggestionResponse as Record<string, unknown> | undefined;
  if (sr && typeof sr === 'object')
    return {
      kind: 'reply',
      agentId,
      phone,
      messageId,
      text: typeof sr.text === 'string' ? sr.text : '',
      postback: typeof sr.postbackData === 'string' ? sr.postbackData : null,
      at,
    };
  if (typeof p.text === 'string')
    return { kind: 'reply', agentId, phone, messageId, text: p.text, postback: null, at };
  return { kind: 'ignored', agentId, reason: 'unknown_payload' };
}

/** An RBM agent id as Google issues it, e.g. rose_co_xyz_agent@rbm.goog. */
export const RBM_AGENT_ID = /^[a-z0-9_.-]{3,100}@rbm\.goog$/;

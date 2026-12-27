/**
 * Reader for the WhatsApp app's "Export chat" text file (E8 move-in). Handles the formats Indian
 * phones produce:
 *
 *   Android, 12 hour:  12/03/24, 9:41 pm - Asha Rao: Hello
 *   Android, 24 hour:  12/03/2024, 21:41 - Asha Rao: Hello
 *   iPhone:            [12/03/24, 9:41:05 PM] Asha Rao: Hello   (often with U+200E marks)
 *
 * Dates are day-first unless the file can only be month-first (a "month" above 12 in the first
 * position), times may use a narrow no-break space before am/pm, a line without a date belongs
 * to the message above it, and lines without an author ("Messages and calls are end-to-end
 * encrypted…") are system lines. Times in the file are the phone's local time; India (UTC+5:30)
 * unless told otherwise.
 */
export type ChatMediaKind =
  'image' | 'video' | 'audio' | 'sticker' | 'document' | 'contact' | 'other';

export interface ChatExportMessage {
  /** Position in the file (0-based), stable for de-duplication. */
  index: number;
  at: Date;
  author: string | null;
  text: string;
  system: boolean;
  /** A photo, voice note, etc. `filename` is set when the export included the file. */
  media: { kind: ChatMediaKind; filename: string | null } | null;
  deleted: boolean;
}

export interface ParsedChatExport {
  messages: ChatExportMessage[];
  /** People who wrote messages, in order of first appearance. */
  authors: string[];
  dateOrder: 'dmy' | 'mdy';
  platform: 'android' | 'ios';
  /** Lines before the first dated line (not part of any message). */
  skippedLines: number;
}

export class ChatExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChatExportError';
  }
}

export const CHAT_EXPORT_MAX_MESSAGES = 100_000;
const BODY_MAX = 65_536;

// Invisible direction marks and the BOM; WhatsApp sprinkles U+200E through iPhone exports.
const INVISIBLE = /[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const SPACE = '[\\s\\u00A0\\u202F]';
const HEADER = new RegExp(
  `^(\\[)?(\\d{1,2})[/.\\-](\\d{1,2})[/.\\-](\\d{2,4}),?${SPACE}+(\\d{1,2})[:.](\\d{2})(?:[:.](\\d{2}))?(?:${SPACE}*([aApP])\\.?${SPACE}?[mM]\\.?)?(?:(\\])${SPACE}*|${SPACE}*[-–]${SPACE}+)(.*)$`,
);

interface RawHeader {
  a: number;
  b: number;
  year: number;
  hour: number;
  minute: number;
  second: number;
  ampm: 'a' | 'p' | null;
  ios: boolean;
  rest: string;
}

function readHeader(line: string): RawHeader | null {
  const m = HEADER.exec(line);
  if (!m) return null;
  const ios = m[1] === '[' && m[9] === ']';
  if ((m[1] === '[') !== (m[9] === ']')) return null;
  const y = Number(m[4]);
  return {
    a: Number(m[2]),
    b: Number(m[3]),
    year: m[4]!.length === 2 ? 2000 + y : y,
    hour: Number(m[5]),
    minute: Number(m[6]),
    second: m[7] ? Number(m[7]) : 0,
    ampm: m[8] ? (m[8].toLowerCase() as 'a' | 'p') : null,
    ios,
    rest: m[10] ?? '',
  };
}

const OMITTED: Array<[RegExp, ChatMediaKind]> = [
  [/^image omitted$/i, 'image'],
  [/^video omitted$/i, 'video'],
  [/^audio omitted$/i, 'audio'],
  [/^sticker omitted$/i, 'sticker'],
  [/^gif omitted$/i, 'video'],
  [/^document omitted$/i, 'document'],
  [/^contact card omitted$/i, 'contact'],
  [/^<media omitted>$/i, 'other'],
];

export function mediaKindForFile(filename: string): ChatMediaKind {
  const f = filename.toLowerCase();
  if (/sticker|\.webp$/.test(f) && !/photo|img-/.test(f)) return 'sticker';
  if (/\.(jpe?g|png|heic|gif)$/.test(f) || /photo|img-/.test(f)) return 'image';
  if (/\.(mp4|3gp|mov|mkv)$/.test(f) || /video|vid-/.test(f)) return 'video';
  if (/\.(opus|ogg|m4a|mp3|aac|amr)$/.test(f) || /audio|ptt-|aud-/.test(f)) return 'audio';
  if (/\.vcf$/.test(f)) return 'contact';
  return 'document';
}

/** Recognises a media placeholder at the start of a message's text. */
function readMedia(text: string): { media: ChatExportMessage['media']; text: string } {
  const first = text.split('\n', 1)[0]!.trim();
  const after = text.slice(text.indexOf('\n') === -1 ? text.length : text.indexOf('\n') + 1).trim();
  for (const [re, kind] of OMITTED)
    if (re.test(first)) return { media: { kind, filename: null }, text: after };
  // iPhone with media: "<attached: 00000012-PHOTO-2024-03-12-21-41-05.jpg>"
  const ios = /^<attached:\s*([^<>/\\]{1,200})>$/i.exec(first);
  if (ios)
    return { media: { kind: mediaKindForFile(ios[1]!), filename: ios[1]!.trim() }, text: after };
  // Android with media: "IMG-20240312-WA0001.jpg (file attached)"
  const android = /^([^<>/\\]{1,200}?\.[A-Za-z0-9]{2,5}) \(file attached\)$/i.exec(first);
  if (android)
    return {
      media: { kind: mediaKindForFile(android[1]!), filename: android[1]!.trim() },
      text: after,
    };
  return { media: null, text };
}

const SYSTEM_TEXT =
  /^(messages and calls are end-to-end encrypted|messages to this (chat|group) are now secured|your security code with .* changed|.*security code changed|you blocked this contact|you unblocked this contact|.* changed (their|the) phone number|.*turned (on|off) disappearing messages|disappearing messages|missed (voice|video) call|.* is a contact\.?$|this (business|chat) (uses|is with|is working with)|.*business account)/i;
const DELETED = /^(this message was deleted|you deleted this message)\.?$/i;

/**
 * Parses an export. `utcOffsetMinutes` is the phone's offset (India: 330). Throws ChatExportError
 * when the text is not a chat export.
 */
export function parseChatExport(
  input: string,
  opts: { utcOffsetMinutes?: number; maxMessages?: number } = {},
): ParsedChatExport {
  const offset = opts.utcOffsetMinutes ?? 330;
  const max = opts.maxMessages ?? CHAT_EXPORT_MAX_MESSAGES;
  const lines = input.replace(/\r\n?/g, '\n').split('\n');

  // Pass 1: headers, to decide the date order.
  const heads = lines.map((l) => readHeader(l.replace(INVISIBLE, '')));
  const found = heads.filter((h): h is RawHeader => h !== null);
  if (!found.length)
    throw new ChatExportError(
      'This does not look like a WhatsApp chat export. Export the chat from the WhatsApp app (More, Export chat) and upload the .txt or .zip file.',
    );
  const dateOrder: 'dmy' | 'mdy' = found.some((h) => h.a > 12)
    ? 'dmy'
    : found.some((h) => h.b > 12)
      ? 'mdy'
      : 'dmy';
  const platform = found.filter((h) => h.ios).length > found.length / 2 ? 'ios' : 'android';

  // Pass 2: messages.
  type Draft = { at: Date; rest: string; extra: string[] };
  const drafts: Draft[] = [];
  let skipped = 0;
  for (let i = 0; i < lines.length; i++) {
    const h = heads[i];
    const line = lines[i]!.replace(INVISIBLE, '');
    if (h) {
      const [day, month] = dateOrder === 'dmy' ? [h.a, h.b] : [h.b, h.a];
      let hour = h.hour;
      if (h.ampm === 'p' && hour < 12) hour += 12;
      if (h.ampm === 'a' && hour === 12) hour = 0;
      const ms = Date.UTC(h.year, month - 1, day, hour, h.minute, h.second) - offset * 60_000;
      const at = new Date(ms);
      const valid =
        month >= 1 &&
        month <= 12 &&
        day >= 1 &&
        day <= 31 &&
        hour < 24 &&
        h.minute < 60 &&
        new Date(Date.UTC(h.year, month - 1, day)).getUTCDate() === day;
      if (valid) {
        if (drafts.length >= max)
          throw new ChatExportError(
            `The chat has more than ${max.toLocaleString('en-IN')} messages. Export a shorter period or split it.`,
          );
        drafts.push({ at, rest: h.rest, extra: [] });
        continue;
      }
    }
    if (drafts.length) drafts[drafts.length - 1]!.extra.push(line);
    else if (line.trim()) skipped++;
  }

  // Authors: "Name: text". A prefix counts as an author only if it looks like a name.
  const split = (rest: string): { author: string | null; text: string } => {
    const k = rest.indexOf(': ');
    const k2 = rest.endsWith(':') && !rest.includes(': ') ? rest.length - 1 : -1;
    const at = k !== -1 ? k : k2;
    if (at <= 0 || at > 80) return { author: null, text: rest };
    const author = rest.slice(0, at).trim();
    if (!author || /[\n]/.test(author)) return { author: null, text: rest };
    return { author, text: rest.slice(at + 1).replace(/^ /, '') };
  };

  const authors: string[] = [];
  const messages: ChatExportMessage[] = drafts.map((d, index) => {
    const { author: named, text: first } = split(d.rest);
    const full = [first, ...d.extra].join('\n').replace(/\s+$/, '');
    // iPhone files put notices like "Messages and calls are end-to-end encrypted" under the chat's name.
    const author = named && SYSTEM_TEXT.test(full.trim()) ? null : named;
    if (author && !authors.includes(author)) authors.push(author);
    if (!author)
      return {
        index,
        at: d.at,
        author: null,
        text: full.slice(0, BODY_MAX),
        system: true,
        media: null,
        deleted: false,
      };
    const { media, text } = readMedia(full);
    const deleted = !media && DELETED.test(text.trim());
    return {
      index,
      at: d.at,
      author,
      text: text.slice(0, BODY_MAX),
      system: false,
      media,
      deleted,
    };
  });
  return { messages, authors, dateOrder, platform, skippedLines: skipped };
}

/** "WhatsApp Chat with Asha Rao.txt" → "Asha Rao"; null when the name says nothing. */
export function chatTitleFromFileName(fileName: string): string | null {
  const base = fileName
    .replace(/^.*[\\/]/, '')
    .replace(/\.(txt|zip)$/i, '')
    .trim();
  const m = /^WhatsApp Chat (?:with|-)\s*(.+)$/i.exec(base);
  const t = (m ? m[1]! : base).trim();
  return t && !/^_?chat$/i.test(t) ? t.slice(0, 200) : null;
}

/** A label that is just a phone number ("+91 98765 43210") → its digits with +; else null. */
export function phoneFromLabel(label: string | null | undefined): string | null {
  const v = (label ?? '').replace(INVISIBLE, '').trim();
  if (!/^\+?[\d\s()-]{8,20}$/.test(v)) return null;
  const digits = v.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) return null;
  return v.startsWith('+') ? `+${digits}` : digits;
}

/**
 * Who is the business and who is the customer in a one-to-one chat. The customer is the author
 * named like the chat (or shown as a phone number); the business is the other one. Anything
 * unclear is left for the brand to choose.
 */
export function guessParties(
  authors: readonly string[],
  chatTitle: string | null,
): { business: string | null; customer: string | null } {
  if (authors.length === 0) return { business: null, customer: null };
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  const byTitle = chatTitle ? authors.find((a) => norm(a) === norm(chatTitle)) : undefined;
  const byPhone = authors.filter((a) => phoneFromLabel(a));
  const customer = byTitle ?? (byPhone.length === 1 ? byPhone[0]! : null);
  if (authors.length === 1)
    return customer ? { business: null, customer } : { business: null, customer: null };
  if (authors.length > 2) return { business: null, customer };
  const business = customer ? (authors.find((a) => a !== customer) ?? null) : null;
  return { business, customer };
}

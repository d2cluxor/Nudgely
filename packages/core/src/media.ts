/**
 * Photos, videos, voice notes and documents in WhatsApp chats.
 *
 * WhatsApp's own limits (checked 2 Jan 2027: developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/media): images JPEG/PNG up to 5 MB, video MP4/3GPP up to 16 MB, audio up to 16 MB,
 * documents up to 100 MB, stickers WebP up to 500 KB. We keep files up to 16 MB; a bigger
 * received document is recorded as too_large (the customer's chat on the phone still has it).
 */

export const MEDIA_KINDS = ['image', 'video', 'audio', 'document', 'sticker'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

/** Largest file we store, received or sent. */
export const MAX_MEDIA_BYTES = 16 * 1024 * 1024;

/** What a team member may send from the inbox, by MIME type, with WhatsApp's size limits. */
export const OUTGOING_MEDIA: Record<string, { kind: OutgoingKind; maxBytes: number; ext: string }> =
  {
    'image/jpeg': { kind: 'image', maxBytes: 5 * 1024 * 1024, ext: 'jpg' },
    'image/png': { kind: 'image', maxBytes: 5 * 1024 * 1024, ext: 'png' },
    'application/pdf': { kind: 'document', maxBytes: MAX_MEDIA_BYTES, ext: 'pdf' },
    'video/mp4': { kind: 'video', maxBytes: MAX_MEDIA_BYTES, ext: 'mp4' },
    'video/3gpp': { kind: 'video', maxBytes: MAX_MEDIA_BYTES, ext: '3gp' },
    'image/webp': { kind: 'sticker', maxBytes: 500 * 1024, ext: 'webp' },
  };
export type OutgoingKind = 'image' | 'document' | 'video' | 'sticker';

/**
 * WhatsApp stickers: WebP, up to 100 KB (static) or 500 KB (animated) (checked 2 Jan 2027:
 * developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/media). Exactly 512×512 [EXT-VERIFY — not in public docs as of
 * 2 Jan 2027; only WhatsApp's sticker-maker rules say so].
 */
export const STICKER_RULES = {
  size: 512,
  staticBytes: 100 * 1024,
  animatedBytes: 500 * 1024,
} as const;

/** Types the browser may show inline (everything else downloads as an attachment). */
const INLINE = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp4',
  'audio/aac',
  'audio/amr',
  'video/mp4',
  'video/3gpp',
]);

export function isMediaKind(v: unknown): v is MediaKind {
  return typeof v === 'string' && (MEDIA_KINDS as readonly string[]).includes(v);
}

/** A MIME type we can trust as a header value: lower case `type/subtype`, parameters dropped. */
export function cleanMime(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = raw.split(';')[0]!.trim().toLowerCase();
  return /^[a-z0-9.+-]{1,40}\/[a-z0-9.+-]{1,59}$/.test(m) ? m : null;
}

export function inlineSafe(mime: string | null | undefined): boolean {
  return !!mime && INLINE.has(mime);
}

/** A file name safe for a Content-Disposition header and for display. */
export function safeFilename(raw: unknown, fallback: string): string {
  const s = typeof raw === 'string' ? raw : '';
  const cleaned = s
    .normalize('NFKC')
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\u0000-\u001f\u007f"\\/<>:|?*]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 120);
  return cleaned ? cleaned : fallback;
}

/** Looks at the first bytes: the browser's claimed type is not trusted. */
export function sniffMime(bytes: Uint8Array): string | null {
  const b = bytes;
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)
    return 'image/png';
  if (
    b.length >= 5 &&
    b[0] === 0x25 &&
    b[1] === 0x50 &&
    b[2] === 0x44 &&
    b[3] === 0x46 &&
    b[4] === 0x2d
  )
    return 'application/pdf';
  if (isWebp(b)) return 'image/webp';
  if (isMp4(b)) return is3gp(b) ? 'video/3gpp' : 'video/mp4';
  return null;
}

const ascii = (b: Uint8Array, at: number, len: number) =>
  at + len <= b.length ? String.fromCharCode(...b.subarray(at, at + len)) : '';

/** WebP: "RIFF" <size> "WEBP". */
function isWebp(b: Uint8Array): boolean {
  return ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP';
}

/** 3GPP/3GPP2 files are ISO media files whose major brand starts "3g". */
function is3gp(b: Uint8Array): boolean {
  return ascii(b, 8, 2) === '3g';
}

/**
 * Width, height and whether a WebP is animated, from its first chunk (VP8 lossy, VP8L
 * lossless, or VP8X extended). Null when the file is not a WebP we can read.
 */
export function webpInfo(
  b: Uint8Array,
): { width: number; height: number; animated: boolean } | null {
  if (!isWebp(b) || b.length < 30) return null;
  const chunk = ascii(b, 12, 4);
  const u16 = (at: number) => b[at]! | (b[at + 1]! << 8);
  const u24 = (at: number) => b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16);
  if (chunk === 'VP8 ') {
    // Frame tag (3 bytes), then the start code 9d 01 2a, then 14-bit width and height.
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { width: u16(26) & 0x3fff, height: u16(28) & 0x3fff, animated: false };
  }
  if (chunk === 'VP8L') {
    if (b[20] !== 0x2f) return null;
    const bits = (b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24)) >>> 0;
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, animated: false };
  }
  if (chunk === 'VP8X') {
    return { width: u24(24) + 1, height: u24(27) + 1, animated: (b[20]! & 0x02) !== 0 };
  }
  return null;
}

/**
 * The sample entry codes of an MP4/3GP file's tracks ("avc1", "mp4a", ...), read from every
 * "stsd" box. A rough reading, but enough to refuse HEVC or AV1 video WhatsApp will not play.
 */
export function mp4Codecs(b: Uint8Array): string[] {
  const out = new Set<string>();
  // "stsd" = 73 74 73 64; the first entry's code sits 16 bytes after the box type.
  for (let i = 4; i + 20 <= b.length; i++) {
    if (b[i] !== 0x73 || b[i + 1] !== 0x74 || b[i + 2] !== 0x73 || b[i + 3] !== 0x64) continue;
    const code = ascii(b, i + 16, 4);
    if (/^[a-zA-Z0-9 .-]{4}$/.test(code)) out.add(code);
    if (out.size > 8) break;
  }
  return [...out];
}

const VIDEO_OK = new Set(['avc1', 'avc3']);
const VIDEO_CODES = new Set([
  'avc1',
  'avc3',
  'hvc1',
  'hev1',
  'av01',
  'vp08',
  'vp09',
  'mp4v',
  's263',
  'h263',
]);
const AUDIO_OK = new Set(['mp4a']);
const AUDIO_CODES = new Set([
  'mp4a',
  'ac-3',
  'ec-3',
  'Opus',
  'fLaC',
  'samr',
  'sawb',
  '.mp3',
  'alac',
]);

/** Problems with a video for WhatsApp (H.264 video, AAC audio), or null when it is fine. */
export function videoProblem(b: Uint8Array): string | null {
  const codes = mp4Codecs(b);
  const video = codes.filter((c) => VIDEO_CODES.has(c));
  const audio = codes.filter((c) => AUDIO_CODES.has(c));
  if (!video.length)
    return 'We could not find a video track in that file. Send an MP4 with H.264 video.';
  if (!video.some((c) => VIDEO_OK.has(c)))
    return 'WhatsApp plays H.264 video only. Export the video as MP4 (H.264) and try again.';
  if (audio.length && !audio.some((c) => AUDIO_OK.has(c)))
    return 'WhatsApp plays AAC sound only. Export the video with AAC audio and try again.';
  return null;
}

/** Problems with a sticker (WebP, 512×512, size by static or animated), or null. */
export function stickerProblem(b: Uint8Array): string | null {
  const info = webpInfo(b);
  if (!info) return 'That sticker could not be read. Use a WebP file.';
  if (info.width !== STICKER_RULES.size || info.height !== STICKER_RULES.size)
    return `Stickers must be exactly ${STICKER_RULES.size}×${STICKER_RULES.size} pixels (this one is ${info.width}×${info.height}).`;
  const max = info.animated ? STICKER_RULES.animatedBytes : STICKER_RULES.staticBytes;
  if (b.length > max)
    return `That sticker is too big. WhatsApp allows ${max / 1024} KB for ${info.animated ? 'animated' : 'still'} stickers.`;
  return null;
}

export type OutgoingCheck =
  { ok: true; mime: string; kind: OutgoingKind; filename: string } | { ok: false; error: string };

const KIND_NOUN: Record<OutgoingKind, string> = {
  image: 'photos',
  document: 'PDFs',
  video: 'videos',
  sticker: 'stickers',
};

/** Checks a file a team member wants to send: type by its bytes, and WhatsApp's size limit. */
export function checkOutgoingMedia(file: {
  bytes: Uint8Array;
  name?: string | null;
}): OutgoingCheck {
  if (!file.bytes.length) return { ok: false, error: 'Choose a file to send.' };
  const mime = sniffMime(file.bytes);
  const spec = mime ? OUTGOING_MEDIA[mime] : undefined;
  if (!mime || !spec)
    return { ok: false, error: 'Send a JPG or PNG photo, an MP4 video, a WebP sticker or a PDF.' };
  if (spec.kind === 'sticker') {
    const problem = stickerProblem(file.bytes);
    if (problem) return { ok: false, error: problem };
  } else if (file.bytes.length > spec.maxBytes)
    return {
      ok: false,
      error: `That file is too big. WhatsApp allows ${Math.round(spec.maxBytes / 1024 / 1024)} MB for ${KIND_NOUN[spec.kind]}.`,
    };
  if (spec.kind === 'video') {
    const problem = videoProblem(file.bytes);
    if (problem) return { ok: false, error: problem };
  }
  const stem = spec.kind === 'video' || spec.kind === 'sticker' ? spec.kind : 'file';
  const base = safeFilename(file.name, `${stem}.${spec.ext}`);
  const filename = base.toLowerCase().endsWith(`.${spec.ext}`) ? base : `${base}.${spec.ext}`;
  return { ok: true, mime, kind: spec.kind, filename };
}

/**
 * A Meta session message for a file: `{ type, payload }` for sendSessionMessage. `ref` is a
 * Meta media id or a public https link. Stickers take no caption; documents keep a file name.
 */
export function sessionMediaBody(
  kind: OutgoingKind,
  ref: { id: string } | { link: string },
  opts: { caption?: string | null; filename?: string | null } = {},
): { type: OutgoingKind; payload: Record<string, unknown> } {
  const caption = opts.caption?.trim() ? { caption: opts.caption.trim().slice(0, 1024) } : {};
  if (kind === 'sticker') return { type: 'sticker', payload: { ...ref } };
  if (kind === 'document')
    return {
      type: 'document',
      payload: { ...ref, filename: opts.filename ?? 'document.pdf', ...caption },
    };
  return { type: kind, payload: { ...ref, ...caption } };
}

/**
 * Header and carousel files for templates: image, video or document headers, under the normal
 * media limits (documents may be 100 MB; we keep 16 MB)
 * (checked 2 Jan 2027: developers.facebook.com/documentation/business-messaging/whatsapp/templates/components).
 */
export const TEMPLATE_MEDIA = {
  image: {
    mimes: ['image/jpeg', 'image/png'],
    maxBytes: 5 * 1024 * 1024,
    label: 'a JPG or PNG image',
  },
  video: { mimes: ['video/mp4'], maxBytes: 16 * 1024 * 1024, label: 'an MP4 video' },
  document: { mimes: ['application/pdf'], maxBytes: 16 * 1024 * 1024, label: 'a PDF' },
} as const;

/** MP4 (ISO base media): "ftyp" at byte 4. */
function isMp4(b: Uint8Array): boolean {
  return b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70;
}

/** Checks a template header or carousel file by its bytes. */
export function checkTemplateMedia(
  file: { bytes: Uint8Array; name?: string | null },
  kind: keyof typeof TEMPLATE_MEDIA,
): { ok: true; mime: string; filename: string } | { ok: false; error: string } {
  const spec = TEMPLATE_MEDIA[kind];
  if (!file.bytes.length) return { ok: false, error: 'Choose a file.' };
  const mime = isMp4(file.bytes) ? 'video/mp4' : sniffMime(file.bytes);
  if (!mime || !(spec.mimes as readonly string[]).includes(mime))
    return { ok: false, error: `Upload ${spec.label}.` };
  if (file.bytes.length > spec.maxBytes)
    return {
      ok: false,
      error: `That file is too big. WhatsApp allows ${spec.maxBytes / 1024 / 1024} MB here.`,
    };
  const ext =
    mime === 'video/mp4'
      ? 'mp4'
      : mime === 'application/pdf'
        ? 'pdf'
        : mime === 'image/png'
          ? 'png'
          : 'jpg';
  const base = safeFilename(file.name, `sample.${ext}`);
  return {
    ok: true,
    mime,
    filename: base.toLowerCase().endsWith(`.${ext}`) ? base : `${base}.${ext}`,
  };
}

/** Text that stands for a media message in chat lists and notifications. */
export function mediaLabel(
  kind: MediaKind | string,
  opts: { voice?: boolean; filename?: string | null } = {},
): string {
  switch (kind) {
    case 'image':
      return '📷 Photo';
    case 'video':
      return '🎥 Video';
    case 'audio':
      return opts.voice ? '🎤 Voice message' : '🎵 Audio';
    case 'sticker':
      return '💟 Sticker';
    case 'document':
      return `📄 ${opts.filename ?? 'Document'}`;
    default:
      return 'Attachment';
  }
}

export function formatBytes(n: number | null | undefined): string {
  if (n == null) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

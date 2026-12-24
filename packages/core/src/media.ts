/**
 * Photos, videos, voice notes and documents in WhatsApp chats.
 *
 * WhatsApp's own limits [EXT-VERIFY against Meta's "Supported media types" page before
 * go-live]: images JPEG/PNG up to 5 MB, video MP4/3GPP up to 16 MB, audio up to 16 MB,
 * documents up to 100 MB, stickers WebP up to 500 KB. We keep files up to 16 MB; a bigger
 * received document is recorded as too_large (the customer's chat on the phone still has it).
 */

export const MEDIA_KINDS = ['image', 'video', 'audio', 'document', 'sticker'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

/** Largest file we store, received or sent. */
export const MAX_MEDIA_BYTES = 16 * 1024 * 1024;

/** What a team member may send from the inbox, by MIME type, with WhatsApp's size limits. */
export const OUTGOING_MEDIA: Record<
  string,
  { kind: 'image' | 'document'; maxBytes: number; ext: string }
> = {
  'image/jpeg': { kind: 'image', maxBytes: 5 * 1024 * 1024, ext: 'jpg' },
  'image/png': { kind: 'image', maxBytes: 5 * 1024 * 1024, ext: 'png' },
  'application/pdf': { kind: 'document', maxBytes: MAX_MEDIA_BYTES, ext: 'pdf' },
};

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
  return null;
}

export type OutgoingCheck =
  | { ok: true; mime: string; kind: 'image' | 'document'; filename: string }
  | { ok: false; error: string };

/** Checks a file a team member wants to send: type by its bytes, and WhatsApp's size limit. */
export function checkOutgoingMedia(file: {
  bytes: Uint8Array;
  name?: string | null;
}): OutgoingCheck {
  if (!file.bytes.length) return { ok: false, error: 'Choose a file to send.' };
  const mime = sniffMime(file.bytes);
  const spec = mime ? OUTGOING_MEDIA[mime] : undefined;
  if (!mime || !spec) return { ok: false, error: 'Send a JPG or PNG photo, or a PDF.' };
  if (file.bytes.length > spec.maxBytes)
    return {
      ok: false,
      error: `That file is too big. WhatsApp allows ${Math.round(spec.maxBytes / 1024 / 1024)} MB for ${spec.kind === 'image' ? 'photos' : 'PDFs'}.`,
    };
  const base = safeFilename(file.name, `file.${spec.ext}`);
  const filename = base.toLowerCase().endsWith(`.${spec.ext}`) ? base : `${base}.${spec.ext}`;
  return { ok: true, mime, kind: spec.kind, filename };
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

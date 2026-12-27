import { createHash, randomUUID } from 'node:crypto';
import {
  MAX_MEDIA_BYTES,
  assertCan,
  can,
  checkOutgoingMedia,
  cleanMime,
  isMediaKind,
  mediaLabel,
  safeFilename,
  type MediaKind,
  type WorkspaceRole,
} from '@nudgely/core';
import { windowFor } from './conversations';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Photos, videos, voice notes and documents in WhatsApp chats (migration 045).
 *
 * Received: the inbound handler records a pending media_files row with Meta's media id; the
 * worker downloads it soon after (Meta's links expire) with downloadPendingMedia's helpers.
 * Sent: a team member's file is checked by its bytes, stored, and queued as a service message
 * (`rendered.media`), which the worker uploads to Meta and sends as an image or document.
 * Files are personal data: reading one needs contacts.read_pii, erasure deletes them, and bytes
 * older than messaging_policies.media_retention_days are cleared.
 */

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export class MediaError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'window_closed' | 'opted_out',
    message: string,
  ) {
    super(message);
    this.name = 'MediaError';
  }
}

/** Download tries before a received file is marked failed. */
export const MEDIA_MAX_ATTEMPTS = 5;
export const MEDIA_CAPTION_MAX = 1024;

/** What the chat shows for one file (no bytes). */
export interface MediaRef {
  id: string;
  kind: MediaKind;
  mime: string | null;
  filename: string | null;
  voice: boolean;
  sizeBytes: number | null;
  status: 'pending' | 'stored' | 'failed' | 'too_large' | 'purged';
}

export function mediaRefFrom(raw: unknown): MediaRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !isMediaKind(r.kind)) return null;
  return {
    id: r.id,
    kind: r.kind,
    mime: typeof r.mime === 'string' ? r.mime : null,
    filename: typeof r.filename === 'string' ? r.filename : null,
    voice: r.voice === true,
    sizeBytes: typeof r.size_bytes === 'number' ? r.size_bytes : null,
    status: (['pending', 'stored', 'failed', 'too_large', 'purged'] as const).find((s) => s === r.status) ?? 'stored',
  };
}

/** SQL for a media_files row as the json mediaRefFrom reads (alias f). */
export const MEDIA_JSON = `jsonb_build_object('id', f.id, 'kind', f.kind, 'mime', f.mime, 'filename', f.filename,
  'voice', f.voice, 'size_bytes', f.size_bytes, 'status', f.status)`;

// ---------------------------------------------------------------------------
// Received files
// ---------------------------------------------------------------------------

/** Called by processInboundMessage inside its transaction. */
export async function recordInboundMedia(
  db: Queryable,
  workspaceId: string,
  input: {
    contactId: string | null;
    channelAccountId: string;
    media: { kind: string; id: string; mime?: string | null; filename?: string | null; sha256?: string | null; voice?: boolean };
  },
): Promise<string | null> {
  const m = input.media;
  if (!isMediaKind(m.kind) || !/^[A-Za-z0-9_.-]{1,200}$/.test(m.id)) return null;
  const r = await db.query<{ id: string }>(
    `insert into media_files (workspace_id, contact_id, direction, kind, mime, filename, voice, sha256, provider_media_id, channel_account_id)
     values ($1, $2, 'in', $3, $4, $5, $6, $7, $8, $9) returning id`,
    [
      workspaceId,
      input.contactId,
      m.kind,
      cleanMime(m.mime),
      m.filename ? safeFilename(m.filename, 'document') : null,
      m.voice === true,
      m.sha256 && /^[0-9a-f]{64}$/.test(m.sha256) ? m.sha256 : null,
      m.id,
      input.channelAccountId,
    ],
  );
  return r.rows[0]!.id;
}

/** Workspaces with files to download or bytes to clear (the worker's sweep). */
export async function workspacesWithMediaWork(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_media_work($1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

export interface PendingMedia {
  id: string;
  providerMediaId: string;
  channelAccountId: string;
  provider: string;
  attempts: number;
}

/** Received files still to download, oldest first, with a growing pause between tries. */
export async function pendingMedia(pool: Pool, workspaceId: string, limit = 20): Promise<PendingMedia[]> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ id: string; provider_media_id: string; channel_account_id: string; provider: string; attempts: number }>(
      `select f.id, f.provider_media_id, f.channel_account_id, a.provider, f.attempts
         from media_files f join channel_accounts a on a.id = f.channel_account_id
        where f.status = 'pending' and f.direction = 'in' and f.provider_media_id is not null
          and f.attempts < $2 and f.created_at <= now() - make_interval(secs => f.attempts * f.attempts * 30)
        order by f.created_at limit $1`,
      [Math.min(Math.max(limit, 1), 100), MEDIA_MAX_ATTEMPTS],
    );
    return r.rows.map((x) => ({
      id: x.id,
      providerMediaId: x.provider_media_id,
      channelAccountId: x.channel_account_id,
      provider: x.provider,
      attempts: x.attempts,
    }));
  });
}

export async function storeMediaBytes(
  pool: Pool,
  workspaceId: string,
  fileId: string,
  file: { bytes: Uint8Array; mime: string | null },
): Promise<void> {
  if (file.bytes.length > MAX_MEDIA_BYTES) return markMediaFailed(pool, workspaceId, fileId, 'too_large', true);
  const sha = createHash('sha256').update(file.bytes).digest('hex');
  await withWorkspace(pool, sys(workspaceId), (db) =>
    db.query(
      `update media_files set bytes = $2, size_bytes = $3, mime = coalesce(mime, $4), status = 'stored', stored_at = now(),
              attempts = attempts + 1, error = case when sha256 is not null and sha256 <> $5 then 'checksum differs' end
        where id = $1 and status = 'pending'`,
      [fileId, Buffer.from(file.bytes), file.bytes.length, cleanMime(file.mime), sha],
    ),
  );
}

/** A failed download: try again later, or give up (final, or out of tries). */
export async function markMediaFailed(pool: Pool, workspaceId: string, fileId: string, error: string, final: boolean): Promise<void> {
  await withWorkspace(pool, sys(workspaceId), (db) =>
    db.query(
      `update media_files set attempts = attempts + 1, error = left($2, 200),
              status = case when $2 = 'too_large' then 'too_large'
                            when $3 or attempts + 1 >= $4 then 'failed' else status end
        where id = $1 and status = 'pending'`,
      [fileId, error, final, MEDIA_MAX_ATTEMPTS],
    ),
  );
}

/** Clears bytes past the workspace's retention window. Returns how many files were cleared. */
export async function purgeExpiredMedia(pool: Pool, workspaceId: string, limit = 500): Promise<number> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query(
      `update media_files set bytes = null, status = 'purged', error = null
        where id in (
          select f.id from media_files f
           where f.status in ('stored', 'failed', 'too_large') and f.purpose is distinct from 'template'
             and f.created_at < now() - make_interval(days => coalesce((select media_retention_days from messaging_policies), 180))
           limit $1)`,
      [Math.min(Math.max(limit, 1), 5000)],
    );
    return r.rowCount ?? 0;
  });
}

// ---------------------------------------------------------------------------
// Sent files
// ---------------------------------------------------------------------------

/**
 * A team member sends a photo, video, sticker or PDF inside the 24-hour window. Checked by its bytes (the
 * browser's type is not trusted), stored, and queued; the worker uploads it to Meta and sends it.
 */
export async function sendAgentMedia(
  pool: Pool,
  actor: Actor,
  contactId: string,
  file: { bytes: Uint8Array; name?: string | null; caption?: string | null },
): Promise<{ messageId: string; fileId: string }> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(contactId)) throw new MediaError('not_found', 'Conversation not found.');
  const check = checkOutgoingMedia(file);
  if (!check.ok) throw new MediaError('invalid', check.error);
  const caption = (file.caption ?? '').replace(/\r\n/g, '\n').trim();
  if (caption && check.kind === 'sticker') throw new MediaError('invalid', 'Stickers cannot have a caption. Send the text as its own message.');
  if (caption.length > MEDIA_CAPTION_MAX) throw new MediaError('invalid', `Keep the caption under ${MEDIA_CAPTION_MAX} characters.`);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const w = await windowFor(db, contactId);
    if (w.reason === 'opted_out') throw new MediaError('opted_out', 'They opted out of all WhatsApp messages, so you cannot reply.');
    if (w.reason === 'no_number') throw new MediaError('not_found', 'This chat has no working WhatsApp number to reply from.');
    if (!w.open)
      throw new MediaError('window_closed', 'More than 24 hours since their last message. WhatsApp only allows an approved template now.');
    const f = await db.query<{ id: string }>(
      `insert into media_files (workspace_id, contact_id, direction, kind, mime, filename, size_bytes, sha256, bytes, channel_account_id,
                                status, stored_at, created_by)
       values ($1, $2, 'out', $3, $4, $5, $6, $7, $8, $9, 'stored', now(), $10) returning id`,
      [
        actor.workspaceId,
        contactId,
        check.kind,
        check.mime,
        check.filename,
        file.bytes.length,
        createHash('sha256').update(file.bytes).digest('hex'),
        Buffer.from(file.bytes),
        w.channelAccountId,
        actor.userId,
      ],
    );
    const fileId = f.rows[0]!.id;
    const media = { id: fileId, kind: check.kind, mime: check.mime, filename: check.filename, size_bytes: file.bytes.length, status: 'stored' };
    const m = await db.query<{ id: string }>(
      `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, pricing_category, rendered)
       values ($1, 'whatsapp', $2, $3, $4, 'service', $5, 'queued', 'service', $6) returning id`,
      [
        actor.workspaceId,
        w.channelAccountId,
        contactId,
        w.to,
        `auto:agent:${randomUUID()}`,
        { kind: 'agent_reply', text: caption || mediaLabel(check.kind, { filename: check.filename }), caption, media, by: actor.userId },
      ],
    );
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'inbox.media_sent', 'contacts', $3, $4)`,
      [actor.workspaceId, actor.userId, contactId, { message_id: m.rows[0]!.id, kind: check.kind, size_bytes: file.bytes.length }],
    );
    return { messageId: m.rows[0]!.id, fileId };
  });
}

/** The worker, about to upload a sent file to the provider. */
export async function mediaForSend(
  pool: Pool,
  workspaceId: string,
  fileId: string,
): Promise<{ bytes: Uint8Array; mime: string; kind: MediaKind; filename: string | null } | null> {
  if (!isUuid(fileId)) return null;
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ bytes: Buffer | null; mime: string | null; kind: MediaKind; filename: string | null }>(
      `select bytes, mime, kind, filename from media_files where id = $1 and direction = 'out' and status = 'stored'`,
      [fileId],
    );
    const row = r.rows[0];
    if (!row?.bytes || !row.mime) return null;
    return { bytes: new Uint8Array(row.bytes), mime: row.mime, kind: row.kind, filename: row.filename };
  });
}

// ---------------------------------------------------------------------------
// Brand media (files journeys send: photos, videos, PDFs, stickers)
// ---------------------------------------------------------------------------

/**
 * One of the brand's own files. Stored like template header files (purpose 'template'): not
 * customer data, never cleared by retention, uploaded to Meta once per number and reused.
 */
export interface BrandMedia {
  id: string;
  kind: MediaKind;
  mime: string | null;
  filename: string | null;
  sizeBytes: number | null;
  createdAt: Date;
}

/** Store a file for journey steps (checked by its bytes like inbox files). */
export async function uploadBrandMedia(
  pool: Pool,
  actor: Actor,
  file: { bytes: Uint8Array; name?: string | null },
): Promise<BrandMedia> {
  assertCan(actor.role, 'journeys.write');
  const check = checkOutgoingMedia(file);
  if (!check.ok) throw new MediaError('invalid', check.error);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; created_at: Date }>(
      `insert into media_files (workspace_id, direction, kind, mime, filename, size_bytes, sha256, bytes, status, stored_at, created_by, purpose)
       values ($1, 'out', $2, $3, $4, $5, $6, $7, 'stored', now(), $8, 'template') returning id, created_at`,
      [
        actor.workspaceId,
        check.kind,
        check.mime,
        check.filename,
        file.bytes.length,
        createHash('sha256').update(file.bytes).digest('hex'),
        Buffer.from(file.bytes),
        actor.userId,
      ],
    );
    return { id: r.rows[0]!.id, kind: check.kind, mime: check.mime, filename: check.filename, sizeBytes: file.bytes.length, createdAt: r.rows[0]!.created_at };
  });
}

/** The brand's stored files, newest first (inside the caller's transaction). */
export async function listBrandMedia(db: Queryable, limit = 100): Promise<BrandMedia[]> {
  const r = await db.query<{ id: string; kind: MediaKind; mime: string | null; filename: string | null; size_bytes: number | null; created_at: Date }>(
    `select id, kind, mime, filename, size_bytes, created_at from media_files
      where purpose = 'template' and status = 'stored' order by created_at desc limit $1`,
    [Math.min(Math.max(limit, 1), 500)],
  );
  return r.rows.map((x) => ({ id: x.id, kind: x.kind, mime: x.mime, filename: x.filename, sizeBytes: x.size_bytes, createdAt: x.created_at }));
}

// ---------------------------------------------------------------------------
// Viewing
// ---------------------------------------------------------------------------

export interface MediaDownload {
  bytes: Uint8Array;
  mime: string | null;
  filename: string;
  kind: MediaKind;
}

/** A file for the chat view. Needs permission to see customer details; null when not stored. */
export async function getMediaFile(pool: Pool, actor: Actor, fileId: string): Promise<MediaDownload | null> {
  // Chat files are customer data; template images are not (anyone who sees templates sees them).
  const pii = can(actor.role, 'contacts.read') && can(actor.role, 'contacts.read_pii');
  if (!pii) assertCan(actor.role, 'templates.read');
  if (!isUuid(fileId)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ bytes: Buffer | null; mime: string | null; filename: string | null; kind: MediaKind; purpose: string | null }>(
      `select bytes, mime, filename, kind, purpose from media_files where id = $1 and status = 'stored'`,
      [fileId],
    );
    const row = r.rows[0];
    if (!row?.bytes) return null;
    if (row.purpose !== 'template' && !pii) return null;
    const ext = row.mime?.split('/')[1]?.replace(/[^a-z0-9]/g, '').slice(0, 5) || 'bin';
    return {
      bytes: new Uint8Array(row.bytes),
      mime: row.mime,
      filename: row.filename ?? `${row.kind}-${fileId.slice(0, 8)}.${ext}`,
      kind: row.kind,
    };
  });
}

/**
 * The test number: pretend a customer sent a photo or PDF. Stored directly (there is no Meta
 * media id to download) and linked to the inbound message processInboundMessage created.
 */
export async function attachSimulatedMedia(
  db: Queryable,
  workspaceId: string,
  input: { inboundId: string; contactId: string | null; channelAccountId: string; bytes: Uint8Array; name?: string | null },
): Promise<string | null> {
  const check = checkOutgoingMedia({ bytes: input.bytes, name: input.name ?? null });
  if (!check.ok) return null;
  const f = await db.query<{ id: string }>(
    `insert into media_files (workspace_id, contact_id, direction, kind, mime, filename, size_bytes, sha256, bytes, channel_account_id, status, stored_at)
     values ($1, $2, 'in', $3, $4, $5, $6, $7, $8, $9, 'stored', now()) returning id`,
    [
      workspaceId,
      input.contactId,
      check.kind,
      check.mime,
      check.kind === 'document' ? check.filename : null,
      input.bytes.length,
      createHash('sha256').update(input.bytes).digest('hex'),
      Buffer.from(input.bytes),
      input.channelAccountId,
    ],
  );
  await db.query(`update inbound_messages set media_file_id = $2, message_type = 'media' where id = $1`, [input.inboundId, f.rows[0]!.id]);
  return f.rows[0]!.id;
}

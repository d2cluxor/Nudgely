import { createHash } from 'node:crypto';
import { assertCan, checkTemplateMedia, type TEMPLATE_MEDIA, type WorkspaceRole } from '@nudgely/core';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Template media (BUILD-PLAN B4): the image, video or PDF a template header or carousel card
 * shows. Meta reviews it as a sample at submission (Resumable Upload → header_handle) and every
 * send attaches it by media id, uploaded once per number and reused for up to 25 days.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export class TemplateMediaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateMediaError';
  }
}

const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
/** Meta keeps an uploaded media id for 30 days; re-upload a little before. */
export const TEMPLATE_MEDIA_REUSE_DAYS = 25;

/** Store a header or card file for templates. Returns its id for the draft. */
export async function uploadTemplateMedia(
  pool: Pool,
  actor: Actor,
  kind: keyof typeof TEMPLATE_MEDIA,
  file: { bytes: Uint8Array; name?: string | null },
): Promise<{ id: string; mime: string; filename: string }> {
  assertCan(actor.role, 'templates.write');
  const check = checkTemplateMedia(file, kind);
  if (!check.ok) throw new TemplateMediaError(check.error);
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const r = await db.query<{ id: string }>(
      `insert into media_files (workspace_id, direction, kind, mime, filename, size_bytes, sha256, bytes, status, stored_at, created_by, purpose)
       values ($1, 'out', $2, $3, $4, $5, $6, $7, 'stored', now(), $8, 'template') returning id`,
      [
        actor.workspaceId,
        kind,
        check.mime,
        check.filename,
        file.bytes.length,
        createHash('sha256').update(file.bytes).digest('hex'),
        Buffer.from(file.bytes),
        actor.userId,
      ],
    );
    return { id: r.rows[0]!.id, mime: check.mime, filename: check.filename };
  });
}

/** The stored files a submission needs (inside the caller's transaction). */
export async function templateMediaFiles(
  db: Queryable,
  ids: string[],
): Promise<Record<string, { bytes: Uint8Array; mime: string; filename: string }>> {
  const valid = ids.filter(isUuid);
  if (!valid.length) return {};
  const r = await db.query<{ id: string; bytes: Buffer | null; mime: string | null; filename: string | null }>(
    `select id, bytes, mime, filename from media_files
      where id = any($1::uuid[]) and purpose = 'template' and status = 'stored'`,
    [valid],
  );
  const out: Record<string, { bytes: Uint8Array; mime: string; filename: string }> = {};
  for (const x of r.rows)
    if (x.bytes && x.mime) out[x.id] = { bytes: new Uint8Array(x.bytes), mime: x.mime, filename: x.filename ?? 'sample' };
  return out;
}

/**
 * Worker: the Meta media id for a template file on one number, uploading it when there is none
 * younger than TEMPLATE_MEDIA_REUSE_DAYS.
 */
export async function templateMediaForSend(
  pool: Pool,
  workspaceId: string,
  channelAccountId: string,
  fileId: string,
  upload: (file: { bytes: Uint8Array; mime: string }) => Promise<string>,
): Promise<string> {
  if (!isUuid(fileId)) throw new TemplateMediaError('Template media is missing.');
  const sys = { workspaceId, actorType: 'system' as const };
  const cached = await withWorkspace(pool, sys, (db) =>
    db.query<{ provider_media_id: string }>(
      `select provider_media_id from template_media_uploads
        where media_file_id = $1 and channel_account_id::text = $2
          and uploaded_at > now() - make_interval(days => $3)`,
      [fileId, channelAccountId, TEMPLATE_MEDIA_REUSE_DAYS],
    ),
  );
  if (cached.rows[0]) return cached.rows[0].provider_media_id;
  const files = await withWorkspace(pool, sys, (db) => templateMediaFiles(db, [fileId]));
  const file = files[fileId];
  if (!file) throw new TemplateMediaError('Template media is missing.');
  const mediaId = await upload(file);
  if (isUuid(channelAccountId))
    await withWorkspace(pool, sys, (db) =>
      db.query(
        `insert into template_media_uploads (workspace_id, media_file_id, channel_account_id, provider_media_id)
         values ($1, $2, $3, $4)
         on conflict (workspace_id, media_file_id, channel_account_id)
         do update set provider_media_id = excluded.provider_media_id, uploaded_at = now()`,
        [workspaceId, fileId, channelAccountId, mediaId],
      ),
    );
  return mediaId;
}

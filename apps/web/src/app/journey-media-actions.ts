'use server';

import { MediaError, uploadBrandMedia } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export interface EditorMedia {
  id: string;
  kind: string;
  mime: string | null;
  filename: string | null;
}

export type UploadMediaResult = { ok: true; file: EditorMedia } | { ok: false; error: string };

/** Journey editor: store a photo, video, PDF or sticker the brand's steps can send. */
export async function uploadJourneyMediaAction(
  slug: string,
  form: FormData,
): Promise<UploadMediaResult> {
  const { user, membership } = await requireMembership(slug);
  const file = form.get('file');
  if (!(file instanceof File) || !file.size) return { ok: false, error: 'Choose a file.' };
  try {
    const f = await uploadBrandMedia(
      appPool(),
      { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
      { bytes: new Uint8Array(await file.arrayBuffer()), name: file.name },
    );
    return { ok: true, file: { id: f.id, kind: f.kind, mime: f.mime, filename: f.filename } };
  } catch (err) {
    if (err instanceof MediaError) return { ok: false, error: err.message };
    if (err instanceof Error && err.name === 'ForbiddenError')
      return { ok: false, error: 'Your role cannot do this.' };
    throw err;
  }
}

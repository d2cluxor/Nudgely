import { inlineSafe } from '@nudgely/core';
import { getMediaFile, membershipBySlug } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { getSession } from '@/lib/session';

/**
 * A photo, voice note or document from a WhatsApp chat. Only members of the workspace who may
 * see customer details get it. Images, audio and video show inline; anything else downloads.
 * The file is never run as a page: a strict CSP sandbox and nosniff go with every response.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ slug: string; fileId: string }> },
) {
  const { slug, fileId } = await params;
  const session = await getSession();
  if (!session) return new Response('Unauthorized', { status: 401 });
  const membership = await membershipBySlug(appPool(), session.user.id, slug);
  if (!membership) return new Response('Not found', { status: 404 });
  let file;
  try {
    file = await getMediaFile(
      appPool(),
      { workspaceId: membership.workspaceId, userId: session.user.id, role: membership.role },
      fileId,
    );
  } catch (err) {
    if (err instanceof Error && err.name === 'ForbiddenError')
      return new Response('Forbidden', { status: 403 });
    throw err;
  }
  if (!file) return new Response('Not found', { status: 404 });
  const inline = inlineSafe(file.mime);
  const ascii = file.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '');
  return new Response(new Uint8Array(file.bytes), {
    headers: {
      'content-type':
        inline || file.mime === 'application/pdf' ? file.mime! : 'application/octet-stream',
      'content-length': String(file.bytes.byteLength),
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
      'cache-control': 'private, max-age=600',
      'content-security-policy': "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
    },
  });
}

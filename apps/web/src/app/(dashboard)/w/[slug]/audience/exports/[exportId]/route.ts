import { ExportError, downloadSegmentExport, membershipBySlug } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { getSession } from '@/lib/session';

/**
 * Download of a background segment export: only the person who asked, signed in, within 24 hours
 * of the file being ready (checked in downloadSegmentExport, which also audit-logs it).
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ slug: string; exportId: string }> },
) {
  const { slug, exportId } = await params;
  const session = await getSession();
  if (!session) return new Response('Unauthorized', { status: 401 });
  const membership = await membershipBySlug(appPool(), session.user.id, slug);
  if (!membership) return new Response('Not found', { status: 404 });
  try {
    const f = await downloadSegmentExport(
      appPool(),
      { workspaceId: membership.workspaceId, userId: session.user.id, role: membership.role },
      exportId,
    );
    return new Response(new Uint8Array(f.bytes), {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${f.fileName.replace(/[^\w.-]+/g, '_')}"`,
        'cache-control': 'no-store',
      },
    });
  } catch (err) {
    if (err instanceof ExportError) {
      const status = err.code === 'forbidden' ? 403 : err.code === 'expired' ? 410 : 404;
      return new Response(err.message, { status });
    }
    throw err;
  }
}

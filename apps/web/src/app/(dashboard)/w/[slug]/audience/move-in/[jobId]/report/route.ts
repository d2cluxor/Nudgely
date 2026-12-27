import { csvCell } from '@nudgely/core/csv';
import { chatImportIssues, membershipBySlug } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { getSession } from '@/lib/session';

/** Problems found while importing one chat export: message numbers and reasons only. */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ slug: string; jobId: string }> },
) {
  const { slug, jobId } = await params;
  const session = await getSession();
  if (!session) return new Response('Unauthorized', { status: 401 });
  const membership = await membershipBySlug(appPool(), session.user.id, slug);
  if (!membership) return new Response('Not found', { status: 404 });
  try {
    const data = await chatImportIssues(
      appPool(),
      { workspaceId: membership.workspaceId, userId: session.user.id, role: membership.role },
      jobId,
    );
    if (!data) return new Response('Not found', { status: 404 });
    const lines = [
      'Message,Problem',
      ...data.issues.map((i) => [i.message, i.problem].map(csvCell).join(',')),
    ];
    const base =
      data.fileName
        .replace(/\.(txt|zip)$/i, '')
        .replace(/[^\w.-]+/g, '_')
        .slice(0, 80) || 'chat';
    return new Response(lines.join('\r\n') + '\r\n', {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${base}-report.csv"`,
        'cache-control': 'no-store',
      },
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'ForbiddenError')
      return new Response('Forbidden', { status: 403 });
    throw err;
  }
}

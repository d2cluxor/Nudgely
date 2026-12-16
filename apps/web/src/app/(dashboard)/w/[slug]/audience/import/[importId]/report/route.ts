import { PROBLEM_TEXT, csvCell } from '@nudgely/core/csv';
import { getImportIssues, membershipBySlug } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { getSession } from '@/lib/session';

/** Row report for one import: row numbers and reasons only, no customer data. */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ slug: string; importId: string }> },
) {
  const { slug, importId } = await params;
  const session = await getSession();
  if (!session) return new Response('Unauthorized', { status: 401 });
  const membership = await membershipBySlug(appPool(), session.user.id, slug);
  if (!membership) return new Response('Not found', { status: 404 });
  try {
    const data = await getImportIssues(
      appPool(),
      { workspaceId: membership.workspaceId, userId: session.user.id, role: membership.role },
      importId,
    );
    if (!data) return new Response('Not found', { status: 404 });
    const lines = [
      'Row,Problem,Column',
      ...data.issues.map((i) =>
        [i.row, PROBLEM_TEXT[i.problem], i.field ?? ''].map(csvCell).join(','),
      ),
    ];
    const base =
      data.fileName
        .replace(/\.csv$/i, '')
        .replace(/[^\w.-]+/g, '_')
        .slice(0, 80) || 'import';
    return new Response(lines.join('\r\n') + '\r\n', {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${base}-row-report.csv"`,
        'cache-control': 'no-store',
      },
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'ForbiddenError')
      return new Response('Forbidden', { status: 403 });
    throw err;
  }
}

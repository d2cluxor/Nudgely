import { formResponsesCsv, membershipBySlug } from '@nudgely/db';
import { actionLimitResponse } from '@/lib/action-limits';
import { appPool } from '@/lib/db';
import { getSession } from '@/lib/session';

/** A form's responses as CSV (needs the export-personal-data permission). */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ slug: string; formId: string }> },
) {
  const { slug, formId } = await params;
  const session = await getSession();
  if (!session) return new Response('Unauthorized', { status: 401 });
  const membership = await membershipBySlug(appPool(), session.user.id, slug);
  if (!membership) return new Response('Not found', { status: 404 });
  const limited = await actionLimitResponse('dataExport', session.user.id);
  if (limited) return limited;
  try {
    const out = await formResponsesCsv(
      appPool(),
      { workspaceId: membership.workspaceId, userId: session.user.id, role: membership.role },
      formId,
    );
    if (!out) return new Response('Not found', { status: 404 });
    return new Response(out.csv, {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${out.filename}"`,
        'cache-control': 'no-store',
      },
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'ForbiddenError')
      return new Response('Forbidden', { status: 403 });
    throw err;
  }
}

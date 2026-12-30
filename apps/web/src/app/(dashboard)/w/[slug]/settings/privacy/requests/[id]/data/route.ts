import { exportRightsData, membershipBySlug } from '@nudgely/db';
import { actionLimitResponse } from '@/lib/action-limits';
import { appPool } from '@/lib/db';
import { getSession } from '@/lib/session';

/** Personal data for an access request: everything held about the linked contact, JSON or CSV. */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ slug: string; id: string }> },
) {
  const { slug, id } = await params;
  const session = await getSession();
  if (!session) return new Response('Unauthorized', { status: 401 });
  const membership = await membershipBySlug(appPool(), session.user.id, slug);
  if (!membership) return new Response('Not found', { status: 404 });
  const limited = await actionLimitResponse('dataExport', session.user.id);
  if (limited) return limited;
  const format = new URL(req.url).searchParams.get('format') === 'csv' ? 'csv' : 'json';
  try {
    const r = await exportRightsData(
      appPool(),
      { workspaceId: membership.workspaceId, userId: session.user.id, role: membership.role },
      id,
      format,
    );
    if (!r) return new Response('Not found', { status: 404 });
    return new Response(r.body, {
      headers: {
        'content-type': r.contentType,
        'content-disposition': `attachment; filename="${r.fileName}"`,
        'cache-control': 'no-store',
      },
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'ForbiddenError')
      return new Response('Forbidden', { status: 403 });
    throw err;
  }
}

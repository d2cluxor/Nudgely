import { exportContactData, membershipBySlug } from '@nudgely/db';
import { actionLimitResponse } from '@/lib/action-limits';
import { appPool } from '@/lib/db';
import { dataExportHtml } from '@/lib/data-export-html';
import { getSession } from '@/lib/session';

/**
 * Data access request (FR-ERA-008): everything held about one contact. `?format=json` gives the
 * machine-readable file; the default is a readable page to send to the customer or print.
 * Owners and admins only; each download is audited.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ slug: string; contactId: string }> },
) {
  const { slug, contactId } = await params;
  const session = await getSession();
  if (!session) return new Response('Unauthorized', { status: 401 });
  const membership = await membershipBySlug(appPool(), session.user.id, slug);
  if (!membership) return new Response('Not found', { status: 404 });
  const limited = await actionLimitResponse('dataExport', session.user.id);
  if (limited) return limited;
  try {
    const data = await exportContactData(
      appPool(),
      { workspaceId: membership.workspaceId, userId: session.user.id, role: membership.role },
      contactId,
    );
    if (!data) return new Response('Not found', { status: 404 });
    const day = data.exportedAt.slice(0, 10);
    const json = new URL(req.url).searchParams.get('format') === 'json';
    return new Response(json ? JSON.stringify(data, null, 2) : dataExportHtml(data), {
      headers: {
        'content-type': json ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8',
        'content-disposition': `attachment; filename="customer-data-${contactId}-${day}.${json ? 'json' : 'html'}"`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
      },
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'ForbiddenError')
      return new Response('Forbidden', { status: 403 });
    throw err;
  }
}

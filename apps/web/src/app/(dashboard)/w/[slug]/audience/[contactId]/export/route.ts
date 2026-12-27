import { exportContactConsent, membershipBySlug } from '@nudgely/db';
import { actionLimitResponse } from '@/lib/action-limits';
import { appPool } from '@/lib/db';
import { getSession } from '@/lib/session';

/** Consent record export for one contact (FR-CNS-011): JSON download, PII-permitted roles only. */
export async function GET(
  _req: Request,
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
    const data = await exportContactConsent(
      appPool(),
      { workspaceId: membership.workspaceId, userId: session.user.id, role: membership.role },
      contactId,
    );
    if (!data) return new Response('Not found', { status: 404 });
    return new Response(JSON.stringify(data, null, 2), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="consent-${contactId}.json"`,
        'cache-control': 'no-store',
      },
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'ForbiddenError')
      return new Response('Forbidden', { status: 403 });
    throw err;
  }
}

import { DpdpError } from '@nudgely/core';
import { exportConsentRegister, membershipBySlug } from '@nudgely/db';
import { actionLimitResponse } from '@/lib/action-limits';
import { appPool } from '@/lib/db';
import { getSession } from '@/lib/session';

/** Consent register CSV (TRAI consent register / DPDP evidence), optionally one contact or a date range. */
export async function GET(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const session = await getSession();
  if (!session) return new Response('Unauthorized', { status: 401 });
  const membership = await membershipBySlug(appPool(), session.user.id, slug);
  if (!membership) return new Response('Not found', { status: 404 });
  const limited = await actionLimitResponse('dataExport', session.user.id);
  if (limited) return limited;
  const q = new URL(req.url).searchParams;
  try {
    const r = await exportConsentRegister(
      appPool(),
      { workspaceId: membership.workspaceId, userId: session.user.id, role: membership.role },
      { contactId: q.get('contact') || null, from: q.get('from') || null, to: q.get('to') || null },
    );
    return new Response(r.csv, {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${r.fileName}"`,
        'cache-control': 'no-store',
        ...(r.truncated ? { 'x-truncated': 'true' } : {}),
      },
    });
  } catch (err) {
    if (err instanceof DpdpError)
      return new Response(err.message, { status: err.code === 'rate_limited' ? 429 : 400 });
    if (err instanceof Error && err.name === 'ForbiddenError')
      return new Response('Forbidden', { status: 403 });
    throw err;
  }
}

import { getHealth, membershipBySlug } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { getSession } from '@/lib/session';

/** The health pill's data: what can stop messages going out, with links inside the workspace. */
export async function GET(_req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const session = await getSession();
  if (!session) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const membership = await membershipBySlug(appPool(), session.user.id, slug);
  if (!membership) return Response.json({ error: 'not_found' }, { status: 404 });
  const issues = await getHealth(appPool(), {
    workspaceId: membership.workspaceId,
    userId: session.user.id,
    role: membership.role,
  });
  return Response.json(
    { issues: issues.map((i) => ({ ...i, href: i.href ? `/w/${slug}${i.href}` : null })) },
    { headers: { 'cache-control': 'no-store' } },
  );
}

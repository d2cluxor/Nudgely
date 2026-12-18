import { membershipBySlug, searchWorkspace } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { palettePages } from '@/lib/palette-pages';
import { getSession } from '@/lib/session';

/** Command palette data: the pages this role can open, and records matching `q`. */
export async function GET(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const session = await getSession();
  if (!session) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const membership = await membershipBySlug(appPool(), session.user.id, slug);
  if (!membership) return Response.json({ error: 'not_found' }, { status: 404 });
  const q = new URL(req.url).searchParams.get('q') ?? '';
  const hits = await searchWorkspace(
    appPool(),
    { workspaceId: membership.workspaceId, userId: session.user.id, role: membership.role },
    q,
  );
  return Response.json(
    {
      pages: palettePages(membership.role, slug),
      hits: hits.map((h) => ({ ...h, href: `/w/${slug}${h.href}` })),
    },
    { headers: { 'cache-control': 'no-store' } },
  );
}

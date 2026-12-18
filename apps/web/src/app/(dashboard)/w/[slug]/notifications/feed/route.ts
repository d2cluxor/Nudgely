import { listNotifications, membershipBySlug } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { toFeed } from '@/lib/notification-feed';
import { getSession } from '@/lib/session';

/** The bell's data: unread count (capped at 100) and the latest ten, for this member only. */
export async function GET(_req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const session = await getSession();
  if (!session) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const membership = await membershipBySlug(appPool(), session.user.id, slug);
  if (!membership) return Response.json({ error: 'not_found' }, { status: 404 });
  const { unread, items } = await listNotifications(appPool(), {
    workspaceId: membership.workspaceId,
    userId: session.user.id,
    role: membership.role,
  });
  return Response.json(
    { unread, items: toFeed(slug, items) },
    { headers: { 'cache-control': 'no-store' } },
  );
}

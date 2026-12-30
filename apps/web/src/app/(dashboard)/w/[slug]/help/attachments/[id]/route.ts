import { getMyAttachment, membershipBySlug } from '@nudgely/db';
import { screenshotResponse } from '@/lib/attachment-response';
import { appPool } from '@/lib/db';
import { getSession } from '@/lib/session';

/** A screenshot on one of this brand's support tickets (members of the brand only). */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ slug: string; id: string }> },
) {
  const { slug, id } = await params;
  const session = await getSession();
  if (!session) return new Response('Unauthorized', { status: 401 });
  const membership = await membershipBySlug(appPool(), session.user.id, slug);
  if (!membership) return new Response('Not found', { status: 404 });
  const file = await getMyAttachment(
    appPool(),
    { workspaceId: membership.workspaceId, userId: session.user.id },
    id,
  );
  return file ? screenshotResponse(file) : new Response('Not found', { status: 404 });
}

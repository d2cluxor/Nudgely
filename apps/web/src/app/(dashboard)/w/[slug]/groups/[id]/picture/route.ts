import { membershipBySlug, waGroupPicture } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { getSession } from '@/lib/session';

/** GET /w/<brand>/groups/<id>/picture: the group picture (JPEG), team only. */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ slug: string; id: string }> },
) {
  const { slug, id } = await params;
  const session = await getSession();
  if (!session) return new Response('Sign in first.', { status: 401 });
  const membership = await membershipBySlug(appPool(), session.user.id, slug);
  if (!membership) return new Response('Not found.', { status: 404 });
  let pic;
  try {
    pic = await waGroupPicture(
      appPool(),
      { workspaceId: membership.workspaceId, userId: session.user.id, role: membership.role },
      id,
    );
  } catch (err) {
    if (err instanceof Error && err.name === 'ForbiddenError')
      return new Response('Forbidden.', { status: 403 });
    throw err;
  }
  if (!pic) return new Response('Not found.', { status: 404 });
  return new Response(new Uint8Array(pic.bytes), {
    headers: {
      'content-type': 'image/jpeg',
      'cache-control': 'private, max-age=300',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
    },
  });
}

import { getPosterLogo, membershipBySlug } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { getSession } from '@/lib/session';

/** GET /w/<brand>/links/logo: the stored poster logo (always a PNG we re-encoded). */
export async function GET(_req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const session = await getSession();
  if (!session) return new Response('Sign in first.', { status: 401 });
  const membership = await membershipBySlug(appPool(), session.user.id, slug);
  if (!membership) return new Response('Not found.', { status: 404 });
  const logo = await getPosterLogo(appPool(), {
    workspaceId: membership.workspaceId,
    userId: session.user.id,
    role: membership.role,
  });
  if (!logo) return new Response('Not found.', { status: 404 });
  return new Response(new Uint8Array(logo.png), {
    headers: {
      'content-type': 'image/png',
      'cache-control': 'private, max-age=60',
      'x-content-type-options': 'nosniff',
    },
  });
}

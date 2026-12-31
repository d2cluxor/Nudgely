import QRCode from 'qrcode';
import { getWaGroup, membershipBySlug } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { getSession } from '@/lib/session';

/**
 * GET /w/<brand>/groups/<id>/qr?format=png|svg[&download=1]: QR code for the group's invite
 * link (same settings as the opt-in link QR codes: error correction M, quiet zone 2).
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ slug: string; id: string }> },
) {
  const { slug, id } = await params;
  const session = await getSession();
  if (!session) return new Response('Sign in first.', { status: 401 });
  const membership = await membershipBySlug(appPool(), session.user.id, slug);
  if (!membership) return new Response('Not found.', { status: 404 });
  let group;
  try {
    group = await getWaGroup(
      appPool(),
      { workspaceId: membership.workspaceId, userId: session.user.id, role: membership.role },
      id,
    );
  } catch (err) {
    if (err instanceof Error && err.name === 'ForbiddenError')
      return new Response('Forbidden.', { status: 403 });
    throw err;
  }
  const link = group?.group.inviteLink;
  if (!link) return new Response('Not found.', { status: 404 });
  const url = new URL(req.url);
  const svg = url.searchParams.get('format') === 'svg';
  const name = `whatsapp-group-qr.${svg ? 'svg' : 'png'}`;
  const headers: Record<string, string> = {
    'cache-control': 'private, max-age=60',
    'x-content-type-options': 'nosniff',
    ...(url.searchParams.get('download')
      ? { 'content-disposition': `attachment; filename="${name}"` }
      : {}),
  };
  const opts = { errorCorrectionLevel: 'M' as const, margin: 2 };
  if (svg) {
    const body = await QRCode.toString(link, { ...opts, type: 'svg' });
    return new Response(body, {
      headers: {
        ...headers,
        'content-type': 'image/svg+xml',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
      },
    });
  }
  const png = await QRCode.toBuffer(link, { ...opts, type: 'png', width: 1200 });
  return new Response(new Uint8Array(png), {
    headers: { ...headers, 'content-type': 'image/png' },
  });
}

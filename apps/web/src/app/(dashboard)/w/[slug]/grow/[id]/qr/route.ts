import QRCode from 'qrcode';
import { getEntryPoint, membershipBySlug } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { getSession } from '@/lib/session';

/**
 * GET /w/<brand>/grow/<id>/qr?format=png|svg[&download=1]: the QR code for a link. PNG at
 * 1200 px prints sharply up to about 10 cm; SVG scales to any size (packaging, posters).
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
  const entry = await getEntryPoint(
    appPool(),
    { workspaceId: membership.workspaceId, userId: session.user.id, role: membership.role },
    id,
  );
  if (!entry?.link) return new Response('Not found.', { status: 404 });
  const url = new URL(req.url);
  const svg = url.searchParams.get('format') === 'svg';
  const name = `whatsapp-qr-${entry.code.toLowerCase()}.${svg ? 'svg' : 'png'}`;
  const headers: Record<string, string> = {
    'cache-control': 'private, max-age=300',
    'x-content-type-options': 'nosniff',
    ...(url.searchParams.get('download')
      ? { 'content-disposition': `attachment; filename="${name}"` }
      : {}),
  };
  // Error correction M survives a scuffed print; a quiet zone of 2 modules is enough on white.
  const opts = { errorCorrectionLevel: 'M' as const, margin: 2 };
  if (svg) {
    const body = await QRCode.toString(entry.link, { ...opts, type: 'svg' });
    return new Response(body, {
      headers: {
        ...headers,
        'content-type': 'image/svg+xml',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
      },
    });
  }
  const png = await QRCode.toBuffer(entry.link, { ...opts, type: 'png', width: 1200 });
  return new Response(new Uint8Array(png), {
    headers: { ...headers, 'content-type': 'image/png' },
  });
}

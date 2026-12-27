import { linkSourceOf, shortUrl } from '@nudgely/core';
import {
  getPosterKit,
  getPosterLogo,
  getShortLink,
  membershipBySlug,
  POSTER_TEXT_RE,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { linkBase } from '@/lib/links';
import { isPosterSize, posterPdf, posterPng, qrPng, qrSvg } from '@/lib/posters';
import { getSession } from '@/lib/session';

const FORMATS = ['pdf', 'png', 'qr-png', 'qr-svg'] as const;
type Format = (typeof FORMATS)[number];

/**
 * GET /w/<brand>/links/<id>/poster?size=a4|a5|a6|sticker&format=pdf|png|qr-png|qr-svg
 *   [&src=poster][&headline=…][&subtext=…][&download=1]
 * A printable poster (or just the QR code) for a short link, with the brand's logo in the code.
 * The code opens the short link with ?src=<label> (default "poster"), so scans get their own
 * line in the link's stats.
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
  const actor = {
    workspaceId: membership.workspaceId,
    userId: session.user.id,
    role: membership.role,
  };
  const link = await getShortLink(appPool(), actor, id);
  if (!link) return new Response('Not found.', { status: 404 });

  const q = new URL(req.url).searchParams;
  const size = q.get('size') ?? 'a4';
  const format = (q.get('format') ?? 'pdf') as Format;
  if (!isPosterSize(size) || !FORMATS.includes(format))
    return new Response('Unknown size or format.', { status: 400 });
  const src = q.has('src') ? linkSourceOf(q.get('src')) : 'poster';
  const text = (k: string, max: number, fallback: string) => {
    const v = (q.get(k) ?? '').trim();
    return v && v.length <= max && POSTER_TEXT_RE.test(v) ? v : fallback;
  };

  const [kit, logo] = await Promise.all([
    getPosterKit(appPool(), actor),
    getPosterLogo(appPool(), actor),
  ]);
  const url = shortUrl(linkBase(), link.slug, src);
  const name = `${link.slug}-${format.startsWith('qr') ? 'qr' : size}`;
  const headers: Record<string, string> = {
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    ...(q.get('download')
      ? {
          'content-disposition': `attachment; filename="${name}.${format === 'qr-svg' ? 'svg' : format === 'pdf' ? 'pdf' : 'png'}"`,
        }
      : {}),
  };

  if (format === 'qr-svg')
    return new Response(qrSvg(url, logo), {
      headers: {
        ...headers,
        'content-type': 'image/svg+xml',
        // The logo is an embedded data: image; nothing else may load or run.
        'content-security-policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'",
      },
    });
  if (format === 'qr-png')
    return new Response(new Uint8Array(await qrPng(url, logo)), {
      headers: { ...headers, 'content-type': 'image/png' },
    });

  const input = {
    url,
    displayUrl: shortUrl(linkBase(), link.slug).replace(/^https?:\/\//, ''),
    headline: text('headline', 60, kit.headline),
    subtext: text('subtext', 120, kit.subtext),
    brand: kit.brand,
    color: kit.color,
    logo,
    size,
  };
  if (format === 'png')
    return new Response(new Uint8Array(await posterPng(input)), {
      headers: { ...headers, 'content-type': 'image/png' },
    });
  return new Response(new Uint8Array(await posterPdf(input)), {
    headers: {
      ...headers,
      'content-type': 'application/pdf',
      'content-security-policy': "default-src 'none'; sandbox",
    },
  });
}

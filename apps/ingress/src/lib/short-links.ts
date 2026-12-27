import { createHmac, randomBytes } from 'node:crypto';
import { isLikelyBot } from '@nudgely/core/links';
import { SHORT_SLUG_RE, linkSourceOf } from '@nudgely/core/short-links';
import { followCustomLink, type Pool } from '@nudgely/db';
import { clientIp } from './client-ip';
import { PAGE_CSP } from './security-headers';

export type FollowCustom = (
  slug: string,
  source: string | null,
  bot: boolean,
  visitor: string | null,
) => Promise<string | null>;

export function createFollowCustom(pool: Pool): FollowCustom {
  return (slug, source, bot, visitor) => followCustomLink(pool, slug, source, bot, visitor);
}

// Without LINK_VISITOR_SECRET each server keeps its own random key: unique counts then work per
// server, which is only a problem with several ingress servers behind one domain.
let fallbackKey: Buffer | null = null;
function visitorKey(): Buffer | string {
  const s = process.env.LINK_VISITOR_SECRET;
  if (s && s.length >= 16) return s;
  return (fallbackKey ??= randomBytes(32));
}

/**
 * A 16-hex visitor key for counting unique visitors: a keyed hash of the India-time day, the
 * link, the caller's address and browser. The address and browser are never stored, and the
 * day in the hash means the same person cannot be followed from one day to the next.
 */
export function visitorHash(
  slug: string,
  ip: string | null,
  userAgent: string | null,
  now = new Date(),
  key: Buffer | string = visitorKey(),
): string | null {
  if (!ip) return null;
  const day = new Date(now.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
  return createHmac('sha256', key)
    .update(`${day}\n${slug}\n${ip}\n${(userAgent ?? '').slice(0, 300)}`)
    .digest('hex')
    .slice(0, 16);
}

const page = (status: number, title: string, body: string) =>
  new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1 style="font-size:1.25rem">${title}</h1><p>${body}</p></body></html>`,
    {
      status,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': PAGE_CSP,
        'x-frame-options': 'DENY',
        'x-robots-tag': 'noindex',
      },
    },
  );

/**
 * GET/HEAD /<slug>: a brand's custom short link (migration 086). 302 to the destination stored
 * with the link and nothing else, so no part of the request can choose where people go.
 * ?src=poster labels the visit for separate stats and is not passed on.
 */
export async function handleCustomLink(
  request: Request,
  rawSlug: string,
  follow: FollowCustom,
  log?: (e: string, f: Record<string, unknown>) => void,
): Promise<Response> {
  // Printed links get typed: accept upper case, but never anything outside the slug rules.
  const slug = rawSlug.toLowerCase();
  if (!SHORT_SLUG_RE.test(slug))
    return page(404, 'Link not found', 'This link is not valid. Check where you found it.');
  const ua = request.headers.get('user-agent');
  const bot = isLikelyBot(ua, request.method);
  const source = linkSourceOf(new URL(request.url).searchParams.get('src'));
  const visitor = bot ? null : visitorHash(slug, clientIp(request.headers), ua);
  let url: string | null;
  try {
    url = await follow(slug, source, bot, visitor);
  } catch (err) {
    log?.('custom_link_lookup_failed', {
      error: err instanceof Error ? err.message.slice(0, 120) : 'error',
    });
    return page(
      503,
      'Please try again',
      'We could not open this link just now. Try again in a minute.',
    );
  }
  if (!url)
    return page(404, 'Link not available', 'This link has expired or is no longer available.');
  return new Response(null, {
    status: 302,
    headers: {
      location: url,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex',
    },
  });
}

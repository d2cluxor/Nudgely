import { LINK_CODE_RE, isLikelyBot } from '@nudgely/core/links';
import { clickIdFromUrl } from '@nudgely/core/link-events';
import { withRole, type Pool } from '@nudgely/db';

/** `clickId`: Meta's click id appended to the link by the Marketing Messages API (A6). */
export type FollowLink = (
  code: string,
  bot: boolean,
  clickId?: string | null,
) => Promise<string | null>;

/**
 * Resolves a code through app.follow_short_link (SECURITY DEFINER), which also records the click;
 * with Meta's click id, app.follow_short_link_mm keeps it so Meta's link events can be matched.
 */
export function createFollow(pool: Pool): FollowLink {
  return (code, bot, clickId) =>
    withRole(pool, 'app_ingress', async (db) => {
      const r = clickId
        ? await db.query<{ url: string | null }>(
            'select app.follow_short_link_mm($1, $2, $3) as url',
            [code, bot, clickId],
          )
        : await db.query<{ url: string | null }>('select app.follow_short_link($1, $2) as url', [
            code,
            bot,
          ]);
      return r.rows[0]?.url ?? null;
    });
}

const page = (status: number, title: string, body: string) =>
  new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1 style="font-size:1.25rem">${title}</h1><p>${body}</p></body></html>`,
    {
      status,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    },
  );

/**
 * GET/HEAD /l/<code> (doc 14 §4.2): 302 to the destination with UTMs and the click token.
 * Previews, scanners and HEAD requests are recorded as bots and never counted. No cookies,
 * no logging of IP or user agent: only the code, the time and the bot flag are stored.
 */
export async function handleLinkClick(
  request: Request,
  code: string,
  follow: FollowLink,
  log?: (e: string, f: Record<string, unknown>) => void,
): Promise<Response> {
  if (!LINK_CODE_RE.test(code))
    return page(404, 'Link not found', 'This link is not valid. Check the message it came from.');
  const bot = isLikelyBot(request.headers.get('user-agent'), request.method);
  let url: string | null;
  try {
    const clickId = clickIdFromUrl(request.url);
    url = clickId ? await follow(code, bot, clickId) : await follow(code, bot);
  } catch (err) {
    log?.('link_lookup_failed', {
      error: err instanceof Error ? err.message.slice(0, 120) : 'error',
    });
    return page(
      503,
      'Please try again',
      'We could not open this link just now. Try again in a minute.',
    );
  }
  if (!url) return page(404, 'Link expired', 'This link has expired or no longer exists.');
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

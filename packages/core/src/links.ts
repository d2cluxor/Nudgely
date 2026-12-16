/**
 * Click tracking (doc 14 §4). Each tracked-link button gets a short link per message:
 * https://<link domain>/l/<code>. The redirect adds UTMs and a click token (`ndg_ct`) so the
 * merchant's own analytics see the traffic and an order can carry the token back.
 */
export const LINK_CODE_RE = /^[A-Za-z0-9]{10}$/;
export const CLICK_TOKEN_PARAM = 'ndg_ct';
/** Clicks of one message within this many seconds count once (doc 14 §4.4). */
export const CLICK_DEDUPE_SECONDS = 30;

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** 10 random base62 characters (~59 bits): not sequential, no PII. */
export function newLinkCode(): string {
  let out = '';
  while (out.length < 10) {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    // Bytes >= 248 (= 62 * 4) are dropped so every character is equally likely.
    for (const b of bytes) if (b < 248 && out.length < 10) out += ALPHABET[b % 62];
  }
  return out;
}

export function isLinkDestination(url: string): boolean {
  if (url.length > 2000) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !!u.hostname.includes('.');
  } catch {
    return false;
  }
}

export interface LinkUtm {
  source: string;
  medium: string;
  campaign: string;
  id?: string;
}

/** Destination with UTMs (existing ones on the URL are kept) and the click token. */
export function trackedDestination(url: string, utm: LinkUtm, code: string): string {
  const u = new URL(url);
  const set = (k: string, v: string | undefined) => {
    if (v && !u.searchParams.has(k)) u.searchParams.set(k, v);
  };
  set('utm_source', utm.source);
  set('utm_medium', utm.medium);
  set('utm_campaign', utm.campaign);
  set('utm_id', utm.id);
  u.searchParams.set(CLICK_TOKEN_PARAM, code);
  return u.toString();
}

/** Slug for utm_campaign: "Diwali Sale — VIPs" → "diwali-sale-vips". */
export function utmSlug(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'campaign'
  );
}

/** The click token an order carries back in its landing URL, if any. */
export function clickTokenFrom(landingSite: string | null | undefined): string | null {
  if (!landingSite) return null;
  const m = new RegExp(`[?&]${CLICK_TOKEN_PARAM}=([A-Za-z0-9]{10})(?:&|#|$)`).exec(landingSite);
  return m ? m[1]! : null;
}

const BOT_UA =
  /bot|crawler|spider|preview|facebookexternalhit|whatsapp|slackbot|discordbot|telegrambot|skypeuripreview|bingpreview|headless|curl|wget|python-requests|go-http-client|okhttp/i;

/**
 * Link previews and scanners, not people (doc 14 §4.4). WhatsApp's own preview fetcher uses a
 * "WhatsApp/x.y" user agent; the in-app browser of a person tapping the link does not.
 */
export function isLikelyBot(userAgent: string | null | undefined, method = 'GET'): boolean {
  if (method.toUpperCase() !== 'GET') return true;
  if (!userAgent || userAgent.length < 10) return true;
  return BOT_UA.test(userAgent);
}

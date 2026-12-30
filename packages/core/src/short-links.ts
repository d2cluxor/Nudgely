/**
 * Custom short links (migration 086): a brand's own links on the shared link domain, such as
 * https://go.nudgely.app/diwali, with click counts. Printed QR posters point at them too.
 *
 * The redirect only ever sends people to the destination stored with the link, so the link
 * domain is never an open redirect: no part of the request URL becomes the Location.
 */

import { waMeLink } from './entry-points';

/** Back-half rules: lowercase letters, digits and single hyphens, 3–40 characters. */
export const SHORT_SLUG_RE = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,39}$/;
export const SHORT_LINK_LIMITS = {
  name: 80,
  url: 2000,
  waText: 500,
  utmValue: 80,
  slugMin: 3,
  slugMax: 40,
} as const;
/** Links stop working after at most this long (printed posters outlive campaigns). */
export const MAX_EXPIRY_DAYS = 5 * 365;
/** `?src=poster` on a short link: where the click came from, for separate stats. */
export const LINK_SOURCE_RE = /^[a-z0-9-]{1,24}$/;

/**
 * Back-halves nobody may take: paths the link domain already serves, words that could pass
 * for the platform itself, and common phishing bait.
 */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  // Paths served by the ingress app (and likely future ones)
  'l',
  'u',
  'pay',
  'flows',
  'storefront',
  'webhooks',
  'webhook',
  'widget',
  'popups',
  'sub',
  'm',
  'healthz',
  'health',
  'api',
  'static',
  'assets',
  'public',
  'robots',
  'sitemap',
  'favicon',
  'well-known',
  'next',
  // The platform
  'nudgely',
  'admin',
  'administrator',
  'app',
  'apps',
  'dashboard',
  'console',
  'staff',
  'root',
  'system',
  'settings',
  'account',
  'accounts',
  'auth',
  'login',
  'logout',
  'signin',
  'signup',
  'sign-in',
  'sign-up',
  'register',
  'password',
  'reset',
  'verify',
  'verification',
  'oauth',
  'sso',
  'billing',
  'invoice',
  'invoices',
  'payment',
  'payments',
  'checkout',
  'refund',
  'support',
  'help',
  'status',
  'docs',
  'about',
  'terms',
  'privacy',
  'legal',
  'security',
  'abuse',
  'report',
  'contact',
  'blog',
  'www',
  'mail',
  'email',
  'link',
  'links',
  'go',
  'qr',
  'poster',
  'posters',
  'short',
  'unsubscribe',
  'optout',
  'opt-out',
  'stop',
  // Third parties people trust
  'whatsapp',
  'wa',
  'meta',
  'facebook',
  'instagram',
  'google',
  'shopify',
  'razorpay',
  'cashfree',
  'payu',
  'paytm',
  'phonepe',
  'gpay',
  'upi',
  'bank',
  'kyc',
  'otp',
  'test',
]);

/** Lower case and trimmed; "/Diwali-Sale" → "diwali-sale". */
export function normalizeSlug(raw: string): string {
  return raw.trim().replace(/^\/+/, '').toLowerCase();
}

/** Why a back-half cannot be used, or null when it can. */
export function slugProblem(slug: string): string | null {
  if (slug.length < SHORT_LINK_LIMITS.slugMin || slug.length > SHORT_LINK_LIMITS.slugMax)
    return 'The short link ending must be 3 to 40 characters.';
  if (!SHORT_SLUG_RE.test(slug))
    return 'Use lowercase letters, digits and single hyphens only, not at the start or end.';
  if (RESERVED_SLUGS.has(slug)) return `"${slug}" is reserved. Pick another ending.`;
  return null;
}

const AUTO_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'; // no l/o/0/1: easy to type from print

/** A random 7-character back-half (32^7 ≈ 34 billion) for links without a custom one. */
export function newAutoSlug(): string {
  let out = '';
  while (out.length < 7) {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    for (const b of bytes) if (out.length < 7) out += AUTO_ALPHABET[b % 32];
  }
  // A random ending can still spell a reserved word ("support" is 7 letters).
  return RESERVED_SLUGS.has(out) ? newAutoSlug() : out;
}

export interface ShortLinkUtm {
  source?: string;
  medium?: string;
  campaign?: string;
  term?: string;
  content?: string;
}
export const UTM_KEYS = ['source', 'medium', 'campaign', 'term', 'content'] as const;
const UTM_VALUE_RE = /^[A-Za-z0-9._~+-]{1,80}$/;

/** UTM values cleaned up; an error message when one has odd characters. */
export function cleanUtm(
  raw: Partial<Record<(typeof UTM_KEYS)[number], unknown>>,
): { ok: true; value: ShortLinkUtm } | { ok: false; error: string } {
  const value: ShortLinkUtm = {};
  for (const k of UTM_KEYS) {
    const v = typeof raw[k] === 'string' ? (raw[k] as string).trim() : '';
    if (!v) continue;
    if (!UTM_VALUE_RE.test(v))
      return {
        ok: false,
        error: `utm_${k} may use letters, digits and - _ . ~ + only (up to 80 characters).`,
      };
    value[k] = v;
  }
  return { ok: true, value };
}

/**
 * The destination with UTM parameters added. A parameter already on the URL wins, so a
 * brand that pasted its own tracking keeps it. WhatsApp links get none (wa.me ignores them).
 */
export function withUtm(url: string, utm: ShortLinkUtm): string {
  const u = new URL(url);
  if (isWhatsAppHost(u.hostname)) return u.toString();
  for (const k of UTM_KEYS) {
    const v = utm[k];
    if (v && !u.searchParams.has(`utm_${k}`)) u.searchParams.set(`utm_${k}`, v);
  }
  return u.toString();
}

export function isWhatsAppHost(host: string): boolean {
  const h = host.toLowerCase();
  return (
    h === 'wa.me' || h === 'api.whatsapp.com' || h === 'whatsapp.com' || h === 'www.whatsapp.com'
  );
}

/** The digits of the number a wa.me / api.whatsapp.com link opens, or null. */
export function whatsAppNumberOf(url: string): string | null {
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    if (h === 'wa.me') return /^\/(\d{6,15})\/?$/.exec(u.pathname)?.[1] ?? null;
    if (isWhatsAppHost(h)) return /^\d{6,15}$/.exec(u.searchParams.get('phone') ?? '')?.[0] ?? null;
    return null;
  } catch {
    return null;
  }
}

/**
 * Checks a destination a brand typed: https only, a real host name, no user:password part,
 * not the link domain itself (no loops), and a WhatsApp link only to one of the brand's own
 * numbers (`brandPhones` in E.164).
 */
export function destinationProblem(
  url: string,
  opts: { linkHost?: string; brandPhones?: readonly string[] } = {},
): string | null {
  if (!url) return 'Enter the web address the link opens.';
  if (url.length > SHORT_LINK_LIMITS.url) return 'That web address is too long.';
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 'Enter a full web address starting with https://';
  }
  if (u.protocol !== 'https:') return 'The web address must start with https://';
  if (u.username || u.password) return 'Remove the user name or password from the web address.';
  const host = u.hostname.toLowerCase();
  if (!host.includes('.') || host.endsWith('.') || /^[\d.]+$/.test(host) || host.startsWith('['))
    return 'Use a web address with a domain name, like https://yourstore.com/sale';
  if (opts.linkHost && host === opts.linkHost.toLowerCase())
    return 'A short link cannot point at another short link.';
  if (isWhatsAppHost(host)) {
    const n = whatsAppNumberOf(url);
    const own = (opts.brandPhones ?? []).map((p) => p.replace(/[^0-9]/g, ''));
    if (!n || !own.includes(n))
      return 'WhatsApp links must open a chat with one of your own connected numbers.';
  }
  return null;
}

export const SHORT_LINK_KINDS = ['url', 'whatsapp', 'optin'] as const;
export type ShortLinkKind = (typeof SHORT_LINK_KINDS)[number];

export interface ShortLinkInput {
  name: unknown;
  kind: unknown;
  /** kind url */
  url?: unknown;
  /** kind whatsapp: the brand's number (E.164) and the message the chat opens with */
  phone?: string | null;
  waText?: unknown;
  /** kind optin: the wa.me link of an opt-in link (built by the caller) */
  optinLink?: string | null;
  slug?: unknown;
  utm?: Partial<Record<(typeof UTM_KEYS)[number], unknown>>;
  expiresAt?: unknown;
}

export interface ShortLinkValue {
  name: string;
  kind: ShortLinkKind;
  /** What the brand entered (before UTMs). */
  targetUrl: string;
  waText: string | null;
  /** null = make one up */
  slug: string | null;
  utm: ShortLinkUtm;
  expiresAt: Date | null;
  /** Where the redirect sends people: targetUrl plus UTMs. */
  destination: string;
}

/** Validates a create/edit form. `now` is for tests. */
export function validateShortLink(
  input: ShortLinkInput,
  opts: { linkHost?: string; brandPhones?: readonly string[]; now?: Date } = {},
): { ok: true; value: ShortLinkValue } | { ok: false; error: string } {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > SHORT_LINK_LIMITS.name)
    return { ok: false, error: 'Give the link a name (up to 80 characters).' };
  const kind = input.kind;
  if (typeof kind !== 'string' || !(SHORT_LINK_KINDS as readonly string[]).includes(kind))
    return { ok: false, error: 'Choose what the link opens.' };
  let targetUrl: string;
  let waText: string | null = null;
  if (kind === 'url') {
    targetUrl = typeof input.url === 'string' ? input.url.trim() : '';
  } else if (kind === 'whatsapp') {
    if (!input.phone) return { ok: false, error: 'Connect a WhatsApp number first.' };
    waText = typeof input.waText === 'string' ? input.waText.trim() : '';
    if (waText.length > SHORT_LINK_LIMITS.waText)
      return { ok: false, error: 'Keep the WhatsApp message under 500 characters.' };
    targetUrl = waText
      ? waMeLink(input.phone, waText)
      : `https://wa.me/${input.phone.replace(/[^0-9]/g, '')}`;
  } else {
    if (!input.optinLink) return { ok: false, error: 'Choose an opt-in link.' };
    targetUrl = input.optinLink;
  }
  const bad = destinationProblem(targetUrl, opts);
  if (bad) return { ok: false, error: bad };

  let slug: string | null = null;
  if (typeof input.slug === 'string' && input.slug.trim()) {
    slug = normalizeSlug(input.slug);
    const p = slugProblem(slug);
    if (p) return { ok: false, error: p };
  }
  const utm = cleanUtm(input.utm ?? {});
  if (!utm.ok) return utm;

  let expiresAt: Date | null = null;
  if (input.expiresAt instanceof Date || (typeof input.expiresAt === 'string' && input.expiresAt)) {
    const d =
      input.expiresAt instanceof Date ? input.expiresAt : new Date(input.expiresAt as string);
    const now = opts.now ?? new Date();
    if (Number.isNaN(d.getTime())) return { ok: false, error: 'Enter a valid expiry date.' };
    if (d.getTime() <= now.getTime())
      return { ok: false, error: 'The expiry must be in the future.' };
    if (d.getTime() > now.getTime() + MAX_EXPIRY_DAYS * 86_400_000)
      return { ok: false, error: 'The expiry can be at most 5 years away.' };
    expiresAt = d;
  }
  const destination = withUtm(targetUrl, utm.value);
  if (destination.length > 2600) return { ok: false, error: 'That web address is too long.' };
  return {
    ok: true,
    value: {
      name,
      kind: kind as ShortLinkKind,
      targetUrl,
      waText,
      slug,
      utm: utm.value,
      expiresAt,
      destination,
    },
  };
}

/** The address printed and shared: https://go.nudgely.app/diwali (optionally ?src=poster). */
export function shortUrl(base: string, slug: string, source?: string | null): string {
  const b = base.replace(/\/+$/, '');
  return source && LINK_SOURCE_RE.test(source) ? `${b}/${slug}?src=${source}` : `${b}/${slug}`;
}

/** The `src` of a request, when it is a valid source label; anything else is ignored. */
export function linkSourceOf(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.toLowerCase();
  return LINK_SOURCE_RE.test(s) ? s : null;
}

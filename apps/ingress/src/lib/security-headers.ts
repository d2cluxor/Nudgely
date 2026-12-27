/**
 * Security headers for the link domain. Kept free of app imports so next.config.ts can load it.
 *
 * - Every response: nosniff, no referrer (nothing here needs one: the pages already send
 *   no-referrer, and webhooks and the pixel do not care), and HSTS in production.
 * - The customer pages (/pay, /u, /l): a page CSP that allows no scripts at all and no framing.
 *   The pay and unsubscribe pages send the same policy themselves.
 * - The chat button (/widget/<token>.js) is a script that brands load with <script src> on their
 *   own sites, so it gets no framing or page rules at all; it must stay loadable from anywhere.
 */
export const PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

export const PAGE_PATHS = ['/pay/:path*', '/u/:path*', '/l/:path*'];

export interface HeaderRule {
  source: string;
  headers: { key: string; value: string }[];
}

export function ingressHeaders(prod: boolean): HeaderRule[] {
  return [
    {
      source: '/:path*',
      headers: [
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'no-referrer' },
        ...(prod
          ? [{ key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' }]
          : []),
      ],
    },
    ...PAGE_PATHS.map((source) => ({
      source,
      headers: [
        { key: 'Content-Security-Policy', value: PAGE_CSP },
        { key: 'X-Frame-Options', value: 'DENY' },
      ],
    })),
  ];
}

/** The headers a path gets from ingressHeaders (simple prefix matching, for tests and checks). */
export function headersFor(path: string, prod: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rule of ingressHeaders(prod)) {
    const prefix = rule.source.replace('/:path*', '');
    if (prefix === '' || path === prefix || path.startsWith(`${prefix}/`))
      for (const h of rule.headers) out[h.key] = h.value;
  }
  return out;
}

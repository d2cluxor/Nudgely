import { describe, expect, it } from 'vitest';
import { readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EMBEDDED_PATH,
  FRAME_DENY_SOURCE,
  ROUTE_HANDLER_PATH,
  webCsp,
  webStaticHeaders,
} from './security-headers';

const directive = (csp: string, name: string) =>
  csp
    .split(';')
    .map((d) => d.trim())
    .find((d) => d.startsWith(`${name} `));

describe('webCsp', () => {
  it('locks scripts to the nonce with no eval or inline in production', () => {
    const csp = webCsp({ nonce: 'abc123', dev: false });
    const script = directive(csp, 'script-src')!;
    expect(script).toContain("'nonce-abc123'");
    expect(script).toContain("'strict-dynamic'");
    expect(script).not.toContain("'unsafe-eval'");
    expect(script).not.toContain("'unsafe-inline'");
    expect(directive(csp, 'object-src')).toBe("object-src 'none'");
    expect(directive(csp, 'base-uri')).toBe("base-uri 'self'");
    expect(directive(csp, 'frame-ancestors')).toBe("frame-ancestors 'none'");
    expect(directive(csp, 'worker-src')).toBe("worker-src 'self'");
    expect(directive(csp, 'form-action')).toContain('https://*.myshopify.com');
  });

  it('allows eval only in development', () => {
    expect(directive(webCsp({ nonce: 'n', dev: true }), 'script-src')).toContain("'unsafe-eval'");
  });

  it('lets only Shopify admin and the shop frame the embedded app, keeping the nonce', () => {
    const csp = webCsp({ nonce: 'n1', dev: false, embeddedShop: 'glow.myshopify.com' });
    expect(directive(csp, 'frame-ancestors')).toBe(
      'frame-ancestors https://glow.myshopify.com https://admin.shopify.com',
    );
    const script = directive(csp, 'script-src')!;
    expect(script).toContain("'nonce-n1'");
    expect(script).toContain('https://cdn.shopify.com');
    expect(script).not.toContain("'unsafe-inline'");
    // A made-up shop is not added.
    expect(
      directive(webCsp({ nonce: 'n', dev: false, embeddedShop: 'evil.com' }), 'frame-ancestors'),
    ).toBe('frame-ancestors https://admin.shopify.com');
    expect(
      directive(webCsp({ nonce: 'n', dev: false, embeddedShop: null }), 'frame-ancestors'),
    ).toBe('frame-ancestors https://admin.shopify.com');
    // Normal pages do not load Shopify's script.
    expect(directive(webCsp({ nonce: 'n', dev: false }), 'script-src')).not.toContain('shopify');
  });
});

describe('webStaticHeaders', () => {
  const all = (prod: boolean) =>
    Object.fromEntries(
      webStaticHeaders(prod)
        .filter((r) => r.source === '/:path*' || r.source === FRAME_DENY_SOURCE)
        .flatMap((r) => r.headers.map((h) => [h.key, h.value])),
    );
  /** Headers a path gets (Next matches `source` against the whole path). */
  const forPath = (path: string) =>
    Object.fromEntries(
      webStaticHeaders(true)
        .filter((r) => (r.source === '/:path*' ? true : new RegExp(`^${r.source}$`).test(path)))
        .flatMap((r) => r.headers.map((h) => [h.key, h.value])),
    );

  it('only the embedded Shopify app may be framed', () => {
    for (const p of ['/', '/w/x', '/w/x/settings/billing', '/shopify', '/shopify/apps', '/login'])
      expect(forPath(p)['X-Frame-Options'], p).toBe('DENY');
    for (const p of ['/shopify/app', '/shopify/app/'])
      expect(forPath(p)['X-Frame-Options'], p).toBeUndefined();
    expect(EMBEDDED_PATH.test('/shopify/app')).toBe(true);
    expect(EMBEDDED_PATH.test('/shopify/apps')).toBe(false);
    expect(EMBEDDED_PATH.test('/shopify')).toBe(false);
    expect(ROUTE_HANDLER_PATH.test('/shopify/app')).toBe(false);
  });

  it('denies framing and sets HSTS in production only', () => {
    expect(all(true)['X-Frame-Options']).toBe('DENY');
    expect(all(true)['Strict-Transport-Security']).toBe('max-age=63072000; includeSubDomains');
    expect(all(false)['Strict-Transport-Security']).toBeUndefined();
    expect(all(true)['Cross-Origin-Opener-Policy']).toBe('same-origin-allow-popups');
  });

  it('keeps the service worker rule', () => {
    expect(webStaticHeaders(true).some((r) => r.source === '/sw.js')).toBe(true);
  });
});

describe('ROUTE_HANDLER_PATH', () => {
  const appDir = fileURLToPath(new URL('../app', import.meta.url));
  function routes(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) return routes(full);
      return name === 'route.ts' ? [full] : [];
    });
  }
  /** app/(dashboard)/w/[slug]/media/[fileId]/route.ts -> /w/x/media/x */
  function samplePath(file: string): string {
    const parts = relative(appDir, file).split(sep).slice(0, -1);
    return (
      '/' +
      parts
        .filter((p) => !/^\(.*\)$/.test(p))
        .map((p) => (p.startsWith('[') ? 'x' : p))
        .join('/')
    );
  }

  it('covers every route handler outside /api, so the page CSP never replaces theirs', () => {
    const missing = routes(appDir)
      .map(samplePath)
      .filter((p) => !p.startsWith('/api/') && !ROUTE_HANDLER_PATH.test(p));
    expect(missing).toEqual([]);
  });

  it('leaves pages under the page CSP', () => {
    for (const p of [
      '/w/x',
      '/w/x/inbox',
      '/w/x/audience/x',
      '/w/x/settings/billing',
      '/admin/compliance',
      '/join/x',
      '/w/x/media',
      '/oauth/authorize',
    ])
      expect(ROUTE_HANDLER_PATH.test(p), p).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { PAGE_CSP, headersFor } from './security-headers';

describe('ingress security headers', () => {
  it('keeps the chat button script loadable from any site', () => {
    const h = headersFor('/widget/abcdefghijklmnopqrstuvwx.js', true);
    expect(h['X-Frame-Options']).toBeUndefined();
    expect(h['Content-Security-Policy']).toBeUndefined();
    expect(h['X-Content-Type-Options']).toBe('nosniff');
  });

  it('stops the customer pages from being framed', () => {
    for (const p of ['/pay/abc', '/u/abc', '/l/abc']) {
      const h = headersFor(p, true);
      expect(h['X-Frame-Options']).toBe('DENY');
      expect(h['Content-Security-Policy']).toBe(PAGE_CSP);
    }
    expect(PAGE_CSP).toContain("frame-ancestors 'none'");
    expect(PAGE_CSP).not.toContain('script-src');
  });

  it('sends nosniff, no-referrer and HSTS everywhere, webhooks included', () => {
    const h = headersFor('/webhooks/whatsapp', true);
    expect(h['X-Content-Type-Options']).toBe('nosniff');
    expect(h['Referrer-Policy']).toBe('no-referrer');
    expect(h['Strict-Transport-Security']).toBe('max-age=63072000; includeSubDomains');
    expect(h['X-Frame-Options']).toBeUndefined();
    expect(headersFor('/webhooks/whatsapp', false)['Strict-Transport-Security']).toBeUndefined();
  });

  it('does not treat /usage or /payments as customer pages', () => {
    expect(headersFor('/usage', true)['X-Frame-Options']).toBeUndefined();
    expect(headersFor('/payments', true)['X-Frame-Options']).toBeUndefined();
  });
});

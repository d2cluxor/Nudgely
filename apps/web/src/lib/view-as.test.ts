import { describe, expect, it } from 'vitest';
import { ROUTE_HANDLER_PATH } from './security-headers';
import { isActionRequest, minutesLeft, viewAsBannerText, viewAsRole } from './view-as';

const headers = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });

describe('view as brand helpers', () => {
  it('read only maps to analyst (masked, cannot send); make changes to admin', () => {
    expect(viewAsRole('read')).toBe('analyst');
    expect(viewAsRole('write')).toBe('admin');
  });

  it('spots server actions with and without JavaScript', () => {
    expect(isActionRequest(headers({ 'next-action': 'abc123' }))).toBe(true);
    expect(isActionRequest(headers({ 'content-type': 'multipart/form-data; boundary=x' }))).toBe(
      true,
    );
    expect(isActionRequest(headers({ 'content-type': 'application/x-www-form-urlencoded' }))).toBe(
      true,
    );
    expect(isActionRequest(headers({ accept: 'text/html' }))).toBe(false);
  });

  it('counts minutes down and words the banner', () => {
    const now = Date.parse('2026-12-30T10:00:00Z');
    expect(minutesLeft('2026-12-30T10:23:10Z', now)).toBe(24);
    expect(minutesLeft('2026-12-30T09:59:00Z', now)).toBe(0);
    expect(viewAsBannerText('Ghee Co', 'read', '2026-12-30T10:24:00Z', now)).toBe(
      'Viewing as Ghee Co — read only — ends in 24 min',
    );
    expect(viewAsBannerText('Ghee Co', 'write', '2026-12-30T09:00:00Z', now)).toBe(
      'Viewing as Ghee Co — can make changes — ending now',
    );
  });

  it('downloads and exports are route handlers, so they never get a page path (no view-as)', () => {
    for (const p of [
      '/w/ghee/audience/exports/1',
      '/w/ghee/audience/c1/export',
      '/w/ghee/settings/billing/return',
      '/w/ghee/templates/forms/f1/responses/csv',
    ])
      expect(ROUTE_HANDLER_PATH.test(p), p).toBe(true);
    expect(ROUTE_HANDLER_PATH.test('/w/ghee/campaigns')).toBe(false);
  });
});

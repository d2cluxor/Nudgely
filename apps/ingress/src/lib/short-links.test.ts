import { describe, expect, it, vi } from 'vitest';
import { handleCustomLink, visitorHash, type FollowCustom } from './short-links';

const phone = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36';
const req = (path: string, method = 'GET', ua: string | null = phone) =>
  new Request(`https://go.test${path}`, {
    method,
    headers: { ...(ua ? { 'user-agent': ua } : {}), 'x-real-ip': '203.0.113.7' },
  });
const stored = 'https://chai.co/sale?utm_source=poster';

describe('GET /:slug (custom short links)', () => {
  it('redirects to the stored destination only, with the source label recorded', async () => {
    const follow = vi.fn<FollowCustom>(async () => stored);
    const res = await handleCustomLink(
      req('/Diwali?src=poster&next=https://evil.example/&url=https://evil.example/'),
      'Diwali',
      follow,
    );
    expect(res.status).toBe(302);
    // The Location is exactly what the database returned; nothing from the request is used.
    expect(res.headers.get('location')).toBe(stored);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const [slug, source, bot, visitor] = follow.mock.calls[0]!;
    expect([slug, source, bot]).toEqual(['diwali', 'poster', false]);
    expect(visitor).toMatch(/^[0-9a-f]{16}$/);
  });

  it('ignores a bad source label and counts previews and HEAD as bots without a visitor key', async () => {
    const follow = vi.fn<FollowCustom>(async () => stored);
    await handleCustomLink(req('/diwali?src=<script>'), 'diwali', follow);
    await handleCustomLink(req('/diwali', 'GET', 'WhatsApp/2.24.1 A'), 'diwali', follow);
    await handleCustomLink(req('/diwali', 'HEAD'), 'diwali', follow);
    expect(follow.mock.calls.map((c) => [c[1], c[2], c[3]])).toEqual([
      [null, false, expect.stringMatching(/^[0-9a-f]{16}$/)],
      [null, true, null],
      [null, true, null],
    ]);
  });

  it('refuses invalid endings without a lookup, and handles unknown links and outages', async () => {
    const follow = vi.fn<FollowCustom>(async () => null);
    for (const bad of ['ab', '-abc', 'a--b', 'evil.example', 'a/b', 'x'.repeat(41)]) {
      const res = await handleCustomLink(req('/x'), bad, follow);
      expect(res.status).toBe(404);
      expect(res.headers.get('location')).toBeNull();
    }
    expect(follow).not.toHaveBeenCalled();
    const gone = await handleCustomLink(req('/old-sale'), 'old-sale', follow);
    expect(gone.status).toBe(404);
    expect(gone.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(await gone.text()).toContain('no longer available');
    const down = await handleCustomLink(req('/diwali'), 'diwali', async () => {
      throw new Error('connection refused');
    });
    expect(down.status).toBe(503);
  });
});

describe('visitorHash', () => {
  it('is stable within a day, differs across days, links and people, and needs an address', () => {
    const at = new Date('2026-12-27T06:00:00Z');
    const a = visitorHash('diwali', '203.0.113.7', phone, at, 'k'.repeat(32));
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(
      visitorHash('diwali', '203.0.113.7', phone, new Date('2026-12-27T17:00:00Z'), 'k'.repeat(32)),
    ).toBe(a);
    // 19:00 UTC is past midnight in India: a new day.
    expect(
      visitorHash('diwali', '203.0.113.7', phone, new Date('2026-12-27T19:00:00Z'), 'k'.repeat(32)),
    ).not.toBe(a);
    expect(visitorHash('holi', '203.0.113.7', phone, at, 'k'.repeat(32))).not.toBe(a);
    expect(visitorHash('diwali', '203.0.113.8', phone, at, 'k'.repeat(32))).not.toBe(a);
    expect(visitorHash('diwali', null, phone, at, 'k'.repeat(32))).toBeNull();
  });
});

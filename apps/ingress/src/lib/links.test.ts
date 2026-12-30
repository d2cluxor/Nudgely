import { describe, expect, it, vi } from 'vitest';
import { handleLinkClick } from './links';

const phone = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36';
const req = (method = 'GET', ua: string | null = phone) =>
  new Request('https://go.test/l/Ab3kZ9qW2x', { method, headers: ua ? { 'user-agent': ua } : {} });

describe('GET /l/:code', () => {
  it('redirects people and records the click', async () => {
    const follow = vi.fn(
      async (_code: string, _bot: boolean) =>
        'https://chai.co/sale?utm_source=whatsapp&ndg_ct=Ab3kZ9qW2x',
    );
    const res = await handleLinkClick(req(), 'Ab3kZ9qW2x', follow);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(
      'https://chai.co/sale?utm_source=whatsapp&ndg_ct=Ab3kZ9qW2x',
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(follow).toHaveBeenCalledWith('Ab3kZ9qW2x', false);
  });

  it('marks previews and HEAD requests as bots but still redirects', async () => {
    const follow = vi.fn(async (_code: string, _bot: boolean) => 'https://chai.co/');
    expect(
      (await handleLinkClick(req('GET', 'WhatsApp/2.24.1 A'), 'Ab3kZ9qW2x', follow)).status,
    ).toBe(302);
    expect((await handleLinkClick(req('HEAD'), 'Ab3kZ9qW2x', follow)).status).toBe(302);
    expect(follow.mock.calls.map((c) => c[1])).toEqual([true, true]);
  });

  it('rejects bad codes without a lookup, and handles unknown links and outages', async () => {
    const follow = vi.fn(async (_code: string, _bot: boolean): Promise<string | null> => null);
    expect((await handleLinkClick(req(), '../etc', follow)).status).toBe(404);
    expect(follow).not.toHaveBeenCalled();
    const gone = await handleLinkClick(req(), 'Ab3kZ9qW2x', follow);
    expect(gone.status).toBe(404);
    expect(await gone.text()).toContain('expired');
    const down = await handleLinkClick(req(), 'Ab3kZ9qW2x', async () => {
      throw new Error('connection refused');
    });
    expect(down.status).toBe(503);
  });

  it('passes on Meta’s click id from a Marketing Messages API link open (A6)', async () => {
    const follow = vi.fn(
      async (_code: string, _bot: boolean, _clickId?: string | null) => 'https://chai.co/',
    );
    const r = new Request('https://go.test/l/Ab3kZ9qW2x?click_id=ABC.123', {
      headers: { 'user-agent': phone },
    });
    expect((await handleLinkClick(r, 'Ab3kZ9qW2x', follow)).status).toBe(302);
    expect(follow).toHaveBeenCalledWith('Ab3kZ9qW2x', false, 'ABC.123');
  });
});

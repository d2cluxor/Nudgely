import { describe, expect, it } from 'vitest';
import {
  RESERVED_SLUGS,
  SHORT_SLUG_RE,
  cleanUtm,
  destinationProblem,
  linkSourceOf,
  newAutoSlug,
  normalizeSlug,
  shortUrl,
  slugProblem,
  validateShortLink,
  whatsAppNumberOf,
  withUtm,
} from './short-links';

describe('short link endings', () => {
  it('accepts lowercase letters, digits and single inner hyphens, 3 to 40 characters', () => {
    for (const ok of ['diwali', 'sale-2026', 'abc', 'a1b', 'x'.repeat(40), 'holi-offer-50']) {
      expect(slugProblem(ok)).toBeNull();
    }
    for (const bad of [
      'ab',
      'x'.repeat(41),
      '-sale',
      'sale-',
      'big--sale',
      'Diwali',
      'sale!',
      'हिंदी',
      'a b',
      'a.b',
      'a_b',
    ]) {
      expect(slugProblem(bad)).not.toBeNull();
    }
  });

  it('refuses reserved words and normalises what people type', () => {
    for (const r of [
      'pay',
      'api',
      'admin',
      'login',
      'whatsapp',
      'support',
      'webhooks',
      'healthz',
      'widget',
    ]) {
      expect(RESERVED_SLUGS.has(r)).toBe(true);
      if (r.length >= 3) expect(slugProblem(r)).toMatch(/reserved/);
    }
    expect(normalizeSlug('  /Diwali-Sale ')).toBe('diwali-sale');
  });

  it('makes random endings that follow the rules and avoid look-alike characters', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const s = newAutoSlug();
      expect(s).toMatch(SHORT_SLUG_RE);
      expect(s).toMatch(/^[a-km-np-z2-9]{7}$/);
      expect(RESERVED_SLUGS.has(s)).toBe(false);
      seen.add(s);
    }
    expect(seen.size).toBe(500);
  });
});

describe('UTM parameters', () => {
  it('adds UTMs without overwriting the ones already on the address', () => {
    const u = new URL(
      withUtm('https://chai.co/sale?utm_source=keep&x=1#top', {
        source: 'poster',
        medium: 'qr',
        campaign: 'diwali-2026',
        content: 'a4',
      }),
    );
    expect(u.searchParams.get('utm_source')).toBe('keep');
    expect(u.searchParams.get('utm_medium')).toBe('qr');
    expect(u.searchParams.get('utm_campaign')).toBe('diwali-2026');
    expect(u.searchParams.get('utm_content')).toBe('a4');
    expect(u.searchParams.get('utm_term')).toBeNull();
    expect(u.searchParams.get('x')).toBe('1');
    expect(u.hash).toBe('#top');
  });

  it('never adds UTMs to a WhatsApp link, and refuses odd characters', () => {
    expect(withUtm('https://wa.me/919800000000?text=Hi', { source: 'poster' })).toBe(
      'https://wa.me/919800000000?text=Hi',
    );
    expect(cleanUtm({ source: ' instagram ', medium: '' })).toEqual({
      ok: true,
      value: { source: 'instagram' },
    });
    expect(cleanUtm({ campaign: 'diwali sale' }).ok).toBe(false);
    expect(cleanUtm({ campaign: '"><script>' }).ok).toBe(false);
  });
});

describe('destinations (no open redirect, no loops)', () => {
  const opts = { linkHost: 'go.nudgely.app', brandPhones: ['+919800000000'] };
  it('allows https addresses on a real domain only', () => {
    expect(destinationProblem('https://chai.co/sale', opts)).toBeNull();
    for (const bad of [
      'http://chai.co/',
      'javascript:alert(1)',
      'data:text/html,hi',
      '//chai.co/',
      'chai.co',
      'https://localhost/',
      'https://127.0.0.1/',
      'https://[::1]/',
      'https://user:pw@chai.co/',
      'https://go.nudgely.app/other',
      `https://chai.co/${'x'.repeat(2000)}`,
    ]) {
      expect(destinationProblem(bad, opts), bad).not.toBeNull();
    }
  });

  it('allows WhatsApp links only to the brand’s own numbers', () => {
    expect(whatsAppNumberOf('https://wa.me/919800000000?text=Hi')).toBe('919800000000');
    expect(whatsAppNumberOf('https://api.whatsapp.com/send?phone=919800000000')).toBe(
      '919800000000',
    );
    expect(destinationProblem('https://wa.me/919800000000?text=Hi', opts)).toBeNull();
    expect(destinationProblem('https://wa.me/14155550000', opts)).toMatch(/your own/);
    expect(destinationProblem('https://wa.me/message/ABC', opts)).toMatch(/your own/);
  });
});

describe('validateShortLink', () => {
  const now = new Date('2026-12-27T00:00:00Z');
  const opts = { linkHost: 'go.nudgely.app', brandPhones: ['+919800000000'], now };

  it('builds the stored destination from the address and UTMs', () => {
    const r = validateShortLink(
      {
        name: ' Diwali poster ',
        kind: 'url',
        url: 'https://chai.co/diwali',
        slug: 'Diwali',
        utm: { source: 'poster', medium: 'print' },
        expiresAt: '2027-01-31T18:30:00Z',
      },
      opts,
    );
    expect(r).toMatchObject({
      ok: true,
      value: {
        name: 'Diwali poster',
        slug: 'diwali',
        targetUrl: 'https://chai.co/diwali',
        destination: 'https://chai.co/diwali?utm_source=poster&utm_medium=print',
      },
    });
  });

  it('builds a wa.me chat with the message for the brand’s number', () => {
    const r = validateShortLink(
      { name: 'Chat', kind: 'whatsapp', phone: '+919800000000', waText: 'Hi! Diwali offers?' },
      opts,
    );
    expect(r.ok && r.value.destination).toBe(
      'https://wa.me/919800000000?text=Hi!%20Diwali%20offers%3F',
    );
    expect(r.ok && r.value.slug).toBeNull();
  });

  it('refuses bad endings, past or far expiries, and missing parts', () => {
    const base = { name: 'X', kind: 'url', url: 'https://chai.co/' };
    expect(validateShortLink({ ...base, slug: 'pay' }, opts).ok).toBe(false);
    expect(validateShortLink({ ...base, expiresAt: '2026-12-01' }, opts).ok).toBe(false);
    expect(validateShortLink({ ...base, expiresAt: '2033-01-01' }, opts).ok).toBe(false);
    expect(validateShortLink({ ...base, expiresAt: 'soon' }, opts).ok).toBe(false);
    expect(validateShortLink({ ...base, name: '' }, opts).ok).toBe(false);
    expect(validateShortLink({ ...base, kind: 'ftp' }, opts).ok).toBe(false);
    expect(validateShortLink({ name: 'X', kind: 'whatsapp', phone: null }, opts).ok).toBe(false);
    expect(validateShortLink({ name: 'X', kind: 'optin', optinLink: null }, opts).ok).toBe(false);
  });
});

describe('short URLs and sources', () => {
  it('prints the address with an optional source label', () => {
    expect(shortUrl('https://go.nudgely.app/', 'diwali')).toBe('https://go.nudgely.app/diwali');
    expect(shortUrl('https://go.nudgely.app', 'diwali', 'poster')).toBe(
      'https://go.nudgely.app/diwali?src=poster',
    );
    expect(shortUrl('https://go.nudgely.app', 'diwali', 'Bad Label')).toBe(
      'https://go.nudgely.app/diwali',
    );
    expect(linkSourceOf('Poster')).toBe('poster');
    expect(linkSourceOf('a'.repeat(25))).toBeNull();
    expect(linkSourceOf(null)).toBeNull();
  });
});

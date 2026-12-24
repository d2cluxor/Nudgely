import { describe, expect, it } from 'vitest';
import {
  complaintVerdict,
  domainSendable,
  emailVariablesUsed,
  formatFrom,
  normaliseDomain,
  organisationalDomain,
  parseDmarc,
  parseEmailBlocks,
  renderEmail,
  STARTER_EMAILS,
  validateEmailTemplate,
  warmupDailyCap,
  type DnsRecord,
  type EmailTemplateDraft,
} from './email';

const base: EmailTemplateDraft = {
  name: 'Diwali sale',
  purpose: 'marketing',
  subject: 'Hi {{first_name}}, Diwali sale at {{shop_name}}',
  preheader: 'Up to 40% off',
  blocks: [
    { type: 'heading', text: 'Diwali sale' },
    { type: 'text', text: 'Line one\nline two\n\nNew <para> & more' },
    { type: 'button', text: 'Shop now', url: 'https://brand.in/sale' },
    { type: 'image', src: 'https://cdn.brand.in/a.jpg', alt: 'Lamps', href: '{{shop_url}}' },
    { type: 'divider' },
  ],
};

describe('email templates', () => {
  it('keeps only known blocks and fields, trimmed to limits', () => {
    const b = parseEmailBlocks([
      { type: 'heading', text: 'x'.repeat(500) },
      { type: 'script', text: 'bad' },
      { type: 'button', text: 'Go', url: ' https://a.in ', onclick: 'x' },
      null,
      { type: 'image', src: 'https://a.in/i.png', alt: 'i', href: '' },
    ]);
    expect(b).toEqual([
      { type: 'heading', text: 'x'.repeat(200) },
      { type: 'button', text: 'Go', url: 'https://a.in' },
      { type: 'image', src: 'https://a.in/i.png', alt: 'i' },
    ]);
    expect(parseEmailBlocks('nope')).toEqual([]);
  });

  it('explains what is wrong in plain words', () => {
    expect(validateEmailTemplate(base)).toEqual([]);
    const p = validateEmailTemplate({
      ...base,
      subject: '',
      blocks: [
        { type: 'button', text: '', url: 'http://insecure.in' },
        { type: 'image', src: 'ftp://x', alt: '' },
        { type: 'text', text: 'Hello {{nickname}}' },
      ],
    });
    expect(p).toEqual([
      'Write a subject line.',
      'Block 1: the button needs a label.',
      'Block 1: the button link must start with https://.',
      'Block 2: the image address must start with https://.',
      'Block 2: describe the image (shown when images are off, and read by screen readers).',
      'Unknown placeholders: {{nickname}}.',
    ]);
    expect(emailVariablesUsed(base).sort()).toEqual(['first_name', 'shop_name', 'shop_url']);
  });

  it('renders safe HTML and text, with one-click unsubscribe for marketing', () => {
    const r = renderEmail(
      base,
      { first_name: '<Asha>', shop_name: 'Kesar', shop_url: 'https://kesar.in' },
      {
        brand: 'Kesar',
        address: '12 MG Road, Pune 411001',
        unsubscribeUrl: 'https://go.example/u/tok123',
      },
      { link: (url, i) => `https://go.example/l/${i}?to=${encodeURIComponent(url)}` },
    );
    expect(r.subject).toBe('Hi <Asha>, Diwali sale at Kesar');
    expect(r.html).toContain('<title>Hi &lt;Asha&gt;, Diwali sale at Kesar</title>');
    expect(r.html).not.toContain('<Asha>');
    expect(r.html).toContain('Line one<br>line two');
    expect(r.html).toContain('New &lt;para&gt; &amp; more');
    expect(r.html).toContain('href="https://go.example/l/0?to=https%3A%2F%2Fbrand.in%2Fsale"');
    expect(r.html).toContain('href="https://go.example/l/1?to=https%3A%2F%2Fkesar.in"');
    expect(r.html).toContain('12 MG Road, Pune 411001');
    expect(r.html).toContain('>Unsubscribe</a>');
    expect(r.headers).toEqual({
      'List-Unsubscribe': '<https://go.example/u/tok123>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
    expect(r.text).toContain('Shop now: https://go.example/l/0');
    expect(r.text).toContain('Unsubscribe: https://go.example/u/tok123');
    expect(r.text).toContain('You’re getting this because you agreed to hear from Kesar.');
  });

  it('fills a missing first name with “there” and drops links that are not https', () => {
    const r = renderEmail(
      {
        ...base,
        purpose: 'transactional',
        blocks: [
          { type: 'text', text: 'Hi {{first_name}}' },
          { type: 'button', text: 'Cart', url: '{{checkout_url}}' },
        ],
      },
      { first_name: '  ' },
      { brand: 'Kesar', address: null, unsubscribeUrl: null },
    );
    expect(r.text).toMatch(/^Hi there/);
    expect(r.html).not.toContain('Cart</a>');
    expect(r.headers).toEqual({});
    expect(r.text).toContain('This is about your order with Kesar.');
  });

  it('starter templates are all valid', () => {
    for (const s of STARTER_EMAILS) expect(validateEmailTemplate(s), s.key).toEqual([]);
  });
});

describe('sender domains', () => {
  it('normalises what the merchant types and refuses free mailboxes', () => {
    expect(normaliseDomain(' https://Mail.Brand.in/path ')).toBe('mail.brand.in');
    expect(normaliseDomain('gmail.com')).toBeNull();
    expect(normaliseDomain('not a domain')).toBeNull();
    expect(organisationalDomain('mail.brand.co.in')).toBe('brand.co.in');
    expect(organisationalDomain('news.brand.in')).toBe('brand.in');
  });

  it('reads DMARC and decides when a domain may send', () => {
    expect(
      parseDmarc([['v=spf1 -all'], ['v=DMARC1; p=quarantine; ', 'rua=mailto:x@y.in']]),
    ).toEqual({ present: true, policy: 'quarantine' });
    expect(parseDmarc([])).toEqual({ present: false, policy: null });
    const rec = (purpose: string, status: DnsRecord['status']): DnsRecord => ({
      purpose,
      type: 'TXT',
      name: 'x',
      value: 'y',
      status,
    });
    expect(
      domainSendable([rec('DKIM', 'verified'), rec('SPF', 'verified')], {
        present: true,
        policy: 'none',
      }),
    ).toEqual({ ok: true, missing: [] });
    expect(
      domainSendable([rec('DKIM', 'pending'), rec('SPF', 'verified')], {
        present: false,
        policy: null,
      }),
    ).toEqual({
      ok: false,
      missing: ['DKIM', 'DMARC'],
    });
  });

  it('warms up a new domain and pauses on complaints', () => {
    const now = new Date('2026-12-24T10:00:00Z');
    expect(warmupDailyCap(null, now)).toBe(500);
    expect(warmupDailyCap(new Date('2026-12-24T01:00:00Z'), now)).toBe(500);
    expect(warmupDailyCap(new Date('2026-12-21T09:00:00Z'), now)).toBe(4000);
    expect(warmupDailyCap(new Date('2026-12-01T00:00:00Z'), now)).toBeNull();
    expect(complaintVerdict(10_000, 25)).toBe('pause');
    expect(complaintVerdict(10_000, 15)).toBe('warn');
    expect(complaintVerdict(10_000, 5)).toBe('ok');
    expect(complaintVerdict(100, 1)).toBe('ok');
    expect(formatFrom('Kesar "Kitchen"\r\n', 'hi@mail.kesar.in')).toBe(
      '"Kesar Kitchen" <hi@mail.kesar.in>',
    );
  });
});

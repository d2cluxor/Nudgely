import { describe, expect, it } from 'vitest';
import {
  emptyDraft,
  fillVariables,
  formatWhatsApp,
  hasErrors,
  lintTemplate,
  slugTemplateName,
  toMetaComponents,
  variableSlots,
  type TemplateDraft,
} from './templates';

const good = (): TemplateDraft => ({
  ...emptyDraft('cart_reminder_1', 'marketing'),
  header: { type: 'text', text: 'Your cart at {{1}}' },
  body: 'Hi {{1}}, you left *{{2}}* in your cart. It is still waiting for you.',
  footer: 'Reply STOP to unsubscribe',
  buttons: [
    { type: 'url', text: 'Complete order', url: 'https://shop.example.in/cart/{{1}}' },
    { type: 'quick_reply', text: 'Not now' },
  ],
  variables: {
    'header.1': { sample: 'Chai Co', binding: 'shop.name' },
    'body.1': { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' },
    'body.2': { sample: 'Masala chai 250g', binding: 'checkout.first_item' },
    'button.0.1': { sample: 'abc123', binding: 'checkout.recovery_url' },
  },
});
const codes = (d: TemplateDraft) => lintTemplate(d).map((i) => i.code);

describe('lintTemplate', () => {
  it('passes a well-formed template', () => {
    expect(lintTemplate(good())).toEqual([]);
  });

  it('catches variable problems', () => {
    expect(codes({ ...good(), body: 'Hi {{1}}, see {{3}} now.' })).toContain('vars_not_sequential');
    expect(codes({ ...good(), body: 'Hi {{1}} {{2}} there.' })).toContain('vars_adjacent');
    expect(codes({ ...good(), body: '{{1}}, your order is here.' })).toContain('vars_at_edge');
    expect(codes({ ...good(), body: 'Your order is ready, {{1}}.' })).toContain('vars_at_edge');
    expect(codes({ ...good(), header: { type: 'text', text: 'Hi {{1}} and {{2}}' } })).toContain(
      'too_many_vars',
    );
    expect(codes({ ...good(), footer: 'Bye {{1}}' })).toContain('footer_vars');
    const noSample = good();
    noSample.variables['body.2'] = { sample: '' };
    expect(codes(noSample)).toEqual(expect.arrayContaining(['sample_missing', 'binding_missing']));
  });

  it('checks lengths with real character counts (Hindi included)', () => {
    expect(codes({ ...good(), body: 'अ'.repeat(1024) })).not.toContain('body_long');
    expect(codes({ ...good(), body: 'a'.repeat(1025) })).toContain('body_long');
    expect(codes({ ...good(), footer: 'x'.repeat(61) })).toContain('footer_long');
  });

  it('checks buttons', () => {
    const qr = { type: 'quick_reply' as const, text: 'Yes' };
    expect(
      codes({
        ...good(),
        buttons: [qr, { type: 'phone', text: 'Call', phone: '+919876543210' }, qr],
      }),
    ).toContain('buttons_mixed');
    expect(
      codes({ ...good(), buttons: [{ type: 'phone', text: 'Call', phone: '98765' }] }),
    ).toContain('phone_invalid');
    expect(
      codes({ ...good(), buttons: [{ type: 'url', text: 'Go', url: 'https://bit.ly/x' }] }),
    ).toContain('url_shortener');
    expect(
      codes({ ...good(), buttons: [{ type: 'url', text: 'Go', url: 'https://a.in/{{1}}/x' }] }),
    ).toContain('url_var');
    expect(
      codes({ ...good(), buttons: [{ type: 'url', text: 'Go', url: 'javascript:alert(1)' }] }),
    ).toContain('url_invalid');
    expect(codes({ ...good(), buttons: [{ ...qr, text: 'x'.repeat(26) }] })).toContain(
      'button_long',
    );
    expect(codes({ ...good(), buttons: Array(11).fill(qr) })).toContain('buttons_many');
  });

  it('gives content guidance', () => {
    const utility = {
      ...good(),
      category: 'utility' as const,
      body: 'Hi {{1}}, flat 20% off on {{2}} today only!',
    };
    expect(codes(utility)).toContain('utility_promo');
    expect(codes({ ...good(), footer: '', buttons: [] })).toContain('no_opt_out');
    expect(codes({ ...good(), body: 'HI {{1}}, BIG NEWS ABOUT {{2}} FOR YOU TODAY.' })).toContain(
      'caps',
    );
    expect(hasErrors(lintTemplate({ ...good(), footer: '' }))).toBe(false);
  });
});

describe('helpers', () => {
  it('slugs names', () => {
    expect(slugTemplateName('  Cart Reminder #1 — Hindi ')).toBe('cart_reminder_1_hindi');
    expect(slugTemplateName('Café Offer')).toBe('cafe_offer');
  });

  it('lists variable slots', () => {
    expect(variableSlots(good()).map((s) => s.slot)).toEqual([
      'header.1',
      'body.1',
      'body.2',
      'button.0.1',
    ]);
  });

  it('builds Meta components with examples', () => {
    expect(toMetaComponents(good())).toEqual([
      {
        type: 'HEADER',
        format: 'TEXT',
        text: 'Your cart at {{1}}',
        example: { header_text: ['Chai Co'] },
      },
      { type: 'BODY', text: good().body, example: { body_text: [['Asha', 'Masala chai 250g']] } },
      { type: 'FOOTER', text: 'Reply STOP to unsubscribe' },
      {
        type: 'BUTTONS',
        buttons: [
          {
            type: 'URL',
            text: 'Complete order',
            url: 'https://shop.example.in/cart/{{1}}',
            example: ['https://shop.example.in/cart/abc123'],
          },
          { type: 'QUICK_REPLY', text: 'Not now' },
        ],
      },
    ]);
  });

  it('keeps markers aligned after emoji', () => {
    const t = formatWhatsApp([{ text: 'Sure 😊👋 after *5 pm* today', variable: false }]);
    expect(t.map((x) => [x.text, x.bold])).toEqual([
      ['Sure 😊👋 after ', false],
      ['5 pm', true],
      [' today', false],
    ]);
  });

  it('formats WhatsApp markup into tokens', () => {
    const t = formatWhatsApp(
      fillVariables(
        'Hi {{1}}, *big* _news_ ~old~ ```code``` and a * star',
        'body',
        good(),
        'samples',
      ),
    );
    expect(
      t.map((x) =>
        [x.text, x.bold && 'b', x.italic && 'i', x.strike && 's', x.mono && 'm', x.variable && 'v']
          .filter(Boolean)
          .join('|'),
      ),
    ).toEqual([
      'Hi ',
      'Asha|v',
      ', ',
      'big|b',
      ' ',
      'news|i',
      ' ',
      'old|s',
      ' ',
      'code|m',
      ' and a * star',
    ]);
    expect(fillVariables('Hi {{1}}', 'body', good(), 'names')).toEqual([
      { text: 'Hi ', variable: false },
      { text: '{{1}}', variable: true },
    ]);
  });
});

describe('round trip and input checks', () => {
  it('rebuilds a draft from Meta components', async () => {
    const { fromMetaComponents, parseDraft } = await import('./templates');
    const d = good();
    expect(fromMetaComponents(toMetaComponents(d), d.variables, d)).toEqual(d);
    expect(parseDraft(JSON.parse(JSON.stringify(d)))).toEqual(d);
  });

  it('rejects malformed input', async () => {
    const { parseDraft } = await import('./templates');
    expect(parseDraft(null)).toBeNull();
    expect(parseDraft({ ...good(), category: 'spam' })).toBeNull();
    expect(parseDraft({ ...good(), language: 'en; drop' })).toBeNull();
    expect(parseDraft({ ...good(), body: 'x'.repeat(5000) })).toBeNull();
    expect(parseDraft({ ...good(), buttons: [{ type: 'evil' }] })).toBeNull();
    expect(parseDraft({ ...good(), variables: { 'body.1; x': { sample: 'a' } } })).toBeNull();
    expect(
      parseDraft({
        ...good(),
        variables: { 'body.1': { sample: 'a', binding: 'contact.password' } },
      })?.variables['body.1'],
    ).toEqual({ sample: 'a' });
  });
});

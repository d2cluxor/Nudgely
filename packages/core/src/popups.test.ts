import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  ARM_JS,
  BUCKET_JS,
  MATCH_JS,
  POPUP_KINDS,
  assignArm,
  botVerdict,
  bucketOf,
  consentFromSubmission,
  contrast,
  defaultPopup,
  drawPrize,
  isDoubleOptInYes,
  matchesTargeting,
  normalizeSignupPhone,
  parsePopupDefinition,
  popupReport,
  publicPopup,
  seededRandom,
  signupEmail,
  validatePopup,
  type PopupTargeting,
  type PopupVisit,
} from './popups';

const T = (o: Partial<PopupTargeting> = {}): PopupTargeting => ({
  urlContains: [],
  urlExcludes: [],
  device: 'all',
  visitors: 'all',
  frequencyDays: 7,
  hideForSubscribers: true,
  ...o,
});
const V = (o: Partial<PopupVisit> = {}): PopupVisit => ({
  url: 'https://shop.example/products/chai',
  mobile: false,
  returning: false,
  lastShownAt: null,
  shownThisSession: false,
  knownSubscriber: false,
  now: 1_800_000_000_000,
  ...o,
});

describe('pop-up definitions', () => {
  it('every kind has a valid default', () => {
    for (const k of POPUP_KINDS) expect(validatePopup(defaultPopup(k)), k).toEqual([]);
  });

  it('parsing clamps numbers, drops unknown fields and keeps prizes only on wheels', () => {
    const d = parsePopupDefinition({
      kind: 'classic',
      trigger: { on: 'delay', seconds: 9999 },
      targeting: { urlContains: 'sale, /collections/\n', frequencyDays: -3, device: 'tv' },
      holdoutPercent: 90,
      prizes: [{ label: 'x', weight: 1, code: 'A' }],
      variants: [
        { weight: 2, design: { background: 'red', imageUrl: 'javascript:alert(1)' }, evil: true },
        {},
        {},
        {},
      ],
    });
    expect(d.trigger.seconds).toBe(300);
    expect(d.targeting).toMatchObject({
      urlContains: ['sale', '/collections/'],
      frequencyDays: 0,
      device: 'all',
    });
    expect(d.holdoutPercent).toBe(50);
    expect(d.prizes).toEqual([]);
    expect(d.variants.map((v) => v.key)).toEqual(['A', 'B', 'C']);
    expect(d.variants[0]!.design).toMatchObject({ background: '#ffffff', imageUrl: null });
  });

  it('refuses consent text that hides what people sign up for, and unreadable colours', () => {
    const d = defaultPopup('classic');
    d.variants[0]!.content.consentWhatsApp = 'I agree';
    expect(validatePopup(d).join(' ')).toMatch(/about WhatsApp/);
    d.variants[0]!.content.consentWhatsApp = 'Send me WhatsApp offers';
    expect(validatePopup(d).join(' ')).toMatch(/how to stop/);
    d.variants[0]!.content.consentWhatsApp = 'Send me WhatsApp offers. Reply STOP any time.';
    d.variants[0]!.design.text = '#eeeeee';
    expect(validatePopup(d).join(' ')).toMatch(/contrast/);
    expect(contrast('#ffffff', '#000000')).toBeCloseTo(21, 0);
  });

  it('a wheel needs slices with a chance, and one kind of code per slice', () => {
    const d = defaultPopup('spin');
    d.prizes = [{ label: 'A', weight: 0, code: 'X Y', codePool: 'pool' }];
    const errs = validatePopup(d).join(' ');
    expect(errs).toMatch(/at least 2 slices/);
    expect(errs).toMatch(/chance above 0/);
    expect(errs).toMatch(/letters, digits/);
    expect(errs).toMatch(/Pick one/);
  });

  it('the public config never carries codes or odds', () => {
    const p = publicPopup('id', 3, defaultPopup('spin'));
    const json = JSON.stringify(p);
    expect(p.wheel).toEqual(['5% off', '10% off', 'Free shipping', '15% off', 'Next time']);
    expect(json).not.toMatch(/SPIN10|FREESHIP|"weight":40|codePool/);
  });
});

describe('targeting', () => {
  const cases: Array<[string, PopupTargeting, PopupVisit, boolean]> = [
    ['every page', T(), V(), true],
    ['url contains', T({ urlContains: ['/collections/'] }), V(), false],
    ['url contains (case)', T({ urlContains: ['/PRODUCTS/'] }), V(), true],
    ['url excludes', T({ urlExcludes: ['chai'] }), V(), false],
    ['mobile only on desktop', T({ device: 'mobile' }), V(), false],
    ['desktop only on mobile', T({ device: 'desktop' }), V({ mobile: true }), false],
    ['new only, returning', T({ visitors: 'new' }), V({ returning: true }), false],
    ['returning only, new', T({ visitors: 'returning' }), V(), false],
    ['known subscriber hidden', T(), V({ knownSubscriber: true }), false],
    [
      'known subscriber shown when allowed',
      T({ hideForSubscribers: false }),
      V({ knownSubscriber: true }),
      true,
    ],
    [
      'shown 3 days ago, every 7',
      T(),
      V({ lastShownAt: 1_800_000_000_000 - 3 * 86_400_000 }),
      false,
    ],
    [
      'shown 8 days ago, every 7',
      T(),
      V({ lastShownAt: 1_800_000_000_000 - 8 * 86_400_000 }),
      true,
    ],
    [
      'once per session, already shown',
      T({ frequencyDays: 0 }),
      V({ shownThisSession: true }),
      false,
    ],
    ['once per session, not yet', T({ frequencyDays: 0 }), V({ lastShownAt: 1 }), true],
  ];
  const browser = runInNewContext(`(${MATCH_JS})`) as (t: PopupTargeting, v: PopupVisit) => boolean;
  it.each(cases)('%s', (_name, t, v, want) => {
    expect(matchesTargeting(t, v)).toBe(want);
    expect(browser(t, v)).toBe(want); // the script's copy agrees
  });
});

describe('A/B split', () => {
  const variants = [
    { key: 'A' as const, weight: 1 },
    { key: 'B' as const, weight: 1 },
    { key: 'C' as const, weight: 2 },
  ];
  const bucketJs = runInNewContext(`(${BUCKET_JS})`) as (s: string) => number;
  const armJs = runInNewContext(`(${ARM_JS})`) as (
    b: number,
    v: typeof variants,
    h: number,
  ) => string;

  it('is deterministic, matches the browser, and follows the weights and holdout', () => {
    const counts: Record<string, number> = { A: 0, B: 0, C: 0, void: 0 };
    for (let i = 0; i < 20_000; i++) {
      const vid = `visitor${i}abcdef`;
      const arm = assignArm('pop-1', vid, variants, 10);
      expect(assignArm('pop-1', vid, variants, 10)).toBe(arm);
      if (i % 500 === 0) {
        expect(bucketJs(`pop-1:${vid}`)).toBe(bucketOf(`pop-1:${vid}`));
        expect(armJs(bucketOf(`pop-1:${vid}`), variants, 10)).toBe(arm);
      }
      counts[arm]!++;
    }
    expect(counts.void! / 20_000).toBeCloseTo(0.1, 1);
    expect(counts.A! / 20_000).toBeCloseTo(0.225, 1);
    expect(counts.C! / 20_000).toBeCloseTo(0.45, 1);
    expect(assignArm('p', 'v', [], 0)).toBe('void');
  });

  it('different pop-ups split the same visitor independently', () => {
    const arms = new Set(
      Array.from({ length: 30 }, (_, i) => assignArm(`pop-${i}`, 'samevisitor123', variants, 0)),
    );
    expect(arms.size).toBeGreaterThan(1);
  });
});

describe('prize draw', () => {
  const prizes = defaultPopup('spin').prizes;

  it('the same seed draws the same prize', () => {
    const a = drawPrize(prizes, seededRandom(42));
    const b = drawPrize(prizes, seededRandom(42));
    expect(a).toEqual(b);
  });

  it('follows the weights and never draws a 0-weight slice', () => {
    const p = prizes.map((x, i) => (i === 3 ? { ...x, weight: 0 } : x));
    const rnd = seededRandom(7);
    const n: number[] = p.map(() => 0);
    for (let i = 0; i < 20_000; i++) n[drawPrize(p, rnd)!.index]!++;
    expect(n[3]).toBe(0);
    expect(n[0]! / 20_000).toBeCloseTo(40 / 92, 1);
    expect(n[4]! / 20_000).toBeCloseTo(2 / 92, 1);
  });

  it('reports a no-prize slice as not won, and nothing with no weights', () => {
    const d = drawPrize(
      [
        { label: 'Nope', weight: 1, code: null, codePool: null },
        { label: 'Zero', weight: 0, code: 'X', codePool: null },
      ],
      seededRandom(1),
    );
    expect(d).toMatchObject({ index: 0, won: false, code: null });
    expect(
      drawPrize([{ label: 'Zero', weight: 0, code: 'X', codePool: null }], seededRandom(1)),
    ).toBeNull();
  });
});

describe('submissions', () => {
  it('validates Indian mobile numbers', () => {
    expect(normalizeSignupPhone('98765 43210')).toEqual({ ok: true, e164: '+919876543210' });
    expect(normalizeSignupPhone('+91 98765-43210')).toEqual({ ok: true, e164: '+919876543210' });
    expect(normalizeSignupPhone('919876543210')).toEqual({ ok: true, e164: '+919876543210' });
    expect(normalizeSignupPhone('5876543210').ok).toBe(false); // not a mobile series
    expect(normalizeSignupPhone('12345').ok).toBe(false);
    expect(normalizeSignupPhone('').ok).toBe(false);
    expect(normalizeSignupPhone('+447911123456').ok).toBe(false);
    expect(normalizeSignupPhone('+447911123456', true)).toEqual({
      ok: true,
      e164: '+447911123456',
    });
  });

  it('catches bots by the hidden field and timing', () => {
    expect(botVerdict({ honeypot: '', elapsedMs: 5000 })).toBe('ok');
    expect(botVerdict({ honeypot: 'http://spam', elapsedMs: 5000 })).toBe('honeypot');
    expect(botVerdict({ honeypot: '', elapsedMs: 300 })).toBe('too_fast');
    expect(botVerdict({ honeypot: '', elapsedMs: 7 * 3_600_000 })).toBe('stale');
  });

  it('records consent only for ticked boxes, with the stored text', () => {
    const c = { ...defaultPopup('classic').variants[0]!.content, emailField: 'optional' as const };
    expect(consentFromSubmission(c, { whatsapp: false, email: true }, true)).toEqual({
      ok: false,
      error: expect.any(String),
    });
    const r = consentFromSubmission(c, { whatsapp: true, email: 'true' }, true);
    expect(r).toEqual({
      ok: true,
      records: [{ channel: 'whatsapp', purpose: 'marketing', text: c.consentWhatsApp }],
    });
    const both = consentFromSubmission(c, { whatsapp: true, email: true }, true);
    expect(both.ok && both.records.map((x) => x.channel)).toEqual(['whatsapp', 'email']);
    expect(
      consentFromSubmission(
        { ...c, requireWhatsAppConsent: false },
        { whatsapp: false, email: false },
        false,
      ),
    ).toEqual({ ok: true, records: [] });
    // Email ticked without an email address: no email consent.
    const noEmail = consentFromSubmission(c, { whatsapp: true, email: true }, false);
    expect(noEmail.ok && noEmail.records.length).toBe(1);
  });

  it('checks the email field by the setting', () => {
    const c = defaultPopup('classic').variants[0]!.content;
    expect(signupEmail(c, 'a@b.co')).toEqual({ ok: true, email: null });
    expect(signupEmail({ ...c, emailField: 'required' }, '')).toMatchObject({ ok: false });
    expect(signupEmail({ ...c, emailField: 'optional' }, 'Asha@Example.COM')).toEqual({
      ok: true,
      email: 'asha@example.com',
    });
    expect(signupEmail({ ...c, emailField: 'optional' }, 'nope')).toMatchObject({ ok: false });
  });

  it('reads a double opt-in reply', () => {
    expect(isDoubleOptInYes('Yes', false)).toBe(true);
    expect(isDoubleOptInYes('haan!', false)).toBe(true);
    expect(isDoubleOptInYes('Yes, subscribe me', true)).toBe(true);
    expect(isDoubleOptInYes('no thanks', true)).toBe(false);
    expect(isDoubleOptInYes('STOP', false)).toBe(false);
    expect(isDoubleOptInYes('what is this?', false)).toBe(false);
  });
});

describe('report', () => {
  it('computes conversion, revenue per view and lift against A', () => {
    const r = popupReport([
      { arm: 'A', views: 1000, signups: 50, orders: 10, revenue: 15000 },
      { arm: 'B', views: 1000, signups: 75, orders: 12, revenue: 18000.555 },
      { arm: 'void', views: 200, signups: 0, orders: 1, revenue: 900 },
    ]);
    expect(r.arms.map((a) => a.arm)).toEqual(['A', 'B', 'void']);
    expect(r.arms[0]).toMatchObject({ conversion: 0.05, revenuePerView: 15, liftVsA: null });
    expect(r.arms[1]!.liftVsA).toBeCloseTo(0.5);
    expect(r.arms[1]!.revenue).toBe(18000.56);
    expect(r.total).toMatchObject({ views: 2000, signups: 125, orders: 22 });
  });
});

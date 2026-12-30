import { describe, expect, it } from 'vitest';
import {
  buildTemplateCheckPrompt,
  demoTemplateCheck,
  linkProblems,
  parseTemplateCheck,
  scoreCampaign,
  templateRuleFindings,
  type ScoreInput,
} from './campaign-score';
import type { TemplateDraft } from './templates';

const tpl = (over: Partial<TemplateDraft> = {}): TemplateDraft => ({
  name: 'diwali',
  category: 'marketing',
  language: 'en',
  header: { type: 'none' },
  body: 'Hi {{1}}, our Diwali sale is live with 20% off on everything. Shop before Sunday.',
  footer: 'Reply STOP to unsubscribe',
  buttons: [{ type: 'url', text: 'Shop now', url: 'https://acme.in/sale' }],
  variables: { 'body.1': { sample: 'Meera', binding: 'contact.first_name', fallback: 'there' } },
  ...over,
});

// 12:00 IST on a weekday.
const noonIst = new Date('2026-12-30T06:30:00Z');
const good: ScoreInput = {
  channel: 'whatsapp',
  audience: 1000,
  sendable: 950,
  excluded: { noPhone: 10, noConsent: 30, suppressed: 5, frequencyCap: 5 },
  messagingLimit: 10_000,
  qualityRating: 'GREEN',
  category: 'marketing',
  template: tpl(),
  problems: [],
  pastOptOutRate: 0.004,
  pastCampaigns: 3,
  sendAt: noonIst,
  deferredTo: null,
  linkUrl: 'https://acme.in/sale',
  estimatedCost: 830,
  ai: null,
  now: noonIst,
};

describe('scoreCampaign fixtures', () => {
  it('a healthy campaign scores high and is not blocked', () => {
    const s = scoreCampaign(good);
    expect(s.score).toBe(100);
    expect(s.grade).toBe('good');
    expect(s.blocked).toBe(false);
    expect(s.items.find((i) => i.key === 'cost')?.message).toMatch(/₹830/);
  });

  it('missing variables are a hard error that blocks sending', () => {
    const s = scoreCampaign({
      ...good,
      template: tpl({
        variables: { 'body.1': { sample: 'Meera', binding: 'contact.first_name' } },
      }),
    });
    expect(s.blocked).toBe(true);
    expect(s.grade).toBe('poor');
    expect(s.items[0]).toMatchObject({ key: 'missing_variables', level: 'error' });
  });

  it('warnings lower the score but never block', () => {
    const s = scoreCampaign({
      ...good,
      sendable: 2000,
      messagingLimit: 1000,
      excluded: { noPhone: 0, noConsent: 600, suppressed: 0, frequencyCap: 250 },
      qualityRating: 'YELLOW',
      pastOptOutRate: 0.03,
      sendAt: new Date('2026-12-30T17:30:00Z'), // 23:00 IST
      linkUrl: 'http://bit.ly/x',
    });
    expect(s.blocked).toBe(false);
    const keys = s.items.map((i) => i.key);
    for (const k of [
      'messaging_limit',
      'consent',
      'frequency',
      'quality',
      'opt_out_rate',
      'send_time',
      'link_short:bit.ly',
    ])
      expect(keys).toContain(k);
    expect(s.score).toBe(100 - 20 - 15 - 8 - 10 - 15 - 10 - 10);
    expect(s.grade).toBe('poor');
  });

  it('flags marketing wording in a utility template and missing opt-out wording', () => {
    const s = scoreCampaign({
      ...good,
      category: 'utility',
      template: tpl({ category: 'utility', footer: '' }),
    });
    expect(s.items.map((i) => i.key)).toContain('category_mismatch');
    const m = scoreCampaign({ ...good, template: tpl({ footer: '' }) });
    expect(m.items.map((i) => i.key)).toContain('opt_out_wording');
  });

  it('red quality, review problems and the AI check are included', () => {
    const s = scoreCampaign({
      ...good,
      qualityRating: 'RED',
      problems: ['The segment is empty.'],
      ai: {
        risks: [
          { reason: 'Variable at the start', likelihood: 'high', suggestion: 'Add words first' },
        ],
        spammyWords: [],
        missingOptOut: false,
        tone: 'ok',
        summary: '',
      },
    });
    expect(s.blocked).toBe(true);
    expect(s.aiChecked).toBe(true);
    expect(s.items.find((i) => i.key.startsWith('ai:'))).toMatchObject({
      level: 'warning',
      points: 8,
    });
    expect(s.items.find((i) => i.key === 'quality')).toMatchObject({ points: 25 });
  });

  it('quiet hours deferral is information, not a penalty', () => {
    const s = scoreCampaign({
      ...good,
      sendAt: new Date('2026-12-30T17:30:00Z'),
      deferredTo: new Date('2026-12-31T04:30:00Z'),
    });
    expect(s.items.find((i) => i.key === 'send_time')).toMatchObject({ level: 'info', points: 0 });
  });
});

describe('template checks', () => {
  it('finds likely Meta rejection reasons and spam', () => {
    const f = templateRuleFindings(
      tpl({
        body: '{{1}} {{2}} WINNER!!! CLAIM NOW FREE GIFT guaranteed, share your OTP',
        footer: '',
      }),
    );
    const reasons = f.risks.map((r) => r.reason).join(' ');
    expect(reasons).toMatch(/starts or ends with a variable/);
    expect(reasons).toMatch(/next to each other/);
    expect(reasons).toMatch(/sensitive/);
    expect(f.spammyWords).toContain('guaranteed');
    expect(f.missingOptOut).toBe(true);
    expect(templateRuleFindings(tpl()).risks).toEqual([]);
  });
  it('checks links', () => {
    expect(linkProblems(['https://acme.in/x'])).toEqual([]);
    expect(linkProblems(['http://acme.in/x'])[0]!.key).toBe('link_http:acme.in');
    expect(linkProblems(['https://tinyurl.com/abc'])[0]!.key).toBe('link_short:tinyurl.com');
  });
  it('the AI check prompt strips personal data; the demo answer parses', () => {
    const r = buildTemplateCheckPrompt(
      tpl({ body: 'Call 9876543210 for {{1}} offer details now', footer: '' }),
    );
    expect(r.input).not.toContain('9876543210');
    const parsed = parseTemplateCheck(demoTemplateCheck(r.input));
    expect(parsed?.missingOptOut).toBe(true);
    expect(parseTemplateCheck({ risks: 'x' })).toBeNull();
  });
});

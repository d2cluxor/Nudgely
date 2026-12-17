import { describe, expect, it } from 'vitest';
import {
  clickTokenFrom,
  isLikelyBot,
  newLinkCode,
  trackedDestination,
  utmSlug,
  LINK_CODE_RE,
} from './links';
import {
  AUTO_REPLY_DEFAULTS,
  DEFAULT_KEYWORD_RULES,
  autoReplySettings,
  autoReplyText,
  classifyInbound,
} from './replies';
import { emptyDraft, lintTemplate } from './templates';
import { buildSendComponents, usesTrackedLink, broadcastBindingProblems } from './campaigns';

describe('tracked links', () => {
  it('makes unique codes and destinations with UTMs and a click token', () => {
    const codes = new Set(Array.from({ length: 500 }, newLinkCode));
    expect(codes.size).toBe(500);
    for (const c of codes) expect(c).toMatch(LINK_CODE_RE);
    const url = trackedDestination(
      'https://chai.co/sale?utm_source=keep',
      {
        source: 'whatsapp',
        medium: 'nudgely_campaign',
        campaign: utmSlug('Diwali Sale — VIPs!'),
        id: 'r1',
      },
      'Ab3kZ9qW2x',
    );
    const u = new URL(url);
    expect(u.searchParams.get('utm_source')).toBe('keep');
    expect(u.searchParams.get('utm_campaign')).toBe('diwali-sale-vips');
    expect(u.searchParams.get('ndg_ct')).toBe('Ab3kZ9qW2x');
    expect(clickTokenFrom(`/collections/sale?${u.searchParams}`)).toBe('Ab3kZ9qW2x');
    expect(clickTokenFrom('/products/x?ref=1')).toBeNull();
  });

  it('treats previews and scanners as bots', () => {
    expect(isLikelyBot('WhatsApp/2.23.20 A')).toBe(true);
    expect(isLikelyBot('facebookexternalhit/1.1')).toBe(true);
    expect(
      isLikelyBot(
        'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36',
      ),
    ).toBe(false);
    expect(isLikelyBot('Mozilla/5.0 (Linux; Android 14) Chrome/131', 'HEAD')).toBe(true);
    expect(isLikelyBot(null)).toBe(true);
  });

  it('fills a tracked-link button with the per-message code', () => {
    const d = {
      ...emptyDraft('diwali', 'marketing'),
      body: 'Hi {{1}}, our sale is on.',
      buttons: [{ type: 'url' as const, text: 'Shop now', url: 'https://go.nudgely.app/l/{{1}}' }],
      variables: {
        'body.1': { sample: 'Asha', binding: 'contact.first_name' as const, fallback: 'there' },
        'button.0.1': { sample: 'Ab3kZ9qW2x', binding: 'link.tracked' as const },
      },
    };
    expect(lintTemplate(d).filter((i) => i.severity === 'error')).toEqual([]);
    expect(usesTrackedLink(d)).toBe(true);
    expect(broadcastBindingProblems(d)).toEqual([]);
    const r = buildSendComponents(d, { firstName: 'Asha', linkCode: 'Xy12Xy12Xy' });
    expect(r.components[1]).toEqual({
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: [{ type: 'text', text: 'Xy12Xy12Xy' }],
    });
    expect(buildSendComponents(d, { firstName: 'Asha' }).missing).toEqual(['button.0.1']);
    const bad = {
      ...d,
      buttons: [{ type: 'url' as const, text: 'Shop', url: 'https://chai.co/{{1}}' }],
    };
    expect(lintTemplate(bad).map((i) => i.code)).toContain('tracked_link_url');
    const wrongSlot = {
      ...d,
      variables: { ...d.variables, 'body.1': { sample: 'x', binding: 'link.tracked' as const } },
    };
    expect(lintTemplate(wrongSlot).map((i) => i.code)).toContain('tracked_link_slot');
  });
});

describe('inbound keywords', () => {
  const c = (text: string, type = 'text', payload?: string) =>
    classifyInbound({ type, text, payload }, DEFAULT_KEYWORD_RULES);
  it('opts out on whole-message keywords only', () => {
    expect(c('STOP')).toMatchObject({ intent: 'stop', action: 'optout_marketing' });
    expect(c('  Stop!! ')).toMatchObject({ action: 'optout_marketing' });
    expect(c('stop all')).toMatchObject({ action: 'optout_all' });
    expect(c('Band karo')).toMatchObject({ action: 'optout_marketing' });
    expect(c('बंद करो')).toMatchObject({ action: 'optout_marketing' });
    expect(c('please stop these messages')).toMatchObject({
      action: 'optout_marketing',
      matched: 'please stop',
    });
    expect(c("don't stop my delivery")).toMatchObject({ intent: 'free_text', action: null });
    expect(c('stopping by the store')).toMatchObject({ intent: 'free_text' });
    expect(c('START')).toMatchObject({ intent: 'start', action: 'optin_marketing' });
  });
  it('reads quick-reply payloads and other buttons', () => {
    expect(c('Stop promotions', 'button', 'optout:marketing')).toMatchObject({
      intent: 'stop',
      action: 'optout_marketing',
    });
    expect(c('Yes, confirm', 'button', 'cod:confirm')).toMatchObject({
      intent: 'quick_reply',
      action: null,
    });
    expect(c('', 'image')).toMatchObject({ intent: 'other' });
  });
  it('applies custom rules', () => {
    expect(
      classifyInbound({ type: 'text', text: 'no more' }, [
        ...DEFAULT_KEYWORD_RULES,
        { matchType: 'exact', pattern: 'No more', action: 'optout_marketing' },
      ]),
    ).toMatchObject({ action: 'optout_marketing' });
  });
});

describe('keyword confirmation replies', () => {
  it('fills in defaults, keeps edits and can be turned off', () => {
    const d = autoReplySettings(null);
    expect(d.enabled).toBe(true);
    expect(autoReplyText(d, 'optout_marketing', 'Kapda Co')).toMatch(
      /^You won't get offers from Kapda Co on WhatsApp anymore\./,
    );
    const s = autoReplySettings({
      texts: { optin_marketing: '  Welcome back to {brand}!  ', optout_all: '', bogus: 'x' },
    });
    expect(autoReplyText(s, 'optin_marketing', 'Kapda Co')).toBe('Welcome back to Kapda Co!');
    expect(s.texts.optout_all).toBe(AUTO_REPLY_DEFAULTS.optout_all);
    expect(
      autoReplyText(autoReplySettings({ enabled: false }), 'optout_all', 'Kapda Co'),
    ).toBeNull();
  });
});

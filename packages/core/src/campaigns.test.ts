import { describe, expect, it } from 'vitest';
import {
  broadcastBindingProblems,
  buildSendComponents,
  estimateWhatsAppCost,
  inQuietHours,
  messagingTierLimit,
  nextSendableTime,
} from './campaigns';
import { emptyDraft, type TemplateDraft } from './templates';

const draft = (): TemplateDraft => ({
  ...emptyDraft('diwali'),
  header: { type: 'text', text: 'Hi {{1}}' },
  body: 'Hello {{1}}, {{2}} has a sale.\nUse {{3}}',
  buttons: [{ type: 'url', text: 'Shop', url: 'https://x.in/{{1}}' }],
  variables: {
    'header.1': { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' },
    'body.1': { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' },
    'body.2': { sample: 'Chai Co', binding: 'shop.name' },
    'body.3': { sample: 'X', binding: 'order.name' },
    'button.0.1': { sample: 'sale', binding: 'static', fallback: 'diwali' },
  },
});

describe('campaign rules', () => {
  it('quiet hours cross midnight in IST', () => {
    const q = { start: '21:00', end: '09:00' };
    expect(inQuietHours(new Date('2026-12-16T16:00:00Z'), q)).toBe(true); // 21:30 IST
    expect(inQuietHours(new Date('2026-12-16T03:00:00Z'), q)).toBe(true); // 08:30 IST
    expect(inQuietHours(new Date('2026-12-16T03:30:00Z'), q)).toBe(false); // 09:00 IST
    expect(nextSendableTime(new Date('2026-12-16T16:00:00Z'), q).toISOString()).toBe(
      '2026-12-17T03:30:00.000Z',
    );
    const ok = new Date('2026-12-16T06:00:00Z');
    expect(nextSendableTime(ok, q)).toBe(ok);
    expect(inQuietHours(ok, { start: '00:00', end: '00:00' })).toBe(false);
  });

  it('estimates cost with planning rates', () => {
    expect(estimateWhatsAppCost('marketing', 1000)).toBe(863.1);
    expect(estimateWhatsAppCost('utility', 10)).toBe(1.45);
  });

  it('flags slots a broadcast cannot fill and builds send parameters', () => {
    expect(broadcastBindingProblems(draft())).toEqual(['body.3']);
    const { components, missing } = buildSendComponents(draft(), {
      firstName: '',
      shopName: 'Chai Co',
    });
    expect(missing).toEqual(['body.3']);
    expect(components).toEqual([
      { type: 'header', parameters: [{ type: 'text', text: 'there' }] },
      {
        type: 'body',
        parameters: [
          { type: 'text', text: 'there' },
          { type: 'text', text: 'Chai Co' },
          { type: 'text', text: '' },
        ],
      },
      {
        type: 'button',
        sub_type: 'url',
        index: '0',
        parameters: [{ type: 'text', text: 'diwali' }],
      },
    ]);
    const named = buildSendComponents(draft(), { firstName: 'Asha\nRao' });
    expect((named.components[0] as { parameters: { text: string }[] }).parameters[0]!.text).toBe(
      'Asha Rao',
    );
  });

  it('fills the viewed product name and sends its link through the tracked button', () => {
    const d: TemplateDraft = {
      ...emptyDraft('browse_reminder'),
      body: 'Still thinking about {{1}}?',
      buttons: [{ type: 'url', text: 'See it again', url: 'https://go.example/l/{{1}}' }],
      variables: {
        'body.1': { sample: 'Tea', binding: 'product.title', fallback: 'the product you viewed' },
        'button.0.1': { sample: 'abc', binding: 'product.url' },
      },
    };
    const sent = buildSendComponents(d, {
      productTitle: 'Masala chai',
      productUrl: 'https://shop.example/products/masala-chai',
      linkCode: 'Ab12Cd',
    });
    expect(sent.missing).toEqual([]);
    expect(sent.components).toEqual([
      { type: 'body', parameters: [{ type: 'text', text: 'Masala chai' }] },
      {
        type: 'button',
        sub_type: 'url',
        index: '0',
        parameters: [{ type: 'text', text: 'Ab12Cd' }],
      },
    ]);
    const fallback = buildSendComponents(d, {});
    expect(fallback.components[0]).toEqual({
      type: 'body',
      parameters: [{ type: 'text', text: 'the product you viewed' }],
    });
    expect(fallback.missing).toEqual(['button.0.1']);
  });
});

describe('messagingTierLimit', () => {
  it('reads Meta tier names', () => {
    expect(messagingTierLimit('TIER_250')).toBe(250);
    expect(messagingTierLimit('TIER_2K')).toBe(2000);
    expect(messagingTierLimit('TIER_100K')).toBe(100000);
    expect(messagingTierLimit('TIER_UNLIMITED')).toBeNull();
    expect(messagingTierLimit(null)).toBeNull();
  });
});

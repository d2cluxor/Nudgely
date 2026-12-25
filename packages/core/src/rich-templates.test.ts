import { describe, expect, it } from 'vitest';
import { buildSendComponents } from './campaigns';
import {
  emptyDraft,
  fromMetaComponents,
  hasSendMedia,
  lintTemplate,
  parseDraft,
  resolveSendMedia,
  templateMediaIds,
  toMetaComponents,
  toSubmissionComponents,
  type TemplateDraft,
} from './templates';

const F1 = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a51';
const F2 = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a52';
const F3 = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a53';
const codes = (d: TemplateDraft) =>
  lintTemplate(d)
    .filter((i) => i.severity === 'error')
    .map((i) => i.code);

function offer(): TemplateDraft {
  return {
    ...emptyDraft('diwali_flash', 'marketing'),
    header: { type: 'image', mediaFileId: F1 },
    body: 'Diwali flash sale! Use the code below before it runs out.',
    buttons: [
      { type: 'copy_code', example: 'DIWALI20' },
      { type: 'url', text: 'Shop now', url: 'https://chai.example.in/sale' },
    ],
    offer: { text: 'Flat 20% off', hasExpiration: true, hours: 24 },
  };
}

function carousel(): TemplateDraft {
  const card = (id: string, name: string) => ({
    mediaFileId: id,
    body: `${name}: fresh this week`,
    buttons: [
      {
        type: 'url' as const,
        text: 'Buy now',
        url: `https://chai.example.in/${name.toLowerCase()}`,
      },
      { type: 'quick_reply' as const, text: 'Stop promotions' },
    ],
  });
  return {
    ...emptyDraft('winter_teas', 'marketing'),
    body: 'Our winter teas are here ☕',
    carousel: { format: 'image', cards: [card(F2, 'Masala'), card(F3, 'Kashmiri')] },
  };
}

describe('Rich templates', () => {
  it('needs the media file for an image header', () => {
    const d = {
      ...emptyDraft('promo', 'marketing'),
      header: { type: 'image' as const },
      body: 'Hello there, new arrivals!',
      footer: 'Reply STOP to unsubscribe',
    };
    expect(codes(d)).toEqual(['header_media']);
    expect(codes({ ...d, header: { type: 'image', mediaFileId: F1 } })).toEqual([]);
  });

  it('lints limited-time offers', () => {
    expect(codes(offer())).toEqual([]);
    expect(codes({ ...offer(), category: 'utility' })).toContain('offer_category');
    expect(codes({ ...offer(), footer: 'Reply STOP' })).toContain('offer_footer');
    expect(
      codes({
        ...offer(),
        offer: { text: 'A very long offer line', hasExpiration: false, hours: 1 },
      }),
    ).toContain('offer_text_long');
    expect(codes({ ...offer(), buttons: [{ type: 'copy_code', example: 'X' }] })).toContain(
      'offer_url',
    );
    expect(codes({ ...offer(), buttons: [...offer().buttons].reverse() })).toContain(
      'offer_code_first',
    );
    expect(codes({ ...offer(), offer: { text: 'Sale', hasExpiration: true, hours: 0 } })).toContain(
      'offer_hours',
    );
  });

  it('lints carousels', () => {
    expect(codes(carousel())).toEqual([]);
    const c = carousel();
    expect(codes({ ...c, carousel: { ...c.carousel!, cards: [c.carousel!.cards[0]!] } })).toContain(
      'carousel_count',
    );
    const mixed = carousel();
    mixed.carousel!.cards[1]!.buttons = [{ type: 'quick_reply', text: 'Tell me more' }];
    expect(codes(mixed)).toContain('card_buttons_same');
    const noMedia = carousel();
    delete noMedia.carousel!.cards[0]!.mediaFileId;
    expect(codes(noMedia)).toContain('card_media');
    expect(codes({ ...carousel(), footer: 'x' })).toContain('carousel_footer');
  });

  it('round-trips through stored components and submits header handles', () => {
    for (const d of [offer(), carousel()]) {
      const stored = toMetaComponents(d);
      const back = fromMetaComponents(stored, d.variables, d);
      expect(back).toEqual(d);
      expect(parseDraft(JSON.parse(JSON.stringify(d)))).toEqual(d);
    }
    const stored = toMetaComponents(carousel());
    expect(templateMediaIds(stored)).toEqual([F2, F3]);
    const sub = toSubmissionComponents(stored, { [F2]: 'h:2', [F3]: 'h:3' }) as Array<
      Record<string, unknown>
    >;
    const cards = (sub[1] as { cards: Array<{ components: Array<Record<string, unknown>> }> })
      .cards;
    expect(cards[0]!.components[0]).toEqual({
      type: 'HEADER',
      format: 'IMAGE',
      example: { header_handle: ['h:2'] },
    });
    expect(JSON.stringify(sub)).not.toContain('nudgely');
    const lto = toSubmissionComponents(toMetaComponents(offer()), { [F1]: 'h:1' });
    expect(lto[1]).toEqual({
      type: 'LIMITED_TIME_OFFER',
      limited_time_offer: { text: 'Flat 20% off', has_expiration: true },
    });
  });

  it('builds send components with media placeholders, the countdown and the coupon', async () => {
    const now = new Date('2026-12-25T10:00:00Z');
    const { components, missing } = buildSendComponents(offer(), { now });
    expect(missing).toEqual([]);
    expect(components).toEqual([
      { type: 'header', parameters: [{ type: 'image', image: { id: `nudgely-media:${F1}` } }] },
      {
        type: 'limited_time_offer',
        parameters: [
          {
            type: 'limited_time_offer',
            limited_time_offer: { expiration_time_ms: now.getTime() + 24 * 3_600_000 },
          },
        ],
      },
      {
        type: 'button',
        sub_type: 'copy_code',
        index: '0',
        parameters: [{ type: 'coupon_code', coupon_code: 'DIWALI20' }],
      },
    ]);
    expect(hasSendMedia(components)).toBe(true);
    const resolved = await resolveSendMedia(components, async (id) => `meta-${id.slice(-2)}`);
    expect(
      (resolved[0] as { parameters: Array<{ image: { id: string } }> }).parameters[0]!.image.id,
    ).toBe('meta-51');
    expect(hasSendMedia(resolved)).toBe(false);

    const c = buildSendComponents(carousel(), {});
    expect(c.components).toEqual([
      {
        type: 'carousel',
        cards: [
          {
            card_index: 0,
            components: [
              {
                type: 'header',
                parameters: [{ type: 'image', image: { id: `nudgely-media:${F2}` } }],
              },
            ],
          },
          {
            card_index: 1,
            components: [
              {
                type: 'header',
                parameters: [{ type: 'image', image: { id: `nudgely-media:${F3}` } }],
              },
            ],
          },
        ],
      },
    ]);
    const noMedia = carousel();
    delete noMedia.carousel!.cards[1]!.mediaFileId;
    expect(buildSendComponents(noMedia, {}).missing).toEqual(['card.1.media']);
  });
});

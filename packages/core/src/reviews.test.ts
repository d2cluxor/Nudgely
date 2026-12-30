import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REVIEW_SETTINGS,
  isLowRating,
  isSkipReply,
  judgeMePayload,
  judgeMeSkipReason,
  parseRating,
  parseReviewPayload,
  reviewButtonPayload,
  reviewDueAt,
  reviewFromFormAnswers,
  reviewLineKey,
  reviewReport,
  reviewSettingsProblems,
  starListMessage,
  thankYouText,
} from './reviews';
import { validateInteractive } from './interactive';

describe('parseRating', () => {
  it.each([
    ['5', 5],
    ['4 stars', 4],
    ['⭐⭐⭐', 3],
    ['⭐⭐⭐⭐⭐ 5', 5],
    ['★★', 2],
    ['1 star', 1],
    ['3/5', 3],
    ['four', 4],
    ['Paanch', 5],
  ])('%s → %s', (t, n) => expect(parseRating(t)).toBe(n));
  it.each(['6', '0', 'great product, 5 stars for sure', '', '⭐⭐ 4', 'hello'])('%s → null', (t) =>
    expect(parseRating(t)).toBeNull(),
  );
});

describe('payloads', () => {
  it('round-trips and rejects tampering', () => {
    const p = reviewButtonPayload('0123456789', 4, 'abcdef');
    expect(parseReviewPayload(p)).toEqual({ shortId: '0123456789', rating: 4, mac: 'abcdef' });
    expect(parseReviewPayload('rv1.0123456789.6.abcdef')).toBeNull();
    expect(parseReviewPayload('j1.0123456789.n.x.abcd')).toBeNull();
  });

  it('builds a valid five-row star list, best first', () => {
    const m = starListMessage(
      { productTitle: 'Cold brew', shopName: 'Chai Co', firstName: 'Asha' },
      '0123456789',
      (n) => `00000${n}`,
    );
    expect(validateInteractive(m)).toEqual([]);
    if (m.kind !== 'list') throw new Error('list');
    expect(m.sections[0]!.rows.map((r) => parseReviewPayload(r.id)?.rating)).toEqual([
      5, 4, 3, 2, 1,
    ]);
    expect(m.body).toContain('good or bad');
  });
});

describe('form answers', () => {
  it('reads rating and text by key or label', () => {
    expect(
      reviewFromFormAnswers([
        { key: 'rating', label: 'Your rating', text: '4' },
        { key: 'review', label: 'Tell us more', text: ' Lovely aroma ' },
      ]),
    ).toEqual({ rating: 4, body: 'Lovely aroma' });
    expect(reviewFromFormAnswers([{ key: 'q1', label: 'How was it', text: '⭐⭐' }]).rating).toBe(
      2,
    );
  });
});

describe('dedupe and Judge.me', () => {
  it('keys one review per order line', () => {
    expect(reviewLineKey({ orderId: 'o1', lineExternalId: '991', productId: 'p' })).toBe(
      'line:991',
    );
    expect(reviewLineKey({ orderId: 'o1', productId: 'p1' })).toBe('order:o1:p1');
  });

  it('builds the create-review body; stars-only gets a neutral line', () => {
    const p = judgeMePayload({
      shopDomain: 'chai.myshopify.com',
      productExternalId: '7001',
      name: 'Asha Rao',
      email: 'asha@example.com',
      rating: 2,
      body: '',
      pictureUrls: ['https://go.example/m/a', 'https://go.example/m/b'],
    });
    expect(p).toMatchObject({
      shop_domain: 'chai.myshopify.com',
      platform: 'shopify',
      id: 7001,
      rating: 2,
      email: 'asha@example.com',
    });
    expect(p.body).toBe('2 out of 5 stars (rated on WhatsApp).');
    expect(p.picture_urls).toHaveLength(2);
    expect(JSON.stringify(p)).not.toContain('verified');
  });

  it('says why a review cannot go', () => {
    expect(judgeMeSkipReason({ email: null, productExternalId: '1' })).toMatch(/email/);
    expect(judgeMeSkipReason({ email: 'a@b.co', productExternalId: null })).toMatch(/product/);
    expect(judgeMeSkipReason({ email: 'a@b.co', productExternalId: '1' })).toBeNull();
  });
});

describe('rules', () => {
  it('low ratings are 1–2', () => {
    expect([1, 2, 3, 4, 5].map(isLowRating)).toEqual([true, true, false, false, false]);
  });

  it('asks in the daytime IST', () => {
    // Delivered 22:00 IST on 1 Jan (16:30 UTC) + 5 days → 22:00 IST on 6 Jan → 11:00 IST on 7 Jan.
    const due = reviewDueAt(new Date('2027-01-01T16:30:00Z'), 5);
    expect(due.toISOString()).toBe('2027-01-07T05:30:00.000Z');
    const early = reviewDueAt(new Date('2027-01-01T00:00:00Z'), 2); // 05:30 IST
    expect(early.toISOString()).toBe('2027-01-03T05:30:00.000Z');
  });

  it('validates settings', () => {
    expect(reviewSettingsProblems(DEFAULT_REVIEW_SETTINGS)).toEqual([]);
    expect(reviewSettingsProblems({ ...DEFAULT_REVIEW_SETTINGS, askMode: 'form' })).toHaveLength(1);
    expect(
      reviewSettingsProblems({ ...DEFAULT_REVIEW_SETTINGS, rewardMode: 'static', rewardCode: 'x' }),
    ).toHaveLength(1);
    expect(reviewSettingsProblems({ ...DEFAULT_REVIEW_SETTINGS, delayDays: 0 })).toHaveLength(1);
  });

  it('skip words and thank-you text', () => {
    expect(isSkipReply('SKIP')).toBe(true);
    expect(isSkipReply('skip the onions')).toBe(false);
    expect(thankYouText(1, null, true)).toMatch(/our team will message you/);
    expect(thankYouText(5, { code: 'THANKS10', message: null }, true)).toMatch(/THANKS10$/);
  });

  it('reports every rating', () => {
    const r = reviewReport(10, [
      { rating: 5, photos: 1, pushStatus: 'sent', followupStatus: 'none' },
      { rating: 1, photos: 0, pushStatus: 'sent', followupStatus: 'open' },
      { rating: 4, photos: 0, pushStatus: 'failed', followupStatus: 'none' },
    ]);
    expect(r).toMatchObject({
      answered: 3,
      average: 3.3,
      withPhotos: 1,
      pushed: 2,
      pushFailed: 1,
      lowOpen: 1,
      responseRate: 0.3,
    });
    expect(r.distribution).toEqual({ 1: 1, 2: 0, 3: 0, 4: 1, 5: 1 });
  });
});

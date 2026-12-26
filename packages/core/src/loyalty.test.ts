import { describe, expect, it } from 'vitest';
import { formatLoyaltyDate, formatPoints, nectorTopic, parseNectorWebhook } from './loyalty';

const who = {
  user_email: 'priya@example.com',
  user_mobile_with_country_code: '+919876543210',
  user_mobile: '919876543210',
  user_name: 'Priya',
  user_customer_id: 'shopify-7029064106277',
  user_available_balance: 1250,
  user_tier: 'gold',
  user_referral_code: 'PRIYA10',
  user_new_referral_link: 'https://chai.example/r/PRIYA10',
  business_coin_name: 'Chai Points',
};

describe('nectorTopic', () => {
  it('drops the brand prefix and rejects junk', () => {
    expect(nectorTopic('nector.walletreward_create')).toBe('walletreward_create');
    expect(nectorTopic('coupon_create')).toBe('coupon_create');
    expect(nectorTopic('')).toBeNull();
    expect(nectorTopic('drop table;')).toBeNull();
  });
});

describe('parseNectorWebhook', () => {
  it('reads points earned, ignoring redemptions and other types', () => {
    const r = parseNectorWebhook({
      topic: 'acme.walletreward_create',
      ...who,
      amount: 50,
      operation: 'cr',
      type: 'reward',
      closing_balance: 1300,
      transacted_at: '2026-12-01T10:00:00Z',
    });
    expect(r.ok && r.event).toMatchObject({
      kind: 'points_earned',
      points: 50,
      balance: 1300,
      customer: { phone: '+919876543210', email: 'priya@example.com' },
      pointsName: 'Chai Points',
      referralLink: 'https://chai.example/r/PRIYA10',
    });
    expect(
      parseNectorWebhook({
        topic: 'walletreward_create',
        ...who,
        amount: 50,
        operation: 'dr',
        type: 'redeem',
      }),
    ).toMatchObject({ ok: false, reason: 'not_an_earning' });
    expect(
      parseNectorWebhook({
        topic: 'walletreward_create',
        ...who,
        amount: 50,
        operation: 'cr',
        type: 'import',
      }),
    ).toMatchObject({ ok: false });
  });

  it('reads expiring points, coupons, tiers and referral rewards, with the topic in a header or nested data', () => {
    const exp = parseNectorWebhook(
      {
        data: {
          ...who,
          wallet_expiry_amount: '200',
          wallet_expiry_estimated_on: '2026-12-31T00:00:00.000Z',
        },
      },
      'coinexpirynotify_create',
    );
    expect(exp.ok && exp.event).toMatchObject({
      kind: 'points_expiring',
      points: 200,
      expiresOn: '2026-12-31',
    });
    const cp = parseNectorWebhook({
      event: 'coupon_create',
      properties: { ...who, value: 'TWOOFF', formatted_expire: 'January 5th 2027' },
    });
    expect(cp.ok && cp.event).toMatchObject({
      kind: 'coupon_issued',
      couponCode: 'TWOOFF',
      couponExpiry: 'January 5th 2027',
    });
    const tier = parseNectorWebhook({
      topic: 'viptier_update',
      ...who,
      formatted_tier: 'Silver',
      tier: 'silver',
      direction: 'up',
    });
    expect(tier.ok && tier.event).toMatchObject({
      kind: 'tier_changed',
      tier: 'Silver',
      tierDirection: 'up',
    });
    const ref = parseNectorWebhook({
      topic: 'referrernotify_create',
      ...who,
      coupon_value: 'NECREF1',
      referred_to_name: 'Asha',
    });
    expect(ref.ok && ref.event).toMatchObject({
      kind: 'referral_reward',
      couponCode: 'NECREF1',
      points: null,
    });
  });

  it('treats "" as empty, needs a phone or email, and ignores topics it does not use', () => {
    expect(
      parseNectorWebhook({ topic: 'coupon_create', user_email: '', user_mobile: '', value: 'X' }),
    ).toMatchObject({ ok: false, reason: 'no_customer' });
    expect(parseNectorWebhook({ topic: 'review_create', ...who })).toMatchObject({
      ok: false,
      reason: 'topic_not_used',
    });
    expect(parseNectorWebhook({ ...who })).toMatchObject({ ok: false, reason: 'no_topic' });
    expect(parseNectorWebhook('nope')).toMatchObject({ ok: false });
    const lead = parseNectorWebhook({
      topic: 'lead_update',
      email: 'a@b.co',
      mobile: '9876500000',
      available: 40,
      tier: 'bronze',
    });
    expect(lead.ok && lead.event).toMatchObject({
      kind: 'profile',
      balance: 40,
      tier: 'bronze',
      customer: { email: 'a@b.co' },
    });
  });

  it('gives the same dedupe parts for the same event delivered twice', () => {
    const body = { topic: 'coupon_create', ...who, value: 'TWOOFF' };
    const a = parseNectorWebhook(body);
    const b = parseNectorWebhook({ ...body });
    expect(a.ok && b.ok && a.event.dedupeParts).toEqual(b.ok && b.event.dedupeParts);
  });
});

describe('formatting', () => {
  it('formats points and dates for messages', () => {
    expect(formatPoints(125000)).toBe('1,25,000');
    expect(formatPoints(null)).toBeNull();
    expect(formatLoyaltyDate('2026-12-31')).toBe('31 Dec 2026');
    expect(formatLoyaltyDate('bad')).toBeNull();
  });
});

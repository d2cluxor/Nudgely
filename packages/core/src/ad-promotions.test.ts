import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TARGETING,
  adCopyFromTemplate,
  canLaunchAdSpend,
  describeNotification,
  maxPromotionSpend,
  metaAdSetBody,
  metaAdState,
  metaCampaignBody,
  metaCreativeBody,
  metaTargeting,
  normalizePhoneForMeta,
  parseInsightRow,
  parseTargeting,
  promotionDays,
  promotionProblems,
  promotionRatios,
  promotionWarnings,
  type MetaLaunchInput,
  type PromotionInput,
} from './index';

const now = new Date('2027-01-05T06:30:00Z');
const day = 86_400_000;
const base: PromotionInput = {
  name: 'Masala chai winner',
  placement: 'ctwa',
  primaryText: 'Fresh masala chai, 20% off this week. Order on WhatsApp in 2 taps.',
  headline: 'Chai, 20% off',
  welcomeText: 'Hi! I want the chai offer.',
  mediaFileId: '0195f1a2-0000-7000-8000-000000000001',
  channelAccountId: '0195f1a2-0000-7000-8000-000000000002',
  dailyBudgetInr: 500,
  startAt: new Date(now.getTime() + 3_600_000),
  endAt: new Date(now.getTime() + 3_600_000 + 7 * day),
  targeting: { ...DEFAULT_TARGETING, regions: [{ key: '1728', name: 'Maharashtra' }] },
  useCustomAudience: false,
  launchAs: 'PAUSED',
};

describe('promotion rules', () => {
  it('accepts a good promotion', () => {
    expect(promotionProblems(base, { now, capInr: 2000 })).toEqual([]);
  });

  it('enforces the daily cap, alone and with other running ads', () => {
    expect(
      promotionProblems({ ...base, dailyBudgetInr: 2500 }, { now, capInr: 2000 }).join(' '),
    ).toMatch(/daily cap of ₹2,000/);
    expect(promotionProblems(base, { now, capInr: 2000, otherDailyInr: 1600 }).join(' ')).toMatch(
      /already use ₹1,600 a day/,
    );
    expect(
      promotionProblems({ ...base, dailyBudgetInr: 99 }, { now, capInr: 2000 }).join(' '),
    ).toMatch(/at least ₹100/);
    expect(
      promotionProblems({ ...base, dailyBudgetInr: 250.5 }, { now, capInr: 2000 }).length,
    ).toBe(1);
  });

  it('checks dates: more than 24 hours, at most 90 days, not in the past', () => {
    const short = { ...base, endAt: new Date(base.startAt.getTime() + 20 * 3_600_000) };
    expect(promotionProblems(short, { now, capInr: 2000 }).join(' ')).toMatch(/more than 24 hours/);
    const long = { ...base, endAt: new Date(base.startAt.getTime() + 91 * day) };
    expect(promotionProblems(long, { now, capInr: 2000 }).join(' ')).toMatch(/at most 90 days/);
    const past = { ...base, startAt: new Date(now.getTime() - day) };
    expect(promotionProblems(past, { now, capInr: 2000 }).join(' ')).toMatch(
      /start date is in the past/,
    );
    expect(promotionProblems(past, { now, capInr: 2000, forLaunch: true })).toEqual([]);
  });

  it('refuses placeholders, missing image and bad ages', () => {
    const p = promotionProblems(
      {
        ...base,
        primaryText: 'Hi {{1}}, chai is here',
        mediaFileId: null,
        targeting: { ...base.targeting, ageMin: 16 },
      },
      { now, capInr: 2000 },
    ).join(' ');
    expect(p).toMatch(/placeholder/);
    expect(p).toMatch(/image/);
    expect(p).toMatch(/ages from 18 to 65/);
  });

  it('works out the most a promotion can spend', () => {
    expect(promotionDays(base.startAt, base.endAt)).toBe(7);
    expect(maxPromotionSpend(500, base.startAt, base.endAt)).toBe(3500);
    expect(
      maxPromotionSpend(500, base.startAt, new Date(base.startAt.getTime() + 7 * day + 60_000)),
    ).toBe(4000);
  });

  it('only owners and admins launch spend', () => {
    expect(canLaunchAdSpend('owner')).toBe(true);
    expect(canLaunchAdSpend('admin')).toBe(true);
    for (const r of ['marketer', 'support', 'analyst', 'developer'] as const)
      expect(canLaunchAdSpend(r)).toBe(false);
  });

  it('warns about small audiences and Status pairing', () => {
    expect(promotionWarnings({ useCustomAudience: true, placement: 'ctwa' }, 40).join(' ')).toMatch(
      /Only 40 contacts/,
    );
    expect(
      promotionWarnings({ useCustomAudience: true, placement: 'status' }, 5000).join(' '),
    ).toMatch(/Instagram Stories/);
  });

  it('parses stored targeting defensively', () => {
    expect(
      parseTargeting({
        regions: [{ key: '1728', name: 'MH' }, { key: 'bad key!' }],
        gender: 'x',
        ageMin: '25',
      }),
    ).toEqual({
      regions: [{ key: '1728', name: 'MH' }],
      cities: [],
      ageMin: 25,
      ageMax: 65,
      gender: 'all',
    });
  });
});

describe('copy and audiences', () => {
  it('turns a template body into ad text without personal fields', () => {
    const text = adCopyFromTemplate('Hi {{1}}, your {{2}} is back in stock!', {
      'body.1': { sample: 'Priya', binding: { source: 'contact', field: 'first_name' } },
      'body.2': { sample: 'kurta', fallback: 'favourite kurta' },
    });
    expect(text).toBe('Hi there, your favourite kurta is back in stock!');
  });

  it('normalises phones the way Meta asks before hashing', () => {
    expect(normalizePhoneForMeta('+91 98765-43210')).toBe('919876543210');
    expect(normalizePhoneForMeta('+919876543210')).toBe('919876543210');
    expect(normalizePhoneForMeta('123')).toBeNull();
    expect(normalizePhoneForMeta(null)).toBeNull();
  });
});

describe('Meta request bodies', () => {
  const input: MetaLaunchInput = {
    ...base,
    pageId: '2000000001',
    whatsappE164: '+919800000088',
    audienceId: null,
    imageHash: 'abc123',
    phoneNumberId: '1065000000001',
  };

  it('builds an engagement campaign, paused', () => {
    expect(metaCampaignBody(input)).toMatchObject({
      objective: 'OUTCOME_ENGAGEMENT',
      status: 'PAUSED',
      special_ad_categories: [],
    });
  });

  it('builds a WhatsApp ad set with the budget in paise and India targeting', () => {
    const s = metaAdSetBody(input, '120000000001');
    expect(s).toMatchObject({
      campaign_id: '120000000001',
      destination_type: 'WHATSAPP',
      billing_event: 'IMPRESSIONS',
      optimization_goal: 'CONVERSATIONS',
      daily_budget: 50000,
      promoted_object: { page_id: '2000000001', whatsapp_phone_number: '+919800000088' },
      status: 'PAUSED',
    });
    expect(s.targeting).toMatchObject({
      geo_locations: { regions: [{ key: '1728' }] },
      age_min: 18,
      age_max: 65,
      publisher_platforms: ['facebook', 'instagram'],
    });
  });

  it('targets all of India, gender and a custom audience', () => {
    const t = metaTargeting({
      placement: 'ctwa',
      audienceId: '23850000001',
      targeting: { ...DEFAULT_TARGETING, gender: 'female' },
    });
    expect(t).toMatchObject({
      geo_locations: { countries: ['IN'] },
      genders: [2],
      custom_audiences: [{ id: '23850000001' }],
    });
  });

  it('pairs WhatsApp Status with Instagram Stories', () => {
    const t = metaTargeting({
      placement: 'status',
      audienceId: null,
      targeting: DEFAULT_TARGETING,
    });
    expect(t).toMatchObject({
      publisher_platforms: ['instagram', 'whatsapp'],
      instagram_positions: ['story'],
      whatsapp_positions: ['status'],
    });
    expect(metaCreativeBody({ ...input, placement: 'status' })).toHaveProperty(
      'wamo_whatsapp_identity_spec',
    );
  });

  it('builds a creative with the WhatsApp button and the prefilled message', () => {
    const c = metaCreativeBody(input) as {
      object_story_spec: { link_data: Record<string, unknown> };
    };
    expect(c.object_story_spec.link_data).toMatchObject({
      image_hash: 'abc123',
      name: 'Chai, 20% off',
      call_to_action: { type: 'WHATSAPP_MESSAGE', value: { app_destination: 'WHATSAPP' } },
      page_welcome_message: {
        text_format: { message: { autofill_message: { content: 'Hi! I want the chai offer.' } } },
      },
    });
    expect(c).not.toHaveProperty('wamo_whatsapp_identity_spec');
  });
});

describe('results', () => {
  it('reads a day of insights with conversations', () => {
    expect(
      parseInsightRow({
        date_start: '2027-01-06',
        spend: '450.25',
        impressions: '12000',
        reach: '9000',
        clicks: '240',
        actions: [
          { action_type: 'link_click', value: '240' },
          { action_type: 'onsite_conversion.messaging_conversation_started_7d', value: '18' },
        ],
      }),
    ).toEqual({
      day: '2027-01-06',
      spendInr: 450.25,
      impressions: 12000,
      reach: 9000,
      clicks: 240,
      conversations: 18,
    });
    expect(parseInsightRow({ spend: '1' })).toBeNull();
  });

  it('maps Meta states and ratios', () => {
    expect(metaAdState('PENDING_REVIEW')).toBe('in_review');
    expect(metaAdState('DISAPPROVED')).toBe('rejected');
    expect(metaAdState('CAMPAIGN_PAUSED')).toBe('paused');
    expect(metaAdState(null)).toBe('unknown');
    expect(
      promotionRatios({
        spendInr: 1000,
        impressions: 20000,
        clicks: 400,
        conversations: 40,
        chats: 25,
        orders: 5,
        revenueInr: 4500,
      }),
    ).toEqual({
      costPerChat: 25,
      roas: 4.5,
      ctr: 2,
    });
    expect(
      promotionRatios({
        spendInr: 0,
        impressions: 0,
        clicks: 0,
        conversations: 0,
        chats: 0,
        orders: 0,
        revenueInr: 0,
      }),
    ).toEqual({ costPerChat: null, roas: null, ctr: null });
  });

  it('describes the approval notifications', () => {
    const n = describeNotification('ad_promotion_approval_requested', {
      promotion_id: '0195f1a2-0000-7000-8000-000000000009',
      name: 'Chai ad',
      by: 'Asha',
      max_spend_inr: 3500,
    });
    expect(n).toMatchObject({
      title: 'Chai ad needs your approval to spend (up to ₹3,500)',
      href: '/ads/0195f1a2-0000-7000-8000-000000000009',
      tone: 'warning',
    });
  });
});

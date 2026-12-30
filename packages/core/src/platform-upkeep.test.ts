import { describe, expect, it } from 'vitest';
import { failureInfo } from './delivery';
import {
  MM_API_NEW_ACCOUNT_DEADLINE_AT,
  MM_API_SUNSET_AT,
  cloudApiBlockMessage,
  cloudApiMarketingBlock,
  effectiveMarketingRoute,
  mmApiReadinessWarning,
} from './marketing-route';
import {
  META_GRAPH_VERSION_DEFAULT,
  MM_API_FALLBACK_CODES,
  MM_API_NOT_MARKETING_CODES,
  metaErrorKind,
  metaGraphVersion,
  parseMetaSlice,
  parseMetaUserActions,
  portfolioMessagingLimit,
  routeMetaWebhook,
} from './meta-whatsapp';
import { messagingLimitLabel } from './onboarding';
import { SHOPIFY_API_VERSION_DEFAULT, shopifyApiVersion } from './shopify-app';
import {
  nudgelyPlanForShopify,
  parseShopifyPlanMap,
  readActiveSubscriptions,
  shopifyAppHandle,
  shopifyManagedPricingOptions,
  shopifyManagedPricingUrl,
  shopifyPricingMode,
} from './shopify-billing';

describe('API versions in one place', () => {
  it('defaults to Graph v27.0 and takes a valid META_GRAPH_VERSION', () => {
    expect(META_GRAPH_VERSION_DEFAULT).toBe('v27.0');
    expect(metaGraphVersion(undefined)).toBe('v27.0');
    expect(metaGraphVersion('')).toBe('v27.0');
    expect(metaGraphVersion(' v26.0 ')).toBe('v26.0');
    expect(metaGraphVersion('27.0')).toBe('v27.0');
    expect(metaGraphVersion('v27.0/../x')).toBe('v27.0');
  });

  it('defaults to Shopify Admin API 2026-10 and takes a valid quarterly SHOPIFY_API_VERSION', () => {
    expect(SHOPIFY_API_VERSION_DEFAULT).toBe('2026-10');
    expect(shopifyApiVersion(undefined)).toBe('2026-10');
    expect(shopifyApiVersion('2027-01')).toBe('2027-01');
    expect(shopifyApiVersion('2026-05')).toBe('2026-10');
    expect(shopifyApiVersion('unstable')).toBe('2026-10');
  });
});

describe('Marketing Messages error codes', () => {
  it('never retries 131049, 131063, 131065 or 131066', () => {
    for (const code of [131049, 131063, 131065, 131066])
      expect(metaErrorKind(code, 400)).toEqual({ kind: 'bad_request', retryable: false });
  });

  it('retries a template still syncing with ads (134101) but not an unavailable one (134102)', () => {
    expect(metaErrorKind(134101, 400)).toEqual({ kind: 'provider_unavailable', retryable: true });
    expect(metaErrorKind(134102, 400)).toEqual({ kind: 'bad_request', retryable: false });
  });

  it('explains each code in plain words', () => {
    expect(failureInfo('131049').label).toBe('Not delivered by WhatsApp (marketing limit)');
    expect(failureInfo('131063').label).toBe('Marketing is switched off on the Cloud API');
    expect(failureInfo('131065').label).toBe('Max price not available in this country');
    expect(failureInfo('131066').label).toBe(
      'Not delivered by WhatsApp (template quality or price)',
    );
    expect(failureInfo('131066').fix).toMatch(/do not resend/);
  });

  it('only "not marketing after all" codes may leave the MM API', () => {
    expect(MM_API_NOT_MARKETING_CODES).toEqual(['131055', '134100']);
    expect(MM_API_FALLBACK_CODES).toEqual(['131055', '134100', '134101', '134102']);
  });
});

describe('portfolio messaging limits', () => {
  it('normalises the new field, webhook numbers and old tier names', () => {
    expect(portfolioMessagingLimit('TIER_2K')).toBe('TIER_2K');
    expect(portfolioMessagingLimit('tier_250')).toBe('TIER_250');
    expect(portfolioMessagingLimit(2000)).toBe('TIER_2K');
    expect(portfolioMessagingLimit('100000')).toBe('TIER_100K');
    expect(portfolioMessagingLimit(250)).toBe('TIER_250');
    expect(portfolioMessagingLimit(-1)).toBe('TIER_UNLIMITED');
    expect(portfolioMessagingLimit('UNLIMITED')).toBe('TIER_UNLIMITED');
    expect(portfolioMessagingLimit({ messaging_limit: 'TIER_10K' })).toBe('TIER_10K');
    expect(portfolioMessagingLimit(0)).toBeNull();
    expect(portfolioMessagingLimit('lots')).toBeNull();
    expect(portfolioMessagingLimit(undefined)).toBeNull();
    expect(messagingLimitLabel('TIER_2K')).toBe('2,000 new customers a day');
  });

  it('routes business_capability_update and reads the portfolio limit from it', () => {
    const slices = routeMetaWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '524126980791429',
          time: 1739321024,
          changes: [
            {
              field: 'business_capability_update',
              value: { max_daily_conversations_per_business: 2000, max_phone_numbers_per_waba: 25 },
            },
          ],
        },
      ],
    });
    expect(slices).toHaveLength(1);
    expect(slices[0]).toMatchObject({
      externalAccountId: '524126980791429',
      topic: 'business_capability_update',
    });
    expect(parseMetaSlice(slices[0]!.slice)).toEqual([
      { kind: 'account_update', field: 'messaging_limit', value: 'TIER_2K' },
    ]);
  });

  it('prefers the portfolio limit in phone_number_quality_update, else the old current_limit', () => {
    const both = parseMetaSlice({
      type: 'phone_number_quality_update',
      value: { current_limit: 'TIER_1K', max_daily_conversations_per_business: 'TIER_10K' },
    });
    expect(both).toContainEqual({
      kind: 'account_update',
      field: 'messaging_limit',
      value: 'TIER_10K',
    });
    const old = parseMetaSlice({
      type: 'phone_number_quality_update',
      value: { current_limit: 'TIER_1K' },
    });
    expect(old).toEqual([{ kind: 'account_update', field: 'messaging_limit', value: 'TIER_1K' }]);
  });
});

describe('landing_page_view webhook', () => {
  const payload = {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA1',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '919800000000', phone_number_id: 'PN1' },
              user_actions: [
                {
                  action_type: 'landing_page_view',
                  timestamp: '1766800000',
                  marketing_messages_link_click_data: { tracking_token: 'tok1', click_id: 'c1' },
                },
                { action_type: 'click', timestamp: '1766800001' },
              ],
            },
          },
        ],
      },
    ],
  };

  it('is routed as user_actions slices (A6 stores them), never as messages or statuses', () => {
    expect(() => routeMetaWebhook(payload)).not.toThrow();
    const slices = routeMetaWebhook(payload);
    expect(slices.map((s) => s.topic)).toEqual(['user_actions', 'user_actions']);
    expect(slices[0]!.dedupeKey).toBe('ua:landing_page_view:c:c1');
  });

  it('can be read into typed user actions (optional keys omitted)', () => {
    const value = payload.entry[0]!.changes[0]!.value;
    expect(parseMetaUserActions(value)).toEqual([
      {
        action: 'landing_page_view',
        occurredAt: new Date(1766800000 * 1000),
        trackingToken: 'tok1',
        clickId: 'c1',
      },
      { action: 'click', occurredAt: new Date(1766800001 * 1000) },
    ]);
    expect(parseMetaUserActions({ user_actions: 'x' })).toEqual([]);
    expect(parseMetaUserActions(null)).toEqual([]);
  });
});

describe('marketing route policy (injected clock)', () => {
  const before = new Date('2027-01-10T00:00:00Z');
  const afterNewAccountDate = new Date('2027-05-01T00:00:00Z');
  const afterSunset = new Date('2027-10-13T00:00:00Z');
  const oldNumber = new Date('2026-06-01T00:00:00Z');
  const newNumber = new Date('2027-04-13T00:00:00Z');

  it('uses the deadline dates from Meta', () => {
    expect(MM_API_NEW_ACCOUNT_DEADLINE_AT.toISOString()).toBe('2027-04-13T00:00:00.000Z');
    expect(MM_API_SUNSET_AT.toISOString()).toBe('2027-10-13T00:00:00.000Z');
  });

  it('allows the Cloud API fallback only for numbers added before 13 Apr 2027, until 13 Oct 2027', () => {
    expect(cloudApiMarketingBlock(oldNumber, before)).toBeNull();
    expect(cloudApiMarketingBlock(oldNumber, afterNewAccountDate)).toBeNull();
    expect(cloudApiMarketingBlock(newNumber, afterNewAccountDate)).toBe('new_account');
    expect(cloudApiMarketingBlock(null, before)).toBe('new_account');
    expect(cloudApiMarketingBlock(oldNumber, afterSunset)).toBe('sunset');
    expect(cloudApiMarketingBlock(oldNumber, new Date('2027-10-12T23:59:59Z'))).toBeNull();
    expect(cloudApiBlockMessage('sunset')).toMatch(/13 October 2027/);
    expect(cloudApiBlockMessage('new_account')).toMatch(/13 April 2027/);
  });

  it('defaults to the MM API and drops a stored Cloud API choice once it is not allowed', () => {
    expect(effectiveMarketingRoute(undefined, oldNumber, before)).toBe('mm_api');
    expect(effectiveMarketingRoute('mm_api', oldNumber, before)).toBe('mm_api');
    expect(effectiveMarketingRoute('cloud_api', oldNumber, before)).toBe('cloud_api');
    expect(effectiveMarketingRoute('cloud_api', newNumber, afterNewAccountDate)).toBe('mm_api');
    expect(effectiveMarketingRoute('cloud_api', oldNumber, afterSunset)).toBe('mm_api');
  });

  it('warns in Settings when a number is not MM-API-ready', () => {
    const base = { provider: 'meta_cloud', connectedAt: oldNumber, now: before };
    expect(mmApiReadinessWarning({ ...base, route: 'mm_api', status: 'onboarded' })).toBeNull();
    expect(
      mmApiReadinessWarning({ ...base, provider: 'sandbox', route: 'mm_api', status: 'unknown' }),
    ).toBeNull();
    expect(mmApiReadinessWarning({ ...base, route: 'mm_api', status: 'eligible' })).toMatch(
      /not ready for the Marketing Messages API/,
    );
    expect(mmApiReadinessWarning({ ...base, route: 'mm_api', status: 'not_eligible' })).toMatch(
      /cannot use it yet/,
    );
    expect(mmApiReadinessWarning({ ...base, route: 'cloud_api', status: 'eligible' })).toMatch(
      /plain Cloud API/,
    );
  });
});

describe('Shopify App Pricing (managed pricing)', () => {
  it('defaults to the Billing API and switches only on SHOPIFY_PRICING_MODE=managed', () => {
    expect(shopifyPricingMode({})).toBe('billing_api');
    expect(shopifyPricingMode({ SHOPIFY_PRICING_MODE: 'billing_api' })).toBe('billing_api');
    expect(shopifyPricingMode({ SHOPIFY_PRICING_MODE: ' Managed ' })).toBe('managed');
    expect(shopifyManagedPricingOptions({})).toBeUndefined();
    expect(
      shopifyManagedPricingOptions({
        SHOPIFY_PRICING_MODE: 'managed',
        SHOPIFY_PLAN_MAP: 'Pro=growth',
      }),
    ).toEqual({ planMap: { pro: 'growth' } });
  });

  it("builds Shopify's hosted plan page URL", () => {
    expect(shopifyAppHandle({})).toBe('nudgely');
    expect(shopifyAppHandle({ SHOPIFY_APP_HANDLE: 'nudgely-staging' })).toBe('nudgely-staging');
    expect(shopifyAppHandle({ SHOPIFY_APP_HANDLE: 'bad handle/..' })).toBe('nudgely');
    expect(shopifyManagedPricingUrl('Chai-Co.myshopify.com', 'nudgely')).toBe(
      'https://admin.shopify.com/store/chai-co/charges/nudgely/pricing_plans',
    );
    expect(shopifyManagedPricingUrl('chai.example.com', 'nudgely')).toBeNull();
  });

  it('maps Shopify plan names to Nudgely plan codes', () => {
    const codes = ['starter', 'growth', 'scale'];
    const map = parseShopifyPlanMap('Basic=starter, Pro Plan=growth,Bad=enterprise,=x', codes);
    expect(map).toEqual({ basic: 'starter', 'pro plan': 'growth' });
    expect(parseShopifyPlanMap('{"Big":"scale","X":3}', codes)).toEqual({ big: 'scale' });
    expect(parseShopifyPlanMap('{oops', codes)).toEqual({});
    expect(nudgelyPlanForShopify('Pro Plan', map, codes)).toBe('growth');
    expect(nudgelyPlanForShopify('Basic', map, codes)).toBe('starter');
    expect(nudgelyPlanForShopify('Growth', {}, codes)).toBe('growth');
    expect(nudgelyPlanForShopify('Nudgely Scale plan', {}, codes)).toBe('scale');
    expect(nudgelyPlanForShopify('Enterprise', {}, codes)).toBeNull();
    expect(nudgelyPlanForShopify('', map, codes)).toBeNull();
  });

  it('reads the recurring price from activeSubscriptions when Shopify sends one', () => {
    const subs = readActiveSubscriptions({
      currentAppInstallation: {
        activeSubscriptions: [
          {
            id: 'gid://shopify/AppSubscription/9',
            name: 'Growth',
            status: 'ACTIVE',
            test: true,
            lineItems: [
              { plan: { pricingDetails: { price: { amount: '49.0', currencyCode: 'USD' } } } },
            ],
          },
          { id: 'gid://shopify/AppSubscription/10', name: 'Free', status: 'ACTIVE' },
        ],
      },
    });
    expect(subs[0]).toMatchObject({ name: 'Growth', price: { amount: 49, currency: 'USD' } });
    expect(subs[1]!.price).toBeUndefined();
  });
});

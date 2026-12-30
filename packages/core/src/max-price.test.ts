import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_PRICE_SETTINGS,
  bidAmountForCap,
  bidMultiplier,
  bidSpecFor,
  capForBidAmount,
  capForMessage,
  capRupeesToPaise,
  countryOfPhone,
  effectiveCaps,
  isLikelyBuyer,
  maxPriceApplies,
  maxPriceDecision,
  maxPriceEstimate,
  on131065,
  optimizationSpec,
  parsePricingCost,
  templateBidFor,
  validateCaps,
} from './max-price';
import { metaErrorKind, parseMetaSlice, routeFromPricing } from './meta-whatsapp';
import { failureClass } from './smart-retries';

describe('max price amounts', () => {
  it('turns rupees per message into paise and Meta bid amounts (per 1,000 deliveries)', () => {
    expect(capRupeesToPaise('0.87')).toBe(87);
    expect(capRupeesToPaise('₹1')).toBe(100);
    expect(capRupeesToPaise('1.5')).toBe(150);
    expect(capRupeesToPaise('abc')).toBeNull();
    expect(capRupeesToPaise('')).toBeNull();
    // Meta's own example: ₹0.87 a delivery = 87000.
    expect(bidAmountForCap(87)).toBe(87000);
    expect(capForBidAmount(87000)).toBe(87);
  });

  it('validates caps in plain words', () => {
    expect(validateCaps(80, null)).toEqual([]);
    expect(validateCaps(null, null, { required: true })[0]).toMatch(/most you will pay/);
    expect(validateCaps(5, null)[0]).toMatch(/between ₹0.10 and ₹20.00/);
    expect(validateCaps(80, 60)[0]).toMatch(/at least the normal/);
    expect(validateCaps(80, 120)).toEqual([]);
  });

  it('builds the template optimization_spec and the per-message bid_spec', () => {
    expect(optimizationSpec(87000)).toEqual({
      optimization_spec: { bid_amount: 87000, bid_strategy: 'LOWEST_COST_WITH_BID_CAP' },
    });
    // Back to the rate card: exactly the two fields, both null.
    expect(optimizationSpec(null)).toEqual({
      optimization_spec: { bid_amount: null, bid_strategy: null },
    });
    expect(bidSpecFor(0.5)).toEqual({ bid_spec: { per_message_bid_multiplier: '0.5' } });
    expect(bidSpecFor(null)).toEqual({});
    expect(bidSpecFor(1)).toEqual({});
  });
});

describe('caps per campaign and per message', () => {
  const brand = {
    ...DEFAULT_MAX_PRICE_SETTINGS,
    enabled: true,
    defaultCapPaise: 70,
    buyerCapPaise: 100,
  };

  it('uses the brand default, the campaign’s own caps, or none', () => {
    expect(effectiveCaps(brand, { mode: 'default', capPaise: null, buyerCapPaise: null })).toEqual({
      capPaise: 70,
      buyerCapPaise: 100,
    });
    expect(effectiveCaps(brand, { mode: 'off', capPaise: null, buyerCapPaise: null })).toBeNull();
    expect(effectiveCaps(brand, { mode: 'custom', capPaise: 60, buyerCapPaise: null })).toEqual({
      capPaise: 60,
      buyerCapPaise: null,
    });
    expect(
      effectiveCaps(
        { ...brand, enabled: false },
        { mode: 'default', capPaise: null, buyerCapPaise: null },
      ),
    ).toBeNull();
  });

  it('applies only to marketing on the Marketing Messages API of a Meta number, to a phone', () => {
    const base = {
      provider: 'meta_cloud',
      category: 'marketing',
      route: 'mm_api' as const,
      toPhone: true,
    };
    expect(maxPriceApplies(base)).toBe(true);
    expect(maxPriceApplies({ ...base, route: 'cloud_api' })).toBe(false);
    expect(maxPriceApplies({ ...base, category: 'utility' })).toBe(false);
    expect(maxPriceApplies({ ...base, provider: 'sandbox' })).toBe(false);
    expect(maxPriceApplies({ ...base, toPhone: false })).toBe(false);
  });

  it('sets the template at the highest cap and scales each message down (tiered caps)', () => {
    const caps = { capPaise: 70, buyerCapPaise: 100 };
    const bid = templateBidFor(caps, null)!;
    expect(bid).toBe(100000);
    expect(bidMultiplier(capForMessage(caps, true), bid)).toBeNull(); // buyers: the template cap
    expect(bidMultiplier(capForMessage(caps, false), bid)).toBe(0.7); // others: 70% of it
    // An existing higher template cap is kept when the multiplier stays in range.
    expect(templateBidFor(caps, 150000)).toBe(150000);
    expect(templateBidFor(caps, 90000)).toBe(100000);
    // Far too high a template cap (multiplier under 0.05) is replaced.
    expect(templateBidFor({ capPaise: 10, buyerCapPaise: null }, 2_000_000)).toBe(10000);
    expect(templateBidFor(null, 50000)).toBe(50000);
  });

  it('keeps multipliers within Meta’s (0, 10] range', () => {
    expect(bidMultiplier(2000, 1000)).toBe(10);
    expect(bidMultiplier(70, 0)).toBeNull();
  });
});

describe('likely buyers', () => {
  const now = new Date('2026-12-30T00:00:00Z');
  it('uses p(alive), expected orders and the predicted next order date', () => {
    expect(isLikelyBuyer({ pAlive: 0.8, expectedOrders90d: 0.5, nextOrderOn: null }, now)).toBe(
      true,
    );
    expect(isLikelyBuyer({ pAlive: 0.8, expectedOrders90d: 0.1, nextOrderOn: null }, now)).toBe(
      false,
    );
    expect(
      isLikelyBuyer({ pAlive: 0.4, expectedOrders90d: 0.1, nextOrderOn: '2027-01-05' }, now),
    ).toBe(true);
    expect(
      isLikelyBuyer({ pAlive: 0.2, expectedOrders90d: 0.1, nextOrderOn: '2027-01-05' }, now),
    ).toBe(false);
    expect(isLikelyBuyer({ pAlive: null, expectedOrders90d: null, nextOrderOn: null }, now)).toBe(
      false,
    );
  });
});

describe('131065: max price not offered in the customer’s country', () => {
  it('reads the country from the number', () => {
    expect(countryOfPhone('+919812345678')).toBe('IN');
    expect(countryOfPhone('+971501234567')).toBe('AE');
    expect(countryOfPhone('+14155550100')).toBe('US');
    expect(countryOfPhone('abc')).toBeNull();
  });

  it('skips or sends at the normal rate for known countries, per the brand’s choice', () => {
    const caps = { capPaise: 70, buyerCapPaise: null };
    const settings = { unavailableAction: 'skip' as const, unsupportedCountries: ['AE'] };
    expect(maxPriceDecision({ caps, likelyBuyer: false, country: 'AE', settings })).toEqual({
      kind: 'skip',
      reason: 'max_price_unavailable',
    });
    expect(
      maxPriceDecision({
        caps,
        likelyBuyer: false,
        country: 'AE',
        settings: { ...settings, unavailableAction: 'send_uncapped' },
      }),
    ).toEqual({ kind: 'uncapped' });
    expect(maxPriceDecision({ caps, likelyBuyer: false, country: 'IN', settings })).toEqual({
      kind: 'cap',
      capPaise: 70,
    });
    expect(maxPriceDecision({ caps: null, likelyBuyer: true, country: 'IN', settings })).toEqual({
      kind: 'uncapped',
    });
    expect(on131065('send_uncapped')).toBe('retry_uncapped');
    expect(on131065('skip')).toBe('fail');
  });

  it('is a permanent content failure, never retried by the sender', () => {
    expect(metaErrorKind(131065, 400)).toEqual({ kind: 'bad_request', retryable: false });
    expect(failureClass('bad_request', '131065')).toBe('content');
  });
});

describe('cost estimate and actual price', () => {
  it('shows "up to" at the caps, with buyers at their own cap', () => {
    const e = maxPriceEstimate({
      sendable: 1000,
      buyers: 200,
      caps: { capPaise: 70, buyerCapPaise: 100 },
    });
    expect(e.upToInr).toBe(760); // 800 × ₹0.70 + 200 × ₹1.00
    expect(e.buyers).toBe(200);
    expect(e.others).toBe(800);
    expect(e.belowRate).toBe(true);
    expect(e.rateCardInr).toBeCloseTo(863.1, 1);
    // No buyer cap: everyone at the normal cap.
    expect(
      maxPriceEstimate({ sendable: 1000, buyers: 200, caps: { capPaise: 90, buyerCapPaise: null } })
        .upToInr,
    ).toBe(900);
  });

  it('reads the cost Meta reports on delivered and read webhooks', () => {
    expect(parsePricingCost({ amount: 0.62, currency: 'inr' })).toEqual({
      amount: 0.62,
      currency: 'INR',
    });
    expect(parsePricingCost({ amount: 'x', currency: 'INR' })).toBeNull();
    expect(parsePricingCost(null)).toBeNull();
    const [ev] = parseMetaSlice({
      type: 'status',
      status: {
        id: 'wamid.1',
        status: 'delivered',
        timestamp: '1766800000',
        pricing: {
          billable: true,
          pricing_model: 'PMP',
          category: 'marketing_lite_dynamic',
          type: 'regular',
          cost: { amount: 0.62, currency: 'INR' },
        },
      },
    });
    expect(ev).toMatchObject({
      kind: 'message_status',
      pricing: { category: 'marketing_lite_dynamic', cost: { amount: 0.62, currency: 'INR' } },
    });
    expect(routeFromPricing('marketing_lite_dynamic')).toBe('mm_api');
  });
});

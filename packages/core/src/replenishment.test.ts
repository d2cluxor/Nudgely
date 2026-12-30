import { describe, expect, it } from 'vitest';
import {
  cartPermalink,
  effectiveInterval,
  istDate,
  learnIntervals,
  median,
  numericShopifyId,
  reorderDates,
  reorderReminderDue,
  reminderStale,
  type Purchase,
} from './replenishment';

const d = (s: string) => new Date(`${s}T10:00:00+05:30`);

describe('interval learning', () => {
  it('takes the median', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNull();
  });

  it('learns days per unit from repeat purchases with enough pairs', () => {
    const p: Purchase[] = [
      // Asha: every 30 days, one bottle
      { contactId: 'a', itemId: 'shampoo', at: d('2026-01-01'), quantity: 1 },
      { contactId: 'a', itemId: 'shampoo', at: d('2026-01-31'), quantity: 1 },
      { contactId: 'a', itemId: 'shampoo', at: d('2026-03-02'), quantity: 2 },
      // two bottles last 64 days → 32 per unit
      { contactId: 'a', itemId: 'shampoo', at: d('2026-05-05'), quantity: 1 },
      // Ben: 28 days
      { contactId: 'b', itemId: 'shampoo', at: d('2026-02-01'), quantity: 1 },
      { contactId: 'b', itemId: 'shampoo', at: d('2026-03-01'), quantity: 1 },
      // a split order a day apart is not a reorder
      { contactId: 'b', itemId: 'shampoo', at: d('2026-03-02'), quantity: 1 },
      // one pair only: not enough
      { contactId: 'a', itemId: 'serum', at: d('2026-01-01'), quantity: 1 },
      { contactId: 'a', itemId: 'serum', at: d('2026-02-15'), quantity: 1 },
    ];
    expect(learnIntervals(p, 3)).toEqual([{ itemId: 'shampoo', days: 30, pairs: 4 }]);
    expect(learnIntervals(p, 1).find((x) => x.itemId === 'serum')).toEqual({
      itemId: 'serum',
      days: 45,
      pairs: 1,
    });
  });

  it('picks the interval: own, learned, type, default', () => {
    expect(effectiveInterval({ variantDays: 20, productDays: 30, learnedProductDays: 40 })).toEqual(
      { days: 20, source: 'product' },
    );
    expect(effectiveInterval({ productDays: 30, learnedVariantDays: 40 })).toEqual({
      days: 30,
      source: 'product',
    });
    expect(effectiveInterval({ learnedVariantDays: 25, learnedProductDays: 40 })).toEqual({
      days: 25,
      source: 'learned',
    });
    expect(
      effectiveInterval({
        productType: ' Hair Oil ',
        typeIntervals: { 'hair oil': 60 },
        defaultDays: 30,
      }),
    ).toEqual({ days: 60, source: 'type' });
    expect(
      effectiveInterval({
        productType: 'Soap',
        typeIntervals: { 'hair oil': 60 },
        defaultDays: 30,
      }),
    ).toEqual({ days: 30, source: 'default' });
    expect(effectiveInterval({})).toBeNull();
    expect(effectiveInterval({ productDays: 0, defaultDays: null })).toBeNull();
  });
});

describe('due dates', () => {
  it('reminds lead days before run-out, scaled by quantity', () => {
    expect(reorderDates(d('2026-12-01'), 30, 1, 5)).toEqual({
      runOutOn: '2026-12-31',
      remindOn: '2026-12-26',
    });
    expect(reorderDates(d('2026-12-01'), 30, 2, 5)).toEqual({
      runOutOn: '2027-01-30',
      remindOn: '2027-01-25',
    });
    // quantity is capped at 6
    expect(reorderDates(d('2026-01-01'), 10, 50, 0).runOutOn).toBe('2026-03-02');
  });

  it('never reminds before the day after the order', () => {
    expect(reorderDates(d('2026-12-01'), 3, 1, 10)).toEqual({
      runOutOn: '2026-12-04',
      remindOn: '2026-12-02',
    });
  });

  it('uses India dates', () => {
    expect(istDate(new Date('2026-12-30T20:00:00Z'))).toBe('2026-12-31');
    expect(reorderReminderDue('2026-12-31', new Date('2026-12-30T20:00:00Z'))).toBe(true);
    expect(reorderReminderDue('2027-01-01', new Date('2026-12-30T20:00:00Z'))).toBe(false);
  });

  it('drops reminders long past their run-out date', () => {
    expect(reminderStale('2026-12-01', new Date('2026-12-30T06:00:00Z'))).toBe(true);
    expect(reminderStale('2026-12-20', new Date('2026-12-30T06:00:00Z'))).toBe(false);
  });
});

describe('cart links', () => {
  it('builds a checkout permalink with a code', () => {
    expect(
      cartPermalink(
        'glow.myshopify.com',
        [
          { variantId: 'gid://shopify/ProductVariant/4001', quantity: 2 },
          { variantId: '4002', quantity: 1 },
        ],
        {
          discountCode: 'GLOW-AB12CD34',
        },
      ),
    ).toBe('https://glow.myshopify.com/cart/4001:2,4002:1?discount=GLOW-AB12CD34');
  });

  it('can land on the cart page and ignores bad input', () => {
    expect(
      cartPermalink('Glow.MyShopify.com', [{ variantId: '7', quantity: 0 }], { checkout: false }),
    ).toBe('https://glow.myshopify.com/cart/7:1?storefront=true');
    expect(cartPermalink('glow.myshopify.com', [{ variantId: null, quantity: 1 }])).toBeNull();
    expect(cartPermalink('not a host', [{ variantId: '7', quantity: 1 }])).toBeNull();
    expect(
      cartPermalink('glow.myshopify.com', [{ variantId: '7', quantity: 1 }], {
        discountCode: 'bad code!',
      }),
    ).toBe('https://glow.myshopify.com/cart/7:1');
    expect(numericShopifyId('gid://shopify/ProductVariant/12')).toBe('12');
    expect(numericShopifyId('abc')).toBeNull();
  });
});

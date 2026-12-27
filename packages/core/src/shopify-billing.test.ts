import { describe, expect, it } from 'vitest';
import {
  chargeStatus,
  readActiveSubscriptions,
  shopifyAmount,
  shopifyBillingTestMode,
  shopifyChargeName,
  subscriptionGid,
} from './shopify-billing';

describe('Shopify billing helpers', () => {
  it('uses test charges outside production or when the setting says so', () => {
    expect(shopifyBillingTestMode({ NODE_ENV: 'development' })).toBe(true);
    expect(shopifyBillingTestMode({ NODE_ENV: 'production' })).toBe(false);
    expect(shopifyBillingTestMode({ NODE_ENV: 'production', SHOPIFY_BILLING_TEST: '1' })).toBe(
      true,
    );
  });

  it('maps Shopify statuses, counting ACCEPTED as not billing yet', () => {
    expect(chargeStatus('ACTIVE')).toBe('active');
    expect(chargeStatus('ACCEPTED')).toBe('pending');
    expect(chargeStatus('CANCELLED')).toBe('cancelled');
    expect(chargeStatus('FROZEN')).toBe('frozen');
    expect(chargeStatus(undefined)).toBe('pending');
  });

  it('formats names, amounts and charge ids', () => {
    expect(shopifyChargeName('Growth')).toBe('Nudgely Growth plan');
    expect(shopifyAmount(5999)).toBe('5999.00');
    expect(() => shopifyAmount(0)).toThrow();
    expect(subscriptionGid('12345')).toBe('gid://shopify/AppSubscription/12345');
    expect(subscriptionGid('12x')).toBeNull();
  });

  it('reads active subscriptions defensively', () => {
    expect(readActiveSubscriptions(null)).toEqual([]);
    expect(
      readActiveSubscriptions({
        currentAppInstallation: {
          activeSubscriptions: [
            { id: 'gid://shopify/AppSubscription/1', status: 'ACTIVE' },
            { id: 7 },
          ],
        },
      }),
    ).toEqual([
      {
        id: 'gid://shopify/AppSubscription/1',
        name: '',
        status: 'ACTIVE',
        test: false,
        createdAt: null,
        currentPeriodEnd: null,
      },
    ]);
  });
});

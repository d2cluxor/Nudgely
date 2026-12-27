import { describe, expect, it } from 'vitest';
import { platformBillingFromEnv } from './platform-billing';

describe('platformBillingFromEnv', () => {
  const rz = {
    NUDGELY_RAZORPAY_KEY_ID: 'rzp_live_AbCdEf123456',
    NUDGELY_RAZORPAY_KEY_SECRET: 's1',
  };
  const cf = {
    NUDGELY_CASHFREE_APP_ID: 'TESTapp1234567',
    NUDGELY_CASHFREE_SECRET_KEY: 'cfsk_ma_test_x',
  };

  it('uses Cashfree first, then Razorpay, then the test page', () => {
    const a = platformBillingFromEnv({ ...rz, ...cf, NUDGELY_CASHFREE_ENV: 'sandbox' });
    expect(a.mode).toBe('test');
    expect(a.gateway?.provider.provider).toBe('cashfree');
    expect(a.gateway?.keys).toEqual({
      keyId: 'TESTapp1234567',
      keySecret: 'cfsk_ma_test_x',
      mode: 'test',
    });
    const live = platformBillingFromEnv({ ...cf, NUDGELY_CASHFREE_ENV: 'production' });
    expect(live).toMatchObject({ mode: 'live', gateway: { keys: { mode: 'live' } } });
    const b = platformBillingFromEnv({ ...rz });
    expect(b.mode).toBe('live');
    expect(b.gateway?.provider.provider).toBe('razorpay');
    expect(platformBillingFromEnv({ ENABLE_SANDBOX_CHANNEL: '1' })).toMatchObject({
      mode: 'sandbox',
      gateway: null,
    });
    expect(platformBillingFromEnv({ NUDGELY_CASHFREE_APP_ID: 'x' })).toMatchObject({
      mode: 'off',
      gateway: null,
    });
  });
});

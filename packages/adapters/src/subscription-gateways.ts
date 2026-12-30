import type { SubscriptionGatewayProvider } from '@nudgely/core/ports';
import { cashfreeSubscriptions } from './cashfree-subscriptions';
import { razorpaySubscriptions } from './razorpay-subscriptions';
import { SandboxSubscriptions } from './sandbox-subscriptions';

/** Subscription adapters by gateway (G10). Test subscriptions (no gateway) use the sandbox. */
export function subscriptionGateways(): Record<
  'razorpay' | 'cashfree' | 'sandbox',
  SubscriptionGatewayProvider
> {
  return {
    razorpay: razorpaySubscriptions({ baseUrl: process.env.RAZORPAY_BASE_URL || undefined }),
    cashfree: cashfreeSubscriptions(),
    sandbox: new SandboxSubscriptions(),
  };
}

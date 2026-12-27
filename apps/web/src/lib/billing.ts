import { platformBillingFromEnv } from '@nudgely/adapters';
import type { CheckoutDeps } from '@nudgely/db';
import { appBaseUrl } from './shopify';

/** Nudgely's own payment settings (Cashfree or Razorpay keys, or the test page) and the invoice seller. */
export function platformBilling() {
  return platformBillingFromEnv();
}

export function checkoutDeps(slug: string): CheckoutDeps {
  const b = platformBilling();
  return {
    gateway: b.gateway,
    sandbox: b.mode === 'sandbox',
    supplier: b.supplier,
    returnUrl: (id) => `${appBaseUrl()}/w/${slug}/settings/billing/return?payment=${id}`,
  };
}

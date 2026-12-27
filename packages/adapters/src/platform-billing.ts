import { razorpayMode, type GatewayKeys, type PaymentGatewayProvider } from '@nudgely/core/ports';
import type { Supplier } from '@nudgely/core';
import { cashfreeProvider } from './cashfree';
import { razorpayProvider } from './razorpay';

/**
 * Nudgely's own billing settings (BUILD-PLAN A8), read by web and worker alike:
 * - NUDGELY_CASHFREE_APP_ID / NUDGELY_CASHFREE_SECRET_KEY (+ NUDGELY_CASHFREE_ENV=sandbox or
 *   production, default production): Nudgely's Cashfree account. Used first when set.
 * - NUDGELY_RAZORPAY_KEY_ID / NUDGELY_RAZORPAY_KEY_SECRET: Nudgely's Razorpay account (not a
 *   brand's). Used when Cashfree is not set.
 * - Without either, ENABLE_SANDBOX_CHANNEL=1 offers a test payment page instead.
 * - The seller on GST invoices: LEGAL_BUSINESS_NAME, LEGAL_ADDRESS, LEGAL_CONTACT_EMAIL,
 *   BILLING_GSTIN, BILLING_STATE_CODE (two digits, e.g. 29 Karnataka), BILLING_SAC,
 *   BILLING_INVOICE_PREFIX (up to 6 letters: invoice numbers are at most 16 characters).
 */
export interface PlatformBilling {
  gateway: { provider: PaymentGatewayProvider; keys: GatewayKeys } | null;
  mode: 'live' | 'test' | 'sandbox' | 'off';
  supplier: Supplier;
}

export function platformBillingFromEnv(env: NodeJS.ProcessEnv = process.env): PlatformBilling {
  const keyId = env.NUDGELY_RAZORPAY_KEY_ID?.trim() ?? '';
  const keySecret = env.NUDGELY_RAZORPAY_KEY_SECRET?.trim() ?? '';
  const rzMode = keyId && keySecret ? razorpayMode(keyId) : null;
  const cfId = env.NUDGELY_CASHFREE_APP_ID?.trim() ?? '';
  const cfSecret = env.NUDGELY_CASHFREE_SECRET_KEY?.trim() ?? '';
  const cfMode: 'test' | 'live' | null =
    cfId && cfSecret
      ? env.NUDGELY_CASHFREE_ENV?.trim().toLowerCase() === 'sandbox'
        ? 'test'
        : 'live'
      : null;
  const gateway: PlatformBilling['gateway'] = cfMode
    ? { provider: cashfreeProvider(), keys: { keyId: cfId, keySecret: cfSecret, mode: cfMode } }
    : rzMode
      ? { provider: razorpayProvider(), keys: { keyId, keySecret } }
      : null;
  const gstin = env.BILLING_GSTIN?.trim().toUpperCase() || null;
  const prefix =
    (env.BILLING_INVOICE_PREFIX?.trim().toUpperCase() || 'NDG')
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 6) || 'NDG';
  return {
    gateway,
    mode: cfMode ?? rzMode ?? (env.ENABLE_SANDBOX_CHANNEL === '1' ? 'sandbox' : 'off'),
    supplier: {
      legalName: env.LEGAL_BUSINESS_NAME?.trim() || 'Nudgely',
      address: env.LEGAL_ADDRESS?.trim() || 'India',
      gstin,
      stateCode: (gstin?.slice(0, 2) || env.BILLING_STATE_CODE?.trim() || '29').padStart(2, '0'),
      email: env.LEGAL_CONTACT_EMAIL?.trim() || null,
      sac: env.BILLING_SAC?.trim() || '998314',
      invoicePrefix: prefix,
    },
  };
}

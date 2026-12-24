/**
 * WhatsApp rules that changed in 2026 and the dates they bite. Kept in one place so the
 * channel page, the health page and the cost estimates agree.
 */

/** From 1 Oct 2026 each number gets this many free service (customer-care) replies a month. */
export const FREE_SERVICE_MESSAGES_PER_MONTH = 1000;

/** Indian WhatsApp accounts not billed in rupees stop delivering from this day (UTC). */
export const INR_BILLING_DEADLINE = new Date('2027-01-01T00:00:00Z');

export type BillingCurrencyState = 'ok' | 'not_inr' | 'unknown';

/** What to tell a brand about its WhatsApp account's billing currency. */
export function billingCurrencyState(currency: string | null | undefined): BillingCurrencyState {
  if (!currency) return 'unknown';
  return currency.toUpperCase() === 'INR' ? 'ok' : 'not_inr';
}

/** Whole days until the INR deadline (0 on or after it). */
export function daysUntilInrDeadline(now: Date = new Date()): number {
  return Math.max(0, Math.ceil((INR_BILLING_DEADLINE.getTime() - now.getTime()) / 86_400_000));
}

export interface ServiceUsage {
  sent: number;
  free: number;
  /** Replies beyond the free allowance, charged at the utility rate. */
  charged: number;
  /** 0–100, for a progress bar. */
  percent: number;
}

/** This month's service replies for one number against the free allowance. */
export function serviceUsage(
  sent: number,
  allowance = FREE_SERVICE_MESSAGES_PER_MONTH,
): ServiceUsage {
  const n = Math.max(0, Math.floor(sent));
  return {
    sent: n,
    free: Math.min(n, allowance),
    charged: Math.max(0, n - allowance),
    percent: allowance > 0 ? Math.min(100, Math.round((n / allowance) * 100)) : 100,
  };
}

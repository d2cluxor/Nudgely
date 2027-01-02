/**
 * Outcome-based pricing (H5, migration 108). Pure rules, no I/O. Money is integer paise.
 *
 * An optional plan type, OFF until the platform owner turns it on for a plan in the console.
 * A brand that opts in pays, each calendar month (India time):
 *
 *   fixed fee (lower than the plan's flat price)
 * + a percentage (e.g. 2–5 %) of the revenue Nudgely's messages brought in
 *   → never more than the monthly cap, never less than the monthly minimum
 *   → fixed fee, cap and minimum are prorated by the days the brand was on the plan that month.
 *
 * "Revenue brought in" follows rules that are fixed per plan and shown to the brand before it
 * opts in (OutcomeRules): last click inside the plan's window, only the listed channels,
 * cancelled / refunded / RTO orders deducted, COD counted only once delivered or paid.
 *
 * Optional "pay only for lift" mode: when the account holdout (G1) has enough data, the
 * percentage applies to the share of attributed revenue that the holdout shows is extra
 * (incremental). Without enough data the brand chose at opt-in: fall back to attributed
 * revenue, or pay only the fixed fee (and minimum) until the holdout is ready.
 *
 * Per-message charges are separate and never part of this fee: Meta bills WhatsApp
 * conversations to the brand directly, and anything debited from the Nudgely wallet (agency
 * message markup, SMS) stays a wallet charge. While a brand is on an outcome plan, the plan's
 * flat price is not charged (the monthly statement replaces it) and unused prepaid plan days
 * are credited with a GST credit note at opt-in. See OUTCOME_WALLET_INTERACTION.
 *
 * Rates and caps are HYPOTHESIS until pricing is decided; GST treatment (SAC 998314-type
 * service, 18 %) follows the existing invoice code and is to be confirmed by a CA.
 */
import { gstSplit, type GstSplit } from './billing';

export const OUTCOME_CHANNELS = ['whatsapp', 'email', 'sms', 'rcs', 'instagram'] as const;
export type OutcomeChannel = (typeof OUTCOME_CHANNELS)[number];

export const OUTCOME_CHANNEL_LABELS: Record<OutcomeChannel, string> = {
  whatsapp: 'WhatsApp',
  email: 'Email',
  sms: 'SMS',
  rcs: 'RCS',
  instagram: 'Instagram',
};

export type OutcomeRevenueMeasure = 'subtotal' | 'order_total';
export type OutcomeMode = 'attributed' | 'lift';

/** How an order counts. Fixed per plan, snapshotted at opt-in, shown on every statement. */
export interface OutcomeRules {
  /** Last click on a marketing message, at most this many hours before the order. */
  windowHours: number;
  channels: OutcomeChannel[];
  /** subtotal = after discounts, before shipping and tax (default); order_total = what the customer paid. */
  revenueMeasure: OutcomeRevenueMeasure;
}

export interface OutcomeTerms {
  /** Off by default: the owner turns it on per plan. */
  enabled: boolean;
  /** Monthly fixed fee before GST. */
  fixedFeeMinor: number;
  /** Share of counted revenue, basis points (300 = 3 %). */
  rateBp: number;
  /** The month's fee (fixed + percentage) never goes above this... */
  capMinor: number;
  /** ...or below this. */
  minimumMinor: number;
  /** Brands may choose "pay only for lift". */
  liftModeAllowed: boolean;
  rules: OutcomeRules;
}

/** HYPOTHESIS limits the console enforces. */
export const OUTCOME_LIMITS = {
  maxRateBp: 1000,
  suggestedRateBp: [200, 500] as const,
  minWindowHours: 1,
  maxWindowHours: 168,
  maxMoneyMinor: 10_000_000_00,
} as const;

export const DEFAULT_OUTCOME_RULES: OutcomeRules = {
  windowHours: 24,
  channels: ['whatsapp', 'email', 'sms'],
  revenueMeasure: 'subtotal',
};

export const DEFAULT_OUTCOME_TERMS: OutcomeTerms = {
  enabled: false,
  fixedFeeMinor: 0,
  rateBp: 300,
  capMinor: 0,
  minimumMinor: 0,
  liftModeAllowed: false,
  rules: DEFAULT_OUTCOME_RULES,
};

/** Days after the month ends before its statement is final (COD deliveries, refunds and RTO settle). HYPOTHESIS. */
export const OUTCOME_SETTLE_DAYS = 15;
/** Days to pay a final statement's invoice. */
export const OUTCOME_PAY_DAYS = 7;

export const OUTCOME_WALLET_INTERACTION =
  'The outcome fee is billed on its own monthly GST invoice and is never taken from your wallet. ' +
  'WhatsApp conversation charges are billed to you by Meta as before, and anything your wallet pays for ' +
  '(such as SMS, AI voice agent minutes or an agency’s messaging service) stays a wallet charge and is never counted in the outcome fee. ' +
  'While you are on an outcome plan, the plan’s flat price is not charged: the monthly statement replaces it.';

const intIn = (v: unknown, lo: number, hi: number): number | null => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isInteger(n) && n >= lo && n <= hi ? n : null;
};

/** Checks terms from the console form or the database. Rupee inputs are converted by the caller. */
export function cleanOutcomeTerms(
  raw: Partial<Record<keyof OutcomeTerms, unknown>> & {
    rules?: Partial<Record<keyof OutcomeRules, unknown>>;
  },
): { ok: true; terms: OutcomeTerms } | { ok: false; error: string } {
  const M = OUTCOME_LIMITS.maxMoneyMinor;
  const fixedFeeMinor = intIn(raw.fixedFeeMinor, 0, M);
  const rateBp = intIn(raw.rateBp, 0, OUTCOME_LIMITS.maxRateBp);
  const capMinor = intIn(raw.capMinor, 0, M);
  const minimumMinor = intIn(raw.minimumMinor, 0, M);
  if (fixedFeeMinor === null) return { ok: false, error: 'Enter a fixed fee of ₹0 or more.' };
  if (rateBp === null)
    return {
      ok: false,
      error: `The percentage must be between 0% and ${OUTCOME_LIMITS.maxRateBp / 100}% (in steps of 0.01%).`,
    };
  if (capMinor === null || capMinor <= 0)
    return { ok: false, error: 'Enter a monthly cap above ₹0.' };
  if (minimumMinor === null) return { ok: false, error: 'Enter a monthly minimum of ₹0 or more.' };
  if (minimumMinor > capMinor) return { ok: false, error: 'The minimum cannot be above the cap.' };
  if (fixedFeeMinor > capMinor)
    return { ok: false, error: 'The fixed fee cannot be above the cap.' };
  const r = raw.rules ?? {};
  const windowHours = intIn(
    r.windowHours,
    OUTCOME_LIMITS.minWindowHours,
    OUTCOME_LIMITS.maxWindowHours,
  );
  if (windowHours === null)
    return {
      ok: false,
      error: `The attribution window must be ${OUTCOME_LIMITS.minWindowHours}–${OUTCOME_LIMITS.maxWindowHours} hours.`,
    };
  const channels = Array.isArray(r.channels)
    ? [...new Set(r.channels.map(String))].filter((c): c is OutcomeChannel =>
        (OUTCOME_CHANNELS as readonly string[]).includes(c),
      )
    : [];
  if (!channels.length) return { ok: false, error: 'Choose at least one channel that counts.' };
  const revenueMeasure: OutcomeRevenueMeasure =
    r.revenueMeasure === 'order_total' ? 'order_total' : 'subtotal';
  return {
    ok: true,
    terms: {
      enabled: raw.enabled === true || raw.enabled === 'on' || raw.enabled === 'true',
      fixedFeeMinor,
      rateBp,
      capMinor,
      minimumMinor,
      liftModeAllowed:
        raw.liftModeAllowed === true ||
        raw.liftModeAllowed === 'on' ||
        raw.liftModeAllowed === 'true',
      rules: {
        windowHours,
        channels: OUTCOME_CHANNELS.filter((c) => channels.includes(c)),
        revenueMeasure,
      },
    },
  };
}

/** "3%" or "2.5%". */
export const formatRateBp = (bp: number): string => `${Number((bp / 100).toFixed(2))}%`;

/** The rules in plain words, for the opt-in page and every statement. */
export function describeOutcomeRules(
  rules: OutcomeRules,
  mode: OutcomeMode = 'attributed',
): string[] {
  const ch = rules.channels.map((c) => OUTCOME_CHANNEL_LABELS[c]).join(', ');
  const lines = [
    `An order counts when the customer clicked a marketing message from Nudgely (${ch}) in the ${rules.windowHours} hours before ordering. If they clicked several, the last click gets the credit.`,
    rules.revenueMeasure === 'subtotal'
      ? 'We count the order value after discounts, without shipping and tax.'
      : 'We count the full order value the customer paid, including shipping and tax.',
    'Order updates and other service messages never count, and neither do clicks after the order.',
    'Cancelled and test orders do not count. Refunds are taken off the order value; a fully refunded order counts as zero.',
    'Orders that come back to you (RTO) do not count.',
    'Cash on delivery orders count only once they are delivered or marked paid. If that happens after the month’s statement is final, the order counts on the next statement.',
    'If a counted order is refunded or returned after its statement is final, it is taken off your next statement.',
  ];
  if (mode === 'lift')
    lines.push(
      'Pay only for lift: the percentage applies only to the share of this revenue that your holdout group shows would not have happened without messages.',
    );
  return lines;
}

// ---------------------------------------------------------------------------
// One order
// ---------------------------------------------------------------------------
export type OutcomeLineStatus =
  | 'counted'
  | 'counted_late'
  | 'excluded_cancelled'
  | 'excluded_refunded'
  | 'excluded_rto'
  | 'excluded_cod_pending'
  | 'excluded_channel'
  | 'excluded_window'
  | 'adjustment';

export const OUTCOME_LINE_LABELS: Record<OutcomeLineStatus, string> = {
  counted: 'Counted',
  counted_late: 'Counted (delivered after an earlier statement)',
  excluded_cancelled: 'Not counted: cancelled',
  excluded_refunded: 'Not counted: fully refunded',
  excluded_rto: 'Not counted: returned (RTO)',
  excluded_cod_pending: 'Not counted yet: cash on delivery not delivered or paid',
  excluded_channel: 'Not counted: channel not on this plan',
  excluded_window: 'Not counted: clicked too long before the order',
  adjustment: 'Taken off: refunded or returned after an earlier statement',
};

export interface OutcomeOrderFacts {
  /** Order value by the plan's measure (subtotal or total), paise. */
  measureMinor: number;
  /** Order total as Shopify reports it, paise (refunds are a share of this). */
  totalMinor: number;
  refundedMinor: number;
  cancelled: boolean;
  /** RTO reported by the courier or tagged. */
  returned: boolean;
  cod: boolean;
  /** Shopify financial status is paid / partially refunded / refunded. */
  paid: boolean;
  delivered: boolean;
  channel: string | null;
  /** Hours between the click and the order. */
  clickHoursBefore: number;
}

/** Whether an attributed order counts under the rules, and for how much. */
export function outcomeOrderLine(
  o: OutcomeOrderFacts,
  rules: OutcomeRules,
): { status: OutcomeLineStatus; countedMinor: number; deductedMinor: number } {
  const none = (status: OutcomeLineStatus) => ({ status, countedMinor: 0, deductedMinor: 0 });
  if (o.cancelled) return none('excluded_cancelled');
  if (!o.channel || !(rules.channels as string[]).includes(o.channel))
    return none('excluded_channel');
  if (o.clickHoursBefore > rules.windowHours) return none('excluded_window');
  if (o.returned) return none('excluded_rto');
  if (o.cod && !o.paid && !o.delivered) return none('excluded_cod_pending');
  const measure = Math.max(0, o.measureMinor);
  const refundShare =
    o.totalMinor > 0 ? Math.min(1, Math.max(0, o.refundedMinor) / o.totalMinor) : 0;
  const counted = Math.max(0, Math.round(measure * (1 - refundShare)));
  if (counted === 0)
    return { status: 'excluded_refunded', countedMinor: 0, deductedMinor: measure };
  return { status: 'counted', countedMinor: counted, deductedMinor: measure - counted };
}

// ---------------------------------------------------------------------------
// Months (India time) and proration
// ---------------------------------------------------------------------------
const IST_MS = 330 * 60_000;
const DAY = 86_400_000;

export interface IstMonth {
  /** First instant of the month in India (as UTC). */
  start: Date;
  /** First instant of the next month. */
  end: Date;
  days: number;
  /** "2026-12" */
  key: string;
}

export function istMonth(d: Date): IstMonth {
  const ist = new Date(d.getTime() + IST_MS);
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth();
  const start = new Date(Date.UTC(y, m, 1) - IST_MS);
  const end = new Date(Date.UTC(y, m + 1, 1) - IST_MS);
  return {
    start,
    end,
    days: Math.round((end.getTime() - start.getTime()) / DAY),
    key: `${y}-${String(m + 1).padStart(2, '0')}`,
  };
}

export const previousIstMonth = (d: Date): IstMonth =>
  istMonth(new Date(istMonth(d).start.getTime() - 1));
export const nextIstMonth = (d: Date): IstMonth => istMonth(istMonth(d).end);

/** When a month's statement becomes final. */
export const outcomeFinalAt = (m: IstMonth): Date =>
  new Date(m.end.getTime() + OUTCOME_SETTLE_DAYS * DAY);

/**
 * Days of the month the brand was on the plan: whole days, the opt-in day counted, the
 * switch-away day not (so switching on the 16th of a 31-day month = 15 days on the old side).
 */
export function activeDays(m: IstMonth, from: Date, to: Date | null): number {
  const a = Math.max(m.start.getTime(), from.getTime());
  const b = Math.min(m.end.getTime(), (to ?? m.end).getTime());
  if (b <= a) return 0;
  const startDay = Math.floor((a - m.start.getTime()) / DAY);
  const endDay = Math.ceil((b - m.start.getTime()) / DAY);
  // Leaving partway through a day: that day belongs to the plan the brand moves to.
  const leftEarly = to !== null && b < m.end.getTime() && (b - m.start.getTime()) % DAY !== 0;
  return Math.max(0, Math.min(m.days, endDay - startDay - (leftEarly ? 1 : 0)));
}

const prorated = (minor: number, days: number, total: number) =>
  days >= total ? minor : Math.round((minor * days) / Math.max(1, total));

// ---------------------------------------------------------------------------
// Lift
// ---------------------------------------------------------------------------
/** What the account holdout report says, reduced to what billing needs. */
export interface OutcomeLiftInput {
  state: 'no_holdout' | 'not_enough_data' | 'ready';
  /** Revenue per messaged contact and per held-out contact (rupees). */
  meanTreatment: number;
  meanHoldout: number;
  /** Sample-ratio mismatch: the groups leak, so lift is not trusted for billing. */
  srmMismatch?: boolean;
}

/**
 * Share of attributed revenue that is extra (0..1): (messaged − held out) / messaged revenue per
 * contact. Null when the holdout cannot be used for billing.
 */
export function incrementalShare(l: OutcomeLiftInput | null): number | null {
  if (!l || l.state !== 'ready' || l.srmMismatch) return null;
  if (!(l.meanTreatment > 0)) return 0;
  return Math.min(1, Math.max(0, (l.meanTreatment - l.meanHoldout) / l.meanTreatment));
}

export type OutcomeBasis = 'attributed' | 'lift' | 'lift_fallback' | 'lift_waiting';

/** The revenue the percentage applies to. */
export function outcomeBasis(i: {
  mode: OutcomeMode;
  countedMinor: number;
  lift: OutcomeLiftInput | null;
  fallbackAgreed: boolean;
}): { basis: OutcomeBasis; basisMinor: number; share: number | null; note: string } {
  const counted = Math.max(0, i.countedMinor);
  if (i.mode === 'attributed')
    return {
      basis: 'attributed',
      basisMinor: counted,
      share: null,
      note: 'Percentage of counted revenue.',
    };
  const share = incrementalShare(i.lift);
  if (share !== null)
    return {
      basis: 'lift',
      basisMinor: Math.round(counted * share),
      share,
      note: `Your holdout shows ${Math.round(share * 1000) / 10}% of this revenue was extra, so the percentage applies to that share.`,
    };
  if (i.fallbackAgreed)
    return {
      basis: 'lift_fallback',
      basisMinor: counted,
      share: null,
      note: 'Your holdout does not have enough data yet, so (as you agreed) the percentage applies to all counted revenue this month.',
    };
  return {
    basis: 'lift_waiting',
    basisMinor: 0,
    share: null,
    note: 'Your holdout does not have enough data yet, so no percentage is charged this month (only the fixed fee and minimum).',
  };
}

// ---------------------------------------------------------------------------
// The month's fee
// ---------------------------------------------------------------------------
export interface OutcomeFeeInput {
  terms: Pick<OutcomeTerms, 'fixedFeeMinor' | 'rateBp' | 'capMinor' | 'minimumMinor'>;
  basisMinor: number;
  /** Days on the plan this month, and the month's days. */
  activeDays: number;
  monthDays: number;
}

export interface OutcomeFee {
  fixedMinor: number;
  variableMinor: number;
  capMinor: number;
  minimumMinor: number;
  /** Positive when the minimum lifted the fee, negative when the cap cut it. */
  adjustmentMinor: number;
  capped: boolean;
  minimumApplied: boolean;
  /** Taxable fee for the month (before credits and GST). */
  feeMinor: number;
}

export function outcomeFee(i: OutcomeFeeInput): OutcomeFee {
  const days = Math.max(0, Math.min(i.activeDays, i.monthDays));
  const fixedMinor = prorated(i.terms.fixedFeeMinor, days, i.monthDays);
  const capMinor = prorated(i.terms.capMinor, days, i.monthDays);
  const minimumMinor = Math.min(prorated(i.terms.minimumMinor, days, i.monthDays), capMinor);
  const variableMinor = Math.round((Math.max(0, i.basisMinor) * i.terms.rateBp) / 10_000);
  const raw = fixedMinor + variableMinor;
  const feeMinor = days === 0 ? 0 : Math.min(capMinor, Math.max(minimumMinor, raw));
  return {
    fixedMinor,
    variableMinor,
    capMinor,
    minimumMinor,
    adjustmentMinor: feeMinor - raw,
    capped: days > 0 && raw > capMinor,
    minimumApplied: days > 0 && raw < minimumMinor,
    feeMinor,
  };
}

/**
 * Credit for a disputed order once staff accept it: the fee with the order minus the fee
 * without it (so caps and minimums are respected; a capped month may give no credit).
 */
export function disputeCredit(i: OutcomeFeeInput, removedBasisMinor: number): number {
  const before = outcomeFee(i).feeMinor;
  const after = outcomeFee({
    ...i,
    basisMinor: Math.max(0, i.basisMinor - removedBasisMinor),
  }).feeMinor;
  return Math.max(0, before - after);
}

/** Basis an order adds, for disputes: in lift mode only its extra share counts. */
export const lineBasisMinor = (
  countedMinor: number,
  share: number | null,
  basis: OutcomeBasis,
): number =>
  basis === 'lift_waiting'
    ? 0
    : basis === 'lift' && share !== null
      ? Math.round(countedMinor * share)
      : countedMinor;

// ---------------------------------------------------------------------------
// Invoice and payment
// ---------------------------------------------------------------------------
export interface OutcomeInvoiceLine {
  description: string;
  taxableMinor: number;
}

const fmtR = (minor: number) =>
  `₹${(minor / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/** Invoice lines for a final statement (they add up to fee.feeMinor). */
export function outcomeInvoiceLines(i: {
  planName: string;
  monthLabel: string;
  fee: OutcomeFee;
  rateBp: number;
  basisMinor: number;
  basis: OutcomeBasis;
  orders: number;
  activeDays: number;
  monthDays: number;
}): OutcomeInvoiceLine[] {
  const part = i.activeDays < i.monthDays ? ` (${i.activeDays} of ${i.monthDays} days)` : '';
  const lines: OutcomeInvoiceLine[] = [
    {
      description: `Nudgely ${i.planName} outcome plan, fixed fee, ${i.monthLabel}${part}`,
      taxableMinor: i.fee.fixedMinor,
    },
  ];
  if (i.fee.variableMinor > 0 || i.basis !== 'lift_waiting')
    lines.push({
      description: `${formatRateBp(i.rateBp)} of ${fmtR(i.basisMinor)} ${i.basis === 'lift' ? 'extra (lift) revenue' : 'attributed revenue'} from ${i.orders} order${i.orders === 1 ? '' : 's'}, ${i.monthLabel}`,
      taxableMinor: i.fee.variableMinor,
    });
  if (i.fee.adjustmentMinor < 0)
    lines.push({
      description: `Monthly cap of ${fmtR(i.fee.capMinor)} applied`,
      taxableMinor: i.fee.adjustmentMinor,
    });
  if (i.fee.adjustmentMinor > 0)
    lines.push({
      description: `Top-up to the monthly minimum of ${fmtR(i.fee.minimumMinor)}`,
      taxableMinor: i.fee.adjustmentMinor,
    });
  return lines;
}

/** GST on the statement (reuses the invoice code's split: CGST+SGST in the same state, else IGST). */
export const outcomeGst = (
  feeMinor: number,
  supplierState: string,
  buyerState: string | null | undefined,
): GstSplit => gstSplit(feeMinor, supplierState, buyerState);

/** What is left to pay after unused credit (gross, with GST). */
export function amountDue(
  totalMinor: number,
  creditAvailableMinor: number,
): { appliedMinor: number; dueMinor: number } {
  const appliedMinor = Math.max(0, Math.min(totalMinor, creditAvailableMinor));
  return { appliedMinor, dueMinor: totalMinor - appliedMinor };
}

// ---------------------------------------------------------------------------
// Plan comparison ("You'd have paid ₹X on this plan last month")
// ---------------------------------------------------------------------------
export function outcomeComparison(i: {
  terms: Pick<OutcomeTerms, 'fixedFeeMinor' | 'rateBp' | 'capMinor' | 'minimumMinor'>;
  countedMinor: number;
  orders: number;
  flatPlanMinor: number | null;
}): {
  wouldPayMinor: number;
  flatMinor: number | null;
  differenceMinor: number | null;
  sentence: string;
} {
  const fee = outcomeFee({
    terms: i.terms,
    basisMinor: i.countedMinor,
    activeDays: 30,
    monthDays: 30,
  });
  const diff = i.flatPlanMinor === null ? null : fee.feeMinor - i.flatPlanMinor;
  const base = `You’d have paid ${fmtR(fee.feeMinor)} + GST on this plan last month (${i.orders} counted order${i.orders === 1 ? '' : 's'}, ${fmtR(i.countedMinor)} revenue).`;
  const cmp =
    diff === null
      ? ''
      : diff < 0
        ? ` That is ${fmtR(-diff)} less than your flat plan.`
        : diff > 0
          ? ` That is ${fmtR(diff)} more than your flat plan.`
          : ' That is the same as your flat plan.';
  return {
    wouldPayMinor: fee.feeMinor,
    flatMinor: i.flatPlanMinor,
    differenceMinor: diff,
    sentence: base + cmp,
  };
}

/**
 * The subscription's paid-through date while on an outcome plan: the end of next month (billed
 * in arrears), extended every month as long as no outcome invoice is overdue.
 */
export const outcomePaidThrough = (now: Date): Date => nextIstMonth(now).end;

/** Unused days of a prepaid flat plan at opt-in (taxable paise), credited with a GST credit note. */
export function unusedPrepaidMinor(
  priceMinor: number,
  periodStart: Date,
  periodEnd: Date,
  now: Date,
): number {
  if (periodEnd <= now || priceMinor <= 0) return 0;
  const days = Math.max(1, Math.round((periodEnd.getTime() - periodStart.getTime()) / DAY));
  const left = Math.min(days, Math.max(0, Math.floor((periodEnd.getTime() - now.getTime()) / DAY)));
  return Math.round((priceMinor * left) / days);
}

export const monthLabel = (m: IstMonth): string =>
  new Date(m.start.getTime() + IST_MS).toLocaleDateString('en-IN', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });

// ---------------------------------------------------------------------------
// Disputes
// ---------------------------------------------------------------------------
export const OUTCOME_DISPUTE_REASONS = {
  not_from_messages: 'This customer did not buy because of a Nudgely message',
  refunded: 'The order was refunded',
  returned: 'The order came back (RTO) or was returned',
  cod_not_paid: 'Cash on delivery was never paid',
  duplicate: 'Duplicate or test order',
  other: 'Something else',
} as const;
export type OutcomeDisputeReason = keyof typeof OUTCOME_DISPUTE_REASONS;

export const isDisputeReason = (v: unknown): v is OutcomeDisputeReason =>
  typeof v === 'string' && Object.hasOwn(OUTCOME_DISPUTE_REASONS, v);

// ---------------------------------------------------------------------------
// Shopify usage charges (Billing API, manual pricing)
// ---------------------------------------------------------------------------
// Verified against shopify.dev (Admin GraphQL 2026-10 / 2027-01, Dec 2026):
// - appSubscriptionCreate takes one line item per pricing type: appRecurringPricingDetails (fixed
//   price, EVERY_30_DAYS) and appUsagePricingDetails { terms, cappedAmount }. Usage can only be
//   paired with a 30-day recurring fee.
// - appUsageRecordCreate(subscriptionLineItemId, price, description, idempotencyKey ≤ 255) adds a
//   usage charge; it errors if the 30-day cycle's usage would pass cappedAmount.
// - Shopify App Pricing (the managed default for public apps) bills usage through App Events
//   meters with USD prices and does NOT support usage caps, and an app on App Pricing cannot
//   create new Billing API recurring charges. Outcome billing through Shopify therefore needs
//   SHOPIFY_PRICING_MODE=billing_api (manual pricing). Shopify keeps the Billing API for "existing
//   apps and outlier pricing models Shopify App Pricing doesn't cover", and an app that opts in to
//   App Pricing "can't create new recurring application charges using the Billing API" (checked
//   2 Jan 2027: shopify.dev/docs/apps/launch/billing/managed-pricing). [VERIFY] whether an app on
//   App Pricing may still add a Billing API usage line — not in public docs as of 2 Jan 2027;
//   Shopify Partner support would settle it.
// - Shopify's 30-day cycle is not the calendar month: the usage record for a month is posted
//   when that month's statement is final, so it lands in whichever cycle is open then (the cap
//   applies per billing interval; checked 2 Jan 2027:
//   shopify.dev/docs/api/admin-graphql/2026-10/mutations/appUsageRecordCreate). [VERIFY]
//   that Shopify adds GST to usage records for Indian merchants itself (no Nudgely GST invoice
//   is issued for Shopify-billed charges, as for E2 plan charges) — not in public docs as of
//   2 Jan 2027; a CA, with a real Shopify app-charge invoice for an Indian store, would settle it.
export const APP_SUBSCRIPTION_CREATE_WITH_USAGE_MUTATION = `mutation SubscribeWithUsage($name: String!, $returnUrl: URL!, $test: Boolean, $amount: Decimal!, $currency: CurrencyCode!, $cap: Decimal!, $terms: String!, $replacement: AppSubscriptionReplacementBehavior) {
  appSubscriptionCreate(
    name: $name
    returnUrl: $returnUrl
    test: $test
    replacementBehavior: $replacement
    lineItems: [
      { plan: { appRecurringPricingDetails: { price: { amount: $amount, currencyCode: $currency }, interval: EVERY_30_DAYS } } }
      { plan: { appUsagePricingDetails: { terms: $terms, cappedAmount: { amount: $cap, currencyCode: $currency } } } }
    ]
  ) {
    appSubscription { id status lineItems { id plan { pricingDetails { __typename } } } }
    confirmationUrl
    userErrors { field message }
  }
}`;

export const APP_USAGE_RECORD_CREATE_MUTATION = `mutation UsageRecord($lineItemId: ID!, $amount: Decimal!, $currency: CurrencyCode!, $description: String!, $key: String) {
  appUsageRecordCreate(subscriptionLineItemId: $lineItemId, price: { amount: $amount, currencyCode: $currency }, description: $description, idempotencyKey: $key) {
    appUsageRecord { id }
    userErrors { field message }
  }
}`;

export const SHOPIFY_LINE_ITEM_GID_RE =
  /^gid:\/\/shopify\/AppSubscriptionLineItem\/[0-9A-Za-z?=&-]{1,80}$/;

/** The usage line item of an appSubscriptionCreate response. */
export function readUsageLineItemId(subscription: unknown): string | null {
  const items = (subscription as { lineItems?: unknown } | null)?.lineItems;
  for (const li of Array.isArray(items) ? items : []) {
    const x = li as { id?: unknown; plan?: { pricingDetails?: { __typename?: unknown } } };
    if (
      x?.plan?.pricingDetails?.__typename === 'AppUsagePricing' &&
      typeof x.id === 'string' &&
      SHOPIFY_LINE_ITEM_GID_RE.test(x.id)
    )
      return x.id;
  }
  return null;
}

/** Terms text the merchant approves on Shopify's page. */
export function shopifyUsageTerms(t: Pick<OutcomeTerms, 'rateBp' | 'capMinor'>): string {
  return `${formatRateBp(t.rateBp)} of revenue from Nudgely messages each month, at most ${fmtR(t.capMinor)}`.slice(
    0,
    255,
  );
}

/** Usage record idempotency key: one per statement, so a retry never charges twice. */
export const usageRecordKey = (statementId: string): string =>
  `nudgely-outcome-${statementId}`.slice(0, 255);

// ---------------------------------------------------------------------------
// Outcome pricing for brands that pay through Shopify (migration 111)
// ---------------------------------------------------------------------------

/** Shown instead of the opt-in when the app uses Shopify App Pricing (managed pricing). */
export const SHOPIFY_MANAGED_OUTCOME_NOTE =
  'Outcome pricing is not available while you pay through Shopify-managed pricing (plans chosen on Shopify’s own plan page). ' +
  'Shopify-managed pricing cannot cap a usage charge, so we cannot promise the monthly cap there. ' +
  'To use outcome pricing, pay Nudgely directly (UPI, card or net banking) from the Billing page, or ask us to move your store to Shopify billing that Nudgely sets up.';

/** Shopify cannot refund a usage charge: accepted disputes come off the next charge. */
export const SHOPIFY_OUTCOME_REFUND_NOTE =
  'Shopify cannot refund a usage charge once it is made. If we accept an order you flag after the month was charged, ' +
  'the amount comes off your next monthly Shopify charge instead (shown on that statement as credit used).';

/** The subscription name the merchant sees on Shopify's approval page and bill. */
export const shopifyOutcomeChargeName = (planName: string): string =>
  `Nudgely ${planName} outcome plan`.slice(0, 255);

export interface ShopifyOutcomeCharge {
  /** The part of the fee billed as usage: the fee minus the fixed fee Shopify bills on its recurring line. */
  usageMinor: number;
  /** Dispute credit taken off this charge. */
  creditAppliedMinor: number;
  /** What the usage record charges (never above the Shopify cap). */
  chargeMinor: number;
  /** Left uncharged because it was above the Shopify cap. */
  cappedOffMinor: number;
  /** A fixed fee Shopify billed after switching back, taken off this charge (migration 115). */
  overlapAppliedMinor: number;
  /** Part of that fixed fee this charge was too small to take off. */
  overlapLeftMinor: number;
  /** For the statement (null when nothing special happened). */
  note: string | null;
}

/**
 * One final statement's Shopify usage charge. Shopify bills the fixed fee itself every 30 days
 * (the recurring line), so only the rest of the statement's fee is charged as usage, less any
 * dispute credit, and never more than the usage line's cap.
 */
export function shopifyOutcomeCharge(i: {
  feeMinor: number;
  fixedMinor: number;
  creditMinor: number;
  cappedMinor: number;
  /** Fixed fees Shopify billed after switching back (final month only; shopifyOverlapFees). */
  overlapMinor?: number;
}): ShopifyOutcomeCharge {
  const usageMinor = Math.max(0, Math.round(i.feeMinor) - Math.max(0, Math.round(i.fixedMinor)));
  const creditAppliedMinor = Math.max(0, Math.min(Math.round(i.creditMinor), usageMinor));
  const afterCredit = usageMinor - creditAppliedMinor;
  const overlap = Math.max(0, Math.round(i.overlapMinor ?? 0));
  const overlapAppliedMinor = Math.min(overlap, afterCredit);
  const overlapLeftMinor = overlap - overlapAppliedMinor;
  const net = afterCredit - overlapAppliedMinor;
  const chargeMinor = Math.min(net, Math.max(0, Math.round(i.cappedMinor)));
  const cappedOffMinor = net - chargeMinor;
  const notes: string[] = [];
  if (i.fixedMinor > 0)
    notes.push(
      `The fixed fee (${fmtR(Math.round(i.fixedMinor))}) is on Shopify’s monthly recurring charge.`,
    );
  if (creditAppliedMinor > 0)
    notes.push(`${fmtR(creditAppliedMinor)} of credit from accepted disputes was taken off.`);
  if (overlapAppliedMinor > 0)
    notes.push(
      `${fmtR(overlapAppliedMinor)} was taken off for the fixed fee Shopify billed after you switched back.`,
    );
  if (overlapLeftMinor > 0)
    notes.push(
      `${fmtR(overlapLeftMinor)} of that fixed fee was more than this month’s charge, so Nudgely support will refund it to you.`,
    );
  if (cappedOffMinor > 0)
    notes.push(
      `Shopify’s usage cap of ${fmtR(Math.round(i.cappedMinor))} was reached, so ${fmtR(cappedOffMinor)} was not charged.`,
    );
  return {
    usageMinor,
    creditAppliedMinor,
    chargeMinor,
    cappedOffMinor,
    overlapAppliedMinor,
    overlapLeftMinor,
    note: notes.length ? notes.join(' ') : null,
  };
}

/**
 * Shopify's recurring line renews every 30 days. We send no trialDays, so billing starts on
 * approval (checked 2 Jan 2027: shopify.dev/docs/apps/launch/billing/manual-pricing/subscription-billing).
 * Shopify runs one 30-day app billing cycle per store that a new subscription can join part-way,
 * so the daily sync keeps the charge's currentPeriodEnd (migration 116) and renewals are counted
 * from it. The approval day is only the fallback before Shopify has reported one.
 */
export const SHOPIFY_CYCLE_DAYS = 30;

/**
 * Fixed fees Shopify billed after a brand switched back to a flat plan. The outcome subscription
 * stays open until the last month's usage charge is made (about 15 days after that month ends),
 * so Shopify may renew the recurring line in between. Each renewal strictly after `endedAt` and
 * no later than `stoppedAt` (when the charge was cancelled, or now) covers only days after the
 * brand left, so it is credited in full. Renewals fall every 30 days from `periodEnd` (Shopify's
 * reported renewal date) when known, else from `activatedAt`.
 */
export function shopifyOverlapFees(i: {
  activatedAt: Date;
  endedAt: Date;
  stoppedAt: Date;
  fixedFeeMinor: number;
  /**
   * A renewal date Shopify reported for this charge (its currentPeriodEnd, migration 116). Shopify
   * runs one 30-day cycle per store and a new charge can join it part-way, so when known this,
   * not the approval day, fixes where the renewals fall.
   */
  periodEnd?: Date | null;
}): { renewals: Date[]; minor: number } {
  const renewals: Date[] = [];
  const step = SHOPIFY_CYCLE_DAYS * DAY;
  if (
    !(i.stoppedAt > i.endedAt) ||
    i.fixedFeeMinor <= 0 ||
    !(i.endedAt.getTime() >= i.activatedAt.getTime())
  )
    return { renewals, minor: 0 };
  const anchor =
    i.periodEnd && !Number.isNaN(i.periodEnd.getTime())
      ? i.periodEnd.getTime()
      : i.activatedAt.getTime();
  let k = Math.floor((i.endedAt.getTime() - anchor) / step) + 1;
  for (; renewals.length < 12; k++) {
    const at = anchor + k * step;
    if (at > i.stoppedAt.getTime()) break;
    if (at > i.endedAt.getTime()) renewals.push(new Date(at));
  }
  return { renewals, minor: renewals.length * Math.round(i.fixedFeeMinor) };
}

// ---------------------------------------------------------------------------
// Invoice fallback (migration 115): Shopify can no longer charge the last month
// ---------------------------------------------------------------------------
export type OutcomeFallbackReason = 'uninstalled' | 'cancelled';
export type OutcomeFallbackState = 'awaiting_billing_details' | 'invoiced' | 'nothing_due';
export type OutcomeChargePath = 'invoice' | 'shopify_usage' | 'invoice_fallback';

export const OUTCOME_FALLBACK_REASON_LABELS: Record<OutcomeFallbackReason, string> = {
  uninstalled: 'the Nudgely app was uninstalled from Shopify',
  cancelled: 'the Nudgely charge was cancelled on Shopify',
};

export const OUTCOME_FALLBACK_STATE_LABELS: Record<OutcomeFallbackState, string> = {
  awaiting_billing_details: 'Awaiting billing details',
  invoiced: 'Invoiced',
  nothing_due: 'Nothing to pay',
};

/** What the brand reads on the statement when its month moved to a Nudgely invoice. */
export function outcomeFallbackNote(
  reason: OutcomeFallbackReason | null,
  state: OutcomeFallbackState | null,
): string {
  const why = reason ? OUTCOME_FALLBACK_REASON_LABELS[reason] : 'Shopify can no longer bill it';
  const head = `Shopify could not charge this month because ${why} before the month was settled, so the part Shopify did not charge is billed on a Nudgely GST invoice instead.`;
  if (state === 'awaiting_billing_details')
    return `${head} Add your billing details (legal name, address and GSTIN if you have one) on the Billing page and we will issue the invoice the same day.`;
  if (state === 'nothing_due') return `${head} After credit, there is nothing left to pay.`;
  return `${head} Pay it here by UPI, card or net banking.`;
}

/**
 * Invoice lines for a fallback invoice. The fixed fee is not billed again: Shopify charged it on
 * its recurring line. The lines add up to shopifyOutcomeCharge(...).chargeMinor.
 */
export function outcomeFallbackInvoiceLines(i: {
  planName: string;
  monthLabel: string;
  reason: OutcomeFallbackReason;
  charge: ShopifyOutcomeCharge;
}): OutcomeInvoiceLine[] {
  const lines: OutcomeInvoiceLine[] = [
    {
      description: `Nudgely ${i.planName} outcome plan, ${i.monthLabel}: revenue share not charged through Shopify (${OUTCOME_FALLBACK_REASON_LABELS[i.reason]}); the fixed fee was billed by Shopify`,
      taxableMinor: i.charge.usageMinor,
    },
  ];
  if (i.charge.creditAppliedMinor > 0)
    lines.push({
      description: 'Credit from accepted disputes',
      taxableMinor: -i.charge.creditAppliedMinor,
    });
  if (i.charge.overlapAppliedMinor > 0)
    lines.push({
      description: 'Fixed fee Shopify billed after you switched back to a flat plan',
      taxableMinor: -i.charge.overlapAppliedMinor,
    });
  if (i.charge.cappedOffMinor > 0)
    lines.push({
      description: 'Above the monthly usage cap you approved on Shopify',
      taxableMinor: -i.charge.cappedOffMinor,
    });
  return lines;
}

// ---------------------------------------------------------------------------
// Plain-words disclosure for Shopify-billed outcome plans (opt-in screen and statements)
// ---------------------------------------------------------------------------

/** Shopify's 30-day cycle against Nudgely's calendar-month statement. */
export const SHOPIFY_OUTCOME_CYCLE_NOTE =
  'Shopify bills the fixed fee every 30 days, counted from the day you approve. Your Nudgely statement runs by calendar month (India time). ' +
  'Because the two do not line up, what Shopify bills in a month can differ slightly from that month’s statement: some months have two 30-day charges, ' +
  'and the usage charge for a month is added to whichever Shopify cycle is open when the statement becomes final.';

/** What happens to the Shopify charge after switching back. */
export const SHOPIFY_OUTCOME_OPT_OUT_NOTE =
  'After you switch back, the Shopify charge stays open until we post your last month’s usage charge (about 15 days after that month ends), then we cancel it. ' +
  'In that time Shopify may bill one more 30-day fixed fee. If it does, we take it off your final month’s charge; if that charge is too small to cover it, Nudgely support refunds the rest.';

/**
 * One app subscription by id (AppSubscription implements Node; verified on shopify.dev, Dec
 * 2026), with the usage line's balance for this 30-day cycle (AppUsagePricing.balanceUsed and
 * cappedAmount). Used to confirm an outcome approval (ACTIVE / DECLINED / EXPIRED) and to check
 * the room left under the cap before a usage record.
 */
export const APP_SUBSCRIPTION_NODE_QUERY = `query AppSubscriptionNode($id: ID!) {
  node(id: $id) {
    ... on AppSubscription {
      id status test currentPeriodEnd
      lineItems { id plan { pricingDetails { __typename ... on AppUsagePricing { balanceUsed { amount currencyCode } cappedAmount { amount currencyCode } } } } }
    }
  }
}`;

export interface ShopifySubscriptionNode {
  id: string;
  status: string;
  test: boolean;
  currentPeriodEnd: string | null;
  /** Usage this 30-day cycle and the cap, in paise (null when there is no usage line). */
  usage: {
    lineItemId: string;
    balanceUsedMinor: number;
    cappedMinor: number;
    currency: string;
  } | null;
}

/** Reads APP_SUBSCRIPTION_NODE_QUERY's answer defensively; null when Shopify has no such subscription. */
export function readSubscriptionNode(data: unknown): ShopifySubscriptionNode | null {
  const n = (data as { node?: Record<string, unknown> | null } | null)?.node;
  if (!n || typeof n.id !== 'string' || !/^gid:\/\/shopify\/AppSubscription\/\d{1,20}$/.test(n.id))
    return null;
  let usage: ShopifySubscriptionNode['usage'] = null;
  for (const li of Array.isArray(n.lineItems) ? n.lineItems : []) {
    const x = li as {
      id?: unknown;
      plan?: {
        pricingDetails?: {
          __typename?: unknown;
          balanceUsed?: { amount?: unknown; currencyCode?: unknown };
          cappedAmount?: { amount?: unknown };
        };
      };
    };
    const p = x?.plan?.pricingDetails;
    if (p?.__typename !== 'AppUsagePricing' || typeof x.id !== 'string') continue;
    const used = Number(p.balanceUsed?.amount ?? 0);
    const cap = Number(p.cappedAmount?.amount ?? 0);
    usage = {
      lineItemId: x.id,
      balanceUsedMinor: Number.isFinite(used) ? Math.round(used * 100) : 0,
      cappedMinor: Number.isFinite(cap) ? Math.round(cap * 100) : 0,
      currency:
        typeof p.balanceUsed?.currencyCode === 'string' ? p.balanceUsed.currencyCode : 'INR',
    };
  }
  return {
    id: n.id,
    status: typeof n.status === 'string' ? n.status : 'PENDING',
    test: n.test === true,
    currentPeriodEnd: typeof n.currentPeriodEnd === 'string' ? n.currentPeriodEnd : null,
    usage,
  };
}

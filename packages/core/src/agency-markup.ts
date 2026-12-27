import { toMinor, type BillingInterval } from './billing';
import { META_PLANNING_RATE_INR } from './campaigns';

/**
 * Agency markup (E6). An agency sets, for the brands it manages, a percentage on Nudgely's plan
 * price, a percentage on per-message (Meta) charges and a fixed monthly fee per brand: one default
 * and an optional override per brand (an override replaces the default as a whole).
 *
 * Brands see only the marked-up prices. Nudgely collects plan markup and the monthly fee with the
 * plan payment and owes them to the agency (payout ledger, migration 085). Meta bills WhatsApp
 * fees to the brand directly, so the per-message markup only changes the brand's estimates; the
 * agency bills that part itself. Amounts are integer paise and before GST, like billing.ts. The
 * caps are mirrored in the database (085).
 */

export const MARKUP_PERCENT_MAX = 300;
export const MARKUP_FEE_MAX_INR = 50_000;

export interface MarkupTerms {
  /** Percent on Nudgely's plan price, 0–300, two decimals at most. */
  planPercent: number;
  /** Percent on per-message (Meta) charges, 0–300. */
  messagePercent: number;
  /** Fixed fee per brand per month in rupees, 0–50,000 (twelve of them on a yearly plan). */
  monthlyFeeInr: number;
}

export const NO_MARKUP: MarkupTerms = { planPercent: 0, messagePercent: 0, monthlyFeeInr: 0 };

export function hasMarkup(t: MarkupTerms | null | undefined): boolean {
  return !!t && (t.planPercent > 0 || t.messagePercent > 0 || t.monthlyFeeInr > 0);
}

/** Reads a form value: "", "12", "12.5", "₹1,500" → a number with two decimals at most, or null. */
function parseAmount(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const v = raw.trim().replace(/[₹,%\s]/g, '');
  if (v === '') return 0;
  if (!/^\d+(\.\d+)?$/.test(v)) return null;
  return Number(v);
}

const twoDecimals = (n: number) => Math.round(n * 100) / 100;

/** Checks markup input against the caps; empty fields mean 0. */
export function cleanMarkupTerms(input: {
  planPercent: unknown;
  messagePercent: unknown;
  monthlyFeeInr: unknown;
}): { ok: true; terms: MarkupTerms } | { ok: false; reason: string } {
  const plan = parseAmount(input.planPercent);
  const message = parseAmount(input.messagePercent);
  const fee = parseAmount(input.monthlyFeeInr);
  const pct = (v: number | null) => v !== null && v >= 0 && v <= MARKUP_PERCENT_MAX;
  if (!pct(plan) || !pct(message))
    return { ok: false, reason: `A markup is a percentage from 0 to ${MARKUP_PERCENT_MAX}.` };
  if (fee === null || fee < 0 || fee > MARKUP_FEE_MAX_INR)
    return {
      ok: false,
      reason: `The monthly fee is from ₹0 to ₹${MARKUP_FEE_MAX_INR.toLocaleString('en-IN')}.`,
    };
  return {
    ok: true,
    terms: {
      planPercent: twoDecimals(plan!),
      messagePercent: twoDecimals(message!),
      monthlyFeeInr: twoDecimals(fee),
    },
  };
}

/** Percent as whole basis points (12.5% → 1250), so the money maths stays in integers. */
const bp = (percent: number) => Math.round(percent * 100);

/** The markup on an amount in paise, rounded half away from zero to the paisa. */
export function markupMinor(baseMinor: number, percent: number): number {
  if (!Number.isFinite(baseMinor) || baseMinor === 0) return 0;
  const m = Math.round((Math.abs(baseMinor) * bp(percent)) / 10_000);
  return baseMinor < 0 ? -m : m;
}

/** The fixed fee for one billing period, in paise. */
export function markupFeeMinor(interval: BillingInterval, terms: MarkupTerms): number {
  return toMinor(terms.monthlyFeeInr) * (interval === 'year' ? 12 : 1);
}

/** What the brand pays for a plan period (before GST): Nudgely's price + markup + fee. */
export function markedUpPlanMinor(
  baseMinor: number | null,
  interval: BillingInterval,
  terms: MarkupTerms,
): number | null {
  if (baseMinor === null) return null;
  return baseMinor + markupMinor(baseMinor, terms.planPercent) + markupFeeMinor(interval, terms);
}

/** A per-message rate in rupees with the markup, to 1/100 paisa (four decimals). */
export function markedUpRateInr(rateInr: number, percent: number): number {
  return Math.round((rateInr * 10_000 * (10_000 + bp(percent))) / 10_000) / 10_000;
}

/** WhatsApp messages at a planning rate with the markup, rounded to the paisa. */
export function messagesCostMinor(rateInr: number, messages: number, percent: number): number {
  return Math.round((rateInr * messages * 100 * (10_000 + bp(percent))) / 10_000);
}

export type MessageCategory = keyof typeof META_PLANNING_RATE_INR;
export const MESSAGE_CATEGORIES = Object.keys(META_PLANNING_RATE_INR) as MessageCategory[];

/** The brand's estimate in rupees for `messages` of a category (null for unknown categories). */
export function brandMessageCostInr(
  category: string,
  messages: number,
  terms: MarkupTerms,
): number | null {
  const rate = META_PLANNING_RATE_INR[category as MessageCategory];
  if (rate === undefined) return null;
  return messagesCostMinor(rate, messages, terms.messagePercent) / 100;
}

export interface PlanPriceRow {
  code: string;
  name: string;
  monthlyMinor: number | null;
  annualMinor: number | null;
}

export interface PricePart {
  baseMinor: number;
  markupMinor: number;
  feeMinor: number;
  totalMinor: number;
}

export interface MarkupPreview {
  plans: Array<{ code: string; name: string; month: PricePart | null; year: PricePart | null }>;
  messages: Record<MessageCategory, { baseRateInr: number; rateInr: number }>;
}

function part(
  baseMinor: number | null,
  interval: BillingInterval,
  t: MarkupTerms,
): PricePart | null {
  if (baseMinor === null) return null;
  const markup = markupMinor(baseMinor, t.planPercent);
  const fee = markupFeeMinor(interval, t);
  return { baseMinor, markupMinor: markup, feeMinor: fee, totalMinor: baseMinor + markup + fee };
}

/** "Brand pays ₹X for plan Y, ₹Z per marketing message": every plan and message category. */
export function markupPreview(plans: PlanPriceRow[], terms: MarkupTerms): MarkupPreview {
  const messages = {} as MarkupPreview['messages'];
  for (const c of MESSAGE_CATEGORIES)
    messages[c] = {
      baseRateInr: META_PLANNING_RATE_INR[c],
      rateInr: markedUpRateInr(META_PLANNING_RATE_INR[c], terms.messagePercent),
    };
  return {
    plans: plans.map((p) => ({
      code: p.code,
      name: p.name,
      month: part(p.monthlyMinor, 'month', terms),
      year: part(p.annualMinor, 'year', terms),
    })),
    messages,
  };
}

/** "₹0.8631": a per-message rate with up to four decimals. */
export function formatRateInr(rateInr: number): string {
  return `₹${rateInr.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
}

/** The per-message markup an agency bills a brand itself, for message counts by category (paise). */
export function messageMarkupMinor(
  counts: Partial<Record<MessageCategory, number>>,
  percent: number,
): number {
  let sum = 0;
  for (const c of MESSAGE_CATEGORIES) {
    const n = counts[c] ?? 0;
    sum +=
      messagesCostMinor(META_PLANNING_RATE_INR[c], n, percent) -
      messagesCostMinor(META_PLANNING_RATE_INR[c], n, 0);
  }
  return sum;
}

/** A rupee estimate (e.g. a campaign's Meta fees) with the per-message markup, to the paisa. */
export function withMessageMarkup(costInr: number | null, percent: number): number | null {
  if (costInr === null) return null;
  return Math.round((costInr * 100 * (10_000 + bp(percent))) / 10_000) / 100;
}

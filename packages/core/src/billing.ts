/**
 * Billing rules that need no database (doc 13). Money is integer paise ("minor") everywhere
 * here; prices are HYPOTHESIS (doc 13 §3). 18% matches heading 9983 (ii) in the GST Council's
 * services rate table (checked 2 Jan 2027: gstcouncil.gov.in/sites/default/files/2024-02/gstservicerates.pdf).
 * The SAC and place-of-supply treatment still need a CA's sign-off (doc 13 §12, [EXT-VERIFY]) —
 * not settled by public docs as of 2 Jan 2027.
 */

export const GST_RATE_BP = 1800; // 18% in basis points
export const WALLET_MIN_TOPUP_INR = 1000;
export const WALLET_MAX_TOPUP_INR = 200_000;
export type BillingInterval = 'month' | 'year';
export const PAID_PLANS = ['starter', 'growth', 'scale'] as const;
export type PaidPlanCode = (typeof PAID_PLANS)[number];

/** Nudgely as the seller on invoices (from settings; see .env.example). */
export interface Supplier {
  legalName: string;
  address: string;
  gstin: string | null;
  stateCode: string;
  email: string | null;
  sac: string;
  invoicePrefix: string;
}

export const toMinor = (rupees: number): number => Math.round(rupees * 100);
export const fromMinor = (minor: number): number => minor / 100;

/** "₹2,499" or "₹2,753.33": Indian digit grouping, paise only when there are some. */
export function formatPaise(minor: number): string {
  const r = minor / 100;
  const whole = Number.isInteger(r);
  return `₹${r.toLocaleString('en-IN', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 })}`;
}

// GST state codes (first two digits of a GSTIN), including the 2020 merger of Dadra & Nagar
// Haveli and Daman & Diu (26) and Ladakh (38).
export const GST_STATES: Record<string, string> = {
  '01': 'Jammu and Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
};

const GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** The 15th character of a GSTIN: a base-36 check digit over the first 14. */
export function gstinCheckDigit(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = GSTIN_CHARS.indexOf(first14[i]!);
    const p = v * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36]!;
}

/** Normalises and checks a GSTIN: format, state code and check digit. */
export function parseGstin(
  input: string,
): { ok: true; gstin: string; stateCode: string } | { ok: false; reason: string } {
  const g = input.replace(/\s/g, '').toUpperCase();
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g))
    return { ok: false, reason: 'A GSTIN has 15 characters, like 29ABCDE1234F1Z5.' };
  const state = g.slice(0, 2);
  if (!GST_STATES[state] && state !== '97')
    return { ok: false, reason: 'The first two digits are not a GST state code.' };
  if (gstinCheckDigit(g.slice(0, 14)) !== g[14])
    return { ok: false, reason: 'This GSTIN has a typo: its last character does not match.' };
  return { ok: true, gstin: g, stateCode: state };
}

export interface GstSplit {
  taxableMinor: number;
  cgstMinor: number;
  sgstMinor: number;
  igstMinor: number;
  taxMinor: number;
  totalMinor: number;
  /** Same state as the supplier: CGST + SGST; else IGST. */
  intraState: boolean;
}

/**
 * GST on a taxable amount. Place of supply is the buyer's state (GSTIN state for B2B, billing
 * address for B2C); unknown is treated as the supplier's own state.
 */
export function gstSplit(
  taxableMinor: number,
  supplierState: string,
  buyerState: string | null | undefined,
): GstSplit {
  const intraState = !buyerState || buyerState === supplierState;
  if (intraState) {
    const half = Math.round((taxableMinor * GST_RATE_BP) / 2 / 10_000);
    return {
      taxableMinor,
      cgstMinor: half,
      sgstMinor: half,
      igstMinor: 0,
      taxMinor: half * 2,
      totalMinor: taxableMinor + half * 2,
      intraState,
    };
  }
  const igst = Math.round((taxableMinor * GST_RATE_BP) / 10_000);
  return {
    taxableMinor,
    cgstMinor: 0,
    sgstMinor: 0,
    igstMinor: igst,
    taxMinor: igst,
    totalMinor: taxableMinor + igst,
    intraState,
  };
}

export interface PlanPrice {
  code: string;
  priceInrMonthly: number | null;
  priceInrAnnual: number | null;
}

/** A plan's price for one period, in paise (null: custom pricing). */
export function planPriceMinor(plan: PlanPrice, interval: BillingInterval): number | null {
  const v = interval === 'year' ? plan.priceInrAnnual : plan.priceInrMonthly;
  return v === null || v === undefined ? null : toMinor(Number(v));
}

const DAY = 86_400_000;

/** Adds one billing period; month-end dates clamp (31 Jan + 1 month = 28/29 Feb). */
export function addInterval(d: Date, interval: BillingInterval): Date {
  const out = new Date(d);
  const day = out.getUTCDate();
  if (interval === 'year') out.setUTCFullYear(out.getUTCFullYear() + 1);
  else out.setUTCMonth(out.getUTCMonth() + 1, 1);
  const last = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(day, last));
  return out;
}

export interface Proration {
  daysInPeriod: number;
  daysRemaining: number;
  creditMinor: number;
  chargeMinor: number;
  /** Taxable amount due now (before GST); never negative. */
  dueMinor: number;
}

/**
 * Upgrade inside a period (doc 13 §9.2): credit the unused part of the old price, charge the
 * new price for the same days. Whole days, rounded up, so the merchant is never charged for a
 * day they already paid.
 */
export function prorate(
  oldPriceMinor: number,
  newPriceMinor: number,
  periodStart: Date,
  periodEnd: Date,
  now: Date,
): Proration {
  const daysInPeriod = Math.max(1, Math.round((periodEnd.getTime() - periodStart.getTime()) / DAY));
  const daysRemaining = Math.min(
    daysInPeriod,
    Math.max(0, Math.ceil((periodEnd.getTime() - now.getTime()) / DAY)),
  );
  const creditMinor = Math.round((oldPriceMinor * daysRemaining) / daysInPeriod);
  const chargeMinor = Math.round((newPriceMinor * daysRemaining) / daysInPeriod);
  return {
    daysInPeriod,
    daysRemaining,
    creditMinor,
    chargeMinor,
    dueMinor: Math.max(0, chargeMinor - creditMinor),
  };
}

/** Indian financial year (April to March, India time) as four digits: FY 2026-27 → "2627". */
export function financialYear(d: Date): string {
  const ist = new Date(d.getTime() + 330 * 60_000);
  const y = ist.getUTCFullYear();
  const start = ist.getUTCMonth() >= 3 ? y : y - 1;
  return `${String(start % 100).padStart(2, '0')}${String((start + 1) % 100).padStart(2, '0')}`;
}

/** GST invoice numbers: unique per financial year, at most 16 characters (NDG/2627/000123). */
export function formatInvoiceNumber(prefix: string, fy: string, seq: number): string {
  const n = `${prefix}/${fy}/${String(seq).padStart(6, '0')}`;
  if (n.length > 16) throw new Error('invoice number longer than 16 characters');
  return n;
}

const ONES = [
  '',
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
  'Ten',
  'Eleven',
  'Twelve',
  'Thirteen',
  'Fourteen',
  'Fifteen',
  'Sixteen',
  'Seventeen',
  'Eighteen',
  'Nineteen',
];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function below1000(n: number): string {
  const h = Math.floor(n / 100);
  const r = n % 100;
  const rest = r < 20 ? ONES[r]! : `${TENS[Math.floor(r / 10)]}${r % 10 ? ` ${ONES[r % 10]}` : ''}`;
  return [h ? `${ONES[h]} Hundred` : '', rest].filter(Boolean).join(' ');
}

function words(n: number): string {
  if (n === 0) return 'Zero';
  const parts: string[] = [];
  const crore = Math.floor(n / 10_000_000);
  const lakh = Math.floor((n % 10_000_000) / 100_000);
  const thousand = Math.floor((n % 100_000) / 1000);
  const rest = n % 1000;
  if (crore) parts.push(`${words(crore)} Crore`);
  if (lakh) parts.push(`${below1000(lakh)} Lakh`);
  if (thousand) parts.push(`${below1000(thousand)} Thousand`);
  if (rest) parts.push(below1000(rest));
  return parts.join(' ');
}

/** "Rupees Two Thousand Nine Hundred Forty Eight and Eighty Two Paise Only" (Indian numbering). */
export function amountInWords(minor: number): string {
  const rupees = Math.floor(minor / 100);
  const paise = minor % 100;
  return `Rupees ${words(rupees)}${paise ? ` and ${words(paise)} Paise` : ''} Only`;
}

/**
 * What stops when a workspace has not paid (doc 13 §5.2, §9.3):
 * - none: everything runs.
 * - marketing: campaigns and marketing journeys stop; order updates (transactional) continue.
 * - all: nothing is sent; the dashboard stays readable.
 *
 * A trial that ends without a plan only stops marketing, for as long as it takes the brand to
 * pick a plan (F4 fair billing: nothing is deleted and order updates keep going).
 */
export type BillingHold = 'none' | 'marketing' | 'all';

/** Days after the trial ended or the paid period ran out. */
export function billingHold(
  kind: 'trial' | 'paid',
  endedAt: Date,
  now: Date,
): { hold: BillingHold; daysOver: number } {
  const daysOver = Math.floor((now.getTime() - endedAt.getTime()) / DAY);
  if (daysOver < 0) return { hold: 'none', daysOver };
  if (kind === 'trial') return { hold: 'marketing', daysOver };
  return { hold: daysOver >= 14 ? 'all' : daysOver >= 7 ? 'marketing' : 'none', daysOver };
}

/** Usage meters: "80%" warnings, "100%" reached. */
export function usageLevel(
  value: number,
  limit: number | null | undefined,
): 'ok' | 'warn' | 'over' {
  if (!limit) return 'ok';
  if (value >= limit) return 'over';
  return value >= limit * 0.8 ? 'warn' : 'ok';
}

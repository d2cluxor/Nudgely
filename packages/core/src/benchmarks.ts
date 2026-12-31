/**
 * Indian benchmarks (H4, migration 107): "You vs similar brands".
 *
 * Every night each brand's last-30-day numbers are worked out inside the brand (RLS as usual),
 * then a database function groups them by category and size band and keeps only the 25th, 50th
 * and 75th percentile of each group. A group is shown only when at least MIN_BRANDS brands with
 * enough volume are in it (k-anonymity), and values are rounded, so no single brand's number can
 * be read off. Brands can stop contributing; then they also don't see benchmarks.
 *
 * The percentile maths here is the same as Postgres percentile_cont (linear interpolation), so
 * the SQL and these functions agree (tested in packages/db).
 */

export const BENCHMARK_CATEGORIES = [
  { id: 'beauty', label: 'Beauty and personal care' },
  { id: 'fashion', label: 'Fashion and accessories' },
  { id: 'food', label: 'Food and drinks' },
  { id: 'electronics', label: 'Electronics and gadgets' },
  { id: 'home', label: 'Home and kitchen' },
  { id: 'health', label: 'Health and wellness' },
  { id: 'jewellery', label: 'Jewellery' },
  { id: 'kids', label: 'Baby and kids' },
  { id: 'pets', label: 'Pet supplies' },
  { id: 'other', label: 'Something else' },
] as const;
export type BenchmarkCategory = (typeof BENCHMARK_CATEGORIES)[number]['id'];
export const isBenchmarkCategory = (v: unknown): v is BenchmarkCategory =>
  typeof v === 'string' && BENCHMARK_CATEGORIES.some((c) => c.id === v);
export const categoryLabel = (id: string): string =>
  BENCHMARK_CATEGORIES.find((c) => c.id === id)?.label ?? 'All categories';

/** Size by orders in the last 30 days. */
export const SIZE_BANDS = [
  { id: 'starter', label: 'Up to 300 orders a month', maxOrders: 300 },
  { id: 'growing', label: '300 to 3,000 orders a month', maxOrders: 3000 },
  { id: 'established', label: 'More than 3,000 orders a month', maxOrders: Infinity },
] as const;
export type SizeBand = (typeof SIZE_BANDS)[number]['id'];
export const sizeBandLabel = (id: string): string =>
  SIZE_BANDS.find((b) => b.id === id)?.label ?? 'All sizes';

export function sizeBandFor(orders30d: number): SizeBand {
  const n = Math.max(0, orders30d || 0);
  for (const b of SIZE_BANDS) if (n <= b.maxOrders) return b.id;
  return 'established';
}

/** Show a benchmark only when at least this many brands are in the group. The SQL enforces it too. */
export const MIN_BRANDS = 10;

export const BENCHMARK_METRICS = [
  'read_rate',
  'click_rate',
  'reply_rate',
  'optout_rate',
  'cart_recovery_rate',
  'cod_prepaid_rate',
  'revenue_per_message',
] as const;
export type BenchmarkMetric = (typeof BENCHMARK_METRICS)[number];
export const isBenchmarkMetric = (v: unknown): v is BenchmarkMetric =>
  typeof v === 'string' && (BENCHMARK_METRICS as readonly string[]).includes(v);

export interface MetricInfo {
  label: string;
  /** What the number means, in plain words. */
  means: string;
  unit: 'percent' | 'inr';
  /** Is a bigger number better? */
  higherIsBetter: boolean;
  /** A brand counts for this metric only with at least this much volume (denominator). */
  minVolume: number;
  /** Rounding step before publishing (fraction for percent, rupees for INR). */
  step: number;
  /** What to try when below the median. */
  tip: string;
}

export const METRIC_INFO: Record<BenchmarkMetric, MetricInfo> = {
  read_rate: {
    label: 'Read rate',
    means: 'Delivered WhatsApp offers that were opened',
    unit: 'percent',
    higherIsBetter: true,
    minVolume: 200,
    step: 0.005,
    tip: 'Send when your customers are free (evenings, 7–9 pm IST work well for many brands), keep the first line short and personal, and stop sending to people who have not read your last few offers.',
  },
  click_rate: {
    label: 'Click rate',
    means: 'Delivered offers where the customer tapped a link',
    unit: 'percent',
    higherIsBetter: true,
    minVolume: 200,
    step: 0.005,
    tip: 'Use one clear button (“Shop now”, “See my cart”) instead of several links, show the product image, and send smaller segments with offers that fit them.',
  },
  reply_rate: {
    label: 'Reply rate',
    means: 'Delivered offers the customer replied to within a day',
    unit: 'percent',
    higherIsBetter: true,
    minVolume: 200,
    step: 0.005,
    tip: 'Ask a simple question or add quick-reply buttons (“Yes, show me”, “Not now”). Replies also open a free 24-hour chat window.',
  },
  optout_rate: {
    label: 'Opt-out rate',
    means: 'People who stopped marketing messages, out of everyone you sent offers to',
    unit: 'percent',
    higherIsBetter: false,
    minVolume: 200,
    step: 0.001,
    tip: 'Send fewer offers to people who don’t buy or read, check your frequency cap in Sending rules, and only message people who opted in. A high opt-out rate can lower your WhatsApp quality.',
  },
  cart_recovery_rate: {
    label: 'Abandoned-cart recovery',
    means: 'Abandoned carts we messaged that turned into orders',
    unit: 'percent',
    higherIsBetter: true,
    minVolume: 50,
    step: 0.005,
    tip: 'Send the first reminder within an hour, show the cart items, and add a second reminder the next day with free shipping or a small discount.',
  },
  cod_prepaid_rate: {
    label: 'COD to prepaid',
    means: 'Cash-on-delivery orders that paid online after our payment link',
    unit: 'percent',
    higherIsBetter: true,
    minVolume: 30,
    step: 0.005,
    tip: 'Offer a small prepaid discount (₹20–50 or free shipping), send the link right after the order is placed, and use UPI-first payment pages.',
  },
  revenue_per_message: {
    label: 'Revenue per message',
    means: 'Attributed revenue for each marketing message sent',
    unit: 'inr',
    higherIsBetter: true,
    minVolume: 200,
    step: 0.1,
    tip: 'Message smaller, better-chosen groups (recent buyers, cart abandoners, repeat customers) rather than everyone, and point offers at your best sellers.',
  },
};

// ---------------------------------------------------------------------------------------------
// Maths
// ---------------------------------------------------------------------------------------------

/**
 * Continuous percentile, same as Postgres percentile_cont(p): position (n-1)·p in the sorted
 * values, linear interpolation between neighbours. Empty input → null.
 */
export function quantile(values: ReadonlyArray<number>, p: number): number | null {
  const xs = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!xs.length) return null;
  const q = Math.min(1, Math.max(0, p));
  const pos = (xs.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return xs[lo]! + (xs[hi]! - xs[lo]!) * (pos - lo);
}

/** Round to a publishing step (half up), keeping float noise out. */
export function roundToStep(v: number, step: number): number {
  if (!(step > 0)) return v;
  const r = Math.round(v / step) * step;
  return Number(r.toFixed(6));
}

export interface CohortStats {
  brands: number;
  p25: number;
  p50: number;
  p75: number;
}

/**
 * k-anonymous summary of one group: null when fewer than `k` brands (k is never below
 * MIN_BRANDS); otherwise the rounded quartiles.
 */
export function cohortStats(
  values: ReadonlyArray<number>,
  metric: BenchmarkMetric,
  k = MIN_BRANDS,
): CohortStats | null {
  const xs = values.filter((v) => Number.isFinite(v));
  if (xs.length < Math.max(k, MIN_BRANDS)) return null;
  const step = METRIC_INFO[metric].step;
  return {
    brands: xs.length,
    p25: roundToStep(quantile(xs, 0.25)!, step),
    p50: roundToStep(quantile(xs, 0.5)!, step),
    p75: roundToStep(quantile(xs, 0.75)!, step),
  };
}

/** A brand's value for one metric, or null when its volume is too low to compare. */
export function brandMetricValue(
  metric: BenchmarkMetric,
  numerator: number,
  denominator: number,
): number | null {
  if (!(denominator >= METRIC_INFO[metric].minVolume)) return null;
  const v = numerator / denominator;
  return Number.isFinite(v) ? v : null;
}

export interface Cohort extends CohortStats {
  metric: BenchmarkMetric;
  /** 'all' or a category id. */
  category: string;
  /** 'all' or a size band id. */
  sizeBand: string;
}

/**
 * The most specific group with data for a brand: its category and size, then its category,
 * then brands of its size, then all brands.
 */
export function pickCohort(
  cohorts: ReadonlyArray<Cohort>,
  metric: BenchmarkMetric,
  category: string | null,
  sizeBand: string | null,
): Cohort | null {
  const order: Array<[string, string]> = [];
  if (category && sizeBand) order.push([category, sizeBand]);
  if (category) order.push([category, 'all']);
  if (sizeBand) order.push(['all', sizeBand]);
  order.push(['all', 'all']);
  for (const [cat, band] of order) {
    const hit = cohorts.find(
      (c) => c.metric === metric && c.category === cat && c.sizeBand === band,
    );
    if (hit && hit.brands >= MIN_BRANDS) return hit;
  }
  return null;
}

export type PeerPosition = 'top' | 'above' | 'below' | 'bottom';

/** Where a value sits against the group, taking "lower is better" metrics into account. */
export function peerPosition(metric: BenchmarkMetric, value: number, c: CohortStats): PeerPosition {
  const up = METRIC_INFO[metric].higherIsBetter;
  const better = (a: number, b: number) => (up ? a > b : a < b);
  const worse = (a: number, b: number) => (up ? a < b : a > b);
  if (better(value, up ? c.p75 : c.p25)) return 'top';
  if (worse(value, up ? c.p25 : c.p75)) return 'bottom';
  return worse(value, c.p50) ? 'below' : 'above';
}

export const POSITION_WORDS: Record<PeerPosition, string> = {
  top: 'Better than most similar brands',
  above: 'At or above the middle',
  below: 'Below the middle',
  bottom: 'Behind most similar brands',
};

export function formatMetric(metric: BenchmarkMetric, v: number): string {
  if (METRIC_INFO[metric].unit === 'inr')
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      maximumFractionDigits: 2,
    }).format(v);
  const pct = v * 100;
  return `${pct < 1 && pct > 0 ? pct.toFixed(2) : pct.toFixed(1)}%`;
}

/** The plain-words tip for a metric when the brand is below the middle, else null. */
export function benchmarkTip(metric: BenchmarkMetric, position: PeerPosition): string | null {
  return position === 'below' || position === 'bottom' ? METRIC_INFO[metric].tip : null;
}

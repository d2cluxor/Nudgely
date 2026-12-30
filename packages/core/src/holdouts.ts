/**
 * Holdout groups and the lift report (G1). Pure rules and statistics, no I/O.
 *
 * A holdout keeps a small share of contacts (0–20 %) out of marketing so the brand can see what
 * the messages really add. Two kinds:
 * - account: the contact gets no marketing at all (campaigns, marketing journey steps);
 * - journey: the contact enters the journey but its marketing steps send nothing.
 * Order updates and other transactional or service messages are never held out.
 *
 * Assignment is deterministic: bucket = first 32 bits of md5(salt ':' contactId) mod 10 000, held
 * out when bucket < percent × 100. The same rule runs in SQL (app.holdout_bucket, migration 094),
 * so an audit can recompute it. The first assignment of a contact is stored and then LOCKED:
 * changing the percentage later only affects contacts not yet assigned, so the groups being
 * compared never drift.
 *
 * Lift is measured intent-to-treat: every assigned contact counts in its group, whether or not a
 * message actually went out, and revenue is all of the contact's Shopify orders in the window
 * after assignment (not only attributed ones). Each thresholds marked HYPOTHESIS is a starting
 * point to tune.
 */
import { lnGamma } from './predictions';

export const HOLDOUT_SCOPES = ['account', 'journey'] as const;
export type HoldoutScope = (typeof HOLDOUT_SCOPES)[number];

export const HOLDOUT_LIMITS = {
  minPercent: 0,
  maxPercent: 20,
  /** Suggested when the brand turns a holdout on. */
  defaultPercent: 10,
  buckets: 10_000,
} as const;

/** Lift windows offered in the report, days after a contact was assigned. */
export const LIFT_WINDOWS = [7, 14, 30] as const;
export type LiftWindow = (typeof LIFT_WINDOWS)[number];

/** Purposes a holdout applies to: marketing only. Transactional and service always go. */
export function holdoutApplies(purpose: string): boolean {
  return purpose === 'marketing';
}

/** Validates a percentage from a form: 0–20 in steps of 0.5. Returns null when not valid. */
export function cleanHoldoutPercent(raw: unknown): number | null {
  const n =
    typeof raw === 'string' && raw.trim() !== ''
      ? Number(raw)
      : typeof raw === 'number'
        ? raw
        : NaN;
  if (!Number.isFinite(n) || n < HOLDOUT_LIMITS.minPercent || n > HOLDOUT_LIMITS.maxPercent)
    return null;
  if (Math.round(n * 2) !== n * 2) return null;
  return n;
}

// ---------------------------------------------------------------------------
// MD5 (RFC 1321). Small, dependency-free, so the browser and the worker agree with SQL md5().
// ---------------------------------------------------------------------------
const S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14,
  20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6,
  10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const K = Array.from(
  { length: 64 },
  (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0,
);

/** Lower-case hex MD5 of the UTF-8 bytes of `input`. */
export function md5Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const len = bytes.length;
  const words = new Uint32Array((((len + 8) >>> 6) + 1) * 16);
  for (let i = 0; i < len; i++) words[i >>> 2]! |= bytes[i]! << ((i % 4) * 8);
  words[len >>> 2]! |= 0x80 << ((len % 4) * 8);
  words[words.length - 2] = (len * 8) >>> 0;
  words[words.length - 1] = Math.floor(len / 0x20000000);
  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  for (let off = 0; off < words.length; off += 16) {
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const tmp = d;
      d = c;
      c = b;
      const x = (a + f + K[i]! + words[off + g]!) >>> 0;
      b = (b + ((x << S[i]!) | (x >>> (32 - S[i]!)))) >>> 0;
      a = tmp;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }
  const hex = (n: number) =>
    Array.from({ length: 4 }, (_, i) =>
      ((n >>> (i * 8)) & 0xff).toString(16).padStart(2, '0'),
    ).join('');
  return hex(a0) + hex(b0) + hex(c0) + hex(d0);
}

// ---------------------------------------------------------------------------
// Assignment
// ---------------------------------------------------------------------------
/** 0..9999, the same as SQL app.holdout_bucket(contact_id, salt). */
export function holdoutBucket(contactId: string, salt: string): number {
  return (
    parseInt(md5Hex(`${salt}:${contactId.toLowerCase()}`).slice(0, 8), 16) % HOLDOUT_LIMITS.buckets
  );
}

export function bucketHeldOut(bucket: number, percent: number): boolean {
  return bucket < Math.round(percent * 100);
}

export interface HoldoutAssignment {
  heldOut: boolean;
  bucket: number;
  /** The percentage in force when the contact was first assigned. */
  percent: number;
}

/**
 * The contact's group. An existing (stored) assignment always wins: once a contact is in a group
 * it stays there, whatever the percentage says now.
 */
export function assignHoldout(
  existing: HoldoutAssignment | null | undefined,
  i: { contactId: string; salt: string; percent: number },
): HoldoutAssignment & { isNew: boolean } {
  if (existing) return { ...existing, isNew: false };
  const bucket = holdoutBucket(i.contactId, i.salt);
  return { heldOut: bucketHeldOut(bucket, i.percent), bucket, percent: i.percent, isNew: true };
}

// ---------------------------------------------------------------------------
// Distributions
// ---------------------------------------------------------------------------
/** erf, Abramowitz–Stegun 7.1.26 refined with a series near 0 (|error| < 1.5e-7). */
function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  if (ax < 0.5) {
    // Maclaurin series converges fast here and keeps small p-values exact.
    let term = ax;
    let sum = ax;
    for (let n = 1; n < 30; n++) {
      term *= (-ax * ax) / n;
      sum += term / (2 * n + 1);
    }
    return (sign * 2 * sum) / Math.sqrt(Math.PI);
  }
  return sign * (1 - erfcPos(ax));
}

/** erfc for x ≥ 0 by continued fraction (Lentz), accurate in the tails. */
function erfcPos(x: number): number {
  if (x < 0.5) return 1 - erf(x);
  const tiny = 1e-300;
  let f = tiny;
  let c = f;
  let d = 0;
  // erfc(x) = exp(-x²)/√π · 1/(x + 1/2/(x + 1/(x + 3/2/(x + ...))))
  for (let i = 0; i < 300; i++) {
    const an = i === 0 ? 1 : i / 2;
    const bn = x;
    d = bn + an * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = bn + an / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const delta = c * d;
    f *= delta;
    if (Math.abs(delta - 1) < 1e-15) break;
  }
  return (Math.exp(-x * x) / Math.sqrt(Math.PI)) * f;
}

/** Standard normal CDF. */
export function normalCdf(z: number): number {
  if (z < 0) return 0.5 * erfcPos(-z / Math.SQRT2);
  return 1 - 0.5 * erfcPos(z / Math.SQRT2);
}

/** Inverse standard normal CDF (Acklam's algorithm with one Newton step). */
export function normalQuantile(p: number): number {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [
    -39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716,
    2.506628277459239,
  ];
  const b = [
    -54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972,
    -13.28068155288572,
  ];
  const c = [
    -0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734,
    4.374664141464968, 2.938163982698783,
  ];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  let x: number;
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    x =
      (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  } else if (p <= 1 - lo) {
    const q = p - 0.5;
    const r = q * q;
    x =
      ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
      (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    x =
      -(((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  const e = normalCdf(x) - p;
  const u = e * Math.sqrt(2 * Math.PI) * Math.exp((x * x) / 2);
  return x - u / (1 + (x * u) / 2);
}

/** Continued fraction for the regularized incomplete beta (Numerical Recipes betacf). */
function betacf(a: number, b: number, x: number): number {
  const tiny = 1e-300;
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < tiny) d = tiny;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 500; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
    d = 1 + aa * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + aa / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-14) break;
  }
  return h;
}

/** Regularized incomplete beta I_x(a, b). */
export function incompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(
    lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x),
  );
  return x < (a + 1) / (a + b + 2)
    ? (bt * betacf(a, b, x)) / a
    : 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/** Student's t CDF with `df` degrees of freedom (df may be fractional, as in Welch). */
export function studentTCdf(t: number, df: number): number {
  if (!Number.isFinite(df) || df <= 0) return normalCdf(t);
  if (df > 1e7) return normalCdf(t);
  const x = df / (df + t * t);
  const tail = 0.5 * incompleteBeta(x, df / 2, 0.5);
  return t >= 0 ? 1 - tail : tail;
}

/** Inverse Student's t CDF by bisection (plenty fast for a report). */
export function studentTQuantile(p: number, df: number): number {
  if (!Number.isFinite(df) || df > 1e7) return normalQuantile(p);
  let lo = -1e3;
  let hi = 1e3;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (studentTCdf(mid, df) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Upper tail of chi-square with 1 degree of freedom. */
export function chiSquare1Tail(x: number): number {
  if (x <= 0) return 1;
  return erfcPos(Math.sqrt(x / 2));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
export interface ProportionTest {
  /** Conversion rate of the messaged (treatment) group and of the holdout. */
  pTreatment: number;
  pHoldout: number;
  /** pTreatment − pHoldout (absolute lift, a proportion). */
  diff: number;
  /** diff / pHoldout, or null when the holdout rate is 0. */
  relative: number | null;
  z: number;
  /** Two-sided p-value (pooled standard error, the classic two-proportion z-test). */
  pValue: number;
  /** 95 % confidence interval of diff (unpooled, Wald). */
  ci: [number, number];
}

/** Two-proportion z-test: x converters out of n in each group. */
export function twoProportionZTest(
  xT: number,
  nT: number,
  xH: number,
  nH: number,
  level = 0.95,
): ProportionTest {
  const pT = nT ? xT / nT : 0;
  const pH = nH ? xH / nH : 0;
  const diff = pT - pH;
  const pool = nT + nH ? (xT + xH) / (nT + nH) : 0;
  const sePooled = Math.sqrt(pool * (1 - pool) * (1 / Math.max(nT, 1) + 1 / Math.max(nH, 1)));
  const z = sePooled > 0 ? diff / sePooled : 0;
  const pValue = sePooled > 0 ? 2 * (1 - normalCdf(Math.abs(z))) : 1;
  const se = Math.sqrt((pT * (1 - pT)) / Math.max(nT, 1) + (pH * (1 - pH)) / Math.max(nH, 1));
  const q = normalQuantile(1 - (1 - level) / 2);
  return {
    pTreatment: pT,
    pHoldout: pH,
    diff,
    relative: pH > 0 ? diff / pH : null,
    z,
    pValue,
    ci: [diff - q * se, diff + q * se],
  };
}

export interface MeanSummary {
  n: number;
  sum: number;
  /** Sum of squares (for the variance). */
  sumSq: number;
}

export interface MeanTest {
  meanTreatment: number;
  meanHoldout: number;
  diff: number;
  relative: number | null;
  t: number;
  df: number;
  pValue: number;
  ci: [number, number];
}

const meanVar = (s: MeanSummary) => {
  const mean = s.n ? s.sum / s.n : 0;
  const v = s.n > 1 ? Math.max((s.sumSq - s.n * mean * mean) / (s.n - 1), 0) : 0;
  return { mean, v };
};

/** Welch's t-test on two means given as (n, Σx, Σx²): revenue per contact. */
export function welchTTest(t: MeanSummary, h: MeanSummary, level = 0.95): MeanTest {
  const a = meanVar(t);
  const b = meanVar(h);
  const diff = a.mean - b.mean;
  const va = t.n ? a.v / t.n : 0;
  const vb = h.n ? b.v / h.n : 0;
  const se = Math.sqrt(va + vb);
  const df =
    se > 0
      ? (va + vb) ** 2 /
        ((t.n > 1 ? va ** 2 / (t.n - 1) : 0) + (h.n > 1 ? vb ** 2 / (h.n - 1) : 0) || 1)
      : 1;
  const stat = se > 0 ? diff / se : 0;
  const pValue = se > 0 ? 2 * (1 - studentTCdf(Math.abs(stat), df)) : 1;
  const q = studentTQuantile(1 - (1 - level) / 2, df);
  return {
    meanTreatment: a.mean,
    meanHoldout: b.mean,
    diff,
    relative: b.mean > 0 ? diff / b.mean : null,
    t: stat,
    df,
    pValue,
    ci: [diff - q * se, diff + q * se],
  };
}

export interface SrmCheck {
  expectedHoldoutShare: number;
  observedHoldoutShare: number;
  chiSquare: number;
  pValue: number;
  /** True when the split is very unlikely by chance (p < SRM_P): something is leaking. */
  mismatch: boolean;
}

/** HYPOTHESIS: GrowthBook flags sample-ratio mismatch at p < 0.001. */
export const SRM_P = 0.001;

/**
 * Sample-ratio mismatch: do the group sizes match the percentage? Chi-square goodness of fit
 * with 1 degree of freedom. `expectedHoldoutShare` is a fraction (0.1 for 10 %).
 */
export function srmCheck(
  holdout: number,
  treatment: number,
  expectedHoldoutShare: number,
): SrmCheck {
  const n = holdout + treatment;
  const p = Math.min(Math.max(expectedHoldoutShare, 0), 1);
  if (!n || p <= 0 || p >= 1)
    return {
      expectedHoldoutShare: p,
      observedHoldoutShare: n ? holdout / n : 0,
      chiSquare: 0,
      pValue: 1,
      mismatch: false,
    };
  const eH = n * p;
  const eT = n * (1 - p);
  const chi = (holdout - eH) ** 2 / eH + (treatment - eT) ** 2 / eT;
  const pValue = chiSquare1Tail(chi);
  return {
    expectedHoldoutShare: p,
    observedHoldoutShare: holdout / n,
    chiSquare: chi,
    pValue,
    mismatch: pValue < SRM_P,
  };
}

/** Caps values at the q-quantile (0.99 by default) so one bulk order can't decide the result. */
export function winsorCap(values: number[], q = 0.99): number | null {
  const pos = values.filter((v) => v > 0).sort((x, y) => x - y);
  if (!pos.length) return null;
  const idx = Math.min(pos.length - 1, Math.max(0, Math.ceil(q * pos.length) - 1));
  return pos[idx]!;
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------
/** HYPOTHESIS: below these, a lift number is mostly noise; show "not enough data yet". */
export const LIFT_MIN = { contactsPerGroup: 200, totalConverters: 30 } as const;
export const LIFT_ALPHA = 0.05;

export interface LiftGroupInput {
  /** Contacts whose window is complete. */
  contacts: number;
  /** Contacts with at least one order in the window. */
  converters: number;
  /** Revenue per contact, after the winsor cap: n = contacts, Σ, Σ². */
  revenue: { sum: number; sumSq: number };
}

export interface LiftReportInput {
  treatment: LiftGroupInput;
  holdout: LiftGroupInput;
  /** Expected holdout share (weighted by the percent each contact was assigned under). */
  expectedHoldoutShare: number;
  windowDays: number;
  /** Assigned contacts whose window has not finished yet (shown as "still counting"). */
  maturing?: number;
}

export type LiftState = 'no_holdout' | 'not_enough_data' | 'ready';

export interface LiftReport {
  state: LiftState;
  /** Plain-words reasons for not_enough_data, and warnings (SRM) for ready. */
  notes: string[];
  windowDays: number;
  treatment: {
    contacts: number;
    converters: number;
    conversionRate: number;
    revenue: number;
    revenuePerContact: number;
  };
  holdout: {
    contacts: number;
    converters: number;
    conversionRate: number;
    revenue: number;
    revenuePerContact: number;
  };
  conversion: ProportionTest;
  revenuePerContact: MeanTest;
  /** (revenue per messaged contact − per held-out contact) × messaged contacts, rupees. */
  incrementalRevenue: number;
  incrementalRevenueCi: [number, number];
  incrementalConversions: number;
  srm: SrmCheck;
  /** Both tests' verdict in a word. */
  verdict: 'positive' | 'negative' | 'inconclusive' | null;
  maturing: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export function liftReport(i: LiftReportInput): LiftReport {
  const t = i.treatment;
  const h = i.holdout;
  const conversion = twoProportionZTest(t.converters, t.contacts, h.converters, h.contacts);
  const revenuePerContact = welchTTest(
    { n: t.contacts, ...t.revenue },
    { n: h.contacts, ...h.revenue },
  );
  const srm = srmCheck(h.contacts, t.contacts, i.expectedHoldoutShare);
  const notes: string[] = [];
  let state: LiftState = 'ready';
  if (h.contacts === 0 && i.expectedHoldoutShare <= 0) {
    state = 'no_holdout';
    notes.push('No one is held out yet. Turn on a holdout to measure what your messages add.');
  } else {
    if (t.contacts < LIFT_MIN.contactsPerGroup || h.contacts < LIFT_MIN.contactsPerGroup)
      notes.push(
        `Each group needs at least ${LIFT_MIN.contactsPerGroup} people whose ${i.windowDays}-day window has finished (now ${t.contacts} messaged, ${h.contacts} held out).`,
      );
    if (t.converters + h.converters < LIFT_MIN.totalConverters)
      notes.push(
        `At least ${LIFT_MIN.totalConverters} buyers are needed across both groups (now ${t.converters + h.converters}).`,
      );
    if (notes.length) state = 'not_enough_data';
  }
  if (srm.mismatch)
    notes.push(
      `The groups are not the expected size (${(srm.observedHoldoutShare * 100).toFixed(1)}% held out, expected ${(srm.expectedHoldoutShare * 100).toFixed(1)}%). Something may be letting held-out people receive messages, so treat this result with care.`,
    );
  const sig = (p: number) => p < LIFT_ALPHA;
  let verdict: LiftReport['verdict'] = null;
  if (state === 'ready') {
    const up =
      (sig(conversion.pValue) && conversion.diff > 0) ||
      (sig(revenuePerContact.pValue) && revenuePerContact.diff > 0);
    const down =
      (sig(conversion.pValue) && conversion.diff < 0) ||
      (sig(revenuePerContact.pValue) && revenuePerContact.diff < 0);
    verdict = up && !down ? 'positive' : down && !up ? 'negative' : 'inconclusive';
  }
  const group = (g: LiftGroupInput) => ({
    contacts: g.contacts,
    converters: g.converters,
    conversionRate: g.contacts ? g.converters / g.contacts : 0,
    revenue: r2(g.revenue.sum),
    revenuePerContact: g.contacts ? r2(g.revenue.sum / g.contacts) : 0,
  });
  return {
    state,
    notes,
    windowDays: i.windowDays,
    treatment: group(t),
    holdout: group(h),
    conversion,
    revenuePerContact,
    incrementalRevenue: r2(revenuePerContact.diff * t.contacts),
    incrementalRevenueCi: [
      r2(revenuePerContact.ci[0] * t.contacts),
      r2(revenuePerContact.ci[1] * t.contacts),
    ],
    incrementalConversions: Math.round(conversion.diff * t.contacts * 10) / 10,
    srm,
    verdict,
    maturing: i.maturing ?? 0,
  };
}

export const LIFT_VERDICT_LABELS: Record<NonNullable<LiftReport['verdict']>, string> = {
  positive: 'Your messages bring in extra sales',
  negative: 'People who got messages bought less',
  inconclusive: 'No clear difference yet',
};

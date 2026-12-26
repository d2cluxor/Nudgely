/**
 * Customer predictions: churn risk (P(alive)), expected orders, next order date and predicted
 * value (CLV over a horizon). Pure math, no I/O; the nightly job feeds it order histories and
 * stores the result on contacts (see PREDICTION_SEGMENT_FIELDS in ./segments).
 *
 * Models
 * - BG/NBD (Fader, Hardie & Lee 2005, "Counting your customers the easy way") for purchase counts
 *   and P(alive), fitted per workspace by maximum likelihood (Nelder–Mead on log-parameters).
 * - Gamma-Gamma (Fader, Hardie & Lee 2005, "RFM and CLV") for the value of future orders.
 * - A transparent "heuristic" model when the store is too small or the fit misbehaves.
 *
 * Choices that apply everywhere
 * - Time unit for BG/NBD is the WEEK (days / 7): published parameters (CDNOW r≈0.24, α≈4.4) are
 *   weekly, which makes fitted values easy to sanity-check. r and α in `params` are weekly.
 *   Everything user-facing (gaps, horizons, dates) is in days.
 * - Days are UTC calendar days. Several orders on the same day are ONE purchase occasion (split
 *   carts, a forgotten add-on): x, t_x and gaps count occasions; the occasion's value is the sum.
 *   expectedOrders* are therefore expected purchase occasions.
 * - Orders dated after `now`'s UTC day are ignored (clock skew, test data); same-day ones count.
 * - Customers with no usable orders get no prediction.
 *
 * Every threshold marked HYPOTHESIS is a starting point to tune against backtests on real stores.
 */

export interface CustomerHistory {
  contactId: string;
  /** Same length as orderValues, any order. */
  orderDates: Date[];
  /** Rupees, ≥ 0. Orders with value 0 still count as purchases. */
  orderValues: number[];
}

export interface PredictionOptions {
  now: Date;
  /** Horizon for expectedOrdersHorizon / predictedValueHorizon. Default 365. */
  horizonDays?: number;
}

export type ChurnRisk = 'low' | 'medium' | 'high';

export interface CustomerPrediction {
  contactId: string;
  /** 0..1 */
  pAlive: number;
  churnRisk: ChurnRisk;
  /** Expected purchase occasions in the next 90 days. */
  expectedOrders90d: number;
  expectedOrdersHorizon: number;
  /** Rupees. */
  expectedOrderValue: number;
  /** expectedOrdersHorizon × expectedOrderValue, rupees, 2dp. */
  predictedValueHorizon: number;
  /** Sum of orderValues (orders up to `now`'s day). */
  historicalValue: number;
  /** Predicted next order date (UTC midnight); null when pAlive < 0.2 or no basis. */
  nextOrderOn: Date | null;
}

export interface PredictionModelInfo {
  model: 'bgnbd' | 'heuristic';
  /** Why heuristic: 'too_few_customers' | 'too_few_repeat_customers' | 'fit_failed'. */
  reason: string | null;
  /** bgnbd: r, alpha (weekly), a, b, p, q, gamma, fitSample. heuristic: repeatRate, … */
  params: Record<string, number>;
  customers: number;
  repeatCustomers: number;
  medianGapDays: number | null;
}

/**
 * pAlive below `high` → 'high' risk; below `medium` → 'medium'; otherwise 'low'.
 * HYPOTHESIS: 0.3 / 0.6. With the recency decay used for one-time buyers (see recencyPAlive)
 * 0.6 is reached at ~1.5 typical gaps of silence and 0.3 at ~2.2 gaps.
 */
export const CHURN_THRESHOLDS: { high: number; medium: number } = { high: 0.3, medium: 0.6 };

export const CHURN_RISK_INFO: Record<ChurnRisk, { label: string; hint: string }> = {
  low: { label: 'Low risk', hint: 'Still buying on their usual rhythm.' },
  medium: { label: 'Slipping', hint: 'Quieter than usual; a good time for a nudge.' },
  high: { label: 'Likely churned', hint: 'Long overdue for their next order; win-back territory.' },
};

/**
 * Below either count the BG/NBD + Gamma-Gamma fit is too noisy, so we use the heuristic model.
 * HYPOTHESIS: 300 customers / 50 repeat customers. Gamma-Gamma only learns from repeat customers,
 * and BG/NBD's dropout parameters (a, b) are poorly identified with fewer than ~50 of them.
 */
export const PREDICTION_MIN: { customers: number; repeatCustomers: number } = {
  customers: 300,
  repeatCustomers: 50,
};

/** Fit on at most this many customers (deterministic hash sample); predict for everyone. */
export const PREDICTION_FIT_SAMPLE_MAX = 20_000;

/** No predicted next-order date below this pAlive (HYPOTHESIS, per product spec). */
const NEXT_ORDER_MIN_P_ALIVE = 0.2;
/**
 * Floor for any gap used as a rhythm (HYPOTHESIS). Two orders three days apart do not mean the
 * customer buys every three days; without a floor their pAlive would collapse within weeks.
 */
const MIN_GAP_DAYS = 14;
/** Gap used when the store has no repeat customers at all (HYPOTHESIS, typical D2C replenishment). */
const DEFAULT_GAP_DAYS = 90;
/**
 * Heuristic order value: shrink a customer's own average toward the store average as if the store
 * average were this many extra orders (HYPOTHESIS). One order says little; five say a lot.
 */
const AOV_SHRINK_ORDERS = 2;
/**
 * Expected value of the next order of a one-time buyer under BG/NBD: weight of the Gamma-Gamma
 * population mean (learnt from repeat orders) vs the store's average first-order value (HYPOTHESIS).
 * First orders in Indian D2C are often discounted (welcome codes) or trial packs, so neither
 * alone is right for "the next order of someone who has bought once".
 */
const ONE_TIMER_POPULATION_WEIGHT = 0.5;

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;
const DEFAULT_HORIZON_DAYS = 365;

// ---------------------------------------------------------------------------------------------
// Numerical building blocks
// ---------------------------------------------------------------------------------------------

const LANCZOS = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
  1.5056327351493116e-7,
];

/** ln Γ(z) via the Lanczos approximation (g = 7, n = 9; ~1e-15 relative), reflection for z < 0.5. */
export function lnGamma(z: number): number {
  if (z < 0.5) {
    // Γ(z)Γ(1−z) = π / sin(πz); we only need |Γ| (all our arguments are positive anyway).
    return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * z))) - lnGamma(1 - z);
  }
  const zz = z - 1;
  let s = LANCZOS[0]!;
  for (let i = 1; i < 9; i++) s += LANCZOS[i]! / (zz + i);
  const t = zz + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (zz + 0.5) * Math.log(t) - t + Math.log(s);
}

const HYP_MAX_TERMS = 20_000;

/**
 * Gaussian hypergeometric ₂F₁(a, b; c; z) for z < 1 by its power series.
 * Negative z is mapped into [0, 1) with Pfaff's transform ₂F₁(a,b;c;z) = (1−z)^(−a) ₂F₁(a, c−b;
 * c; z/(z−1)). The series converges geometrically with ratio → z, so it is slow for z near 1:
 * iterations are bounded and NaN is returned if it has not converged (BG/NBD avoids this case by
 * using Euler's transform, see bgnbdExpectedPurchases).
 */
export function hyp2f1(a: number, b: number, c: number, z: number): number {
  if (z === 0) return 1;
  if (!(z < 1)) return Number.NaN;
  if (z < 0) return Math.pow(1 - z, -a) * hyp2f1Series(a, c - b, c, z / (z - 1));
  return hyp2f1Series(a, b, c, z);
}

function hyp2f1Series(a: number, b: number, c: number, z: number): number {
  let term = 1;
  let sum = 1;
  for (let n = 0; n < HYP_MAX_TERMS; n++) {
    term *= (((a + n) * (b + n)) / ((c + n) * (n + 1))) * z;
    sum += term;
    if (!Number.isFinite(sum)) return Number.NaN;
    // Only stop once the Pochhammer factors have stopped changing sign, or a tiny term near
    // a + n ≈ 0 could end the sum early.
    if (Math.abs(term) <= 1e-15 * Math.abs(sum) && a + n > 0 && b + n > 0) return sum;
  }
  return Number.NaN;
}

export interface NelderMeadResult {
  x: number[];
  value: number;
  iterations: number;
  converged: boolean;
}

/**
 * Minimise f with the Nelder–Mead simplex (standard coefficients: reflect 1, expand 2, contract ½,
 * shrink ½). NaN values are treated as +∞ so a penalty or an invalid region just gets rejected.
 * Converged when the simplex's values agree within `tolerance` (relative) and its vertices lie
 * within `xTolerance` of the best one.
 */
export function nelderMead(
  f: (x: number[]) => number,
  x0: number[],
  opts: { maxIterations?: number; step?: number; tolerance?: number; xTolerance?: number } = {},
): NelderMeadResult {
  const n = x0.length;
  const maxIt = opts.maxIterations ?? 400 * n;
  const step = opts.step ?? 0.5;
  const tol = opts.tolerance ?? 1e-10;
  const xTol = opts.xTolerance ?? 1e-7;
  const evalf = (x: number[]): number => {
    const v = f(x);
    return Number.isNaN(v) ? Infinity : v;
  };
  const pts: number[][] = [x0.slice()];
  for (let i = 0; i < n; i++) {
    const p = x0.slice();
    p[i] = p[i]! + step;
    pts.push(p);
  }
  const vals = pts.map(evalf);
  const order = pts.map((_, i) => i);
  const combine = (c: number[], p: number[], k: number): number[] =>
    c.map((ci, j) => ci + k * (p[j]! - ci));

  let it = 0;
  let converged = false;
  for (; it < maxIt; it++) {
    order.sort((i, j) => vals[i]! - vals[j]!);
    const bi = order[0]!;
    const wi = order[n]!;
    const swi = order[n - 1]!;
    const fBest = vals[bi]!;
    const fWorst = vals[wi]!;
    let size = 0;
    for (const p of pts)
      for (let j = 0; j < n; j++) size = Math.max(size, Math.abs(p[j]! - pts[bi]![j]!));
    if (Math.abs(fWorst - fBest) <= tol * (1 + Math.abs(fBest)) && size <= xTol) {
      converged = true;
      break;
    }
    const centroid = new Array<number>(n).fill(0);
    for (const i of order.slice(0, n))
      for (let j = 0; j < n; j++) centroid[j] = centroid[j]! + pts[i]![j]! / n;
    const worst = pts[wi]!;
    const xr = combine(centroid, worst, -1);
    const fr = evalf(xr);
    if (fr < fBest) {
      const xe = combine(centroid, worst, -2);
      const fe = evalf(xe);
      if (fe < fr) {
        pts[wi] = xe;
        vals[wi] = fe;
      } else {
        pts[wi] = xr;
        vals[wi] = fr;
      }
      continue;
    }
    if (fr < vals[swi]!) {
      pts[wi] = xr;
      vals[wi] = fr;
      continue;
    }
    // Contract: outside if the reflection beat the worst point, inside otherwise.
    const xc = fr < fWorst ? combine(centroid, xr, 0.5) : combine(centroid, worst, 0.5);
    const fc = evalf(xc);
    if (fc < Math.min(fr, fWorst)) {
      pts[wi] = xc;
      vals[wi] = fc;
      continue;
    }
    const best = pts[bi]!;
    for (const i of order.slice(1)) {
      pts[i] = combine(best, pts[i]!, 0.5);
      vals[i] = evalf(pts[i]!);
    }
  }
  order.sort((i, j) => vals[i]! - vals[j]!);
  return { x: pts[order[0]!]!.slice(), value: vals[order[0]!]!, iterations: it, converged };
}

/**
 * Minimise from x0, then restart from the best point with a fresh simplex until the value stops
 * improving: plain Nelder–Mead can stall on a collapsed simplex in long likelihood valleys.
 */
function minimise(f: (x: number[]) => number, x0: number[]): NelderMeadResult {
  let res = nelderMead(f, x0, { step: 0.5 });
  for (let k = 0; k < 4; k++) {
    const next = nelderMead(f, res.x, { step: 0.2 });
    const improved = res.value - next.value;
    if (next.value <= res.value) res = next;
    if (!(improved > 1e-9)) break;
  }
  return res;
}

/** Parameters are fitted on log scale and kept inside [e^−LOG_BOUND, e^LOG_BOUND] ≈ [1e-4, 1e4]. */
const LOG_BOUND = 9.2;
/** A fit that ends this close to the bound has run away, so we treat it as failed. */
const LOG_BOUND_HIT = 9.0;

// ---------------------------------------------------------------------------------------------
// BG/NBD
// ---------------------------------------------------------------------------------------------

/** BG/NBD parameters, time unit WEEKS. Purchase rate λ ~ Gamma(r, α); dropout p ~ Beta(a, b). */
export interface BgNbdParams {
  r: number;
  alpha: number;
  a: number;
  b: number;
}

/** x = repeat purchases, tx = time of last purchase since the first, T = age; weeks. */
export interface BgNbdObservation {
  x: number;
  tx: number;
  T: number;
  weight?: number;
}

/** Customers with identical (x, tx, T) share a likelihood term; T/tx values index lookup tables. */
interface BgNbdData {
  distinctX: number[];
  distinctXWeight: number[];
  tValues: number[];
  txValues: number[];
  rowX: number[];
  rowXIndex: number[];
  rowT: number[];
  rowTx: number[];
  rowW: number[];
  totalW: number;
}

function aggregateBgNbd(obs: BgNbdObservation[]): BgNbdData {
  const xIndex = new Map<number, number>();
  const tIndex = new Map<number, number>();
  const txIndex = new Map<number, number>();
  const rows = new Map<string, number>();
  const d: BgNbdData = {
    distinctX: [],
    distinctXWeight: [],
    tValues: [],
    txValues: [],
    rowX: [],
    rowXIndex: [],
    rowT: [],
    rowTx: [],
    rowW: [],
    totalW: 0,
  };
  const idx = (m: Map<number, number>, list: number[], v: number): number => {
    let i = m.get(v);
    if (i === undefined) {
      i = list.length;
      list.push(v);
      m.set(v, i);
    }
    return i;
  };
  for (const o of obs) {
    const w = o.weight ?? 1;
    if (!(w > 0)) continue;
    const xi = idx(xIndex, d.distinctX, o.x);
    d.distinctXWeight[xi] = (d.distinctXWeight[xi] ?? 0) + w;
    const ti = idx(tIndex, d.tValues, o.T);
    const txi = idx(txIndex, d.txValues, o.x > 0 ? o.tx : 0);
    const key = `${xi}|${ti}|${txi}`;
    const ri = rows.get(key);
    if (ri !== undefined) d.rowW[ri] = d.rowW[ri]! + w;
    else {
      rows.set(key, d.rowW.length);
      d.rowX.push(o.x);
      d.rowXIndex.push(xi);
      d.rowT.push(ti);
      d.rowTx.push(txi);
      d.rowW.push(w);
    }
    d.totalW += w;
  }
  return d;
}

/**
 * Total BG/NBD log-likelihood (FHL 2005 eq. 6), in log form for stability:
 *   ln L = ln A1 + ln A2 + ln(e^A3 + δ(x>0) e^A4)
 *   A1 = lnΓ(r+x) − lnΓ(r) + r ln α
 *   A2 = lnΓ(a+b) + lnΓ(b+x) − lnΓ(b) − lnΓ(a+b+x)
 *   A3 = −(r+x) ln(α+T)
 *   A4 = ln a − ln(b+x−1) − (r+x) ln(α+t_x)
 * with the last term by log-sum-exp.
 */
function bgnbdLL(p: BgNbdParams, d: BgNbdData): number {
  const { r, alpha, a, b } = p;
  const lgR = lnGamma(r);
  const lgB = lnGamma(b);
  const lgAB = lnGamma(a + b);
  const lnAlpha = Math.log(alpha);
  const lnA = Math.log(a);
  let ll = 0;
  const lnB1 = new Array<number>(d.distinctX.length);
  for (let k = 0; k < d.distinctX.length; k++) {
    const x = d.distinctX[k]!;
    ll +=
      d.distinctXWeight[k]! *
      (lnGamma(r + x) - lgR + r * lnAlpha + lgAB + lnGamma(b + x) - lgB - lnGamma(a + b + x));
    lnB1[k] = x > 0 ? Math.log(b + x - 1) : 0;
  }
  const lnAT = d.tValues.map((t) => Math.log(alpha + t));
  const lnATx = d.txValues.map((t) => Math.log(alpha + t));
  for (let i = 0; i < d.rowW.length; i++) {
    const x = d.rowX[i]!;
    const a3 = -(r + x) * lnAT[d.rowT[i]!]!;
    if (x > 0) {
      const a4 = lnA - lnB1[d.rowXIndex[i]!]! - (r + x) * lnATx[d.rowTx[i]!]!;
      const m = Math.max(a3, a4);
      ll += d.rowW[i]! * (m + Math.log(Math.exp(a3 - m) + Math.exp(a4 - m)));
    } else ll += d.rowW[i]! * a3;
  }
  return ll;
}

export function bgnbdLogLikelihood(params: BgNbdParams, obs: BgNbdObservation[]): number {
  return bgnbdLL(params, aggregateBgNbd(obs));
}

/** Maximum-likelihood BG/NBD fit; null when the optimiser fails or runs to the parameter bounds. */
export function fitBgNbd(
  obs: BgNbdObservation[],
): { params: BgNbdParams; logLikelihood: number } | null {
  const d = aggregateBgNbd(obs);
  if (d.totalW === 0) return null;
  // Start: r = 1 with α matching the observed repeat rate per week (E[λ] = r/α), a = 1, b = 3.
  let sx = 0;
  let sT = 0;
  for (let i = 0; i < d.rowW.length; i++) {
    sx += d.rowW[i]! * d.rowX[i]!;
    sT += d.rowW[i]! * d.tValues[d.rowT[i]!]!;
  }
  const alpha0 = sx > 0 && sT > 0 ? Math.min(1e3, Math.max(0.1, sT / sx)) : 10;
  const objective = (th: number[]): number => {
    if (th.some((t) => Math.abs(t) > LOG_BOUND)) return Infinity;
    const p = {
      r: Math.exp(th[0]!),
      alpha: Math.exp(th[1]!),
      a: Math.exp(th[2]!),
      b: Math.exp(th[3]!),
    };
    return -bgnbdLL(p, d) / d.totalW;
  };
  const res = minimise(objective, [0, Math.log(alpha0), 0, Math.log(3)]);
  if (!Number.isFinite(res.value) || res.x.some((t) => Math.abs(t) > LOG_BOUND_HIT)) return null;
  const [r, alpha, a, b] = res.x.map(Math.exp) as [number, number, number, number];
  return { params: { r, alpha, a, b }, logLikelihood: -res.value * d.totalW };
}

/** 1 + δ(x>0)·a/(b+x−1)·((α+T)/(α+t_x))^(r+x), computed in logs (the power can overflow). */
function bgnbdOddsTerm(x: number, tx: number, T: number, p: BgNbdParams): number {
  if (x <= 0) return 1;
  const lnRatio = (p.r + x) * (Math.log(p.alpha + T) - Math.log(p.alpha + tx));
  return 1 + Math.exp(Math.log(p.a / (p.b + x - 1)) + lnRatio);
}

/**
 * P(alive | x, t_x, T) = 1 / (1 + δ(x>0)·a/(b+x−1)·((α+T)/(α+t_x))^(r+x)).
 * Note: exactly 1 for x = 0 (BG/NBD only lets customers drop out right after a purchase), which is
 * why predictCustomers uses recency decay for one-time buyers instead.
 */
export function bgnbdPAlive(x: number, tx: number, T: number, p: BgNbdParams): number {
  return 1 / bgnbdOddsTerm(x, tx, T, p);
}

/**
 * E[Y(t) | x, t_x, T] (FHL 2005 eq. 10):
 *   (a+b+x−1)/(a−1) · [1 − ((α+T)/(α+T+t))^(r+x) ₂F₁(r+x, b+x; a+b+x−1; z)] / (1 + δ(x>0)…),
 *   z = t/(α+T+t).
 * Direct evaluation is fragile: for young customers z → 1 where that ₂F₁ converges slowly (and
 * diverges as z → 1 when a < 1), the bracket cancels catastrophically, and a = 1 is 0/0. Euler's
 * transform ₂F₁(A,B;C;z) = (1−z)^(C−A−B) ₂F₁(C−A, C−B; C; z) turns the bracket into
 *   1 − (1−z)^(a−1) ₂F₁(a+b−1−r, a−1; a+b+x−1; z),
 * a series whose terms decay fast (C grows with x) and all carry a factor (a−1). Dividing that
 * factor out analytically gives a form that is smooth through a = 1:
 *   bracket/(a−1) = −expm1((a−1)·ln(1−z))/(a−1) − (1−z)^(a−1)·G,
 *   G = Σ_{n≥1} (a+b−1−r)_n (a)_{n−1} zⁿ / ((a+b+x−1)_n n!).
 */
export function bgnbdExpectedPurchases(
  t: number,
  x: number,
  tx: number,
  T: number,
  p: BgNbdParams,
): number {
  if (!(t > 0)) return 0;
  const { r, alpha, a, b } = p;
  const C = a + b + x - 1;
  if (!(C > 0)) return Number.NaN;
  const z = t / (alpha + T + t);
  const L = Math.log1p(-z);
  const B = a - 1;
  const A = a + b - 1 - r;
  let term = (A * z) / C;
  let G = term;
  for (let n = 1; n < HYP_MAX_TERMS; n++) {
    if (Math.abs(term) <= 1e-14 * Math.abs(G) && A + n > 0) break;
    term *= ((A + n) * (a + n - 1) * z) / ((C + n) * (n + 1));
    G += term;
  }
  const first = B === 0 ? -L : -Math.expm1(B * L) / B;
  const bracket = first - Math.exp(B * L) * G;
  return (C * bracket) / bgnbdOddsTerm(x, tx, T, p);
}

// ---------------------------------------------------------------------------------------------
// Gamma-Gamma
// ---------------------------------------------------------------------------------------------

/** Order value z ~ Gamma(p, ν) with ν ~ Gamma(q, γ); population mean order value p·γ/(q−1). */
export interface GammaGammaParams {
  p: number;
  q: number;
  gamma: number;
}

/** x = number of orders averaged (≥ 1), mbar = their mean value (> 0). */
export interface GammaGammaObservation {
  x: number;
  mbar: number;
}

/**
 * Gamma-Gamma fit by maximum likelihood on the density of the mean order value:
 *   ln f = lnΓ(px+q) − lnΓ(px) − lnΓ(q) + q ln γ + (px−1) ln m̄ + px ln x − (px+q) ln(γ + x m̄).
 * Values are scaled by their mean before fitting so γ is O(1) whatever the currency, then scaled
 * back. Returns null on failure, or when q ≤ 1 (infinite population mean).
 */
export function fitGammaGamma(obs: GammaGammaObservation[]): GammaGammaParams | null {
  const rows = obs.filter((o) => o.x >= 1 && o.mbar > 0 && Number.isFinite(o.mbar));
  if (rows.length < 2) return null;
  const scale = rows.reduce((s, o) => s + o.mbar, 0) / rows.length;
  const xs = [...new Set(rows.map((o) => o.x))];
  const xPos = new Map(xs.map((x, i) => [x, i]));
  const xW = new Array<number>(xs.length).fill(0);
  const rx: number[] = [];
  const rm: number[] = [];
  let constTerms = 0; // Σ −ln m̄, the part of the likelihood that does not depend on p, q, γ
  const lnM: number[] = [];
  const lnX: number[] = [];
  for (const o of rows) {
    const m = o.mbar / scale;
    xW[xPos.get(o.x)!]! += 1;
    rx.push(o.x);
    rm.push(m);
    lnM.push(Math.log(m));
    lnX.push(Math.log(o.x));
    constTerms -= Math.log(m);
  }
  const n = rows.length;
  const objective = (th: number[]): number => {
    if (th.some((t) => Math.abs(t) > LOG_BOUND)) return Infinity;
    const p = Math.exp(th[0]!);
    const q = Math.exp(th[1]!);
    const g = Math.exp(th[2]!);
    const lgQ = lnGamma(q);
    const lnG = Math.log(g);
    let ll = constTerms + n * (q * lnG - lgQ);
    for (let k = 0; k < xs.length; k++) {
      const px = p * xs[k]!;
      ll += xW[k]! * (lnGamma(px + q) - lnGamma(px));
    }
    for (let i = 0; i < n; i++) {
      const px = p * rx[i]!;
      ll += px * (lnM[i]! + lnX[i]!) - (px + q) * Math.log(g + rx[i]! * rm[i]!);
    }
    return -ll / n;
  };
  // Start at p = 2, q = 3, γ = 1: population mean (scaled) = pγ/(q−1) = 1, the observed mean.
  const res = minimise(objective, [Math.log(2), Math.log(3), 0]);
  if (!Number.isFinite(res.value) || res.x.some((t) => Math.abs(t) > LOG_BOUND_HIT)) return null;
  const [p, q, g] = res.x.map(Math.exp) as [number, number, number];
  if (!(q > 1)) return null;
  return { p, q, gamma: g * scale };
}

/** E[M | x, m̄] = p(γ + x m̄)/(p x + q − 1); x = 0 gives the population mean pγ/(q−1). */
export function gammaGammaExpectedValue(x: number, mbar: number, gg: GammaGammaParams): number {
  return (gg.p * (gg.gamma + x * mbar)) / (gg.p * x + gg.q - 1);
}

// ---------------------------------------------------------------------------------------------
// Per-customer preparation and the two models
// ---------------------------------------------------------------------------------------------

interface Prepared {
  index: number;
  contactId: string;
  /** Sorted distinct UTC day numbers of purchase occasions. */
  days: number[];
  /** Value of each occasion (sum of that day's orders). */
  values: number[];
  historicalValue: number;
  /** Median gap in days between occasions when there are ≥ 2 gaps, else null. */
  ownMedianGap: number | null;
}

function prepare(h: CustomerHistory, index: number, nowDay: number): Prepared | null {
  const pairs: [number, number][] = [];
  const dates = h.orderDates ?? [];
  let historical = 0;
  for (let i = 0; i < dates.length; i++) {
    const t = dates[i]?.getTime();
    if (t === undefined || !Number.isFinite(t)) continue;
    const day = Math.floor(t / DAY_MS);
    if (day > nowDay) continue;
    const raw = h.orderValues?.[i];
    const v = typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, raw) : 0;
    historical += v;
    pairs.push([day, v]);
  }
  if (pairs.length === 0) return null;
  pairs.sort((p, q) => p[0] - q[0]);
  const days: number[] = [];
  const values: number[] = [];
  for (const [d, v] of pairs) {
    if (days.length > 0 && days[days.length - 1] === d) values[values.length - 1]! += v;
    else {
      days.push(d);
      values.push(v);
    }
  }
  let ownMedianGap: number | null = null;
  if (days.length >= 3) {
    const gaps: number[] = [];
    for (let i = 1; i < days.length; i++) gaps.push(days[i]! - days[i - 1]!);
    ownMedianGap = median(gaps);
  }
  return {
    index,
    contactId: h.contactId,
    days,
    values,
    historicalValue: round2(historical),
    ownMedianGap,
  };
}

function median(xs: number[]): number {
  const s = xs.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

const round2 = (v: number): number => Math.round(v * 100) / 100;
const round4 = (v: number): number => Math.round(v * 1e4) / 1e4;
const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
const floorGap = (g: number): number => Math.max(MIN_GAP_DAYS, g);

/**
 * Recency decay: 1 while the customer is within one typical gap of their last order, then
 * exp(−(daysSince/gap − 1)). Monotone non-increasing in daysSince; ≈0.37 at two gaps, ≈0.14 at
 * three. HYPOTHESIS: the shape (exponential in "gaps overdue") and the one-gap grace period.
 */
function recencyPAlive(daysSince: number, gap: number): number {
  return Math.exp(-Math.max(0, daysSince / floorGap(gap) - 1));
}

export function churnRiskFor(pAlive: number): ChurnRisk {
  if (pAlive < CHURN_THRESHOLDS.high) return 'high';
  if (pAlive < CHURN_THRESHOLDS.medium) return 'medium';
  return 'low';
}

interface StoreStats {
  customers: number;
  repeatCustomers: number;
  repeatRate: number;
  /** Median over repeat customers of their median gap (their only gap if they have one). */
  medianGapDays: number | null;
  avgOrderValue: number;
  avgFirstOrderValue: number;
}

function storeStats(prepared: Prepared[]): StoreStats {
  const gaps: number[] = [];
  let occasions = 0;
  let total = 0;
  let firstTotal = 0;
  for (const c of prepared) {
    if (c.days.length >= 2) gaps.push(c.ownMedianGap ?? c.days[1]! - c.days[0]!);
    occasions += c.values.length;
    for (const v of c.values) total += v;
    firstTotal += c.values[0]!;
  }
  const customers = prepared.length;
  return {
    customers,
    repeatCustomers: gaps.length,
    repeatRate: customers ? gaps.length / customers : 0,
    medianGapDays: gaps.length ? median(gaps) : null,
    avgOrderValue: occasions ? total / occasions : 0,
    avgFirstOrderValue: customers ? firstTotal / customers : 0,
  };
}

/** FNV-1a 32-bit: a stable, order-independent key for deterministic sampling. */
function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function fitSample(prepared: Prepared[]): Prepared[] {
  if (prepared.length <= PREDICTION_FIT_SAMPLE_MAX) return prepared;
  // Lowest hashes of contactId: the same customers are picked whatever the input order.
  const keyed = prepared.map((c) => ({ c, h: fnv1a(c.contactId) }));
  keyed.sort((p, q) => p.h - q.h || (p.c.contactId < q.c.contactId ? -1 : 1));
  return keyed.slice(0, PREDICTION_FIT_SAMPLE_MAX).map((k) => k.c);
}

interface Row {
  pAlive: number;
  e90: number;
  eH: number;
  eov: number;
  /** Expected gap (days) to the next order, or null when there is no basis. */
  nextGap: number | null;
}

interface FittedModel {
  bg: BgNbdParams;
  /** Null when Gamma-Gamma would not fit (e.g. near-constant order values): BG/NBD still drives
   * the counts and P(alive); order value falls back to the shrunk average of the simple model. */
  gg: GammaGammaParams | null;
  sampleSize: number;
}

function fitModel(prepared: Prepared[], nowDay: number): FittedModel | null {
  const sample = fitSample(prepared);
  const bgObs: BgNbdObservation[] = [];
  const ggObs: GammaGammaObservation[] = [];
  for (const c of sample) {
    const first = c.days[0]!;
    const last = c.days[c.days.length - 1]!;
    const x = c.days.length - 1;
    bgObs.push({ x, tx: (last - first) / WEEK_DAYS, T: (nowDay - first) / WEEK_DAYS });
    // Gamma-Gamma on REPEAT occasions only (the lifetimes convention): first orders are skewed by
    // welcome discounts and trial packs, and the model is about what repeat customers spend.
    if (x >= 1) {
      let s = 0;
      for (let i = 1; i < c.values.length; i++) s += c.values[i]!;
      ggObs.push({ x, mbar: s / x });
    }
  }
  const bg = fitBgNbd(bgObs);
  if (!bg) return null;
  // C = a+b+x−1 must stay positive for x = 0 in the expected-purchases series.
  if (!(bg.params.a + bg.params.b > 1)) return null;
  const gg = fitGammaGamma(ggObs);
  return { bg: bg.params, gg, sampleSize: sample.length };
}

function bgnbdRow(
  c: Prepared,
  nowDay: number,
  horizonDays: number,
  m: FittedModel,
  s: StoreStats,
): Row {
  const first = c.days[0]!;
  const last = c.days[c.days.length - 1]!;
  const x = c.days.length - 1;
  const T = (nowDay - first) / WEEK_DAYS;
  const tx = (last - first) / WEEK_DAYS;
  const storeGap = s.medianGapDays ?? DEFAULT_GAP_DAYS;
  // BG/NBD says P(alive) = 1 for every one-time buyer (no dropout before the first repeat). In a
  // store where most customers buy once that would label a buyer from two years ago "low risk",
  // so one-time buyers get recency decay against the store's typical gap instead.
  const pAlive = x > 0 ? bgnbdPAlive(x, tx, T, m.bg) : recencyPAlive(nowDay - last, storeGap);
  const e90 = bgnbdExpectedPurchases(90 / WEEK_DAYS, x, tx, T, m.bg);
  const eH = bgnbdExpectedPurchases(horizonDays / WEEK_DAYS, x, tx, T, m.bg);
  let eov: number;
  if (!m.gg) {
    let total = 0;
    for (const v of c.values) total += v;
    eov = (total + AOV_SHRINK_ORDERS * s.avgOrderValue) / (c.values.length + AOV_SHRINK_ORDERS);
  } else if (x > 0) {
    let sum = 0;
    for (let i = 1; i < c.values.length; i++) sum += c.values[i]!;
    eov = gammaGammaExpectedValue(x, sum / x, m.gg);
  } else {
    const population = gammaGammaExpectedValue(0, 0, m.gg);
    eov =
      ONE_TIMER_POPULATION_WEIGHT * population +
      (1 - ONE_TIMER_POPULATION_WEIGHT) * s.avgFirstOrderValue;
  }
  // Next gap: own median with ≥ 2 gaps; with one gap the model's posterior mean inter-purchase
  // time (α+t_x)/(r+x) weeks, as of their last purchase (using T would push the date further out
  // every silent day, so it would never arrive); one-time buyers the store's typical gap, because for
  // them the posterior rate mostly reflects the population's many non-repeaters.
  const nextGap =
    c.ownMedianGap ??
    (x >= 1 ? (WEEK_DAYS * (m.bg.alpha + tx)) / (m.bg.r + x) : (s.medianGapDays ?? null));
  return { pAlive, e90, eH, eov, nextGap };
}

/**
 * Heuristic model (HYPOTHESIS throughout; simple enough to explain to a merchant):
 * - pAlive: recency decay against the customer's own median gap (≥ 2 gaps) else the store's.
 * - Rhythm gap: own median (≥ 2 gaps); one gap → the mean of it and the store's median gap;
 *   none → the store's median gap.
 * - Repeat customers: expected orders over h days = pAlive · h / gap.
 * - One-time buyers: pAlive · repeatRate · (1 − e^(−h/gap)), i.e. at most "will they come back
 *   once", at the store's historical repeat rate, more likely the longer the window.
 * - Order value: own average shrunk toward the store average (AOV_SHRINK_ORDERS).
 */
function heuristicRow(c: Prepared, nowDay: number, horizonDays: number, s: StoreStats): Row {
  const n = c.days.length;
  const last = c.days[n - 1]!;
  const storeGap = s.medianGapDays;
  const refGap = c.ownMedianGap ?? storeGap ?? DEFAULT_GAP_DAYS;
  const pAlive = recencyPAlive(nowDay - last, refGap);
  let gap: number | null;
  if (c.ownMedianGap !== null) gap = c.ownMedianGap;
  else if (n === 2) {
    const own = c.days[1]! - c.days[0]!;
    gap = storeGap === null ? own : (own + storeGap) / 2;
  } else gap = storeGap;
  const g = floorGap(gap ?? DEFAULT_GAP_DAYS);
  const expected = (h: number): number =>
    n >= 2 ? (pAlive * h) / g : pAlive * s.repeatRate * (1 - Math.exp(-h / g));
  let total = 0;
  for (const v of c.values) total += v;
  const eov = (total + AOV_SHRINK_ORDERS * s.avgOrderValue) / (n + AOV_SHRINK_ORDERS);
  return { pAlive, e90: expected(90), eH: expected(horizonDays), eov, nextGap: gap };
}

/**
 * Next order date: last order + expected gap (floored at MIN_GAP_DAYS). It stays put until the
 * customer orders again, so it can be in the past ("overdue"); callers treat a past date as due
 * now; more than one whole cycle late means lapsed, so no date. Not clamping matters: a date rolled forward to "tomorrow" each night would look newly due
 * every night.
 */
function nextOrderDate(c: Prepared, row: Row, nowDay: number): Date | null {
  if (row.pAlive < NEXT_ORDER_MIN_P_ALIVE || row.nextGap === null) return null;
  if (!Number.isFinite(row.nextGap)) return null;
  const last = c.days[c.days.length - 1]!;
  const gap = Math.round(floorGap(row.nextGap));
  const day = last + gap;
  // More than a whole extra cycle late: they are lapsed, not due — no date.
  if (nowDay > day + gap) return null;
  return new Date(day * DAY_MS);
}

function toPrediction(c: Prepared, row: Row, nowDay: number): CustomerPrediction {
  const pAlive = round4(clamp01(row.pAlive));
  const eH = round4(Math.max(0, row.eH));
  const eov = round2(Math.max(0, row.eov));
  return {
    contactId: c.contactId,
    pAlive,
    churnRisk: churnRiskFor(pAlive),
    expectedOrders90d: round4(Math.max(0, row.e90)),
    expectedOrdersHorizon: eH,
    expectedOrderValue: eov,
    predictedValueHorizon: round2(eH * eov),
    historicalValue: c.historicalValue,
    nextOrderOn: nextOrderDate(c, row, nowDay),
  };
}

const rowIsFinite = (r: Row): boolean =>
  Number.isFinite(r.pAlive) &&
  Number.isFinite(r.e90) &&
  Number.isFinite(r.eH) &&
  Number.isFinite(r.eov);

function predictInternal(
  histories: CustomerHistory[],
  opts: PredictionOptions,
): { info: PredictionModelInfo; predictions: CustomerPrediction[]; sourceIndex: number[] } {
  const nowDay = Math.floor(opts.now.getTime() / DAY_MS);
  const horizonDays = opts.horizonDays ?? DEFAULT_HORIZON_DAYS;
  const prepared: Prepared[] = [];
  histories.forEach((h, i) => {
    const p = prepare(h, i, nowDay);
    if (p) prepared.push(p);
  });
  const s = storeStats(prepared);
  const base = {
    customers: s.customers,
    repeatCustomers: s.repeatCustomers,
    medianGapDays: s.medianGapDays,
  };

  let reason: string | null = null;
  if (s.customers < PREDICTION_MIN.customers) reason = 'too_few_customers';
  else if (s.repeatCustomers < PREDICTION_MIN.repeatCustomers) reason = 'too_few_repeat_customers';

  if (reason === null) {
    const m = fitModel(prepared, nowDay);
    if (m) {
      const rows = prepared.map((c) => bgnbdRow(c, nowDay, horizonDays, m, s));
      if (rows.every(rowIsFinite)) {
        return {
          info: {
            model: 'bgnbd',
            reason: null,
            params: { ...m.bg, ...(m.gg ?? {}), fitSample: m.sampleSize },
            ...base,
          },
          predictions: prepared.map((c, i) => toPrediction(c, rows[i]!, nowDay)),
          sourceIndex: prepared.map((c) => c.index),
        };
      }
    }
    reason = 'fit_failed';
  }

  const params: Record<string, number> = {
    repeatRate: s.repeatRate,
    avgOrderValue: round2(s.avgOrderValue),
    defaultGapDays: DEFAULT_GAP_DAYS,
    minGapDays: MIN_GAP_DAYS,
  };
  if (s.medianGapDays !== null) params.medianGapDays = s.medianGapDays;
  return {
    info: { model: 'heuristic', reason, params, ...base },
    predictions: prepared.map((c) =>
      toPrediction(c, heuristicRow(c, nowDay, horizonDays, s), nowDay),
    ),
    sourceIndex: prepared.map((c) => c.index),
  };
}

/**
 * Predict for every customer with at least one order (output in input order, others skipped).
 * Fits BG/NBD + Gamma-Gamma when the store is big enough (PREDICTION_MIN), else, or when the fit
 * fails, uses the heuristic model; `info` says which and why.
 */
export function predictCustomers(
  histories: CustomerHistory[],
  opts: PredictionOptions,
): { info: PredictionModelInfo; predictions: CustomerPrediction[] } {
  const { info, predictions } = predictInternal(histories, opts);
  return { info, predictions };
}

// ---------------------------------------------------------------------------------------------
// Backtest
// ---------------------------------------------------------------------------------------------

/** Average ranks (ties share the mean rank), 1-based. */
function ranks(v: number[]): number[] {
  const idx = v.map((_, i) => i).sort((i, j) => v[i]! - v[j]!);
  const out = new Array<number>(v.length);
  for (let k = 0; k < idx.length;) {
    let e = k;
    while (e + 1 < idx.length && v[idx[e + 1]!] === v[idx[k]!]) e++;
    const r = (k + e) / 2 + 1;
    for (let j = k; j <= e; j++) out[idx[j]!] = r;
    k = e + 1;
  }
  return out;
}

/** Spearman rank correlation (Pearson on average ranks); null if < 2 points or no variance. */
function spearman(a: number[], b: number[]): number | null {
  if (a.length < 2) return null;
  const ra = ranks(a);
  const rb = ranks(b);
  const mean = (ra.length + 1) / 2;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < ra.length; i++) {
    const da = ra[i]! - mean;
    const db = rb[i]! - mean;
    sab += da * db;
    saa += da * da;
    sbb += db * db;
  }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : null;
}

/**
 * Holdout check: fit on orders up to `cutoff`, predict orders in (cutoff, cutoff + holdoutDays],
 * compare with what happened. Customers = those with an order on or before `cutoff`. Actual
 * orders are counted as purchase occasions (distinct UTC days, excluding days already in the
 * training data) to match what the model predicts.
 */
export function backtestPredictions(
  histories: CustomerHistory[],
  cutoff: Date,
  holdoutDays: number,
): {
  model: 'bgnbd' | 'heuristic';
  customers: number;
  predictedOrders: number;
  actualOrders: number;
  mae: number;
  rankCorrelation: number | null;
  topDecileCapture: number | null;
} {
  const cut = cutoff.getTime();
  const end = cut + holdoutDays * DAY_MS;
  const training: CustomerHistory[] = [];
  const actualFor: number[] = [];
  for (const h of histories) {
    const dates: Date[] = [];
    const values: number[] = [];
    const trainDays = new Set<number>();
    const holdDays = new Set<number>();
    h.orderDates.forEach((d, i) => {
      const t = d.getTime();
      if (!Number.isFinite(t)) return;
      if (t <= cut) {
        dates.push(d);
        values.push(h.orderValues[i] ?? 0);
        trainDays.add(Math.floor(t / DAY_MS));
      } else if (t <= end) holdDays.add(Math.floor(t / DAY_MS));
    });
    if (dates.length === 0) continue;
    let actual = 0;
    for (const d of holdDays) if (!trainDays.has(d)) actual++;
    training.push({ contactId: h.contactId, orderDates: dates, orderValues: values });
    actualFor.push(actual);
  }
  const { info, predictions, sourceIndex } = predictInternal(training, {
    now: cutoff,
    horizonDays: holdoutDays,
  });
  const pred = predictions.map((p) => p.expectedOrdersHorizon);
  const actual = sourceIndex.map((i) => actualFor[i]!);
  const n = pred.length;
  let predictedOrders = 0;
  let actualOrders = 0;
  let absErr = 0;
  for (let i = 0; i < n; i++) {
    predictedOrders += pred[i]!;
    actualOrders += actual[i]!;
    absErr += Math.abs(pred[i]! - actual[i]!);
  }
  let topDecileCapture: number | null = null;
  if (n > 0 && actualOrders > 0) {
    const order = pred.map((_, i) => i).sort((i, j) => pred[j]! - pred[i]! || i - j);
    const k = Math.max(1, Math.ceil(n / 10));
    let top = 0;
    for (let i = 0; i < k; i++) top += actual[order[i]!]!;
    topDecileCapture = round4(top / actualOrders);
  }
  const rho = spearman(pred, actual);
  return {
    model: info.model,
    customers: n,
    predictedOrders: round2(predictedOrders),
    actualOrders,
    mae: n ? round4(absErr / n) : 0,
    rankCorrelation: rho === null ? null : round4(rho),
    topDecileCapture,
  };
}

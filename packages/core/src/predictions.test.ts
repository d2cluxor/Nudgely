import { describe, expect, it } from 'vitest';
import {
  CHURN_RISK_INFO,
  CHURN_THRESHOLDS,
  PREDICTION_MIN,
  backtestPredictions,
  bgnbdExpectedPurchases,
  bgnbdPAlive,
  churnRiskFor,
  fitBgNbd,
  fitGammaGamma,
  gammaGammaExpectedValue,
  hyp2f1,
  lnGamma,
  nelderMead,
  predictCustomers,
  type BgNbdObservation,
  type BgNbdParams,
  type CustomerHistory,
} from './predictions';

// ---- seeded synthetic data -------------------------------------------------------------------

const DAY = 86_400_000;

function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normal(rand: () => number): number {
  const u = 1 - rand();
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Gamma(shape, 1) by Marsaglia–Tsang (boosted for shape < 1). */
function gamma(rand: () => number, shape: number): number {
  if (shape < 1) return gamma(rand, shape + 1) * Math.pow(1 - rand(), 1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number;
    let v: number;
    do {
      x = normal(rand);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = 1 - rand();
    if (Math.log(u) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v;
  }
}

function beta(rand: () => number, a: number, b: number): number {
  const x = gamma(rand, a);
  return x / (x + gamma(rand, b));
}

interface SimOptions {
  n: number;
  seed: number;
  now: Date;
  bg: BgNbdParams;
  gg?: { p: number; q: number; gamma: number };
  maxAgeWeeks?: number;
  /** Simulate this many extra weeks past `now` (for backtests). */
  extraWeeks?: number;
}

/**
 * BG/NBD process in weeks: λ ~ Gamma(r, α), p ~ Beta(a, b); exponential inter-purchase times;
 * after each repeat purchase the customer drops out with probability p. Customers are acquired
 * uniformly over the last maxAgeWeeks. Spend per order ~ Gamma(p, ν), ν ~ Gamma(q, γ).
 */
function simulate(o: SimOptions): { histories: CustomerHistory[]; obs: BgNbdObservation[] } {
  const rand = mulberry32(o.seed);
  const gg = o.gg ?? { p: 6, q: 4, gamma: 400 }; // mean order ≈ 6·400/3 = ₹800
  const maxAge = o.maxAgeWeeks ?? 104;
  const extra = o.extraWeeks ?? 0;
  const histories: CustomerHistory[] = [];
  const obs: BgNbdObservation[] = [];
  for (let i = 0; i < o.n; i++) {
    const T = rand() * maxAge;
    const lambda = gamma(rand, o.bg.r) / o.bg.alpha;
    const p = beta(rand, o.bg.a, o.bg.b);
    const nu = gamma(rand, gg.q) / gg.gamma;
    const times = [0];
    let t = 0;
    for (;;) {
      t += -Math.log(1 - rand()) / lambda;
      if (t > T + extra) break;
      times.push(t);
      if (rand() < p) break;
    }
    const start = o.now.getTime() - T * 7 * DAY;
    histories.push({
      contactId: `c${i}`,
      orderDates: times.map((w) => new Date(start + w * 7 * DAY)),
      orderValues: times.map(() => Math.round(gamma(rand, gg.p) / nu)),
    });
    const inWindow = times.filter((w) => w <= T);
    obs.push({ x: inWindow.length - 1, tx: inWindow[inWindow.length - 1]!, T });
  }
  return { histories, obs };
}

const NOW = new Date('2026-12-01T12:00:00Z');
const daysAgo = (d: number): Date => new Date(NOW.getTime() - d * DAY);
const relErr = (got: number, want: number): number => Math.abs(got - want) / Math.abs(want);

// ---- numerics --------------------------------------------------------------------------------

describe('lnGamma', () => {
  it('matches known values', () => {
    expect(lnGamma(1)).toBeCloseTo(0, 13);
    expect(lnGamma(2)).toBeCloseTo(0, 13);
    expect(lnGamma(0.5)).toBeCloseTo(0.5 * Math.log(Math.PI), 13);
    expect(lnGamma(10)).toBeCloseTo(Math.log(362880), 12);
    expect(lnGamma(100)).toBeCloseTo(359.1342053695754, 9);
    expect(lnGamma(0.001)).toBeCloseTo(6.907178885383854, 11);
    expect(lnGamma(1e4)).toBeCloseTo(82099.71749644238, 6);
  });

  it('satisfies Γ(x+1) = xΓ(x)', () => {
    for (const x of [0.01, 0.3, 1.7, 4.2, 25.5, 333.3])
      expect(lnGamma(x + 1) - lnGamma(x)).toBeCloseTo(Math.log(x), 11);
  });
});

describe('hyp2f1', () => {
  it('matches closed forms', () => {
    expect(hyp2f1(1, 1, 2, 0.5)).toBeCloseTo(-Math.log(0.5) / 0.5, 13); // −ln(1−z)/z
    expect(hyp2f1(0.5, 0.5, 1.5, 0.25)).toBeCloseTo(Math.asin(0.5) / 0.5, 13); // asin(√z)/√z
    expect(hyp2f1(2, 3, 3, 0.9)).toBeCloseTo(Math.pow(0.1, -2), 8); // (1−z)^−a
    expect(hyp2f1(1, 1, 2, -1)).toBeCloseTo(Math.log(2), 13); // negative z via Pfaff
    expect(hyp2f1(1, 1, 2, -9)).toBeCloseTo(Math.log(10) / 9, 12);
    expect(hyp2f1(-2, 3, 4, 0.7)).toBeCloseTo(1 - (2 * 3 * 0.7) / 4 + (3 * 4 * 0.49) / 20, 13);
    expect(hyp2f1(1, 1, 2, 0)).toBe(1);
    expect(hyp2f1(1, 1, 2, 1)).toBeNaN();
  });
});

describe('nelderMead', () => {
  it('minimises the Rosenbrock function', () => {
    const f = ([x, y]: number[]) => (1 - x!) ** 2 + 100 * (y! - x! * x!) ** 2;
    const res = nelderMead(f, [-1.2, 1], {
      maxIterations: 5000,
      tolerance: 1e-14,
      xTolerance: 1e-9,
    });
    expect(res.converged).toBe(true);
    expect(res.x[0]).toBeCloseTo(1, 4);
    expect(res.x[1]).toBeCloseTo(1, 4);
  });

  it('treats NaN as +∞', () => {
    const f = ([x]: number[]) => (x! < 0 ? Number.NaN : (x! - 2) ** 2);
    expect(nelderMead(f, [1]).x[0]).toBeCloseTo(2, 4);
  });
});

// ---- BG/NBD ----------------------------------------------------------------------------------

describe('BG/NBD', () => {
  const cdnow: BgNbdParams = { r: 0.243, alpha: 4.414, a: 0.793, b: 2.426 };

  it('expected purchases agree with the direct ₂F₁ formula (a < 1 and a > 1)', () => {
    for (const p of [cdnow, { r: 0.5, alpha: 10, a: 1.8, b: 4 }]) {
      for (const [t, x, tx, T] of [
        [10, 0, 0, 20],
        [39, 2, 30.43, 38.86],
        [26, 5, 20, 40],
      ] as const) {
        const z = t / (p.alpha + T + t);
        const odds =
          x > 0 ? (p.a / (p.b + x - 1)) * ((p.alpha + T) / (p.alpha + tx)) ** (p.r + x) : 0;
        const direct =
          (((p.a + p.b + x - 1) / (p.a - 1)) *
            (1 -
              ((p.alpha + T) / (p.alpha + T + t)) ** (p.r + x) *
                hyp2f1(p.r + x, p.b + x, p.a + p.b + x - 1, z))) /
          (1 + odds);
        expect(bgnbdExpectedPurchases(t, x, tx, T, p)).toBeCloseTo(direct, 9);
      }
    }
  });

  it('reproduces the published CDNOW example (FHL 2005: x=2, t_x=30.43, T=38.86, t=39 → 1.226)', () => {
    expect(bgnbdExpectedPurchases(39, 2, 30.43, 38.86, cdnow)).toBeCloseTo(1.226, 2);
  });

  it('is smooth through a = 1 and stable for brand-new customers (z → 1)', () => {
    const near = (a: number) => bgnbdExpectedPurchases(52, 1, 3, 4, { r: 0.4, alpha: 6, a, b: 3 });
    expect(Math.abs(near(1) - near(1 + 1e-9))).toBeLessThan(1e-6);
    expect(Math.abs(near(1 - 1e-6) - near(1 + 1e-6))).toBeLessThan(1e-4);
    const young = bgnbdExpectedPurchases(520, 0, 0, 0, { r: 0.4, alpha: 0.5, a: 0.6, b: 3 });
    expect(Number.isFinite(young)).toBe(true);
    expect(young).toBeGreaterThan(0);
  });

  it('is monotone: recency raises P(alive); more purchases raise expected purchases', () => {
    const T = 52;
    let prev = 0;
    for (const tx of [5, 15, 30, 45, 52]) {
      const pa = bgnbdPAlive(3, tx, T, cdnow);
      expect(pa).toBeGreaterThan(prev);
      prev = pa;
    }
    let prevE = 0;
    for (const x of [0, 1, 2, 4, 8]) {
      const e = bgnbdExpectedPurchases(26, x, 50, T, cdnow);
      expect(e).toBeGreaterThan(prevE);
      prevE = e;
    }
    expect(bgnbdPAlive(0, 0, 100, cdnow)).toBe(1);
    // Longer windows never predict fewer purchases.
    expect(bgnbdExpectedPurchases(52, 2, 40, 52, cdnow)).toBeGreaterThan(
      bgnbdExpectedPurchases(13, 2, 40, 52, cdnow),
    );
  });

  it('recovers parameters from synthetic data (within 30%)', () => {
    const truth: BgNbdParams = { r: 0.5, alpha: 8, a: 0.8, b: 2.5 };
    const { obs } = simulate({ n: 20_000, seed: 7, now: NOW, bg: truth });
    const fit = fitBgNbd(obs);
    expect(fit).not.toBeNull();
    const p = fit!.params;
    expect(relErr(p.r, truth.r)).toBeLessThan(0.3);
    expect(relErr(p.alpha, truth.alpha)).toBeLessThan(0.3);
    expect(relErr(p.a, truth.a)).toBeLessThan(0.3);
    expect(relErr(p.b, truth.b)).toBeLessThan(0.3);
  }, 30_000);
});

describe('Gamma-Gamma', () => {
  it('recovers the mean order value and shrinks individual means toward it', () => {
    const rand = mulberry32(11);
    const truth = { p: 6, q: 4, gamma: 400 };
    const obs = [];
    for (let i = 0; i < 5000; i++) {
      const nu = gamma(rand, truth.q) / truth.gamma;
      const x = 1 + Math.floor(rand() * 5);
      let s = 0;
      for (let k = 0; k < x; k++) s += gamma(rand, truth.p) / nu;
      obs.push({ x, mbar: s / x });
    }
    const gg = fitGammaGamma(obs);
    expect(gg).not.toBeNull();
    const popMean = gammaGammaExpectedValue(0, 0, gg!);
    expect(relErr(popMean, (truth.p * truth.gamma) / (truth.q - 1))).toBeLessThan(0.1);
    // A big spender's estimate lies between their own mean and the population mean, closer to
    // their own the more orders they have.
    const one = gammaGammaExpectedValue(1, 3000, gg!);
    const five = gammaGammaExpectedValue(5, 3000, gg!);
    expect(one).toBeGreaterThan(popMean);
    expect(one).toBeLessThan(3000);
    expect(five).toBeGreaterThan(one);
  });
});

// ---- predictCustomers ------------------------------------------------------------------------

describe('predictCustomers', () => {
  const truth: BgNbdParams = { r: 0.5, alpha: 8, a: 0.8, b: 2.5 };

  it('fits BG/NBD on a realistic store and returns sane predictions', () => {
    const { histories } = simulate({ n: 5000, seed: 3, now: NOW, bg: truth });
    const { info, predictions } = predictCustomers(histories, { now: NOW });
    expect(info.model).toBe('bgnbd');
    expect(info.reason).toBeNull();
    expect(info.customers).toBe(5000);
    expect(info.repeatCustomers).toBeGreaterThan(PREDICTION_MIN.repeatCustomers);
    expect(info.medianGapDays).toBeGreaterThan(0);
    for (const k of ['r', 'alpha', 'a', 'b', 'p', 'q', 'gamma'])
      expect(info.params[k]).toBeGreaterThan(0);
    expect(info.params.q).toBeGreaterThan(1);
    expect(predictions).toHaveLength(5000);
    const repeatRate = info.repeatCustomers / info.customers;
    expect(repeatRate).toBeGreaterThan(0.1);
    expect(repeatRate).toBeLessThan(0.6);
    const today = Math.floor(NOW.getTime() / DAY) * DAY;
    for (const p of predictions) {
      expect(p.pAlive).toBeGreaterThanOrEqual(0);
      expect(p.pAlive).toBeLessThanOrEqual(1);
      expect(p.churnRisk).toBe(churnRiskFor(p.pAlive));
      expect(p.expectedOrders90d).toBeGreaterThanOrEqual(0);
      expect(p.expectedOrdersHorizon).toBeGreaterThanOrEqual(p.expectedOrders90d);
      expect(p.expectedOrderValue).toBeGreaterThan(0);
      expect(p.predictedValueHorizon).toBeCloseTo(
        p.expectedOrdersHorizon * p.expectedOrderValue,
        1,
      );
      if (p.nextOrderOn) {
        expect(p.pAlive).toBeGreaterThanOrEqual(0.2);
        expect(p.nextOrderOn.getTime()).toBeGreaterThan(today - 400 * DAY); // stays put; may be overdue
        expect(p.nextOrderOn.getTime() % DAY).toBe(0); // UTC midnight
      }
    }
    // All three risk levels occur in a store with a long tail of lapsed customers.
    const risks = new Set(predictions.map((p) => p.churnRisk));
    expect(risks).toEqual(new Set(['low', 'medium', 'high']));
  });

  it('is monotone for customers inside one fitted store', () => {
    const { histories } = simulate({ n: 2000, seed: 5, now: NOW, bg: truth });
    const probe = (id: string, ages: number[]): CustomerHistory => ({
      contactId: id,
      orderDates: ages.map(daysAgo),
      orderValues: ages.map(() => 800),
    });
    const extra = [
      probe('recent', [300, 200, 100, 10]),
      probe('stale', [300, 250, 200, 150]),
      probe('two', [300, 150]),
      probe('five', [300, 240, 180, 150, 120]),
    ];
    const { info, predictions } = predictCustomers([...histories, ...extra], { now: NOW });
    expect(info.model).toBe('bgnbd');
    const by = new Map(predictions.map((p) => [p.contactId, p]));
    expect(by.get('recent')!.pAlive).toBeGreaterThan(by.get('stale')!.pAlive);
    expect(by.get('recent')!.expectedOrdersHorizon).toBeGreaterThan(
      by.get('stale')!.expectedOrdersHorizon,
    );
    expect(by.get('five')!.expectedOrdersHorizon).toBeGreaterThan(
      by.get('two')!.expectedOrdersHorizon,
    );
  });

  it('uses the heuristic for small stores, with monotone recency', () => {
    const histories: CustomerHistory[] = [];
    for (let i = 0; i < 120; i++) {
      const last = (i * 7) % 400;
      const ages =
        i % 3 === 0 ? [last + 120, last + 60, last] : i % 3 === 1 ? [last + 45, last] : [last];
      histories.push({
        contactId: `s${i}`,
        orderDates: ages.map(daysAgo),
        orderValues: ages.map(() => 500 + i),
      });
    }
    histories.push({ contactId: 'empty', orderDates: [], orderValues: [] });
    const { info, predictions } = predictCustomers(histories, { now: NOW, horizonDays: 180 });
    expect(info.model).toBe('heuristic');
    expect(info.reason).toBe('too_few_customers');
    expect(info.customers).toBe(120);
    expect(predictions.find((p) => p.contactId === 'empty')).toBeUndefined();
    // Same pattern (every 60 days), different recency: pAlive never increases with days since.
    const pattern = predictions.filter((_, i) => i % 3 === 0);
    const sorted = pattern
      .map((p, k) => ({ p, last: (k * 3 * 7) % 400 }))
      .sort((u, v) => u.last - v.last);
    for (let k = 1; k < sorted.length; k++)
      expect(sorted[k]!.p.pAlive).toBeLessThanOrEqual(sorted[k - 1]!.p.pAlive);
    expect(sorted[0]!.p.churnRisk).toBe('low');
    expect(sorted[sorted.length - 1]!.p.churnRisk).toBe('high');
    for (const p of predictions) {
      expect(Number.isFinite(p.expectedOrdersHorizon)).toBe(true);
      expect(p.expectedOrderValue).toBeGreaterThan(0);
    }
  });

  it('reports too_few_repeat_customers when almost nobody reorders', () => {
    const histories: CustomerHistory[] = [];
    for (let i = 0; i < 400; i++) {
      const ages = i < 20 ? [i + 40, i + 5] : [i % 300];
      histories.push({
        contactId: `o${i}`,
        orderDates: ages.map(daysAgo),
        orderValues: ages.map(() => 999),
      });
    }
    const { info, predictions } = predictCustomers(histories, { now: NOW });
    expect(info.model).toBe('heuristic');
    expect(info.reason).toBe('too_few_repeat_customers');
    expect(info.repeatCustomers).toBe(20);
    expect(predictions).toHaveLength(400);
  });

  it('collapses same-day orders, ignores future orders, and never dates the next order before now', () => {
    const base: CustomerHistory[] = [];
    for (let i = 0; i < 50; i++)
      base.push({
        contactId: `b${i}`,
        orderDates: [daysAgo(i + 40), daysAgo(i + 10)],
        orderValues: [500, 700],
      });
    const special: CustomerHistory[] = [
      // Two orders on the same day are one occasion → a one-time buyer worth ₹1,500.
      {
        contactId: 'sameday',
        orderDates: [daysAgo(3), new Date(daysAgo(3).getTime() + 3600_000)],
        orderValues: [1000, 500],
      },
      {
        contactId: 'future',
        orderDates: [daysAgo(10), new Date(NOW.getTime() + 5 * DAY)],
        orderValues: [400, 900],
      },
      // Overdue regular: every 20 days, last order 35 days ago → still fairly alive, due now.
      {
        contactId: 'overdue',
        orderDates: [daysAgo(95), daysAgo(75), daysAgo(55), daysAgo(35)],
        orderValues: [1, 1, 1, 1],
      },
      { contactId: 'zero', orderDates: [daysAgo(1)], orderValues: [0] },
    ];
    const { predictions } = predictCustomers([...base, ...special], { now: NOW });
    const by = new Map(predictions.map((p) => [p.contactId, p]));
    expect(by.get('sameday')!.historicalValue).toBe(1500);
    expect(by.get('future')!.historicalValue).toBe(400);
    expect(by.get('zero')!.historicalValue).toBe(0);
    // Overdue: the date stays at last order + their 20-day rhythm (in the past), not rolled forward.
    const overdue = by.get('overdue')!;
    expect(overdue.pAlive).toBeGreaterThanOrEqual(0.2);
    expect(overdue.nextOrderOn?.getTime()).toBe((Math.floor(NOW.getTime() / DAY) - 35 + 20) * DAY);
    // Stable across days while they stay silent.
    const later = predictCustomers([...base, ...special], {
      now: new Date(NOW.getTime() + 3 * DAY),
    });
    expect(later.predictions.find((p) => p.contactId === 'overdue')!.nextOrderOn?.getTime()).toBe(
      overdue.nextOrderOn?.getTime(),
    );
    // A brand-new one-time buyer gets last order + store median gap (30 days here).
    expect(by.get('zero')!.nextOrderOn?.getTime()).toBe(
      (Math.floor(NOW.getTime() / DAY) - 1 + 30) * DAY,
    );
  });

  it('exposes thresholds and labels', () => {
    expect(CHURN_THRESHOLDS.high).toBeLessThan(CHURN_THRESHOLDS.medium);
    expect(churnRiskFor(0.1)).toBe('high');
    expect(churnRiskFor(0.45)).toBe('medium');
    expect(churnRiskFor(0.9)).toBe('low');
    expect(Object.keys(CHURN_RISK_INFO).sort()).toEqual(['high', 'low', 'medium']);
  });
});

// ---- backtest & performance ------------------------------------------------------------------

describe('backtestPredictions', () => {
  it('predicts holdout orders with sane totals and ranking on synthetic data', () => {
    const cutoff = NOW;
    const { histories } = simulate({
      n: 6000,
      seed: 21,
      now: cutoff,
      bg: { r: 0.5, alpha: 8, a: 0.8, b: 2.5 },
      extraWeeks: 26,
    });
    const res = backtestPredictions(histories, cutoff, 182);
    expect(res.model).toBe('bgnbd');
    expect(res.customers).toBe(6000);
    expect(res.actualOrders).toBeGreaterThan(100);
    expect(relErr(res.predictedOrders, res.actualOrders)).toBeLessThan(0.25);
    expect(res.mae).toBeGreaterThan(0);
    expect(res.mae).toBeLessThan(1);
    expect(res.rankCorrelation).not.toBeNull();
    expect(res.rankCorrelation!).toBeGreaterThan(0.2);
    expect(res.topDecileCapture!).toBeGreaterThan(0.3);
  });

  it('falls back to the heuristic on small stores', () => {
    const { histories } = simulate({
      n: 200,
      seed: 4,
      now: NOW,
      bg: { r: 0.5, alpha: 8, a: 0.8, b: 2.5 },
      extraWeeks: 13,
    });
    const res = backtestPredictions(histories, NOW, 91);
    expect(res.model).toBe('heuristic');
    expect(res.customers).toBe(200);
    expect(Number.isFinite(res.mae)).toBe(true);
  });
});

describe('performance', () => {
  it('handles 200,000 customers in a few seconds', () => {
    const { histories } = simulate({
      n: 200_000,
      seed: 99,
      now: NOW,
      bg: { r: 0.5, alpha: 8, a: 0.8, b: 2.5 },
    });
    const t0 = performance.now();
    const { info, predictions } = predictCustomers(histories, { now: NOW });
    const ms = performance.now() - t0;
    console.log(`predictCustomers(200k): ${Math.round(ms)} ms, model=${info.model}`, info.params);
    expect(info.model).toBe('bgnbd');
    expect(info.params.fitSample).toBe(20_000);
    expect(predictions).toHaveLength(200_000);
    expect(ms).toBeLessThan(5000);
  }, 60_000);
});

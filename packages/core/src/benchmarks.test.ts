import { describe, expect, it } from 'vitest';
import {
  MIN_BRANDS,
  benchmarkTip,
  brandMetricValue,
  cohortStats,
  formatMetric,
  peerPosition,
  pickCohort,
  quantile,
  roundToStep,
  sizeBandFor,
  type Cohort,
} from './benchmarks';

describe('quantile (same as percentile_cont)', () => {
  it('interpolates linearly', () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([4, 1, 3, 2], 0.25)).toBe(1.75);
    expect(quantile([1, 2, 3, 4], 0.75)).toBe(3.25);
    expect(quantile([10], 0.5)).toBe(10);
    expect(quantile([], 0.5)).toBeNull();
    expect(quantile([1, 2, 3], 0)).toBe(1);
    expect(quantile([1, 2, 3], 1)).toBe(3);
    expect(quantile([1, Number.NaN, 3], 0.5)).toBe(2);
  });
});

describe('k-anonymity', () => {
  const ten = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0];

  it('hides groups with fewer than 10 brands', () => {
    expect(cohortStats(ten.slice(0, 9), 'read_rate')).toBeNull();
    expect(cohortStats(ten, 'read_rate')).toEqual({
      brands: 10,
      p25: 0.325,
      p50: 0.55,
      p75: 0.775,
    });
  });

  it('never lowers k below the minimum', () => {
    expect(cohortStats([0.1, 0.2, 0.3], 'read_rate', 2)).toBeNull();
    expect(MIN_BRANDS).toBe(10);
  });

  it('rounds published values to a step', () => {
    expect(roundToStep(0.12345, 0.005)).toBe(0.125);
    expect(roundToStep(3.14159, 0.1)).toBe(3.1);
    const odd = [0.111, 0.222, 0.333, 0.444, 0.5, 0.5517, 0.777, 0.888, 0.999, 1.0, 1.1];
    const s = cohortStats(odd, 'read_rate')!;
    expect(s.p50).toBe(0.55); // the middle brand's exact 0.5517 is not published
  });

  it('ignores brands with too little volume', () => {
    expect(brandMetricValue('read_rate', 50, 199)).toBeNull();
    expect(brandMetricValue('read_rate', 100, 200)).toBe(0.5);
    expect(brandMetricValue('cod_prepaid_rate', 3, 30)).toBe(0.1);
  });
});

describe('cohorts and positions', () => {
  const mk = (category: string, sizeBand: string, brands = 12): Cohort => ({
    metric: 'read_rate',
    category,
    sizeBand,
    brands,
    p25: 0.4,
    p50: 0.5,
    p75: 0.6,
  });

  it('picks the most specific group with enough brands', () => {
    const all = [
      mk('all', 'all'),
      mk('beauty', 'all'),
      mk('beauty', 'growing', 9),
      mk('all', 'growing'),
    ];
    expect(pickCohort(all, 'read_rate', 'beauty', 'growing')).toMatchObject({
      category: 'beauty',
      sizeBand: 'all',
    });
    expect(pickCohort(all, 'read_rate', null, 'growing')).toMatchObject({
      category: 'all',
      sizeBand: 'growing',
    });
    expect(pickCohort(all, 'read_rate', 'food', 'starter')).toMatchObject({
      category: 'all',
      sizeBand: 'all',
    });
    expect(pickCohort(all, 'click_rate', 'beauty', 'growing')).toBeNull();
  });

  it('places a value, flipping for lower-is-better metrics', () => {
    const c = { brands: 10, p25: 0.4, p50: 0.5, p75: 0.6 };
    expect(peerPosition('read_rate', 0.65, c)).toBe('top');
    expect(peerPosition('read_rate', 0.5, c)).toBe('above');
    expect(peerPosition('read_rate', 0.45, c)).toBe('below');
    expect(peerPosition('read_rate', 0.3, c)).toBe('bottom');
    const o = { brands: 10, p25: 0.002, p50: 0.004, p75: 0.008 };
    expect(peerPosition('optout_rate', 0.001, o)).toBe('top');
    expect(peerPosition('optout_rate', 0.006, o)).toBe('below');
    expect(peerPosition('optout_rate', 0.01, o)).toBe('bottom');
  });

  it('gives a tip only below the middle', () => {
    expect(benchmarkTip('read_rate', 'below')).toMatch(/evenings/);
    expect(benchmarkTip('read_rate', 'above')).toBeNull();
  });

  it('formats', () => {
    expect(formatMetric('read_rate', 0.5512)).toBe('55.1%');
    expect(formatMetric('optout_rate', 0.0042)).toBe('0.42%');
    expect(formatMetric('revenue_per_message', 3.1)).toBe('₹3.10');
  });

  it('bands by monthly orders', () => {
    expect(sizeBandFor(0)).toBe('starter');
    expect(sizeBandFor(300)).toBe('starter');
    expect(sizeBandFor(301)).toBe('growing');
    expect(sizeBandFor(10_000)).toBe('established');
  });
});

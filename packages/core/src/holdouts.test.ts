import { describe, expect, it } from 'vitest';
import {
  HOLDOUT_LIMITS,
  LIFT_MIN,
  assignHoldout,
  bucketHeldOut,
  chiSquare1Tail,
  cleanHoldoutPercent,
  holdoutApplies,
  holdoutBucket,
  liftReport,
  md5Hex,
  normalCdf,
  normalQuantile,
  srmCheck,
  studentTCdf,
  studentTQuantile,
  twoProportionZTest,
  welchTTest,
  winsorCap,
  type MeanSummary,
} from './holdouts';

const summary = (xs: number[]): MeanSummary => ({
  n: xs.length,
  sum: xs.reduce((a, b) => a + b, 0),
  sumSq: xs.reduce((a, b) => a + b * b, 0),
});

describe('md5Hex (matches SQL md5)', () => {
  it('known answers', () => {
    expect(md5Hex('')).toBe('d41d8cd98f00b204e9800998ecf8427e');
    expect(md5Hex('abc')).toBe('900150983cd24fb0d6963f7d28e17f72');
    expect(md5Hex('The quick brown fox jumps over the lazy dog')).toBe(
      '9e107d9d372bb6826bd81d3542a419d6',
    );
    expect(md5Hex('a'.repeat(64))).toBe('014842d480b571495a4a0363793f7367');
    expect(md5Hex('a'.repeat(56))).toBe('3b0c8ac703f828b04c6c197006d17218');
  });
});

describe('holdout assignment', () => {
  const id = '0190f3a2-7a6b-7c3d-8e9f-0123456789ab';
  it('is deterministic per contact and salt', () => {
    expect(holdoutBucket(id, 'salt-1')).toBe(holdoutBucket(id, 'salt-1'));
    expect(holdoutBucket(id.toUpperCase(), 'salt-1')).toBe(holdoutBucket(id, 'salt-1'));
    expect(holdoutBucket(id, 'salt-1')).toBe(
      parseInt(md5Hex(`salt-1:${id}`).slice(0, 8), 16) % 10_000,
    );
    const b = holdoutBucket(id, 'x');
    expect(b).toBeGreaterThanOrEqual(0);
    expect(b).toBeLessThan(HOLDOUT_LIMITS.buckets);
  });

  it('different salts give independent groups (journey vs account)', () => {
    let same = 0;
    for (let i = 0; i < 2000; i++) {
      const c = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      if (bucketHeldOut(holdoutBucket(c, 'a'), 10) === bucketHeldOut(holdoutBucket(c, 'b'), 10))
        same++;
    }
    // Independent 10 % groups agree on ~82 % of people (0.9² + 0.1²), not 100 %.
    expect(same / 2000).toBeGreaterThan(0.77);
    expect(same / 2000).toBeLessThan(0.87);
  });

  it('holds out about the configured share', () => {
    let held = 0;
    const n = 20_000;
    for (let i = 0; i < n; i++) if (bucketHeldOut(holdoutBucket(`c-${i}`, 'acct'), 10)) held++;
    expect(held / n).toBeGreaterThan(0.09);
    expect(held / n).toBeLessThan(0.11);
    expect(bucketHeldOut(999, 10)).toBe(true);
    expect(bucketHeldOut(1000, 10)).toBe(false);
    expect(bucketHeldOut(0, 0)).toBe(false);
    expect(bucketHeldOut(49, 0.5)).toBe(true);
  });

  it('locks: an existing assignment wins over a changed percentage', () => {
    const first = assignHoldout(null, { contactId: id, salt: 's', percent: 20 });
    expect(first.isNew).toBe(true);
    const later = assignHoldout(first, { contactId: id, salt: 's', percent: 0 });
    expect(later.isNew).toBe(false);
    expect(later.heldOut).toBe(first.heldOut);
    expect(later.percent).toBe(20);
    // A new contact gets the new percentage.
    expect(assignHoldout(null, { contactId: 'other', salt: 's', percent: 0 }).heldOut).toBe(false);
  });

  it('cleans the percentage and only applies to marketing', () => {
    expect(cleanHoldoutPercent('10')).toBe(10);
    expect(cleanHoldoutPercent(2.5)).toBe(2.5);
    expect(cleanHoldoutPercent(0)).toBe(0);
    expect(cleanHoldoutPercent(21)).toBeNull();
    expect(cleanHoldoutPercent(-1)).toBeNull();
    expect(cleanHoldoutPercent(3.3)).toBeNull();
    expect(cleanHoldoutPercent('abc')).toBeNull();
    expect(holdoutApplies('marketing')).toBe(true);
    expect(holdoutApplies('transactional')).toBe(false);
    expect(holdoutApplies('service')).toBe(false);
  });
});

describe('distributions (known answers)', () => {
  it('normal', () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 10);
    expect(normalCdf(1.96)).toBeCloseTo(0.9750021, 6);
    expect(normalCdf(-1.96)).toBeCloseTo(0.0249979, 6);
    expect(normalCdf(0.5)).toBeCloseTo(0.6914625, 6);
    expect(normalCdf(-6)).toBeCloseTo(9.865876e-10, 14);
    expect(normalQuantile(0.975)).toBeCloseTo(1.959964, 5);
    expect(normalQuantile(0.5)).toBeCloseTo(0, 8);
    expect(normalQuantile(0.001)).toBeCloseTo(-3.090232, 5);
  });
  it('student t', () => {
    expect(studentTCdf(2, 10)).toBeCloseTo(0.963306, 5);
    expect(studentTCdf(-2, 10)).toBeCloseTo(0.036694, 5);
    expect(studentTCdf(1, 1)).toBeCloseTo(0.75, 6); // Cauchy
    expect(studentTQuantile(0.975, 10)).toBeCloseTo(2.228139, 4);
    expect(studentTQuantile(0.975, 30)).toBeCloseTo(2.042272, 4);
  });
  it('chi-square 1 df', () => {
    expect(chiSquare1Tail(3.841459)).toBeCloseTo(0.05, 5);
    expect(chiSquare1Tail(6.634897)).toBeCloseTo(0.01, 5);
    expect(chiSquare1Tail(0)).toBe(1);
  });
});

describe('tests (known answers)', () => {
  it('two-proportion z-test', () => {
    const r = twoProportionZTest(200, 1000, 150, 1000);
    expect(r.diff).toBeCloseTo(0.05, 10);
    expect(r.relative).toBeCloseTo(1 / 3, 10);
    expect(r.z).toBeCloseTo(2.9424, 3);
    expect(r.pValue).toBeCloseTo(0.003258, 4);
    expect(r.ci[0]).toBeCloseTo(0.016767, 4);
    expect(r.ci[1]).toBeCloseTo(0.083233, 4);
    const none = twoProportionZTest(0, 0, 0, 0);
    expect(none.pValue).toBe(1);
    expect(none.relative).toBeNull();
  });

  it("Welch's t-test (Wikipedia example 1)", () => {
    const a1 = [
      27.5, 21.0, 19.0, 23.6, 17.0, 17.9, 16.9, 20.1, 21.9, 22.6, 23.1, 19.6, 19.0, 21.7, 21.4,
    ];
    const a2 = [
      27.1, 22.0, 20.8, 23.4, 23.4, 23.5, 25.8, 22.0, 24.8, 20.2, 21.9, 22.1, 22.9, 20.5, 24.4,
    ];
    const r = welchTTest(summary(a1), summary(a2));
    expect(r.t).toBeCloseTo(-2.46, 2);
    expect(r.df).toBeCloseTo(24.99, 1);
    expect(r.pValue).toBeCloseTo(0.021, 3);
    expect(r.ci[0]).toBeLessThan(r.diff);
    expect(r.ci[1]).toBeLessThan(0);
  });

  it('sample-ratio mismatch', () => {
    const bad = srmCheck(1200, 8800, 0.1);
    expect(bad.chiSquare).toBeCloseTo(44.444, 2);
    expect(bad.mismatch).toBe(true);
    const ok = srmCheck(1010, 8990, 0.1);
    expect(ok.chiSquare).toBeCloseTo(0.1111, 3);
    expect(ok.pValue).toBeCloseTo(0.7389, 3);
    expect(ok.mismatch).toBe(false);
    expect(srmCheck(0, 0, 0.1).mismatch).toBe(false);
  });

  it('winsor cap', () => {
    const xs = [...Array.from({ length: 99 }, () => 500), 100_000, 0, 0];
    expect(winsorCap(xs, 0.99)).toBe(500);
    expect(winsorCap([0, 0])).toBeNull();
  });
});

describe('liftReport', () => {
  const group = (contacts: number, converters: number, aov: number) => ({
    contacts,
    converters,
    revenue: { sum: converters * aov, sumSq: converters * aov * aov },
  });

  it('says not enough data for small groups', () => {
    const r = liftReport({
      treatment: group(900, 20, 1000),
      holdout: group(100, 1, 1000),
      expectedHoldoutShare: 0.1,
      windowDays: 14,
      maturing: 50,
    });
    expect(r.state).toBe('not_enough_data');
    expect(r.verdict).toBeNull();
    expect(r.notes.join(' ')).toContain(String(LIFT_MIN.contactsPerGroup));
    expect(r.maturing).toBe(50);
  });

  it('reports a clear lift with incremental revenue', () => {
    const r = liftReport({
      treatment: group(9000, 900, 1000),
      holdout: group(1000, 60, 1000),
      expectedHoldoutShare: 0.1,
      windowDays: 30,
    });
    expect(r.state).toBe('ready');
    expect(r.treatment.conversionRate).toBeCloseTo(0.1, 10);
    expect(r.holdout.conversionRate).toBeCloseTo(0.06, 10);
    expect(r.conversion.relative).toBeCloseTo(2 / 3, 6);
    expect(r.conversion.pValue).toBeLessThan(0.001);
    // RPC 100 vs 60 → 40 × 9000 contacts.
    expect(r.incrementalRevenue).toBeCloseTo(360_000, 0);
    expect(r.incrementalConversions).toBeCloseTo(360, 0);
    expect(r.verdict).toBe('positive');
    expect(r.srm.mismatch).toBe(false);
  });

  it('flags SRM and inconclusive results', () => {
    const r = liftReport({
      treatment: group(8000, 800, 1000),
      holdout: group(2000, 195, 1000),
      expectedHoldoutShare: 0.1,
      windowDays: 7,
    });
    expect(r.srm.mismatch).toBe(true);
    expect(r.notes.some((n) => n.includes('not the expected size'))).toBe(true);
    expect(r.verdict).toBe('inconclusive');
  });

  it('no holdout', () => {
    const r = liftReport({
      treatment: group(500, 10, 900),
      holdout: group(0, 0, 0),
      expectedHoldoutShare: 0,
      windowDays: 7,
    });
    expect(r.state).toBe('no_holdout');
  });
});

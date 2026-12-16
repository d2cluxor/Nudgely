import { describe, expect, it } from 'vitest';
import { RFM_GRID, RFM_INFO, fmScore, rfmCohort } from './rfm';
import { RFM_COHORTS } from './segments';

describe('rfm grid', () => {
  it('maps every score combination to exactly one known cohort', () => {
    const seen = new Set<string>();
    for (let r = 1; r <= 5; r++)
      for (let f = 1; f <= 5; f++)
        for (let m = 1; m <= 5; m++) {
          const c = rfmCohort(r, f, m);
          expect(RFM_COHORTS).toContain(c);
          seen.add(c);
        }
    expect([...seen].sort()).toEqual([...RFM_COHORTS].sort()); // every cohort is reachable
    expect(RFM_GRID.flat()).toHaveLength(25);
    expect(Object.keys(RFM_INFO).sort()).toEqual([...RFM_COHORTS].sort());
  });

  it('places the obvious cases', () => {
    expect(rfmCohort(5, 5, 5)).toBe('champions');
    expect(rfmCohort(5, 1, 1)).toBe('new');
    expect(rfmCohort(1, 5, 5)).toBe('cant_lose');
    expect(rfmCohort(1, 1, 1)).toBe('lost');
    expect(fmScore(1, 2)).toBe(2); // rounds half up
    expect(rfmCohort(9, 0, 0)).toBe('new'); // clamped
  });
});

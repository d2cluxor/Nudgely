import type { RFM_COHORTS } from './segments';

/**
 * RFM cohorts (FR-SEG-004, doc 03 F-08). Pure logic, shared by the nightly job's SQL and the UI.
 *
 * Scores are 1–5 per workspace over a trailing window (default 365 days):
 * - R: how recently the last order was (5 = most recent).
 * - F: number of orders; M: order value. F and M are averaged into one FM score, because in D2C
 *   they move together and a 5×5 grid is easier to read than 5×5×5.
 * Tied values get the same score (percent rank, not ntile), so a store where most customers
 * ordered once does not split identical one-order customers across scores.
 * Contacts whose orders are all older than the window score R1 F1 M1 ("lost").
 *
 * Cohort names and cell boundaries are a HYPOTHESIS (doc 03 §F-08 rule 2) to tune with data.
 */
export type RfmCohort = (typeof RFM_COHORTS)[number];

export const RFM_WINDOW_DAYS = 365;
/** Below this many ordering customers the scores are noisy (doc 03 F-08 rule 3, HYPOTHESIS). */
export const RFM_MIN_CUSTOMERS = 200;

/** RFM_GRID[r - 1][fm - 1]; every cell maps to exactly one cohort (AC-08-02). */
export const RFM_GRID: readonly (readonly RfmCohort[])[] = [
  /* R1 */ ['lost', 'lost', 'at_risk', 'at_risk', 'cant_lose'],
  /* R2 */ ['hibernating', 'hibernating', 'at_risk', 'at_risk', 'cant_lose'],
  /* R3 */ ['hibernating', 'needs_attention', 'needs_attention', 'loyal', 'loyal'],
  /* R4 */ ['promising', 'potential_loyalists', 'potential_loyalists', 'champions', 'champions'],
  /* R5 */ ['new', 'potential_loyalists', 'potential_loyalists', 'champions', 'champions'],
];

export function fmScore(f: number, m: number): number {
  return Math.min(5, Math.max(1, Math.round((f + m) / 2)));
}

export function rfmCohort(r: number, f: number, m: number): RfmCohort {
  const ri = Math.min(5, Math.max(1, Math.trunc(r)));
  return RFM_GRID[ri - 1]![fmScore(f, m) - 1]!;
}

export const RFM_INFO: Record<RfmCohort, { label: string; hint: string }> = {
  champions: { label: 'Champions', hint: 'Bought recently, often and spend the most.' },
  loyal: { label: 'Loyal', hint: 'Buy often and spend well, a little less recently.' },
  potential_loyalists: { label: 'Potential loyalists', hint: 'Recent buyers with a few orders.' },
  new: { label: 'New', hint: 'First order very recently.' },
  promising: { label: 'Promising', hint: 'Recent, but one small order so far.' },
  needs_attention: { label: 'Needs attention', hint: 'Average on all three; slipping.' },
  at_risk: { label: 'At risk', hint: 'Used to buy often; not for a while.' },
  cant_lose: { label: 'Can’t lose', hint: 'Your biggest past spenders, gone quiet.' },
  hibernating: { label: 'Hibernating', hint: 'Low spend, long ago.' },
  lost: { label: 'Lost', hint: 'Last order long ago, or outside the window.' },
};

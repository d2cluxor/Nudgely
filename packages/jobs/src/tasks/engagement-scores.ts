import { computeEngagementScores, workspacesWithEngagement } from '@nudgely/db';
import { IST_OFFSET_MINUTES } from '../cron';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/** Best send hours (G5) and block risk (G6) for one brand. */
export const engagementScoresCompute = defineTask<{ workspaceId: string }>({
  name: 'engagement-scores-compute',
  queue: 'segments',
  retries: 2,
  concurrencyKey: (p) => p.workspaceId,
  idempotencyKey: (p) => `engagement-scores-compute:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log }) {
    const r = await computeEngagementScores(pool, p.workspaceId);
    log('info', 'engagement scores computed', {
      workspaceId: p.workspaceId,
      contactsScored: r.contactsScored,
      contactsWithData: r.contactsWithData,
      contactsChanged: r.contactsChanged,
      bestHour: r.bestHour,
      highRisk: r.blockRiskCounts.high,
      segmentsRefreshed: r.segmentsRefreshed,
      ms: r.durationMs,
    });
  },
});

/**
 * Nightly at 03:45 IST, after predictions (03:15): the day's read receipts are in, and morning
 * campaigns pick up fresh best hours and block risk.
 */
export const engagementScoresNightly: ScheduleDef = {
  name: 'engagement-scores-nightly',
  cron: '45 3 * * *',
  offsetMinutes: IST_OFFSET_MINUTES,
  catchUpMinutes: 12 * 60,
  async run({ pool, enqueue, log }) {
    let after: string | null = null;
    let total = 0;
    for (;;) {
      const ids: string[] = await workspacesWithEngagement(pool, after, 500);
      for (const workspaceId of ids) enqueue(engagementScoresCompute, { workspaceId });
      total += ids.length;
      if (ids.length < 500) break;
      after = ids[ids.length - 1]!;
    }
    log('info', 'engagement scores nightly queued', { workspaces: total });
  },
};

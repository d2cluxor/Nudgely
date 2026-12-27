import { runRetention } from '@nudgely/db';
import { IST_OFFSET_MINUTES } from '../cron';
import type { ScheduleDef } from '../task';

/**
 * Daily at 03:40 IST: deletes data past the fixed limits of the retention policy (doc 10 §17,
 * docs/compliance/policies/data-retention-and-deletion.md) and records the run in retention_runs,
 * which the console shows as evidence. Batched, so a backlog clears over a few nights.
 */
export const securityRetention: ScheduleDef = {
  name: 'security-retention',
  cron: '40 3 * * *',
  offsetMinutes: IST_OFFSET_MINUTES,
  catchUpMinutes: 24 * 60,
  async run({ pool, log }) {
    const { error, ...removed } = await runRetention(pool);
    // The run is recorded either way; a failure shows on the console and must also alert.
    if (error) throw new Error(`retention run failed: ${error}`);
    const total = Object.values(removed).reduce((a, b) => a + b, 0);
    log('info', 'retention run', { total, ...removed });
  },
};

import { computePredictions, workspacesWithOrders } from '@nudgely/db';
import { IST_OFFSET_MINUTES } from '../cron';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/** Customer predictions for one workspace (C6): value, churn risk, next order date. */
export const predictionsCompute = defineTask<{ workspaceId: string }>({
  name: 'predictions-compute',
  queue: 'segments',
  retries: 2,
  concurrencyKey: (p) => p.workspaceId,
  idempotencyKey: (p) => `predictions-compute:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log }) {
    const r = await computePredictions(pool, p.workspaceId);
    log('info', 'predictions computed', {
      workspaceId: p.workspaceId,
      model: r.run.model,
      customers: r.run.customers,
      contactsChanged: r.contactsChanged,
      churnEvents: r.churnEvents,
      dueEvents: r.dueEvents,
      segmentsRefreshed: r.segmentsRefreshed,
      ms: r.run.durationMs,
    });
  },
});

/**
 * Nightly at 03:15 IST, after RFM (02:30) has reconciled order totals. Order-due reminders
 * go out in the morning once journeys pick the events up (quiet hours apply).
 */
export const predictionsNightly: ScheduleDef = {
  name: 'predictions-nightly',
  cron: '15 3 * * *',
  offsetMinutes: IST_OFFSET_MINUTES,
  catchUpMinutes: 12 * 60,
  async run({ pool, enqueue, log }) {
    let after: string | null = null;
    let total = 0;
    for (;;) {
      const ids: string[] = await workspacesWithOrders(pool, after, 500);
      for (const workspaceId of ids) enqueue(predictionsCompute, { workspaceId });
      total += ids.length;
      if (ids.length < 500) break;
      after = ids[ids.length - 1]!;
    }
    log('info', 'predictions nightly queued', { workspaces: total });
  },
};

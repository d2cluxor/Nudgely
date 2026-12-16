import { computeRfm, workspacesWithOrders } from '@nudgely/db';
import { IST_OFFSET_MINUTES } from '../cron';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/** RFM scores for one workspace (FR-SEG-004), then refresh of segments that use them. */
export const rfmCompute = defineTask<{ workspaceId: string }>({
  name: 'rfm-compute',
  queue: 'segments',
  retries: 2,
  concurrencyKey: (p) => p.workspaceId,
  idempotencyKey: (p) => `rfm-compute:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log }) {
    const r = await computeRfm(pool, p.workspaceId);
    log('info', 'rfm computed', {
      workspaceId: p.workspaceId,
      customers: r.snapshot.customers,
      contactsChanged: r.contactsChanged,
      statsChanged: r.statsChanged,
      segmentsRefreshed: r.segmentsRefreshed,
      ms: r.snapshot.durationMs,
    });
  },
});

/** Nightly at 02:30 IST (quiet hours for Indian stores): queue every workspace with orders. */
export const rfmNightly: ScheduleDef = {
  name: 'rfm-nightly',
  cron: '30 2 * * *',
  offsetMinutes: IST_OFFSET_MINUTES,
  catchUpMinutes: 12 * 60,
  async run({ pool, enqueue, log }) {
    let after: string | null = null;
    let total = 0;
    for (;;) {
      const ids: string[] = await workspacesWithOrders(pool, after, 500);
      for (const workspaceId of ids) enqueue(rfmCompute, { workspaceId });
      total += ids.length;
      if (ids.length < 500) break;
      after = ids[ids.length - 1]!;
    }
    log('info', 'rfm nightly queued', { workspaces: total });
  },
};

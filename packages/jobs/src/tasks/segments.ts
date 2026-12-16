import { dueSegments, refreshSegmentAsSystem } from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/** `segment-compute` in doc 04 §7: recompute one dynamic segment's members. */
export const segmentRefresh = defineTask<{ workspaceId: string; segmentId: string }>({
  name: 'segment-refresh',
  queue: 'segments',
  retries: 2,
  concurrencyKey: (p) => p.segmentId,
  idempotencyKey: (p) => `segment-refresh:${p.segmentId}`,
  parse: uuidPayload('workspaceId', 'segmentId'),
  async run(p, { pool, log }) {
    const started = Date.now();
    const members = await refreshSegmentAsSystem(pool, p.workspaceId, p.segmentId);
    log('info', members === null ? 'segment skipped' : 'segment refreshed', {
      workspaceId: p.workspaceId,
      segmentId: p.segmentId,
      members,
      ms: Date.now() - started,
    });
  },
});

/** Every 5 minutes: queue the dynamic segments whose refresh_minutes (min 15) have passed. */
export const segmentsDueSweep: ScheduleDef = {
  name: 'segments-due-sweep',
  cron: '*/5 * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 10,
  async run({ pool, enqueue, log }) {
    const due = await dueSegments(pool, 500);
    for (const d of due) enqueue(segmentRefresh, d);
    if (due.length) log('info', 'segments due', { count: due.length });
  },
};

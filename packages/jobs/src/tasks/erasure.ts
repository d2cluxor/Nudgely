import { runPendingErasures, workspacesWithPendingErasures } from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/** `erase-contact` in doc 10 §18.3: run one workspace's ready erasure requests. */
export const erasuresRun = defineTask<{ workspaceId: string }>({
  name: 'erasures-run',
  queue: 'privacy',
  retries: 5,
  concurrencyKey: (p) => p.workspaceId,
  idempotencyKey: (p) => `erasures:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log }) {
    const done = await runPendingErasures(pool, p.workspaceId);
    // Counts only: an erasure log line never names the person.
    if (done)
      log('info', 'erasure requests completed', { workspaceId: p.workspaceId, count: done });
  },
});

/** Every 10 minutes: Shopify redact requests and approved requests that did not finish. */
export const erasuresSweep: ScheduleDef = {
  name: 'erasures-sweep',
  cron: '*/10 * * * *',
  offsetMinutes: 3,
  catchUpMinutes: 60,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithPendingErasures(pool, 500))
      enqueue(erasuresRun, { workspaceId });
  },
};

import { runMoveInJobs, runQueuedExports, workspacesWithExportImportWork } from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/** E8: build queued segment exports, delete expired export files, process move-in uploads. */
export const exportImportRun = defineTask<{ workspaceId: string }>({
  name: 'export-import-run',
  queue: 'privacy',
  retries: 3,
  concurrencyKey: (p) => p.workspaceId,
  idempotencyKey: (p) => `export-import:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    const built = await runQueuedExports(pool, p.workspaceId);
    // Move-in contacts and chats need the identity hasher (phone matching).
    const imported = services.hasher
      ? await runMoveInJobs(pool, p.workspaceId, services.hasher)
      : 0;
    if (!services.hasher)
      log('warn', 'export-import-run has no identity hasher; move-in files wait', {
        workspaceId: p.workspaceId,
      });
    // Counts only: never names a contact.
    if (built || imported)
      log('info', 'exports and move-in files processed', {
        workspaceId: p.workspaceId,
        built,
        imported,
      });
  },
});

/** Every minute, so a queued export or upload starts quickly. */
export const exportImportSweep: ScheduleDef = {
  name: 'export-import-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 10,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithExportImportWork(pool, 500))
      enqueue(exportImportRun, { workspaceId });
  },
};

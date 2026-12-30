import { applyPopupSignups, workspacesWithPendingPopupSignups } from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/**
 * `popups-apply` (G7): sign-ups from website pop-ups become contacts with their tag, consent
 * (or a double opt-in message) and back-in-stock requests. Phone and email leave the sign-up row.
 */
export const popupsApply = defineTask<{ workspaceId: string }>({
  name: 'popups-apply',
  queue: 'default',
  retries: 3,
  concurrencyKey: (p) => p.workspaceId,
  idempotencyKey: (p) => `popups-apply:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    if (!services.hasher) {
      log('warn', 'popups-apply needs the identity key; sign-ups wait', {
        workspaceId: p.workspaceId,
      });
      return;
    }
    const r = await applyPopupSignups(pool, services.hasher, p.workspaceId);
    if (r.applied || r.awaiting || r.failed)
      log('info', 'pop-up sign-ups applied', { workspaceId: p.workspaceId, ...r });
  },
});

/** Every minute: brands with pop-up sign-ups waiting. */
export const popupsSweep: ScheduleDef = {
  name: 'popups-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithPendingPopupSignups(pool, 500))
      enqueue(popupsApply, { workspaceId });
  },
};

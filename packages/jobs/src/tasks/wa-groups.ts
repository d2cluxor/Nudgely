import { whatsAppGroupsProviderFor } from '@nudgely/adapters';
import { runWaGroupOps, workspacesWithWaGroupWork } from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/**
 * `wa-groups-work` (H3): WhatsApp Groups API calls waiting for a brand: create, settings,
 * picture, invite link reset, removals, join decisions, posts and deletes. Retries with backoff;
 * Meta's answers come back as webhooks (processWhatsAppEvents).
 */
export const waGroupsWork = defineTask<{ workspaceId: string }>({
  name: 'wa-groups-work',
  queue: 'default',
  retries: 2,
  concurrencyKey: (p) => p.workspaceId,
  idempotencyKey: (p) => `wa-groups-work:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    if (!services.vault) {
      log('warn', 'wa-groups-work needs the credential vault; group work waits', {
        workspaceId: p.workspaceId,
      });
      return;
    }
    const r = await runWaGroupOps(pool, p.workspaceId, {
      vault: services.vault,
      providerFor: whatsAppGroupsProviderFor,
    });
    if (r.done || r.failed || r.retrying)
      log('info', 'whatsapp group work', { workspaceId: p.workspaceId, ...r });
  },
});

/** Every minute: brands with group work due. */
export const waGroupsSweep: ScheduleDef = {
  name: 'wa-groups-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithWaGroupWork(pool, 500))
      enqueue(waGroupsWork, { workspaceId });
  },
};

import { processIntegrationEvents, workspacesWithPendingIntegrationEvents } from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/**
 * App webhooks stored by the ingress (migration 071): Shiprocket delivery updates, GoKwik and
 * Shopflo abandoned carts, Judge.me reviews. Matching, dedupe and the domain events that start
 * journeys happen in @nudgely/db's processIntegrationEvents.
 */
export const integrationEventsProcess = defineTask<{ workspaceId: string }>({
  name: 'integration-events-process',
  queue: 'commerce',
  retries: 3,
  concurrencyKey: (p) => `int:${p.workspaceId}`,
  idempotencyKey: (p) => `integration-events:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    // Abandoned carts can create contacts, which needs the identity hasher.
    if (!services.hasher)
      throw new Error('integration-events-process needs the identity hasher (key provider)');
    const r = await processIntegrationEvents(pool, services.hasher, p.workspaceId);
    const total = Object.values(r).reduce((a, b) => a + b, 0);
    if (total)
      log(r.failed || r.rejected ? 'warn' : 'info', 'integration events processed', {
        workspaceId: p.workspaceId,
        ...r,
      });
  },
});

export const integrationEventsSweep: ScheduleDef = {
  name: 'integration-events-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithPendingIntegrationEvents(pool, 1000))
      enqueue(integrationEventsProcess, { workspaceId });
  },
};

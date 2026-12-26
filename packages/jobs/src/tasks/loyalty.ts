import { processLoyaltyEvents, workspacesWithPendingLoyaltyEvents } from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/**
 * Nector webhooks stored by the ingress (migration 070): the secret header is checked, points,
 * tier and referral link are kept on the contact, and loyalty events become domain events that
 * the journeys sweep turns into messages.
 */
export const loyaltyEventsProcess = defineTask<{ workspaceId: string }>({
  name: 'loyalty-events-process',
  queue: 'commerce',
  retries: 3,
  concurrencyKey: (p) => `loy:${p.workspaceId}`,
  idempotencyKey: (p) => `loyalty-events:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log }) {
    const r = await processLoyaltyEvents(pool, p.workspaceId);
    const total = Object.values(r).reduce((a, b) => a + b, 0);
    if (total)
      log(r.failed || r.rejected ? 'warn' : 'info', 'loyalty events processed', {
        workspaceId: p.workspaceId,
        ...r,
      });
  },
});

export const loyaltyEventsSweep: ScheduleDef = {
  name: 'loyalty-events-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithPendingLoyaltyEvents(pool, 1000))
      enqueue(loyaltyEventsProcess, { workspaceId });
  },
};

import {
  deliverDueWebhooks,
  fanOutWebhookEvents,
  workspacesWithWebhookWork,
  type WebhookTransport,
} from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';
import { httpsWebhookTransport } from './webhook-transport';

let defaultTransport: WebhookTransport | null = null;

/**
 * `webhooks-deliver` (doc 06 §6): turn the workspace's new domain events into deliveries, then
 * send what is due. Retries are rows with a `next_attempt_at`, picked up by the minute sweep, so
 * a failing receiver never holds a worker slot.
 */
export const webhooksDeliver = defineTask<{ workspaceId: string }>({
  name: 'webhooks-deliver',
  queue: 'webhooks',
  retries: 3,
  concurrencyKey: (p) => p.workspaceId,
  idempotencyKey: (p) => `webhooks-deliver:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, enqueue, services }) {
    if (!services.vault)
      throw new Error('webhooks-deliver needs the credential vault (set the key provider env)');
    const transport =
      services.webhookTransport ??
      (defaultTransport ??= httpsWebhookTransport({
        allowPrivate: process.env.WEBHOOKS_ALLOW_PRIVATE_NETWORK === '1',
      }));
    const started = Date.now();
    const f = await fanOutWebhookEvents(pool, p.workspaceId, 500);
    const d = await deliverDueWebhooks(pool, p.workspaceId, services.vault, transport, {
      limit: 100,
    });
    if (f.events === 500 || d.attempted === 100) enqueue(webhooksDeliver, p, { delayMs: 1000 });
    if (f.deliveries || d.attempted)
      log('info', 'webhooks delivered', {
        workspaceId: p.workspaceId,
        events: f.events,
        queued: f.deliveries,
        ...d,
        ms: Date.now() - started,
      });
  },
});

/** Every minute: workspaces with events to fan out, deliveries due, or a lost lease. */
export const webhooksSweep: ScheduleDef = {
  name: 'webhooks-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithWebhookWork(pool, 1000))
      enqueue(webhooksDeliver, { workspaceId });
  },
};

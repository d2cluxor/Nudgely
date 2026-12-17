import {
  ABANDON_AFTER_MINUTES,
  abandonCheckouts,
  processShopifyEvents,
  workspacesWithCheckoutsToAbandon,
  workspacesWithPendingShopify,
} from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';
import { journeysAdvance } from './journeys';

/** `normalize-inbound` for Shopify (doc 04 §7): one workspace's pending webhooks, oldest first. */
export const shopifyEventsProcess = defineTask<{ workspaceId: string }>({
  name: 'shopify-events-process',
  queue: 'commerce',
  retries: 3,
  concurrencyKey: (p) => p.workspaceId,
  idempotencyKey: (p) => `shopify-events:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services, enqueue }) {
    if (!services.hasher)
      throw new Error('shopify-events-process needs the identity hasher (key provider)');
    const started = Date.now();
    const total = { processed: 0, ignored: 0, failed: 0 };
    // Stay within one minute so the next sweep can pick the workspace up again.
    while (Date.now() - started < 50_000) {
      const r = await processShopifyEvents(pool, services.hasher, p.workspaceId, 200);
      total.processed += r.processed;
      total.ignored += r.ignored;
      total.failed += r.failed;
      if (r.processed + r.ignored + r.failed < 200) break;
      if (Date.now() - started >= 50_000) enqueue(shopifyEventsProcess, p, { delayMs: 1000 });
    }
    // New orders and carts may start or end journeys: look now rather than at the next sweep.
    if (total.processed) enqueue(journeysAdvance, { workspaceId: p.workspaceId });
    if (total.processed + total.ignored + total.failed)
      log(total.failed ? 'warn' : 'info', 'shopify events processed', {
        workspaceId: p.workspaceId,
        ...total,
      });
  },
});

export const checkoutsAbandon = defineTask<{ workspaceId: string }>({
  name: 'checkouts-abandon',
  queue: 'commerce',
  retries: 3,
  concurrencyKey: (p) => p.workspaceId,
  idempotencyKey: (p) => `checkouts-abandon:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, enqueue }) {
    const r = await abandonCheckouts(pool, p.workspaceId, ABANDON_AFTER_MINUTES);
    if (r.abandoned + r.completed) enqueue(journeysAdvance, { workspaceId: p.workspaceId });
    if (r.abandoned + r.completed)
      log('info', 'checkouts closed', { workspaceId: p.workspaceId, ...r });
  },
});

/** Every minute: workspaces with webhooks waiting (or failures due for a retry). */
export const shopifyEventsSweep: ScheduleDef = {
  name: 'shopify-events-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithPendingShopify(pool, 1000))
      enqueue(shopifyEventsProcess, { workspaceId });
  },
};

/** Every minute (doc 08 §6 sweeper): checkouts quiet for the abandonment delay. */
export const checkoutsAbandonSweep: ScheduleDef = {
  name: 'checkouts-abandon-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithCheckoutsToAbandon(
      pool,
      ABANDON_AFTER_MINUTES,
      1000,
    ))
      enqueue(checkoutsAbandon, { workspaceId });
  },
};

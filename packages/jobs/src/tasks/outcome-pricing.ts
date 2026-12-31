import { platformBillingFromEnv, shopifyClient } from '@nudgely/adapters';
import { outcomeWorkspaces, runOutcomeBilling } from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';
import { emailBillingNotices } from './fair-billing';

/**
 * Outcome-based pricing (H5, migration 108):
 * `outcome-billing` rebuilds a brand's draft statements, finalises a month 15 days after it ends
 * (GST invoice, or a Shopify usage charge; a Nudgely GST invoice when Shopify can no longer charge
 * it, migration 115), extends the plan's paid-through date while nothing is
 * overdue, and issues credit notes for disputes staff accepted. Final statements and credits are
 * emailed to the brand's owners, admins and billing contacts.
 */
export const outcomeBilling = defineTask<{ workspaceId: string }>({
  name: 'outcome-billing',
  queue: 'default',
  retries: 2,
  concurrencyKey: (p) => `billing:${p.workspaceId}`,
  idempotencyKey: (p) => `outcome-billing:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    const { supplier } = platformBillingFromEnv();
    const r = await runOutcomeBilling(pool, p.workspaceId, {
      supplier,
      shopify: services.vault ? { api: shopifyClient(), vault: services.vault } : null,
    });
    if (r.notices.length) await emailBillingNotices(pool, p.workspaceId, r.notices, services, log);
    if (r.finalised || r.credited || r.charged || r.fallbacks)
      log('info', 'outcome billing', {
        workspaceId: p.workspaceId,
        built: r.built,
        finalised: r.finalised,
        credited: r.credited,
        charged: r.charged,
        fallbacks: r.fallbacks,
      });
  },
});

/** Daily, early morning India time: every brand with an outcome plan or an open statement. */
export const outcomeBillingSweep: ScheduleDef = {
  name: 'outcome-billing-sweep',
  cron: '47 0 * * *',
  offsetMinutes: 0,
  catchUpMinutes: 1440,
  async run({ pool, enqueue }) {
    for (const workspaceId of await outcomeWorkspaces(pool, 2000))
      enqueue(outcomeBilling, { workspaceId });
  },
};

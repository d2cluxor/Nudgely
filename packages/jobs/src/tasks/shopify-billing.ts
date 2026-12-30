import { shopifyClient } from '@nudgely/adapters';
import { shopifyManagedPricingOptions } from '@nudgely/core';
import { confirmShopifyBilling, workspacesWithShopifyBillingDue } from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/**
 * `shopify-billing-check`: asks Shopify about a workspace's plan charges (approved, cancelled,
 * frozen, or renewed for another 30 days) and updates the plan to match.
 */
export const shopifyBillingCheck = defineTask<{ workspaceId: string }>({
  name: 'shopify-billing-check',
  queue: 'default',
  retries: 2,
  concurrencyKey: (p) => `billing:${p.workspaceId}`,
  idempotencyKey: (p) => `shopify-billing:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    if (!services.vault) throw new Error('shopify-billing-check needs the credential vault');
    const managed = shopifyManagedPricingOptions(process.env);
    const r = await confirmShopifyBilling(pool, services.vault, p.workspaceId, shopifyClient(), {
      ...(managed ? { managed } : {}),
    });
    if (r !== 'pending')
      log('info', 'shopify billing checked', { workspaceId: p.workspaceId, result: r });
  },
});

/** Every 10 minutes: charges just approved, webhooks received and 30-day periods rolling over. */
export const shopifyBillingSweep: ScheduleDef = {
  name: 'shopify-billing-sweep',
  cron: '*/10 * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 30,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithShopifyBillingDue(pool, 500))
      enqueue(shopifyBillingCheck, { workspaceId });
  },
};

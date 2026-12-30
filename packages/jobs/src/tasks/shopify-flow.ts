import { shopifyClient } from '@nudgely/adapters';
import { ProviderError } from '@nudgely/core/ports';
import {
  collectFlowTriggers,
  dueFlowTriggers,
  markFlowTrigger,
  shopifyFlowAccount,
  shopifyFlowWorkspaces,
} from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';
import { appBaseUrl } from './release-notes';

/**
 * `shopify-flow-triggers` (A5): reads new opt-ins, failed WhatsApp messages and AI handovers into
 * the Flow outbox, then sends what is due to Shopify with flowTriggerReceive. Workflows that use
 * our triggers then run in the merchant's Shopify Flow. A shop that never added such a workflow
 * still accepts the call (Shopify drops it), so nothing is configured on our side.
 */
export const shopifyFlowTriggers = defineTask<{ workspaceId: string }>({
  name: 'shopify-flow-triggers',
  queue: 'commerce',
  retries: 1,
  concurrencyKey: (p) => `shopify-flow:${p.workspaceId}`,
  idempotencyKey: (p) => `shopify-flow:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    if (!services.vault) throw new Error('shopify-flow-triggers needs the credential vault');
    await collectFlowTriggers(pool, p.workspaceId, { appBaseUrl: appBaseUrl() });
    const due = await dueFlowTriggers(pool, p.workspaceId, 50);
    if (!due.length) return;
    const acct = await shopifyFlowAccount(pool, services.vault, p.workspaceId);
    if (!acct) return;
    const client = shopifyClient();
    let sent = 0;
    for (const t of due) {
      try {
        await client.flowTriggerReceive(acct.shop, acct.token, t.handle, t.payload);
        await markFlowTrigger(pool, p.workspaceId, t.id, null);
        sent++;
      } catch (err) {
        const pe = err instanceof ProviderError ? err : null;
        await markFlowTrigger(
          pool,
          p.workspaceId,
          t.id,
          pe ? `${pe.kind}: ${pe.providerCode ?? ''}` : 'error',
          pe ? pe.retryable : true,
        );
        // A revoked token or an outage: stop this pass, the next sweep retries.
        if (!pe || pe.retryable || pe.kind === 'auth_expired') break;
      }
    }
    if (sent) log('info', 'shopify flow triggers sent', { workspaceId: p.workspaceId, sent });
  },
});

/** Every minute: every brand with a live Shopify store. */
export const shopifyFlowSweep: ScheduleDef = {
  name: 'shopify-flow-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const workspaceId of await shopifyFlowWorkspaces(pool, 2000))
      enqueue(shopifyFlowTriggers, { workspaceId });
  },
};

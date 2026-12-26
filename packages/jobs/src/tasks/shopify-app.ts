import { shopifyClient, type ShopifyAdminClient } from '@nudgely/adapters';
import { ProviderError } from '@nudgely/core/ports';
import {
  advanceBackfill,
  advanceReconcile,
  beginReconcile,
  claimShopifySync,
  completeOrderAction,
  ingestSyncRecords,
  markShopifyAuthFailed,
  nextBackfillResource,
  pendingOrderActions,
  saveShopifySync,
  shopifyStoresWithWork,
  type SyncAccount,
  type SyncState,
} from '@nudgely/db';
import { defineTask, uuidPayload, type Logger, type ScheduleDef } from '../task';
import { shopifyEventsProcess } from './shopify';

/** Time one run may spend paging before it saves and lets the next sweep continue. */
const BUDGET_MS = 45_000;

/**
 * One pass over a real Shopify store (FR-SHOP-005/006/010):
 *  1. write-back — order tags for COD outcomes, "mark as paid" for paid payment links;
 *  2. backfill — products, customers, then orders of the last 365 days, page by page;
 *  3. reconcile — every 15 minutes, everything changed since the last pass (missed webhooks).
 * Records go into inbound_events and `shopify-events-process` applies them.
 */
export const shopifyStoreSync = defineTask<{ workspaceId: string; storeId: string }>({
  name: 'shopify-store-sync',
  queue: 'commerce',
  retries: 1,
  concurrencyKey: (p) => `shopify-sync:${p.storeId}`,
  idempotencyKey: (p) => `shopify-sync:${p.storeId}`,
  parse: uuidPayload('workspaceId', 'storeId'),
  async run(p, { pool, log, enqueue, services }) {
    if (!services.vault) throw new Error('shopify-store-sync needs the credential vault');
    const acct = await claimShopifySync(pool, services.vault, p.workspaceId, p.storeId);
    if (!acct) return;
    const client = shopifyClient();
    const started = Date.now();
    let state = acct.state;
    let ingested = 0;
    try {
      const written = await writeBack(pool, p.workspaceId, acct, client, log);
      state = await syncPages(
        acct,
        state,
        client,
        started,
        async (resource, records) => {
          const r = await ingestSyncRecords(pool, p.workspaceId, resource, records);
          ingested += r.accepted;
        },
        (s) => saveShopifySync(pool, p.workspaceId, p.storeId, s),
      );
      await saveShopifySync(pool, p.workspaceId, p.storeId, state, { release: true, synced: true });
      if (ingested || written)
        log('info', 'shopify store synced', {
          workspaceId: p.workspaceId,
          storeId: p.storeId,
          phase: state.phase,
          ingested,
          written,
        });
    } catch (err) {
      const kind = err instanceof ProviderError ? err.kind : 'unknown';
      const reason = err instanceof Error ? err.message.slice(0, 200) : 'error';
      if (kind === 'auth_expired') {
        await markShopifyAuthFailed(
          pool,
          p.workspaceId,
          p.storeId,
          state,
          'Shopify refused our access. Reconnect the store from the Store page.',
        );
      } else {
        await saveShopifySync(
          pool,
          p.workspaceId,
          p.storeId,
          { ...state, lastError: reason, lastErrorAt: new Date().toISOString() },
          { release: true },
        );
      }
      log('warn', 'shopify store sync failed', {
        workspaceId: p.workspaceId,
        storeId: p.storeId,
        kind,
        reason,
      });
    } finally {
      if (ingested) enqueue(shopifyEventsProcess, { workspaceId: p.workspaceId });
    }
  },
});

type Ingest = (
  resource: 'products' | 'customers' | 'orders',
  records: Array<Record<string, unknown>>,
) => Promise<void>;

/** Backfill or reconcile pages until done or out of time; progress is saved after every page. */
export async function syncPages(
  acct: SyncAccount,
  initial: SyncState,
  client: ShopifyAdminClient,
  started: number,
  ingest: Ingest,
  save: (s: SyncState) => Promise<void>,
  budgetMs = BUDGET_MS,
): Promise<SyncState> {
  let state = initial;
  while (Date.now() - started < budgetMs) {
    if (state.phase === 'backfill') {
      const resource = nextBackfillResource(state);
      if (!resource) break;
      const page = await client.page(acct.shop, acct.token, resource, {
        after: state.resources[resource].cursor,
        since: new Date(state.since),
      });
      await ingest(resource, page.records);
      state = advanceBackfill(state, resource, { count: page.records.length, next: page.next });
    } else {
      const due =
        state.reconcile ||
        (state.nextReconcileAt && Date.parse(state.nextReconcileAt) <= Date.now());
      if (!due) break;
      state = beginReconcile(state);
      const r = state.reconcile!;
      const page = await client.page(acct.shop, acct.token, r.resource, {
        after: r.cursor,
        since: new Date(r.since),
      });
      await ingest(r.resource, page.records);
      state = advanceReconcile(state, page.next);
    }
    await save(state);
  }
  return state;
}

async function writeBack(
  pool: Parameters<typeof pendingOrderActions>[0],
  workspaceId: string,
  acct: SyncAccount,
  client: ShopifyAdminClient,
  log: Logger,
): Promise<number> {
  let done = 0;
  for (const a of await pendingOrderActions(pool, workspaceId, acct.storeId)) {
    try {
      if (a.kind === 'tag' || a.kind === 'risk_tag') {
        if (a.tag) await client.tagOrder(acct.shop, acct.token, a.orderExternalId, [a.tag]);
      } else {
        await client.markOrderPaid(acct.shop, acct.token, a.orderExternalId);
      }
      await completeOrderAction(pool, workspaceId, a);
      done++;
    } catch (err) {
      // Lost access or Shopify down: stop and retry on the next pass. A refusal for this one
      // order (deleted, archived) is recorded and not retried.
      if (err instanceof ProviderError && err.kind === 'bad_request') {
        await completeOrderAction(pool, workspaceId, a, err.message);
        log('warn', 'shopify order write-back refused', {
          workspaceId,
          order: a.orderExternalId,
          kind: a.kind,
          reason: err.message,
        });
        continue;
      }
      throw err;
    }
  }
  return done;
}

export const shopifyStoresSweep: ScheduleDef = {
  name: 'shopify-stores-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    if (!shopifyClient().configured) return;
    for (const w of await shopifyStoresWithWork(pool, 500)) enqueue(shopifyStoreSync, w);
  },
};

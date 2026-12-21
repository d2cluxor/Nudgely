import type { ShopifyAdminClient } from '@nudgely/adapters';
import { readSyncState, type SyncAccount, type SyncState } from '@nudgely/db';
import { describe, expect, it } from 'vitest';
import { syncPages } from './tasks/shopify-app';

/** A fake Admin client: two pages of orders, one of everything else. */
function fakeClient(calls: string[]): ShopifyAdminClient {
  return {
    async page(
      _shop: string,
      _token: string,
      resource: string,
      opts: { after?: string | null; since?: Date | null },
    ) {
      calls.push(`${resource}:${opts.after ?? '-'}:${opts.since ? 'since' : 'all'}`);
      if (resource === 'orders' && !opts.after)
        return { records: [{ admin_graphql_api_id: 'gid://shopify/Order/1' }], next: 'c2' };
      return { records: [{ admin_graphql_api_id: `gid://shopify/X/${resource}` }], next: null };
    },
  } as unknown as ShopifyAdminClient;
}

const acct = (state: SyncState): SyncAccount => ({
  storeId: 's',
  shop: 'a.myshopify.com',
  token: 't',
  state,
});

describe('syncPages', () => {
  it('backfills products → customers → orders, then goes live with a reconcile scheduled', async () => {
    const calls: string[] = [];
    const saved: SyncState[] = [];
    const ingested: string[] = [];
    const start = readSyncState({
      phase: 'backfill',
      since: new Date(Date.now() - 1000).toISOString(),
      backfillStartedAt: new Date().toISOString(),
    });
    const s = await syncPages(
      acct(start),
      start,
      fakeClient(calls),
      Date.now(),
      async (r, recs) => void ingested.push(`${r}:${recs.length}`),
      async (x) => void saved.push(x),
    );
    expect(calls).toEqual([
      'products:-:since',
      'customers:-:since',
      'orders:-:since',
      'orders:c2:since',
    ]);
    expect(ingested).toEqual(['products:1', 'customers:1', 'orders:1', 'orders:1']);
    expect(saved).toHaveLength(4);
    expect(s.phase).toBe('live');
    expect(s.resources.orders.count).toBe(2);
    expect(Date.parse(s.nextReconcileAt!)).toBeGreaterThan(Date.now());
  });

  it('reconciles every resource once when due, and stops when not due', async () => {
    const calls: string[] = [];
    const live = readSyncState({
      phase: 'live',
      reconcileFrom: new Date(Date.now() - 3600_000).toISOString(),
      nextReconcileAt: new Date(Date.now() - 1000).toISOString(),
    });
    const s = await syncPages(
      acct(live),
      live,
      fakeClient(calls),
      Date.now(),
      async () => {},
      async () => {},
    );
    expect(calls).toEqual([
      'products:-:since',
      'customers:-:since',
      'orders:-:since',
      'orders:c2:since',
    ]);
    expect(s.reconcile).toBeNull();
    expect(Date.parse(s.reconcileFrom!)).toBeGreaterThan(Date.now() - 5000);
    const again: string[] = [];
    await syncPages(
      acct(s),
      s,
      fakeClient(again),
      Date.now(),
      async () => {},
      async () => {},
    );
    expect(again).toEqual([]);
  });

  it('stops when the time budget is spent, keeping the cursor', async () => {
    const live = readSyncState({ phase: 'live', nextReconcileAt: new Date(0).toISOString() });
    const s = await syncPages(
      acct(live),
      live,
      fakeClient([]),
      Date.now() - 100_000,
      async () => {},
      async () => {},
    );
    expect(s).toEqual(live);
  });
});

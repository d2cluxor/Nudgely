import {
  contextForAccount,
  fetchCatalogProducts,
  isSandbox,
  whatsAppProviderFor,
} from '@nudgely/adapters';
import { ProviderError } from '@nudgely/core/ports';
import {
  catalogsDueForSync,
  recordCatalogSyncError,
  sendAccount,
  storeCatalogProducts,
} from '@nudgely/db';
import { defineTask, type ScheduleDef } from '../task';

const NO_CREDENTIALS = {
  use: () => Promise.reject(new ProviderError('auth_expired', false, 'token_missing')),
};

/** Copy a linked catalog's approved products, so the inbox can search and send them. */
export const catalogSync = defineTask<{
  workspaceId: string;
  accountId: string;
  catalogId: string;
  provider: string;
}>({
  name: 'catalog-sync',
  queue: 'analytics',
  retries: 1,
  concurrencyKey: (p) => p.accountId,
  idempotencyKey: (p) => `catalog-sync:${p.accountId}`,
  parse: (raw) => {
    const o = (raw ?? {}) as Record<string, unknown>;
    const uuid = /^[0-9a-f-]{36}$/i;
    if (
      typeof o.workspaceId !== 'string' ||
      !uuid.test(o.workspaceId) ||
      typeof o.accountId !== 'string' ||
      !uuid.test(o.accountId) ||
      typeof o.catalogId !== 'string' ||
      !/^\d{1,30}$/.test(o.catalogId) ||
      typeof o.provider !== 'string'
    )
      throw new Error('bad catalog-sync payload');
    return {
      workspaceId: o.workspaceId,
      accountId: o.accountId,
      catalogId: o.catalogId,
      provider: o.provider,
    };
  },
  async run(p, { pool, log, services }) {
    const startedAt = new Date();
    try {
      let ctx;
      if (isSandbox(p.provider))
        ctx = {
          workspaceId: p.workspaceId,
          channelAccountId: p.accountId,
          requestId: crypto.randomUUID(),
          credentials: NO_CREDENTIALS,
        };
      else {
        if (!services.vault) throw new Error('catalog-sync needs the credential vault');
        const a = await sendAccount(pool, services.vault, p.workspaceId, p.accountId);
        if (!a) return;
        ctx = contextForAccount(p.workspaceId, a);
      }
      const r = await fetchCatalogProducts(whatsAppProviderFor(p.provider), ctx, p.catalogId);
      const n = await storeCatalogProducts(pool, p.workspaceId, p.accountId, p.catalogId, r.items, {
        complete: r.complete,
        startedAt,
      });
      log('info', 'catalog synced', {
        workspaceId: p.workspaceId,
        accountId: p.accountId,
        products: n,
      });
    } catch (err) {
      const kind = err instanceof ProviderError ? err.kind : 'unknown';
      await recordCatalogSyncError(
        pool,
        p.workspaceId,
        p.accountId,
        kind === 'auth_expired'
          ? 'Meta refused access to the catalog. Check the app has catalog permission.'
          : 'Could not read the catalog from Meta. It will be tried again.',
      );
      log('warn', 'catalog sync failed', {
        workspaceId: p.workspaceId,
        accountId: p.accountId,
        kind,
      });
    }
  },
});

export const catalogSyncSweep: ScheduleDef = {
  name: 'catalog-sync-sweep',
  cron: '*/15 * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 30,
  async run({ pool, enqueue }) {
    for (const c of await catalogsDueForSync(pool, 200)) enqueue(catalogSync, c);
  },
};

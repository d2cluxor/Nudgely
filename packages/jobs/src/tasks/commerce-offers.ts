import { SandboxDiscountProvider, shopifyClient } from '@nudgely/adapters';
import {
  learnReplenishmentIntervals,
  poolShopifyAccess,
  rebuildProductPairs,
  runReorderSweep,
  syncDiscountPools,
  workspacesWithDuePools,
  workspacesWithOrders,
  type DiscountProviderFor,
} from '@nudgely/db';
import { IST_OFFSET_MINUTES } from '../cron';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';
import { journeysAdvance } from './journeys';

/**
 * G2–G4 worker jobs: fill code pools through Shopify (every minute while there is work),
 * reorder reminders (hourly), and nightly learning (replenishment intervals, bought-together
 * pairs).
 */
const sandbox = new SandboxDiscountProvider();

export const discountPoolsSync = defineTask<{ workspaceId: string }>({
  name: 'discount-pools-sync',
  queue: 'commerce',
  retries: 1,
  concurrencyKey: (p) => `discount-pools:${p.workspaceId}`,
  idempotencyKey: (p) => `discount-pools:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    const client = shopifyClient();
    const providerFor: DiscountProviderFor = async ({ storeId, sandbox: isSandbox }) => {
      // The test store, or a local run without Shopify keys: codes are made locally.
      if (isSandbox || !client.configured) return sandbox;
      if (!storeId || !services.vault) return null;
      const access = await poolShopifyAccess(pool, services.vault, p.workspaceId, storeId);
      return access ? client.discountProvider(access.shop, access.token) : null;
    };
    const r = await syncDiscountPools(pool, p.workspaceId, providerFor);
    if (r.created + r.codesQueued + r.codesReady + r.codesFailed + r.errors)
      log(r.errors ? 'warn' : 'info', 'discount pools synced', {
        workspaceId: p.workspaceId,
        ...r,
      });
  },
});

export const discountPoolsSweep: ScheduleDef = {
  name: 'discount-pools-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithDuePools(pool, 1000))
      enqueue(discountPoolsSync, { workspaceId });
  },
};

export const reorderRemindersRun = defineTask<{ workspaceId: string }>({
  name: 'reorder-reminders-run',
  queue: 'journeys',
  retries: 2,
  concurrencyKey: (p) => `reorder:${p.workspaceId}`,
  idempotencyKey: (p) => `reorder:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, enqueue }) {
    const r = await runReorderSweep(pool, p.workspaceId);
    if (r.raised) enqueue(journeysAdvance, { workspaceId: p.workspaceId });
    if (r.scheduled + r.raised + r.skipped)
      log('info', 'reorder reminders', { workspaceId: p.workspaceId, ...r });
  },
});

async function eachWorkspaceWithOrders(
  pool: Parameters<typeof workspacesWithOrders>[0],
  fn: (id: string) => void,
): Promise<number> {
  let after: string | null = null;
  let total = 0;
  for (;;) {
    const ids: string[] = await workspacesWithOrders(pool, after, 500);
    ids.forEach(fn);
    total += ids.length;
    if (ids.length < 500) return total;
    after = ids[ids.length - 1]!;
  }
}

/** Hourly at :20 (reminders are raised for "today" in India time; quiet hours apply when sending). */
export const reorderRemindersSweep: ScheduleDef = {
  name: 'reorder-reminders-sweep',
  cron: '20 * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 120,
  async run({ pool, enqueue }) {
    await eachWorkspaceWithOrders(pool, (workspaceId) =>
      enqueue(reorderRemindersRun, { workspaceId }),
    );
  },
};

export const commerceLearn = defineTask<{ workspaceId: string }>({
  name: 'commerce-learn',
  queue: 'segments',
  retries: 2,
  concurrencyKey: (p) => `commerce-learn:${p.workspaceId}`,
  idempotencyKey: (p) => `commerce-learn:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, enqueue }) {
    const intervals = await learnReplenishmentIntervals(pool, p.workspaceId);
    const pairs = await rebuildProductPairs(pool, p.workspaceId);
    enqueue(reorderRemindersRun, { workspaceId: p.workspaceId });
    log('info', 'commerce learned', {
      workspaceId: p.workspaceId,
      intervalProducts: intervals.products,
      intervalVariants: intervals.variants,
      pairOrders: pairs.orders,
      pairs: pairs.pairs,
    });
  },
});

/** Nightly at 03:45 IST, after predictions (03:15). */
export const commerceLearnNightly: ScheduleDef = {
  name: 'commerce-learn-nightly',
  cron: '45 3 * * *',
  offsetMinutes: IST_OFFSET_MINUTES,
  catchUpMinutes: 12 * 60,
  async run({ pool, enqueue, log }) {
    const n = await eachWorkspaceWithOrders(pool, (workspaceId) =>
      enqueue(commerceLearn, { workspaceId }),
    );
    log('info', 'commerce learning queued', { workspaces: n });
  },
};

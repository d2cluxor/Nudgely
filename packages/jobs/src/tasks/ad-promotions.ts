import { adsProviderFor } from '@nudgely/adapters';
import {
  adPromotionsToSync,
  audienceRemovalsDue,
  processAudienceRemovals,
  syncAdPromotion,
  type AdAccountProvider,
} from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/**
 * Promote a winning message (H1): refresh one promotion from Meta — review state, daily spend,
 * impressions, clicks and chats — end it after its end date, and delete its custom audience
 * from Meta once it has ended.
 */
export const adPromotionsSync = defineTask<{ workspaceId: string; promotionId: string }>({
  name: 'ad-promotions-sync',
  queue: 'analytics',
  retries: 2,
  concurrencyKey: (p) => `ad-promo:${p.workspaceId}`,
  idempotencyKey: (p) => `ad-promotions-sync:${p.promotionId}`,
  parse: uuidPayload('workspaceId', 'promotionId'),
  async run(p, { pool, log, services }) {
    if (!services.vault) throw new Error('ad-promotions-sync needs the credential vault');
    const r = await syncAdPromotion(
      pool,
      services.vault,
      p.workspaceId,
      p.promotionId,
      (provider: AdAccountProvider) => adsProviderFor(provider),
    );
    if (r) log('info', 'ad promotion synced', { ...p, ...r });
  },
});

/** Hourly look for promotions due a refresh (each is refreshed about daily, more often in review). */
export const adPromotionsSweep: ScheduleDef = {
  name: 'ad-promotions-sweep',
  cron: '17 * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 120,
  async run({ pool, enqueue }) {
    for (const x of await adPromotionsToSync(pool, 500)) enqueue(adPromotionsSync, x);
  },
};

/**
 * Keep custom audiences up to date (migration 112): remove people who opted out of WhatsApp
 * marketing, were suppressed, erased or deleted, from every live audience of the brand. Queue
 * rows hold only the hashed phone and are deleted once Meta accepted the removal.
 */
export const adAudienceRemovals = defineTask<{ workspaceId: string }>({
  name: 'ad-audience-removals',
  queue: 'analytics',
  retries: 1,
  concurrencyKey: (p) => `ad-promo:${p.workspaceId}`,
  idempotencyKey: (p) => `ad-audience-removals:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    if (!services.vault) throw new Error('ad-audience-removals needs the credential vault');
    const r = await processAudienceRemovals(
      pool,
      services.vault,
      p.workspaceId,
      (provider: AdAccountProvider) => adsProviderFor(provider),
    );
    if (r.removed || r.failed || r.dropped) log('info', 'ad audience removals', { ...p, ...r });
  },
});

/** Hourly: brands with removals due (each person is removed within a day, with retries). */
export const adAudienceRemovalsSweep: ScheduleDef = {
  name: 'ad-audience-removals-sweep',
  cron: '41 * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 120,
  async run({ pool, enqueue }) {
    for (const workspaceId of await audienceRemovalsDue(pool, 500))
      enqueue(adAudienceRemovals, { workspaceId });
  },
};

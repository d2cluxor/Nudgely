import { adsProviderFor } from '@nudgely/adapters';
import { adPromotionsToSync, syncAdPromotion, type AdAccountProvider } from '@nudgely/db';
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

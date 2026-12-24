import { contextForAccount, isSandbox, whatsAppProviderFor } from '@nudgely/adapters';
import { MAX_MEDIA_BYTES } from '@nudgely/core';
import { ProviderError } from '@nudgely/core/ports';
import {
  markMediaFailed,
  pendingMedia,
  purgeExpiredMedia,
  sendAccount,
  storeMediaBytes,
  workspacesWithMediaWork,
} from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/**
 * `media-download`: fetch the photos, voice notes and documents customers sent (Meta's download
 * links expire, so this runs right after the webhook is processed), then clear bytes past the
 * workspace's retention window.
 */
export const mediaDownload = defineTask<{ workspaceId: string }>({
  name: 'media-download',
  queue: 'commerce',
  retries: 1,
  concurrencyKey: (p) => `media:${p.workspaceId}`,
  idempotencyKey: (p) => `media-download:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    const started = Date.now();
    const sum = { stored: 0, failed: 0, retry: 0, purged: 0 };
    for (const f of await pendingMedia(pool, p.workspaceId, 20)) {
      if (Date.now() - started > 45_000) break;
      if (isSandbox(f.provider)) {
        await markMediaFailed(pool, p.workspaceId, f.id, 'sandbox has no media to download', true);
        sum.failed++;
        continue;
      }
      try {
        if (!services.vault) throw new Error('media-download needs the credential vault');
        const account = await sendAccount(pool, services.vault, p.workspaceId, f.channelAccountId);
        if (!account) {
          await markMediaFailed(pool, p.workspaceId, f.id, 'number disconnected', true);
          sum.failed++;
          continue;
        }
        const ctx = contextForAccount(p.workspaceId, account);
        const file = services.mediaDownloader
          ? await services.mediaDownloader(f.provider, ctx, f.providerMediaId, {
              maxBytes: MAX_MEDIA_BYTES,
            })
          : await whatsAppProviderFor(f.provider).downloadMedia(ctx, f.providerMediaId, {
              maxBytes: MAX_MEDIA_BYTES,
            });
        await storeMediaBytes(pool, p.workspaceId, f.id, file);
        sum.stored++;
      } catch (err) {
        if (err instanceof ProviderError && err.providerCode === 'too_large') {
          await markMediaFailed(pool, p.workspaceId, f.id, 'too_large', true);
          sum.failed++;
        } else {
          const retryable = !(err instanceof ProviderError) || err.retryable;
          const code =
            err instanceof ProviderError ? `${err.kind}:${err.providerCode ?? ''}` : 'error';
          await markMediaFailed(pool, p.workspaceId, f.id, code, !retryable);
          if (retryable) sum.retry++;
          else sum.failed++;
        }
      }
    }
    sum.purged = await purgeExpiredMedia(pool, p.workspaceId);
    if (sum.stored + sum.failed + sum.retry + sum.purged)
      log(sum.failed ? 'warn' : 'info', 'media', { workspaceId: p.workspaceId, ...sum });
  },
});

/** Every 5 minutes: downloads that failed and are due again, and the retention clean-up. */
export const mediaSweep: ScheduleDef = {
  name: 'media-sweep',
  cron: '*/5 * * * *',
  offsetMinutes: 2,
  catchUpMinutes: 10,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithMediaWork(pool, 1000))
      enqueue(mediaDownload, { workspaceId });
  },
};

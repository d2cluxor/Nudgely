import { metaProvider } from '@nudgely/adapters';
import { adConversionsDue, runAdConversions } from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/** Click-to-WhatsApp ads: queue purchases and opt-ins after an ad click, and send them to Meta. */
export const adConversions = defineTask<{ workspaceId: string }>({
  name: 'ad-conversions',
  queue: 'analytics',
  retries: 2,
  concurrencyKey: (p) => `ads:${p.workspaceId}`,
  idempotencyKey: (p) => `ad-conversions:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    if (!services.vault) throw new Error('ad-conversions needs the credential vault');
    const r = await runAdConversions(pool, services.vault, p.workspaceId, metaProvider());
    if (r.queued + r.sent + r.failed + r.skipped)
      log(r.failed ? 'warn' : 'info', 'ad conversions', { workspaceId: p.workspaceId, ...r });
  },
});

export const adConversionsSweep: ScheduleDef = {
  name: 'ad-conversions-sweep',
  cron: '*/5 * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 15,
  async run({ pool, enqueue }) {
    for (const workspaceId of await adConversionsDue(pool, 1000))
      enqueue(adConversions, { workspaceId });
  },
};

import { contextForAccount, metaProvider } from '@nudgely/adapters';
import { ProviderError } from '@nudgely/core/ports';
import {
  applyTemplateStatuses,
  coexistenceSyncsDue,
  refreshMarketingMessages,
  requestCoexistenceSync,
  metaAccountsToCheck,
  processWhatsAppEvents,
  recordChannelHealth,
  sendAccount,
  sweepCalls,
  workspacesWithLiveCalls,
  workspacesWithPendingWhatsApp,
} from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';
import { aiReplies } from './ai';
import { journeysAdvance } from './journeys';
import { mediaDownload } from './media';
import { pushNotify } from './push';

/** `normalize-inbound` for WhatsApp: delivery receipts, replies, template and account updates. */
export const whatsappEventsProcess = defineTask<{ workspaceId: string }>({
  name: 'whatsapp-events-process',
  queue: 'commerce',
  retries: 3,
  concurrencyKey: (p) => `wa:${p.workspaceId}`,
  idempotencyKey: (p) => `whatsapp-events:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, enqueue, services }) {
    const started = Date.now();
    const total = { processed: 0, ignored: 0, failed: 0 };
    while (Date.now() - started < 50_000) {
      const r = await processWhatsAppEvents(
        pool,
        p.workspaceId,
        200,
        services.hasher ? { hasher: services.hasher } : {},
      );
      total.processed += r.processed;
      total.ignored += r.ignored;
      total.failed += r.failed;
      if (r.processed + r.ignored + r.failed < 200) break;
    }
    // Replies can answer a journey waiting for them: move it on now.
    if (total.processed) {
      enqueue(journeysAdvance, { workspaceId: p.workspaceId });
      // Photos and voice notes: fetch them before Meta's download links expire.
      enqueue(mediaDownload, { workspaceId: p.workspaceId });
      // Customer messages the AI assistant may answer: after the burst window.
      enqueue(aiReplies, { workspaceId: p.workspaceId }, { delayMs: 9_000 });
      // Phone notifications for the team: now, and again after the assistant had its turn.
      enqueue(pushNotify, { workspaceId: p.workspaceId });
      enqueue(pushNotify, { workspaceId: p.workspaceId }, { delayMs: 25_000 });
    }
    if (total.processed + total.ignored + total.failed)
      log(total.failed ? 'warn' : 'info', 'whatsapp events processed', {
        workspaceId: p.workspaceId,
        ...total,
      });
  },
});

/** Hourly per Meta number: quality rating, messaging limit and template statuses (webhooks can be missed). */
export const whatsappAccountCheck = defineTask<{ workspaceId: string; accountId: string }>({
  name: 'whatsapp-account-check',
  queue: 'analytics',
  retries: 2,
  concurrencyKey: (p) => p.accountId,
  idempotencyKey: (p) => `whatsapp-check:${p.accountId}`,
  parse: uuidPayload('workspaceId', 'accountId'),
  async run(p, { pool, log, services }) {
    if (!services.vault) throw new Error('whatsapp-account-check needs the credential vault');
    const a = await sendAccount(pool, services.vault, p.workspaceId, p.accountId);
    if (!a || a.provider !== 'meta_cloud') return;
    const meta = metaProvider();
    const ctx = contextForAccount(p.workspaceId, a);
    try {
      await recordChannelHealth(pool, p.workspaceId, a.id, await meta.getPhoneHealth(ctx));
      let cursor: string | undefined;
      let updated = 0;
      for (let page = 0; page < 20; page++) {
        const r = await meta.listTemplates(ctx, cursor);
        updated += await applyTemplateStatuses(pool, p.workspaceId, a.id, r.items);
        if (!r.next) break;
        cursor = r.next;
      }
      if (updated)
        log('info', 'template statuses updated', {
          workspaceId: p.workspaceId,
          accountId: a.id,
          updated,
        });
      // Marketing Messages API sign-up state; a failure here must not mark the number unhealthy.
      await refreshMarketingMessages(pool, services.vault, p.workspaceId, a.id, meta).catch(
        () => null,
      );
    } catch (err) {
      const kind = err instanceof ProviderError ? err.kind : 'unknown';
      await recordChannelHealth(pool, p.workspaceId, a.id, { error: kind });
      log('warn', 'whatsapp account check failed', {
        workspaceId: p.workspaceId,
        accountId: a.id,
        kind,
      });
    }
  },
});

export const whatsappEventsSweep: ScheduleDef = {
  name: 'whatsapp-events-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  // Customer replies should reach the inbox, journeys and the assistant within seconds.
  pollEverySeconds: 3,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithPendingWhatsApp(pool, 1000))
      enqueue(whatsappEventsProcess, { workspaceId });
  },
};

/** WhatsApp calls (C8): apply call webhooks and mark calls nobody answered as missed (the missed-call playbook). */
export const callsSweepTask = defineTask<{ workspaceId: string }>({
  name: 'calls-sweep',
  queue: 'commerce',
  retries: 1,
  concurrencyKey: (p) => `calls:${p.workspaceId}`,
  idempotencyKey: (p) => `calls-sweep:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, enqueue }) {
    await sweepCalls(pool, p.workspaceId);
    enqueue(journeysAdvance, { workspaceId: p.workspaceId });
  },
});

export const callsSweep: ScheduleDef = {
  name: 'calls-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 2,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithLiveCalls(pool, 1000))
      enqueue(callsSweepTask, { workspaceId });
  },
};

export const whatsappAccountsSweep: ScheduleDef = {
  name: 'whatsapp-accounts-sweep',
  cron: '*/10 * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 15,
  async run({ pool, enqueue }) {
    for (const a of await metaAccountsToCheck(pool, 500)) enqueue(whatsappAccountCheck, a);
  },
};

/** Coexistence: ask Meta for the WhatsApp Business app's contacts and chat history (once each). */
export const whatsappAppSync = defineTask<{ workspaceId: string; accountId: string }>({
  name: 'whatsapp-app-sync',
  queue: 'default',
  retries: 1,
  concurrencyKey: (p) => p.accountId,
  idempotencyKey: (p) => `whatsapp-app-sync:${p.accountId}`,
  parse: uuidPayload('workspaceId', 'accountId'),
  async run(p, { pool, log, services }) {
    if (!services.vault) return;
    const r = await requestCoexistenceSync(
      pool,
      services.vault,
      p.workspaceId,
      p.accountId,
      metaProvider(),
    );
    if (r.contacts || r.history)
      log('info', 'whatsapp app sync', {
        workspaceId: p.workspaceId,
        accountId: p.accountId,
        contacts: r.contacts ?? '',
        history: r.history ?? '',
      });
  },
});

/** Every minute: coexistence numbers whose app sync is still to be requested (24-hour limit). */
export const whatsappAppSyncSweep: ScheduleDef = {
  name: 'whatsapp-app-sync-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const d of await coexistenceSyncsDue(pool, 200)) enqueue(whatsappAppSync, d);
  },
};

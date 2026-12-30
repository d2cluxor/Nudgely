import { aiCopilot } from '@nudgely/adapters';
import {
  queueNightlyInsights,
  runConversationInsights,
  workspacesWithInsightWork,
  workspacesWithRecentChats,
} from '@nudgely/db';
import { IST_OFFSET_MINUTES } from '../cron';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/**
 * `conversation-insights` (A2): tag queued conversations of one workspace (who handled it,
 * topic, sentiment, resolved). A batch per run, within the brand's daily cap; the rest waits.
 */
export const conversationInsightsRun = defineTask<{ workspaceId: string }>({
  name: 'conversation-insights',
  queue: 'analytics',
  retries: 1,
  concurrencyKey: (p) => `insights:${p.workspaceId}`,
  idempotencyKey: (p) => `conversation-insights:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    const started = Date.now();
    const sum = await runConversationInsights(
      pool,
      p.workspaceId,
      services.copilot ?? aiCopilot(),
      {
        deadlineMs: 90_000,
      },
    );
    if (sum.labelled + sum.failed + sum.skipped)
      log(sum.failed ? 'warn' : 'info', 'conversation insights', {
        workspaceId: p.workspaceId,
        ...sum,
        ms: Date.now() - started,
      });
  },
});

/** Every 10 minutes: workspaces with closed chats waiting to be tagged. */
export const conversationInsightsSweep: ScheduleDef = {
  name: 'conversation-insights-sweep',
  cron: '*/10 * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 30,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithInsightWork(pool, 1000))
      enqueue(conversationInsightsRun, { workspaceId });
  },
};

/** Nightly at 01:40 IST: queue every chat with new customer messages, then tag them. */
export const conversationInsightsNightly: ScheduleDef = {
  name: 'conversation-insights-nightly',
  cron: '40 1 * * *',
  offsetMinutes: IST_OFFSET_MINUTES,
  catchUpMinutes: 12 * 60,
  async run({ pool, enqueue, log }) {
    const since = new Date(Date.now() - 36 * 3_600_000);
    let queued = 0;
    const ids = await workspacesWithRecentChats(pool, since, 5000);
    for (const workspaceId of ids) {
      queued += await queueNightlyInsights(pool, workspaceId);
      enqueue(conversationInsightsRun, { workspaceId });
    }
    log('info', 'conversation insights nightly queued', { workspaces: ids.length, chats: queued });
  },
};

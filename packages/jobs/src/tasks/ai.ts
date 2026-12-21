import { aiResponder } from '@nudgely/adapters';
import { runAiReplies, workspacesWithAiWork } from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';
import { journeysAdvance } from './journeys';

/**
 * `ai-replies`: answer customer messages the AI assistant should handle (one reply per chat),
 * then run the journeys task at once so the queued replies are sent without waiting a minute.
 */
export const aiReplies = defineTask<{ workspaceId: string }>({
  name: 'ai-replies',
  queue: 'journeys',
  retries: 1,
  concurrencyKey: (p) => `ai:${p.workspaceId}`,
  idempotencyKey: (p) => `ai-replies:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, enqueue, services }) {
    const started = Date.now();
    const sum = await runAiReplies(pool, p.workspaceId, services.ai ?? aiResponder(), {
      limit: 20,
      deadlineMs: 45_000,
    });
    if (sum.replied + sum.handoffs) enqueue(journeysAdvance, { workspaceId: p.workspaceId });
    if (sum.replied + sum.handoffs + sum.skipped + sum.failed)
      log(sum.failed ? 'warn' : 'info', 'ai replies', {
        workspaceId: p.workspaceId,
        ...sum,
        ms: Date.now() - started,
      });
  },
});

/** Every minute: workspaces with customer messages waiting for the assistant. */
export const aiRepliesSweep: ScheduleDef = {
  name: 'ai-replies-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithAiWork(pool, 1000))
      enqueue(aiReplies, { workspaceId });
  },
};

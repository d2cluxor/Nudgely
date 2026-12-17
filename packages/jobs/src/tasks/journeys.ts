import { randomUUID } from 'node:crypto';
import { isSandbox, SandboxWhatsAppProvider, whatsAppProviderFor } from '@nudgely/adapters';
import { ProviderError, type AdapterContext } from '@nudgely/core/ports';
import {
  advanceDueEnrollments,
  dispatchDomainEvents,
  recordMessageStatus,
  workspacesWithJourneyWork,
  type JourneySender,
  type SendOutcome,
} from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';
import { providerSend } from './campaigns';

const sandbox = new SandboxWhatsAppProvider();

function failure(err: unknown): SendOutcome {
  if (err instanceof ProviderError)
    return {
      ok: false,
      errorKind: err.kind,
      errorCode: err.providerCode,
      retryable: err.retryable,
      retryAfterMs: err.retryAfterMs,
    };
  return { ok: false, errorKind: 'unknown', retryable: true };
}

/** Template sends reuse the campaign path; free-form replies go through `sendSessionMessage`. */
export function journeySender(workspaceId: string): JourneySender {
  return {
    template: providerSend(workspaceId),
    async session(provider, req) {
      const ctx: AdapterContext = {
        workspaceId,
        channelAccountId: 'unknown',
        requestId: randomUUID(),
        credentials: {
          use: () => Promise.reject(new Error('no credentials configured for this provider')),
        },
      };
      try {
        const r = await whatsAppProviderFor(provider).sendSessionMessage(ctx, {
          to: req.to,
          body: { type: 'text', payload: { body: req.text } },
          clientReference: req.messageId,
        });
        return { ok: true, providerMessageId: r.providerMessageId, pricingCategory: 'service' };
      } catch (err) {
        return failure(err);
      }
    },
  };
}

/**
 * `journeys-advance` (doc 08 §5): dispatch the workspace's new domain events (goals, then
 * enrollments), send queued keyword confirmation replies, then run every enrollment that is due. Sandbox sends get simulated receipts.
 */
export const journeysAdvance = defineTask<{ workspaceId: string }>({
  name: 'journeys-advance',
  queue: 'journeys',
  retries: 3,
  concurrencyKey: (p) => p.workspaceId,
  idempotencyKey: (p) => `journeys-advance:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, enqueue }) {
    const started = Date.now();
    const d = await dispatchDomainEvents(pool, p.workspaceId, 500);
    const a = await advanceDueEnrollments(pool, p.workspaceId, journeySender(p.workspaceId), {
      limit: 200,
      deadlineMs: 45_000,
    });
    for (const s of a.sent)
      if (isSandbox(s.provider))
        for (const ev of sandbox.receiptsFor(s.providerMessageId, s.sentAt))
          await recordMessageStatus(pool, p.workspaceId, ev);
    if (d.events === 500 || a.enrollments === 200) enqueue(journeysAdvance, p, { delayMs: 1000 }); // more waiting: keep going
    if (d.events || a.enrollments || a.autoReplies)
      log('info', 'journeys advanced', {
        workspaceId: p.workspaceId,
        events: d.events,
        enrolled: d.enrolled,
        goals: d.goals,
        enrollments: a.enrollments,
        steps: a.steps,
        sent: a.sent.length,
        autoReplies: a.autoReplies,
        ms: Date.now() - started,
      });
  },
});

/** Every minute: workspaces with events to dispatch or enrollments due. */
export const journeysSweep: ScheduleDef = {
  name: 'journeys-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithJourneyWork(pool, 1000))
      enqueue(journeysAdvance, { workspaceId });
  },
};

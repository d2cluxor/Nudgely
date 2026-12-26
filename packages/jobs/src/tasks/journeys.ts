import { emailSend, sandboxEmailReceipts } from './email';
import {
  instagramProviderFor,
  isInstagramProvider,
  isSandbox,
  SandboxWhatsAppProvider,
  whatsAppProviderFor,
} from '@nudgely/adapters';
import { parseInteractive, toMetaInteractive } from '@nudgely/core';
import {
  advanceDueEnrollments,
  dispatchDomainEvents,
  hasGatewayLinksToCreate,
  mediaForSend,
  mediaRefFrom,
  recordMessageStatus,
  workspacesWithJourneyWork,
  type JourneySender,
} from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';
import { contextFor, providerSend, sendFailure, type SendDeps } from './campaigns';
import { paymentLinksWork } from './payments';

const sandbox = new SandboxWhatsAppProvider();
/** Extra dispatch-and-advance passes in one run for events the run's own steps raised. */
const FOLLOW_UP_ROUNDS = 3;

/** Template sends reuse the campaign path; free-form replies go through `sendSessionMessage`. */
export function journeySender(workspaceId: string, deps?: SendDeps): JourneySender {
  const ctxFor = contextFor(workspaceId, deps);
  return {
    template: providerSend(workspaceId, deps),
    email: emailSend(workspaceId, deps?.pool),
    async session(provider, req) {
      try {
        const ctx = await ctxFor(provider, req.messageId);
        if (isInstagramProvider(provider)) {
          // Instagram: text (with an optional link button); a private reply when `to` is a comment.
          const r = await instagramProviderFor(provider).sendMessage(ctx, {
            to: req.to,
            text: req.text,
            ...(req.button ? { button: req.button } : {}),
            ...(req.humanAgent ? { humanAgent: true } : {}),
          });
          return { ok: true, providerMessageId: r.providerMessageId, pricingCategory: 'service' };
        }
        const p = whatsAppProviderFor(provider);
        const ref = mediaRefFrom(req.media);
        if (ref) {
          // A photo or PDF from the inbox: upload the stored file, then send it by media id.
          const file = deps?.pool ? await mediaForSend(deps.pool, workspaceId, ref.id) : null;
          if (!file)
            return {
              ok: false,
              errorKind: 'bad_request',
              errorCode: 'media_missing',
              retryable: false,
            };
          const { mediaId } = await p.uploadMedia(ctx, { bytes: file.bytes, mime: file.mime });
          const caption = req.caption?.trim() ? { caption: req.caption.trim() } : {};
          const r = await p.sendSessionMessage(ctx, {
            to: req.to,
            body:
              file.kind === 'image'
                ? { type: 'image', payload: { id: mediaId, ...caption } }
                : {
                    type: 'document',
                    payload: { id: mediaId, filename: file.filename ?? 'document.pdf', ...caption },
                  },
            clientReference: req.messageId,
          });
          return { ok: true, providerMessageId: r.providerMessageId, pricingCategory: 'service' };
        }
        const interactive = parseInteractive(req.interactive);
        const r = await p.sendSessionMessage(ctx, {
          to: req.to,
          body: interactive
            ? { type: 'interactive', payload: toMetaInteractive(interactive) }
            : { type: 'text', payload: { body: req.text } },
          clientReference: req.messageId,
        });
        return { ok: true, providerMessageId: r.providerMessageId, pricingCategory: 'service' };
      } catch (err) {
        return sendFailure(err);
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
  async run(p, { pool, log, enqueue, services }) {
    const started = Date.now();
    const d = await dispatchDomainEvents(pool, p.workspaceId, 500);
    const a = await advanceDueEnrollments(
      pool,
      p.workspaceId,
      journeySender(p.workspaceId, { pool, vault: services.vault }),
      {
        limit: 200,
        deadlineMs: 45_000,
      },
    );
    // Steps can raise events that start other journeys (a COD confirmation starts the payment
    // offer, AC-11C-01): handle those now rather than at the next minute's sweep.
    for (
      let round = 0;
      round < FOLLOW_UP_ROUNDS && a.steps && Date.now() - started < 45_000;
      round++
    ) {
      const more = await dispatchDomainEvents(pool, p.workspaceId, 500);
      d.events += more.events;
      d.enrolled += more.enrolled;
      d.goals += more.goals;
      if (!more.enrolled && !more.goals) break;
      const next = await advanceDueEnrollments(
        pool,
        p.workspaceId,
        journeySender(p.workspaceId, { pool, vault: services.vault }),
        {
          limit: 200,
          deadlineMs: 45_000 - (Date.now() - started),
        },
      );
      a.enrollments += next.enrollments;
      a.steps += next.steps;
      a.sent.push(...next.sent);
      a.autoReplies += next.autoReplies;
      if (next.emailSent) (a.emailSent ??= []).push(...next.emailSent);
    }
    if (a.emailSent?.length) await sandboxEmailReceipts(pool, p.workspaceId, a.emailSent);
    for (const s of a.sent)
      if (isSandbox(s.provider))
        for (const ev of sandbox.receiptsFor(s.providerMessageId, s.sentAt))
          await recordMessageStatus(pool, p.workspaceId, ev);
    // A real (Razorpay) payment link was asked for: create it now, not at the next sweep.
    if (a.steps && (await hasGatewayLinksToCreate(pool, p.workspaceId)))
      enqueue(paymentLinksWork, { workspaceId: p.workspaceId });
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

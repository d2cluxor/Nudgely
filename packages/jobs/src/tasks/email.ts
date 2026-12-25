import { resolveTxt } from 'node:dns/promises';
import {
  emailContext,
  emailProviderFor,
  resendConfigured,
  SandboxEmailProvider,
  parseResendEvent,
} from '@nudgely/adapters';
import {
  applyEmailEvents,
  applyEmailUnsubscribes,
  checkEmailDomain,
  emailSendersToCheck,
  processEmailEvents,
  messageIsMarketing,
  workspaceSendStanding,
  type SendStanding,
  workspacesWithPendingEmail,
  workspacesWithPendingUnsubscribes,
  type EmailSendRequest,
  type Pool,
  type SendOutcome,
} from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';
import { sendFailure } from './campaigns';

const sandbox = new SandboxEmailProvider();

/** Sends one email through the sender's provider (sandbox or Resend). */
export function emailSend(workspaceId: string, pool?: Pool) {
  let standing: { at: number; s: SendStanding } | null = null;
  return async (req: EmailSendRequest): Promise<SendOutcome> => {
    try {
      if (pool) {
        if (!standing || Date.now() - standing.at > 60_000)
          standing = { at: Date.now(), s: await workspaceSendStanding(pool, workspaceId) };
        const blocked =
          standing.s === 'paused'
            ? 'account_suspended'
            : standing.s === 'marketing_paused' &&
                (await messageIsMarketing(pool, workspaceId, req.messageId))
              ? 'billing_hold'
              : null;
        if (blocked)
          return { ok: false, errorKind: 'bad_request', errorCode: blocked, retryable: false };
      }
      const r = await emailProviderFor(req.provider).send(
        emailContext(workspaceId, req.accountId),
        {
          from: req.from,
          to: req.to,
          ...(req.replyTo ? { replyTo: req.replyTo } : {}),
          subject: req.subject,
          html: req.html,
          text: req.text,
          headers: req.headers,
          tags: { workspaceId, messageId: req.messageId, channelAccountId: req.accountId },
          idempotencyKey: `msg-${req.messageId}`,
        },
      );
      return { ok: true, providerMessageId: r.providerMessageId };
    } catch (err) {
      return sendFailure(err);
    }
  };
}

/** Records the test sender's simulated receipts (delivered, bounce, complaint) for sent emails. */
export async function sandboxEmailReceipts(
  pool: Pool,
  workspaceId: string,
  sent: Array<{
    provider: string;
    providerMessageId: string;
    messageId: string;
    to: string;
    sentAt: Date;
  }>,
): Promise<void> {
  const events = sent
    .filter((s) => s.provider === 'sandbox' && s.messageId)
    .flatMap((s) => sandbox.receiptsFor(s.providerMessageId, s.to, s.sentAt, s.messageId));
  if (events.length) await applyEmailEvents(pool, workspaceId, events);
}

/** `email-events`: bounces, complaints, deliveries and clicks from the Resend webhook. */
export const emailEventsProcess = defineTask<{ workspaceId: string }>({
  name: 'email-events',
  queue: 'inbound',
  retries: 3,
  concurrencyKey: (p) => `email-events:${p.workspaceId}`,
  idempotencyKey: (p) => `email-events:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log }) {
    const r = await processEmailEvents(pool, p.workspaceId, parseResendEvent);
    const u = await applyEmailUnsubscribes(pool, p.workspaceId);
    if (r.processed || r.failed || u)
      log('info', 'email events processed', { workspaceId: p.workspaceId, ...r, unsubscribes: u });
  },
});

/** `email-domain-check`: DKIM/SPF from the provider, DMARC from DNS. */
export const emailDomainCheck = defineTask<{ workspaceId: string; accountId: string }>({
  name: 'email-domain-check',
  queue: 'default',
  retries: 1,
  concurrencyKey: (p) => p.accountId,
  idempotencyKey: (p) => `email-domain-check:${p.accountId}`,
  parse: uuidPayload('workspaceId', 'accountId'),
  async run(p, { pool, log }) {
    if (!resendConfigured()) return;
    const s = await checkEmailDomain(pool, p.workspaceId, p.accountId, {
      provider: emailProviderFor('resend'),
      resolveTxt,
    });
    if (s)
      log('info', 'email domain checked', {
        workspaceId: p.workspaceId,
        accountId: p.accountId,
        status: s.status,
        missing: s.missing.join(', '),
      });
  },
});

/** Every minute: webhook events and page unsubscribes waiting to be applied. */
export const emailEventsSweep: ScheduleDef = {
  name: 'email-events-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    const ws = new Set([
      ...(await workspacesWithPendingEmail(pool, 500)),
      ...(await workspacesWithPendingUnsubscribes(pool, 500)),
    ]);
    for (const workspaceId of ws) enqueue(emailEventsProcess, { workspaceId });
  },
};

/** Every 15 minutes: pending domains (and active ones once a day) are checked again. */
export const emailDomainsSweep: ScheduleDef = {
  name: 'email-domains-sweep',
  cron: '*/15 * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 30,
  async run({ pool, enqueue }) {
    if (!resendConfigured()) return;
    for (const s of await emailSendersToCheck(pool, 500)) enqueue(emailDomainCheck, s);
  },
};

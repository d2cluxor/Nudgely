import { contextForAccount, sandboxDeliveryState, smsProviderFor } from '@nudgely/adapters';
import { ProviderError, type AdapterContext } from '@nudgely/core/ports';
import {
  claimSms,
  processSmsEvents,
  queueSmsFallbacks,
  recordSmsResult,
  sendAccount,
  workspacesWithPendingSmsReports,
  workspacesWithSmsWork,
  type CredentialVault,
  type Pool,
} from '@nudgely/db';
import { randomUUID } from 'node:crypto';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/** Adapter context for an SMS sender (a test sender needs no key). */
async function smsContext(
  pool: Pool,
  vault: CredentialVault | undefined,
  workspaceId: string,
  accountId: string,
  provider: string,
): Promise<AdapterContext> {
  if (provider === 'sms_sandbox' || !vault)
    return {
      workspaceId,
      channelAccountId: accountId,
      requestId: randomUUID(),
      credentials: {
        use: () => Promise.reject(new ProviderError('auth_expired', false, 'key_missing')),
      },
    };
  const a = await sendAccount(pool, vault, workspaceId, accountId);
  if (!a) throw new ProviderError('bad_request', false, 'account_missing');
  return contextForAccount(workspaceId, a);
}

/** Queue SMS fallbacks for failed WhatsApp messages, then send due SMS (promotions 10:00–21:00). */
export const smsWork = defineTask<{ workspaceId: string }>({
  name: 'sms-work',
  queue: 'notify',
  retries: 2,
  concurrencyKey: (p) => `sms:${p.workspaceId}`,
  idempotencyKey: (p) => `sms-work:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    const fallbacks = await queueSmsFallbacks(pool, p.workspaceId);
    const ctxs = new Map<string, AdapterContext>();
    let sent = 0;
    let failed = 0;
    const started = Date.now();
    while (Date.now() - started < 50_000) {
      const jobs = await claimSms(pool, p.workspaceId, 50);
      for (const job of jobs) {
        try {
          let ctx = ctxs.get(job.accountId);
          if (!ctx)
            ctxs.set(
              job.accountId,
              (ctx = await smsContext(
                pool,
                services.vault,
                p.workspaceId,
                job.accountId,
                job.provider,
              )),
            );
          const r = await smsProviderFor(job.provider).send(ctx, {
            to: job.to,
            text: job.text,
            dltEntityId: job.dltEntityId,
            dltTemplateId: job.dltTemplateId,
            header: job.header,
            category: job.category,
            clientReference: job.id,
          });
          await recordSmsResult(pool, p.workspaceId, job, {
            ok: true,
            providerMessageId: r.providerMessageId,
            // Test senders report delivery at once (numbers ending 1111 are on DND).
            ...(job.provider === 'sms_sandbox' ? { delivered: sandboxDeliveryState(job.to) } : {}),
          });
          sent++;
        } catch (err) {
          const e = err instanceof ProviderError ? err : null;
          await recordSmsResult(pool, p.workspaceId, job, {
            ok: false,
            error: e?.kind ?? 'unknown',
            retry: e?.retryable ?? false,
          });
          failed++;
        }
      }
      if (jobs.length < 50) break;
    }
    if (sent || failed || fallbacks.queued || fallbacks.skipped)
      log(failed ? 'warn' : 'info', 'sms work', {
        workspaceId: p.workspaceId,
        sent,
        failed,
        fallbacksQueued: fallbacks.queued,
        fallbacksSkipped: fallbacks.skipped,
      });
  },
});

/** Delivery reports stored by the ingress (`/webhooks/sms/<provider>/<key>`). */
export const smsReportsProcess = defineTask<{ workspaceId: string }>({
  name: 'sms-reports-process',
  queue: 'commerce',
  retries: 3,
  concurrencyKey: (p) => `smsr:${p.workspaceId}`,
  idempotencyKey: (p) => `sms-reports:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log }) {
    const r = await processSmsEvents(pool, p.workspaceId, (provider, body) =>
      smsProviderFor(provider).parseDeliveryReports(body),
    );
    if (r.processed + r.failed)
      log(r.failed ? 'warn' : 'info', 'sms reports processed', {
        workspaceId: p.workspaceId,
        ...r,
      });
  },
});

export const smsSweep: ScheduleDef = {
  name: 'sms-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithSmsWork(pool, 1000))
      enqueue(smsWork, { workspaceId });
    for (const workspaceId of await workspacesWithPendingSmsReports(pool, 1000))
      enqueue(smsReportsProcess, { workspaceId });
  },
};

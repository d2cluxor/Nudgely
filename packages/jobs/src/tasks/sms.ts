import {
  contextForAccount,
  parseRbmSecret,
  rcsProviderFor,
  sandboxDeliveryState,
  sandboxRcsBehaviour,
  smsProviderFor,
  verifyRbmSignature,
} from '@nudgely/adapters';
import { ProviderError, type AdapterContext } from '@nudgely/core/ports';
import {
  claimRcs,
  claimSms,
  expiredRcs,
  processRcsEvents,
  processSmsEvents,
  rcsAccountSecret,
  recordRcsResult,
  recordRcsRevoke,
  workspacesWithPendingRcsEvents,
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

/** Adapter context for an RCS agent: the credential is its key file (a test agent needs none). */
async function rcsContext(
  pool: Pool,
  vault: CredentialVault | undefined,
  workspaceId: string,
  accountId: string,
  provider: string,
): Promise<AdapterContext> {
  const secret =
    provider === 'rcs_sandbox' || !vault
      ? null
      : await rcsAccountSecret(pool, vault, workspaceId, accountId);
  return {
    workspaceId,
    channelAccountId: accountId,
    requestId: randomUUID(),
    credentials: secret
      ? { use: (fn) => fn(Buffer.from(secret, 'utf8')) }
      : { use: () => Promise.reject(new ProviderError('auth_expired', false, 'key_missing')) },
  };
}

/**
 * RCS cards first: check the phone has RCS, send the card (it expires after the template's wait),
 * and revoke cards whose wait is over. Every card that fails becomes the template's SMS below.
 */
async function rcsWork(
  pool: Pool,
  vault: CredentialVault | undefined,
  workspaceId: string,
): Promise<{ sent: number; toSms: number; revoked: number }> {
  const ctxs = new Map<string, AdapterContext>();
  const ctxFor = async (accountId: string, provider: string) => {
    let c = ctxs.get(accountId);
    if (!c)
      ctxs.set(accountId, (c = await rcsContext(pool, vault, workspaceId, accountId, provider)));
    return c;
  };
  let sent = 0;
  let toSms = 0;
  let revoked = 0;
  for (const job of await claimRcs(pool, workspaceId, 100)) {
    try {
      const rcs = rcsProviderFor(job.provider);
      const ctx = await ctxFor(job.accountId, job.provider);
      const cap = await rcs.reachable(ctx, job.agentId, job.to);
      if (!cap.reachable || !cap.richCards) {
        await recordRcsResult(pool, workspaceId, job, { kind: 'unreachable' });
        toSms++;
        continue;
      }
      await rcs.send(ctx, { agentId: job.agentId, to: job.to, messageId: job.id, body: job.body });
      // A test agent reports delivery at once (numbers ending 3333 never open the card).
      const delivered =
        job.provider === 'rcs_sandbox' && sandboxRcsBehaviour(job.to) === 'delivered';
      await recordRcsResult(pool, workspaceId, job, { kind: 'sent', delivered });
      sent++;
    } catch (err) {
      const e = err instanceof ProviderError ? err : null;
      await recordRcsResult(pool, workspaceId, job, {
        kind: 'error',
        error: e?.kind ?? 'unknown',
        retry: e?.retryable ?? false,
      });
      toSms++;
    }
  }
  for (const job of await expiredRcs(pool, workspaceId)) {
    try {
      const ctx = await ctxFor(job.accountId, job.provider);
      const r = await rcsProviderFor(job.provider).revoke(ctx, job.agentId, job.to, job.id);
      await recordRcsRevoke(pool, workspaceId, job.id, r);
      if (r === 'revoked') revoked++;
    } catch {
      await recordRcsRevoke(pool, workspaceId, job.id, 'error');
    }
  }
  return { sent, toSms, revoked };
}

/** RCS cards, then SMS fallbacks for failed WhatsApp messages and cards, then due SMS (promotions 10:00–21:00). */
export const smsWork = defineTask<{ workspaceId: string }>({
  name: 'sms-work',
  queue: 'notify',
  retries: 2,
  concurrencyKey: (p) => `sms:${p.workspaceId}`,
  idempotencyKey: (p) => `sms-work:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    const rcs = await rcsWork(pool, services.vault, p.workspaceId);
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
    if (sent || failed || fallbacks.queued || fallbacks.skipped || rcs.sent || rcs.toSms)
      log(failed ? 'warn' : 'info', 'sms work', {
        workspaceId: p.workspaceId,
        rcsSent: rcs.sent,
        rcsToSms: rcs.toSms,
        rcsRevoked: rcs.revoked,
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

/** RCS webhooks (delivered, read, revoked, replies) stored by the ingress; Google's are signature-checked here. */
export const rcsEventsProcess = defineTask<{ workspaceId: string }>({
  name: 'rcs-events-process',
  queue: 'commerce',
  retries: 3,
  concurrencyKey: (p) => `rcse:${p.workspaceId}`,
  idempotencyKey: (p) => `rcs-events:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    const tokens = new Map<string, string | null>();
    const r = await processRcsEvents(pool, p.workspaceId, async (accountId, data, signature) => {
      if (!services.vault) return false;
      if (!tokens.has(accountId)) {
        const raw = await rcsAccountSecret(pool, services.vault, p.workspaceId, accountId);
        tokens.set(accountId, raw ? (parseRbmSecret(raw)?.clientToken ?? null) : null);
      }
      const token = tokens.get(accountId);
      return !!token && verifyRbmSignature(data, signature, token);
    });
    if (r.processed + r.rejected + r.failed)
      log(r.failed || r.rejected ? 'warn' : 'info', 'rcs events processed', {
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
    for (const workspaceId of await workspacesWithPendingRcsEvents(pool, 1000))
      enqueue(rcsEventsProcess, { workspaceId });
  },
};

import { isSandbox, SandboxWhatsAppProvider } from '@nudgely/adapters';
import {
  planMarketingLimitRetries,
  processCampaignFallbacks,
  recordMessageStatus,
  sendDueRetries,
  workspacesWithSmartRetryWork,
} from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';
import { providerSend } from './campaigns';
import { emailSend, sandboxEmailReceipts } from './email';

const sandbox = new SandboxWhatsAppProvider();

/**
 * `smart-retries-work` (F2): for one workspace, plan the automatic resend of new marketing-limit
 * failures, send the resends that are due, then send campaign backups (SMS / email) to contacts
 * WhatsApp did not reach. Every step is safe to repeat: a resend or backup is claimed before it
 * is sent and never sent twice.
 */
export const smartRetriesWork = defineTask<{ workspaceId: string }>({
  name: 'smart-retries-work',
  queue: 'campaigns',
  retries: 2,
  concurrencyKey: (p) => `smart-retries:${p.workspaceId}`,
  idempotencyKey: (p) => `smart-retries:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    const planned = await planMarketingLimitRetries(pool, p.workspaceId);
    const resend = await sendDueRetries(
      pool,
      p.workspaceId,
      providerSend(p.workspaceId, { pool, vault: services.vault }),
    );
    for (const s of resend.sentIds)
      if (isSandbox(s.provider))
        for (const ev of sandbox.receiptsFor(s.providerMessageId, s.sentAt))
          await recordMessageStatus(pool, p.workspaceId, ev);
    const backup = await processCampaignFallbacks(
      pool,
      p.workspaceId,
      emailSend(p.workspaceId, pool),
    );
    if (backup.emailSent.length) await sandboxEmailReceipts(pool, p.workspaceId, backup.emailSent);
    const fields = {
      workspaceId: p.workspaceId,
      planned: planned.scheduled,
      notPlanned: planned.skipped,
      resent: resend.sent,
      resendFailed: resend.failed,
      resendSkipped: resend.skipped,
      backupsFound: backup.found,
      backupSms: backup.sms,
      backupEmail: backup.email,
      backupSkipped: backup.skipped,
    };
    if (Object.values(fields).some((v) => typeof v === 'number' && v > 0))
      log(resend.failed ? 'warn' : 'info', 'smart retries', fields);
  },
});

/** Every five minutes: workspaces with resends due, backups to send or recent campaigns to check. */
export const smartRetriesSweep: ScheduleDef = {
  name: 'smart-retries-sweep',
  cron: '*/5 * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 10,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithSmartRetryWork(pool, 1000))
      enqueue(smartRetriesWork, { workspaceId });
  },
};

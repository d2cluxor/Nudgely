import { platformBillingFromEnv } from '@nudgely/adapters';
import { billingNoticeEmail } from '@nudgely/core';
import {
  billingNoticeRecipients,
  processWalletRefunds,
  sendPriceNotice,
  workspacesNeedingPriceNotice,
  workspacesWithRefundWork,
  type BillingNotice,
  type Pool,
} from '@nudgely/db';
import { defineTask, uuidPayload, type Logger, type ScheduleDef, type TaskServices } from '../task';
import { appBaseUrl, senders } from './release-notes';

/**
 * Fair billing (F4, migration 092) in the worker:
 * - `fair-billing-price-notice`: tells a brand on a locked price that the list price went up,
 *   in-app and by email, 30 days or more before it can apply.
 * - `wallet-refunds`: sends approved wallet refunds to the gateway and follows them up.
 * Billing notices from the hourly billing lifecycle (trial and renewal reminders) are emailed
 * with `emailBillingNotices` too.
 */

/** Emails billing notices to the brand's owners, admins and billing contacts (best effort). */
export async function emailBillingNotices(
  pool: Pool,
  workspaceId: string,
  notices: BillingNotice[],
  services: TaskServices,
  log?: Logger,
): Promise<number> {
  if (!notices.length) return 0;
  const mail = senders(services).mail;
  if (!mail) return 0;
  const to = await billingNoticeRecipients(pool, workspaceId);
  if (!to?.emails.length) return 0;
  const base = appBaseUrl();
  let sent = 0;
  for (const n of notices)
    for (const email of to.emails) {
      try {
        await mail(
          billingNoticeEmail({
            to: email,
            brandName: to.brandName,
            type: n.type,
            payload: n.payload,
            url: `${base}/w/${to.slug}/settings/billing`,
            policyUrl: `${base}/billing-policy`,
          }),
        );
        sent++;
      } catch (err) {
        log?.('warn', 'billing notice email failed', {
          workspaceId,
          type: n.type,
          error: String((err as Error).message ?? err).slice(0, 80),
        });
      }
    }
  return sent;
}

export const fairBillingPriceNotice = defineTask<{ workspaceId: string }>({
  name: 'fair-billing-price-notice',
  queue: 'notify',
  retries: 2,
  concurrencyKey: (p) => `billing:${p.workspaceId}`,
  idempotencyKey: (p) => `fair-billing-price-notice:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    const notice = await sendPriceNotice(pool, p.workspaceId);
    if (!notice) return;
    const sent = await emailBillingNotices(pool, p.workspaceId, [notice], services, log);
    log('info', 'price change notice', { workspaceId: p.workspaceId, emails: sent });
  },
});

export const walletRefundsWork = defineTask<{ workspaceId: string }>({
  name: 'wallet-refunds',
  queue: 'default',
  retries: 2,
  concurrencyKey: (p) => `wallet-refunds:${p.workspaceId}`,
  idempotencyKey: (p) => `wallet-refunds:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    const { gateway, supplier } = platformBillingFromEnv();
    const r = await processWalletRefunds(pool, p.workspaceId, { gateway, supplier });
    if (r.notices.length) await emailBillingNotices(pool, p.workspaceId, r.notices, services, log);
    if (r.processed || r.failed)
      log('info', 'wallet refunds', {
        workspaceId: p.workspaceId,
        processed: r.processed,
        failed: r.failed,
        pending: r.pending,
      });
  },
});

/** Twice a day: brands to tell about a higher price (well before it can apply). */
export const fairBillingPriceSweep: ScheduleDef = {
  name: 'fair-billing-price-sweep',
  cron: '23 5,17 * * *',
  offsetMinutes: 0,
  catchUpMinutes: 720,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesNeedingPriceNotice(pool, 500))
      enqueue(fairBillingPriceNotice, { workspaceId });
  },
};

/** Every 15 minutes: approved wallet refunds and refunds waiting at the gateway. */
export const walletRefundsSweep: ScheduleDef = {
  name: 'wallet-refunds-sweep',
  cron: '*/15 * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 60,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithRefundWork(pool, 500))
      enqueue(walletRefundsWork, { workspaceId });
  },
};

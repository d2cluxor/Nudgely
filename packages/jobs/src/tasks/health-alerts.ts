import { randomUUID } from 'node:crypto';
import { contextForAccount, isSandbox, whatsAppProviderFor } from '@nudgely/adapters';
import {
  healthAlertEmail,
  healthAlertPush,
  healthAlertWhatsAppText,
  pushOutcome,
} from '@nudgely/core';
import { ProviderError, type AdapterContext } from '@nudgely/core/ports';
import {
  checkCampaignBrake,
  claimHealthDeliveries,
  healthChecksDue,
  healthWhatsAppTarget,
  recordHealthDeliveries,
  recordReleasePushDevices,
  releasePushTargets,
  runHealthCheck,
  sendAccount,
  type HealthDeliveryClaim,
  type HealthDeliveryResult,
  type HealthWhatsAppTarget,
  type Pool,
} from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef, type TaskContext } from '../task';
import { appBaseUrl, senders } from './release-notes';

/**
 * Health alerts (F3, migration 091). `health-alerts-check` evaluates one brand (sending stopped,
 * failure spike, broken connections, number quality / restriction / lowered limit, blocked
 * templates in use, silent Meta webhooks, campaigns stopped by the safety brake), opens, reminds
 * or resolves its alerts, then sends the email, push and WhatsApp notices that are waiting. The
 * minute sweep picks brands due a check (every 5 minutes, at once after a Meta webhook asked for
 * one, or with notices waiting).
 */

/** Pacing between sends. Tests set the gaps to 0. */
export const healthAlertPacing = { batch: 50, batches: 4, emailGapMs: 300, pushGapMs: 20 };

const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

export interface HealthNoticeSummary {
  sent: number;
  skipped: number;
  failed: number;
}

async function sendWhatsApp(
  ctx: TaskContext,
  workspaceId: string,
  target: HealthWhatsAppTarget,
  c: HealthDeliveryClaim,
): Promise<HealthDeliveryResult> {
  if (!target.ok) return { id: c.id, status: 'skipped', reason: target.reason };
  try {
    let actx: AdapterContext = {
      workspaceId,
      channelAccountId: target.accountId,
      requestId: randomUUID(),
      credentials: {
        use: () => Promise.reject(new ProviderError('auth_expired', false, 'token_missing')),
      },
    };
    if (!isSandbox(target.provider)) {
      if (!ctx.services.vault)
        return { id: c.id, status: 'skipped', reason: 'vault_not_configured' };
      const a = await sendAccount(ctx.pool, ctx.services.vault, workspaceId, target.accountId);
      if (!a) return { id: c.id, status: 'skipped', reason: 'no_connected_number' };
      actx = contextForAccount(workspaceId, a);
    }
    const text = healthAlertWhatsAppText(c.brandName, c.copy);
    await whatsAppProviderFor(target.provider).sendTemplate(actx, {
      to: target.phone,
      templateName: target.templateName,
      language: target.language,
      components: target.bodyVariable
        ? [{ type: 'body', parameters: [{ type: 'text', text }] }]
        : [],
      clientReference: `alert:${c.id}`,
      category: 'utility',
    });
    return { id: c.id, status: 'sent' };
  } catch (err) {
    const reason =
      err instanceof ProviderError
        ? `${err.kind}${err.providerCode ? `:${err.providerCode}` : ''}`
        : String((err as Error)?.message ?? err);
    return { id: c.id, status: 'failed', reason: reason.slice(0, 120) };
  }
}

/** Sends waiting notices for one brand, a few batches per run. */
export async function deliverHealthNotices(
  ctx: TaskContext,
  workspaceId: string,
): Promise<HealthNoticeSummary & { left: boolean }> {
  const send = senders(ctx.services);
  const base = appBaseUrl();
  const sum = { sent: 0, skipped: 0, failed: 0, left: false };
  let target: HealthWhatsAppTarget | null = null;
  for (let round = 0; round < healthAlertPacing.batches; round++) {
    const claims = await claimHealthDeliveries(ctx.pool, workspaceId, healthAlertPacing.batch);
    if (!claims.length) return sum;
    const results: HealthDeliveryResult[] = [];
    const pushes = claims.filter((c) => c.channel === 'push' && c.userId);
    const targets = pushes.length
      ? await releasePushTargets(ctx.pool, workspaceId, [...new Set(pushes.map((c) => c.userId!))])
      : [];
    const deviceResults: { subscriptionId: string; status: number; error?: string }[] = [];
    let mailed = 0;
    for (const c of claims) {
      const url = `${base}/w/${c.brandSlug}${c.copy.href}`;
      if (c.channel === 'email') {
        if (!send.mail || !c.email) {
          results.push({
            id: c.id,
            status: 'skipped',
            reason: send.mail ? 'no_email' : 'email_not_configured',
          });
          continue;
        }
        if (mailed++ > 0) await sleep(healthAlertPacing.emailGapMs);
        try {
          await send.mail(
            healthAlertEmail({
              to: c.email,
              name: c.name,
              brandName: c.brandName,
              copy: c.copy,
              url,
              settingsUrl: `${base}/w/${c.brandSlug}/settings/alerts`,
            }),
          );
          results.push({ id: c.id, status: 'sent' });
        } catch (err) {
          results.push({
            id: c.id,
            status: 'failed',
            reason: String((err as Error)?.message ?? err).slice(0, 80),
          });
        }
      } else if (c.channel === 'push') {
        const mine = targets.filter((t) => t.userId === c.userId);
        if (!mine.length) {
          results.push({ id: c.id, status: 'skipped', reason: 'no_device' });
          continue;
        }
        const payload = healthAlertPush({
          slug: c.brandSlug,
          alertId: c.alertId,
          event: c.event,
          copy: c.copy,
        });
        let ok = false;
        let reason = 'push_failed';
        for (const t of mine) {
          await sleep(healthAlertPacing.pushGapMs);
          const r =
            t.kind === 'expo'
              ? await send.expo(t, payload)
              : send.web
                ? await send.web(t, payload)
                : { status: 0, error: 'push_not_configured' };
          deviceResults.push({
            subscriptionId: t.subscriptionId,
            status: r.status,
            error: r.error,
          });
          if (pushOutcome(r.status) === 'ok') ok = true;
          else reason = r.error ?? `http_${r.status}`;
        }
        results.push(
          ok
            ? { id: c.id, status: 'sent' }
            : { id: c.id, status: reason === 'push_not_configured' ? 'skipped' : 'failed', reason },
        );
      } else {
        target ??= await healthWhatsAppTarget(ctx.pool, workspaceId);
        results.push(await sendWhatsApp(ctx, workspaceId, target, c));
      }
    }
    await recordReleasePushDevices(ctx.pool, workspaceId, deviceResults);
    await recordHealthDeliveries(ctx.pool, workspaceId, results);
    for (const r of results) sum[r.status]++;
    if (claims.length < healthAlertPacing.batch) return sum;
  }
  sum.left = true;
  return sum;
}

export const healthAlertsCheck = defineTask<{ workspaceId: string }>({
  name: 'health-alerts-check',
  queue: 'notify',
  retries: 1,
  concurrencyKey: (p) => `health:${p.workspaceId}`,
  idempotencyKey: (p) => `health-check:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, ctx) {
    const check = await runHealthCheck(ctx.pool, p.workspaceId);
    const notices = await deliverHealthNotices(ctx, p.workspaceId);
    if (notices.left)
      ctx.enqueue(healthAlertsCheck, { workspaceId: p.workspaceId }, { delayMs: 1000 });
    if (
      check.opened ||
      check.reminded ||
      check.resolved ||
      notices.sent ||
      notices.failed ||
      notices.skipped
    )
      ctx.log(notices.failed ? 'warn' : 'info', 'health alerts', {
        workspaceId: p.workspaceId,
        ...check,
        sent: notices.sent,
        skipped: notices.skipped,
        failed: notices.failed,
      });
  },
});

/** Every minute: brands due a check (each about every 5 minutes; sooner when asked). */
export const healthAlertsSweep: ScheduleDef = {
  name: 'health-alerts-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const workspaceId of await healthChecksDue(pool, 500))
      enqueue(healthAlertsCheck, { workspaceId });
  },
};

// ---------------------------------------------------------------------------------------------
// Safety brake hook for the campaign sender
// ---------------------------------------------------------------------------------------------

const lastBrakeCheck = new Map<string, number>();
/** Checks at least this often while a run sends; a batch with failures is checked at once. */
export const BRAKE_CHECK_EVERY_MS = 5_000;

/**
 * Called after every campaign batch (one small call in the send loop). Returns true when the
 * safety brake paused the campaign, so the loop stops; owners and admins are alerted at once.
 */
export async function brakeAfterBatch(
  ctx: { pool: Pool; log: TaskContext['log']; enqueue: TaskContext['enqueue'] },
  workspaceId: string,
  runId: string,
  batch: { sent: number; failed: number },
): Promise<boolean> {
  const now = Date.now();
  const last = lastBrakeCheck.get(runId);
  const failing = batch.failed > 0 && batch.failed * 10 >= batch.sent + batch.failed;
  if (last !== undefined && !failing && now - last < BRAKE_CHECK_EVERY_MS) return false;
  lastBrakeCheck.set(runId, now);
  if (lastBrakeCheck.size > 5000) lastBrakeCheck.clear();
  try {
    const r = await checkCampaignBrake(ctx.pool, workspaceId, runId);
    if (!r.tripped) return false;
    lastBrakeCheck.delete(runId);
    ctx.log('warn', 'safety brake paused a campaign', {
      workspaceId,
      runId,
      campaignId: r.campaignId ?? null,
      reason: r.reason ?? null,
    });
    ctx.enqueue(healthAlertsCheck, { workspaceId });
    return true;
  } catch (err) {
    // The brake must never stop a healthy send by crashing it.
    ctx.log('error', 'safety brake check failed', {
      workspaceId,
      runId,
      error: String((err as Error)?.message ?? err).slice(0, 120),
    });
    return false;
  }
}

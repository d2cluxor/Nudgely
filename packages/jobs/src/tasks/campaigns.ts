import { randomUUID } from 'node:crypto';
import {
  contextForAccount,
  isSandbox,
  SandboxWhatsAppProvider,
  whatsAppProviderFor,
} from '@nudgely/adapters';
import { hasSendMedia, resolveSendMedia } from '@nudgely/core';
import { ProviderError, type AdapterContext } from '@nudgely/core/ports';
import {
  channelAccountForMessage,
  sendAccount,
  type CredentialVault,
  type Pool,
  type WhatsAppSendAccount,
  activeCampaignRuns,
  campaignRunChannel,
  campaignsAwaitingAbWinner,
  decideAbWinner,
  dueDripSteps,
  startDripStep,
  dueCampaigns,
  sendEmailRunBatch,
  recordMessageStatus,
  sendRunBatch,
  startCampaign,
  messageIsMarketing,
  workspaceSendStanding,
  type SendStanding,
  type SendOutcome,
  type SendRequest,
  templateMediaForSend,
  markTemplateBid,
  maxPriceUnavailable,
  runTemplateCapChanges,
} from '@nudgely/db';
import { defineTask, uuidPayload, type Logger, type ScheduleDef } from '../task';
import { brakeAfterBatch } from './health-alerts';

/** How long one campaign-send run keeps sending before handing back to the sweep. */
export const SEND_SLICE_MS = 50_000;
const BATCH = 50;
const EMAIL_MPS = 8;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface SendDeps {
  pool: Pool;
  vault?: CredentialVault;
}

const NO_CREDENTIALS = {
  use: () => Promise.reject(new Error('no credentials configured for this provider')),
};
const ACCOUNT_TTL_MS = 5 * 60_000;
const STANDING_TTL_MS = 60_000;

/**
 * Builds the adapter context for a message: the sandbox needs nothing; a Meta number needs its
 * ids and access token, read from the vault once per account and kept for five minutes in this
 * run's memory only.
 */
export function contextFor(workspaceId: string, deps?: SendDeps) {
  const cache = new Map<string, { at: number; account: WhatsAppSendAccount }>();
  let standing: { at: number; s: SendStanding } | null = null;
  return async (provider: string, messageId: string): Promise<AdapterContext> => {
    // A brand suspended from the console, or fully paused for an unpaid plan, sends nothing;
    // while only marketing is paused, order updates still go.
    if (deps?.pool) {
      if (!standing || Date.now() - standing.at > STANDING_TTL_MS)
        standing = { at: Date.now(), s: await workspaceSendStanding(deps.pool, workspaceId) };
      if (standing.s === 'paused') throw new ProviderError('account_suspended', false);
      if (
        standing.s === 'marketing_paused' &&
        (await messageIsMarketing(deps.pool, workspaceId, messageId))
      )
        throw new ProviderError('account_suspended', false, 'billing_hold');
    }
    const base = {
      workspaceId,
      channelAccountId: 'unknown',
      requestId: randomUUID(),
      credentials: NO_CREDENTIALS,
    };
    if (isSandbox(provider) || !deps?.vault) return base;
    const accountId = await channelAccountForMessage(deps.pool, workspaceId, messageId);
    if (!accountId) return base;
    let account = cache.get(accountId);
    if (!account || Date.now() - account.at > ACCOUNT_TTL_MS) {
      const a = await sendAccount(deps.pool, deps.vault, workspaceId, accountId);
      if (!a) return base;
      account = { at: Date.now(), account: a };
      cache.set(a.id, account);
    }
    return contextForAccount(workspaceId, account.account);
  };
}

export function sendFailure(err: unknown): SendOutcome {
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

/** Sends one template message through the account's provider. */
export function providerSend(workspaceId: string, deps?: SendDeps) {
  const ctxFor = contextFor(workspaceId, deps);
  return async (provider: string, req: SendRequest): Promise<SendOutcome> => {
    try {
      const ctx = await ctxFor(provider, req.messageId);
      const p = whatsAppProviderFor(provider);
      // Header and carousel files: upload once per number, then send by Meta media id.
      let components = req.components;
      if (hasSendMedia(components)) {
        const pool = deps?.pool;
        if (!pool) throw new ProviderError('bad_request', false, 'media_missing');
        components = await resolveSendMedia(components, (fileId) =>
          templateMediaForSend(
            pool,
            workspaceId,
            ctx.channelAccountId,
            fileId,
            async (file) => (await p.uploadMedia(ctx, file)).mediaId,
          ).catch((err: unknown) => {
            if (err instanceof ProviderError) throw err;
            throw new ProviderError('bad_request', false, 'media_missing');
          }),
        );
      }
      const msg = {
        to: req.to,
        templateName: req.templateName,
        language: req.language,
        components,
        clientReference: req.messageId,
        ...(req.category ? { category: req.category } : {}),
      };
      let r;
      try {
        r = await p.sendTemplate(ctx, {
          ...msg,
          ...(req.bidMultiplier ? { bidMultiplier: req.bidMultiplier } : {}),
        });
      } catch (err) {
        // G11: Meta does not offer max price in this customer's country (131065).
        if (!(err instanceof ProviderError) || err.providerCode !== '131065' || !deps?.pool)
          throw err;
        const u = await maxPriceUnavailable(deps.pool, workspaceId, req.messageId);
        if (
          u.action !== 'send_uncapped' ||
          !u.templateId ||
          !u.externalTemplateId ||
          !p.setTemplateMaxPrice
        )
          throw err;
        // The brand chose the normal rate: take the cap off the template, then try once more.
        await p.setTemplateMaxPrice(ctx, u.externalTemplateId, null);
        await markTemplateBid(deps.pool, workspaceId, u.templateId, null);
        r = await p.sendTemplate(ctx, msg);
      }
      return {
        ok: true,
        providerMessageId: r.providerMessageId,
        pricingCategory: r.pricingHint?.category,
        ...(r.route ? { route: r.route } : {}),
      };
    } catch (err) {
      return sendFailure(err);
    }
  };
}

const sandbox = new SandboxWhatsAppProvider();

/**
 * G11 max price: before a run sends, set (or clear) the cap on its templates at Meta. A refusal
 * (account not enrolled in max price, template not eligible) is logged and the run sends at the
 * normal rate: no message carries a multiplier unless the template has a cap.
 */
export async function syncRunTemplateCaps(
  pool: Pool,
  workspaceId: string,
  runId: string,
  vault: CredentialVault | undefined,
  log: Logger,
): Promise<number> {
  let changed = 0;
  for (const c of await runTemplateCapChanges(pool, workspaceId, runId)) {
    try {
      if (!vault) break;
      const a = await sendAccount(pool, vault, workspaceId, c.channelAccountId);
      if (!a || isSandbox(a.provider)) continue;
      const prov = whatsAppProviderFor(a.provider);
      if (!prov.setTemplateMaxPrice) continue;
      await prov.setTemplateMaxPrice(
        contextForAccount(workspaceId, a),
        c.externalTemplateId,
        c.bidAmount,
      );
      await markTemplateBid(pool, workspaceId, c.templateId, c.bidAmount);
      changed++;
    } catch (err) {
      log('warn', 'template max price not set', {
        workspaceId,
        runId,
        templateId: c.templateId,
        error: err instanceof ProviderError ? (err.providerCode ?? err.kind) : 'error',
      });
    }
  }
  return changed;
}

/** `campaign-start` (doc 04 §7): freeze the audience into queued messages, then start sending. */
export const campaignStart = defineTask<{ workspaceId: string; campaignId: string }>({
  name: 'campaign-start',
  queue: 'campaigns',
  retries: 2,
  concurrencyKey: (p) => p.campaignId,
  idempotencyKey: (p) => `campaign-start:${p.campaignId}`,
  parse: uuidPayload('workspaceId', 'campaignId'),
  async run(p, { pool, log, enqueue }) {
    const runId = await startCampaign(pool, p.workspaceId, p.campaignId);
    log('info', runId ? 'campaign started' : 'campaign not started', {
      workspaceId: p.workspaceId,
      campaignId: p.campaignId,
      runId,
    });
    if (runId) enqueue(campaignSend, { workspaceId: p.workspaceId, runId });
  },
});

/**
 * `campaign-send`: batches for up to SEND_SLICE_MS, paced to the provider's throughput. A run
 * that is still going (or deferred by quiet hours) is picked up again by the minute sweep.
 */
export const campaignSend = defineTask<{ workspaceId: string; runId: string }>({
  name: 'campaign-send',
  queue: 'campaigns',
  retries: 3,
  concurrencyKey: (p) => p.runId,
  idempotencyKey: (p) => `campaign-send:${p.runId}`,
  parse: uuidPayload('workspaceId', 'runId'),
  async run(p, { pool, log, services, enqueue }) {
    const started = Date.now();
    if ((await campaignRunChannel(pool, p.workspaceId, p.runId)) === 'email') {
      const { emailSend, sandboxEmailReceipts } = await import('./email');
      const sendEmail = emailSend(p.workspaceId, pool);
      const totals = { sent: 0, failed: 0, skipped: 0 };
      let last = '';
      while (Date.now() - started < SEND_SLICE_MS) {
        const batchStart = Date.now();
        const b = await sendEmailRunBatch(pool, p.workspaceId, p.runId, sendEmail, {
          limit: BATCH,
        });
        totals.sent += b.sent;
        totals.failed += b.failed;
        totals.skipped += b.skipped;
        last = b.state;
        if (b.sandboxSent?.length)
          await sandboxEmailReceipts(
            pool,
            p.workspaceId,
            b.sandboxSent.map((x) => ({ ...x, provider: 'sandbox' })),
          );
        if (await brakeAfterBatch({ pool, log, enqueue }, p.workspaceId, p.runId, b)) break; // F3 safety brake
        if (b.state !== 'continue') break;
        // Resend allows 10 requests a second per account; stay well under it.
        const wait =
          Math.ceil(((b.sent + b.failed) / EMAIL_MPS) * 1000) - (Date.now() - batchStart);
        if (wait > 0) await sleep(wait);
      }
      log('info', 'email campaign batch slice', {
        workspaceId: p.workspaceId,
        runId: p.runId,
        state: last,
        ...totals,
        ms: Date.now() - started,
      });
      return;
    }
    const send = providerSend(p.workspaceId, { pool, vault: services.vault });
    await syncRunTemplateCaps(pool, p.workspaceId, p.runId, services.vault, log);
    const totals = { sent: 0, failed: 0, skipped: 0 };
    let last = '';
    let concurrency = 4; // raised to the number's speed once the first batch names the provider
    let batch = BATCH;
    while (Date.now() - started < SEND_SLICE_MS) {
      const batchStart = Date.now();
      const b = await sendRunBatch(pool, p.workspaceId, p.runId, send, {
        limit: batch,
        concurrency,
      });
      if (b.provider) {
        const mps = safeThroughput(b.provider);
        concurrency = sendConcurrency(mps);
        batch = Math.min(500, Math.max(BATCH, mps)); // about one second of sending per batch
      }
      totals.sent += b.sent;
      totals.failed += b.failed;
      totals.skipped += b.skipped;
      last = b.state;
      if (b.provider && isSandbox(b.provider) && b.sentIds?.length) {
        for (const s of b.sentIds)
          for (const ev of sandbox.receiptsFor(s.providerMessageId, s.sentAt))
            await recordMessageStatus(pool, p.workspaceId, ev);
      }
      if (await brakeAfterBatch({ pool, log, enqueue }, p.workspaceId, p.runId, b)) break; // F3 safety brake
      if (b.state !== 'continue') break;
      const mps = b.provider ? safeThroughput(b.provider) : 20;
      const minMs = Math.ceil(((b.sent + b.failed) / mps) * 1000);
      const wait = minMs - (Date.now() - batchStart);
      if (wait > 0) await sleep(wait);
    }
    log('info', 'campaign batch slice', {
      workspaceId: p.workspaceId,
      runId: p.runId,
      state: last,
      ...totals,
      ms: Date.now() - started,
    });
  },
});

/**
 * Provider calls in flight at once for a number allowed `mps` messages a second: enough that a
 * ~200 ms round trip still reaches the allowed speed, capped at 32. The pacing above still keeps
 * the average at or under `mps`.
 */
export function sendConcurrency(mps: number): number {
  return Math.min(32, Math.max(1, Math.ceil(mps / 4)));
}

function safeThroughput(provider: string): number {
  try {
    return Math.max(1, whatsAppProviderFor(provider).throughputMps);
  } catch {
    return 20;
  }
}

/** Every minute: start due campaigns and keep active runs sending (also after restarts). */
export const campaignsDueSweep: ScheduleDef = {
  name: 'campaigns-due-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue, log }) {
    const due = await dueCampaigns(pool, 100);
    for (const d of due) enqueue(campaignStart, d);
    const runs = await activeCampaignRuns(pool, 200);
    for (const r of runs) enqueue(campaignSend, r);
    // A/B tests whose wait is over: pick the winner and send it to everyone else.
    let winners = 0;
    for (const t of await campaignsAwaitingAbWinner(pool, 50)) {
      try {
        const w = await decideAbWinner(pool, t.workspaceId, t.campaignId);
        if (!w) continue;
        winners++;
        if (w.runId) enqueue(campaignSend, { workspaceId: t.workspaceId, runId: w.runId });
      } catch (err) {
        log('error', 'A/B winner failed', { ...t, error: String((err as Error)?.message ?? err) });
      }
    }
    // Follow-up messages that are due become campaigns of their own.
    let followUps = 0;
    for (const d of await dueDripSteps(pool, 50)) {
      try {
        const child = await startDripStep(pool, d.workspaceId, d.campaignId, d.step);
        if (!child) continue;
        followUps++;
        enqueue(campaignStart, { workspaceId: d.workspaceId, campaignId: child });
      } catch (err) {
        log('error', 'follow-up failed', { ...d, error: String((err as Error)?.message ?? err) });
      }
    }
    if (due.length || runs.length || winners || followUps)
      log('info', 'campaigns swept', { due: due.length, runs: runs.length, winners, followUps });
  },
};

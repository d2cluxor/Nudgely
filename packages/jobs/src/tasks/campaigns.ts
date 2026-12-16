import { randomUUID } from 'node:crypto';
import { isSandbox, SandboxWhatsAppProvider, whatsAppProviderFor } from '@nudgely/adapters';
import { ProviderError, type AdapterContext } from '@nudgely/core/ports';
import {
  activeCampaignRuns,
  dueCampaigns,
  recordMessageStatus,
  sendRunBatch,
  startCampaign,
  type SendOutcome,
  type SendRequest,
} from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';

/** How long one campaign-send run keeps sending before handing back to the sweep. */
export const SEND_SLICE_MS = 50_000;
const BATCH = 50;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Sends one message through the account's provider. Credentials are not wired yet: the only
 * provider (sandbox) needs none, and the Meta adapter will receive a vault-backed handle.
 */
export function providerSend(workspaceId: string, channelAccountId = 'unknown') {
  return async (provider: string, req: SendRequest): Promise<SendOutcome> => {
    const ctx: AdapterContext = {
      workspaceId,
      channelAccountId,
      requestId: randomUUID(),
      credentials: {
        use: () => Promise.reject(new Error('no credentials configured for this provider')),
      },
    };
    try {
      const p = whatsAppProviderFor(provider);
      const r = await p.sendTemplate(ctx, {
        to: req.to,
        templateName: req.templateName,
        language: req.language,
        components: req.components,
        clientReference: req.messageId,
      });
      return {
        ok: true,
        providerMessageId: r.providerMessageId,
        pricingCategory: r.pricingHint?.category,
      };
    } catch (err) {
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
  };
}

const sandbox = new SandboxWhatsAppProvider();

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
  async run(p, { pool, log }) {
    const started = Date.now();
    const send = providerSend(p.workspaceId);
    const totals = { sent: 0, failed: 0, skipped: 0 };
    let last = '';
    while (Date.now() - started < SEND_SLICE_MS) {
      const batchStart = Date.now();
      const b = await sendRunBatch(pool, p.workspaceId, p.runId, send, { limit: BATCH });
      totals.sent += b.sent;
      totals.failed += b.failed;
      totals.skipped += b.skipped;
      last = b.state;
      if (b.provider && isSandbox(b.provider) && b.sentIds?.length) {
        for (const s of b.sentIds)
          for (const ev of sandbox.receiptsFor(s.providerMessageId, s.sentAt))
            await recordMessageStatus(pool, p.workspaceId, ev);
      }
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
    if (due.length || runs.length)
      log('info', 'campaigns swept', { due: due.length, runs: runs.length });
  },
};

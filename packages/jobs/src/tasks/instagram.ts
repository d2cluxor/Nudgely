import { contextForAccount, instagramProviderFor } from '@nudgely/adapters';
import { ProviderError, type AdapterContext } from '@nudgely/core/ports';
import {
  claimPublicReplies,
  instagramProfilesToFetch,
  processInstagramEvents,
  recordPublicReply,
  sendAccount,
  setInstagramProfile,
  workspacesWithInstagramWork,
  workspacesWithPendingInstagram,
  type CredentialVault,
  type Pool,
} from '@nudgely/db';
import { randomUUID } from 'node:crypto';
import { defineTask, uuidPayload, type ScheduleDef } from '../task';
import { journeysAdvance } from './journeys';
import { pushNotify } from './push';

/** Adapter context for an Instagram account (a test account needs no token). */
export async function instagramContext(
  pool: Pool,
  vault: CredentialVault | undefined,
  workspaceId: string,
  accountId: string,
  provider: string,
): Promise<AdapterContext> {
  if (provider === 'instagram_sandbox' || !vault)
    return {
      workspaceId,
      channelAccountId: accountId,
      requestId: randomUUID(),
      credentials: {
        use: () => Promise.reject(new ProviderError('auth_expired', false, 'token_missing')),
      },
    };
  const a = await sendAccount(pool, vault, workspaceId, accountId);
  if (!a) throw new ProviderError('bad_request', false, 'account_missing');
  return contextForAccount(workspaceId, a);
}

/** `normalize-inbound` for Instagram: DMs, echoes, reads and comments. */
export const instagramEventsProcess = defineTask<{ workspaceId: string }>({
  name: 'instagram-events-process',
  queue: 'commerce',
  retries: 3,
  concurrencyKey: (p) => `ig:${p.workspaceId}`,
  idempotencyKey: (p) => `instagram-events:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, enqueue }) {
    const started = Date.now();
    const total = { processed: 0, ignored: 0, failed: 0, replies: 0 };
    while (Date.now() - started < 50_000) {
      const r = await processInstagramEvents(pool, p.workspaceId, 200);
      total.processed += r.processed;
      total.ignored += r.ignored;
      total.failed += r.failed;
      total.replies += r.replies;
      if (r.processed + r.ignored + r.failed < 200) break;
    }
    if (total.processed) {
      // Private replies to comments and team replies go out with the queued replies.
      enqueue(journeysAdvance, { workspaceId: p.workspaceId });
      enqueue(instagramWork, { workspaceId: p.workspaceId });
      enqueue(pushNotify, { workspaceId: p.workspaceId });
    }
    if (total.processed + total.ignored + total.failed)
      log(total.failed ? 'warn' : 'info', 'instagram events processed', {
        workspaceId: p.workspaceId,
        ...total,
      });
  },
});

/** Public replies under comments, and names for new Instagram contacts. */
export const instagramWork = defineTask<{ workspaceId: string }>({
  name: 'instagram-work',
  queue: 'notify',
  retries: 2,
  concurrencyKey: (p) => `igw:${p.workspaceId}`,
  idempotencyKey: (p) => `instagram-work:${p.workspaceId}`,
  parse: uuidPayload('workspaceId'),
  async run(p, { pool, log, services }) {
    const ctxs = new Map<string, AdapterContext>();
    const ctxFor = async (accountId: string, provider: string) => {
      let c = ctxs.get(accountId);
      if (!c)
        ctxs.set(
          accountId,
          (c = await instagramContext(pool, services.vault, p.workspaceId, accountId, provider)),
        );
      return c;
    };
    let replied = 0;
    for (const job of await claimPublicReplies(pool, p.workspaceId, 20)) {
      try {
        const r = await instagramProviderFor(job.provider).replyToComment(
          await ctxFor(job.accountId, job.provider),
          job.commentId,
          job.text,
        );
        await recordPublicReply(pool, p.workspaceId, job.id, { ok: true, replyId: r.commentId });
        replied++;
      } catch (err) {
        const e = err instanceof ProviderError ? err : null;
        await recordPublicReply(pool, p.workspaceId, job.id, {
          ok: false,
          error: e?.providerCode ?? e?.kind ?? 'unknown',
          retry: e?.retryable ?? false,
        });
      }
    }
    let named = 0;
    for (const c of await instagramProfilesToFetch(pool, p.workspaceId, 20)) {
      try {
        await setInstagramProfile(
          pool,
          p.workspaceId,
          c.contactId,
          await instagramProviderFor(c.provider).getProfile(
            await ctxFor(c.accountId, c.provider),
            c.igsid,
          ),
        );
        named++;
      } catch (err) {
        // Not retryable (no permission, gone): mark as checked so we stop asking.
        if (!(err instanceof ProviderError) || !err.retryable)
          await setInstagramProfile(pool, p.workspaceId, c.contactId, {
            name: null,
            username: null,
          });
      }
    }
    if (replied || named)
      log('info', 'instagram work', { workspaceId: p.workspaceId, replied, named });
  },
});

export const instagramEventsSweep: ScheduleDef = {
  name: 'instagram-events-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const workspaceId of await workspacesWithPendingInstagram(pool, 1000))
      enqueue(instagramEventsProcess, { workspaceId });
    for (const workspaceId of await workspacesWithInstagramWork(pool, 1000))
      enqueue(instagramWork, { workspaceId });
  },
};

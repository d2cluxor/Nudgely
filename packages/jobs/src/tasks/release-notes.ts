import {
  expoPushConfigFromEnv,
  expoPushSender,
  webPushConfigFromEnv,
  webPushSender,
} from '@nudgely/adapters';
import { pushOutcome, releaseNoteEmail, releaseNotePushPayload, whatsNewPath } from '@nudgely/core';
import {
  claimReleaseNotices,
  finishReleaseNotices,
  queueReleaseNotices,
  recordReleaseNotices,
  recordReleasePushDevices,
  releaseNoticeNote,
  releaseNotesDue,
  releasePushTargets,
  type ReleaseResult,
} from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef, type TaskServices } from '../task';

/**
 * `release-notes-notify`: the notice to brands when staff publish a release note with email
 * and/or push turned on (E9, migration 088). Delivery rows are unique per note, person and
 * channel, so a note is never emailed twice to the same person, and each row is sent at most
 * once. Sending is paced (Resend allows a few emails a second) and done in batches: a run sends
 * one batch and queues the next run until nothing is left.
 */

/** Pacing between sends. Tests set the gaps to 0. */
export const releaseNoticePacing = {
  emailBatch: 40,
  emailGapMs: 600,
  pushBatch: 100,
  pushGapMs: 20,
};

const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

/** The web app's address for links in emails and pushes. */
export function appBaseUrl(env: Record<string, string | undefined> = process.env): string {
  return (env.APP_BASE_URL || env.BETTER_AUTH_URL || 'http://localhost:3000').replace(/\/+$/, '');
}

type Mail = { to: string; subject: string; text: string; html: string };
let envMail: ((m: Mail) => Promise<void>) | null | undefined;
/** Resend over HTTPS with RESEND_API_KEY and MAIL_FROM (the same settings as the web app's system email). */
function mailFromEnv(): ((m: Mail) => Promise<void>) | null {
  if (envMail !== undefined) return envMail;
  const key = process.env.RESEND_API_KEY;
  const from = process.env.MAIL_FROM;
  envMail =
    key && from
      ? async (m) => {
          const res = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
            body: JSON.stringify({
              from,
              to: [m.to],
              subject: m.subject,
              text: m.text,
              html: m.html,
            }),
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) throw new Error(`http_${res.status}`);
        }
      : null;
  return envMail;
}

let envPush: ReturnType<typeof webPushSender> | null | undefined;
function webPushFromEnv() {
  if (envPush === undefined) {
    const cfg = webPushConfigFromEnv();
    envPush = cfg ? webPushSender(cfg) : null;
  }
  return envPush;
}
let envExpo: ReturnType<typeof expoPushSender> | undefined;

export function senders(services: TaskServices) {
  return {
    mail: services.systemMail ?? mailFromEnv(),
    web: services.pushSender ?? webPushFromEnv(),
    expo: services.expoPushSender ?? (envExpo ??= expoPushSender(expoPushConfigFromEnv())),
  };
}

export const releaseNotesNotify = defineTask<{ noteId: string }>({
  name: 'release-notes-notify',
  queue: 'notify',
  retries: 2,
  concurrencyKey: (p) => `release-note:${p.noteId}`,
  parse: uuidPayload('noteId'),
  async run(p, { pool, log, enqueue, services }) {
    const note = await releaseNoticeNote(pool, p.noteId);
    if (!note) {
      await finishReleaseNotices(pool, p.noteId);
      return;
    }
    const added = await queueReleaseNotices(pool, p.noteId);
    const send = senders(services);
    const base = appBaseUrl();
    const sum = {
      added,
      emailSent: 0,
      emailFailed: 0,
      emailSkipped: 0,
      pushSent: 0,
      pushSkipped: 0,
      pushFailed: 0,
    };

    if (note.email) {
      const claims = await claimReleaseNotices(
        pool,
        p.noteId,
        'email',
        releaseNoticePacing.emailBatch,
      );
      const results: ReleaseResult[] = [];
      for (const [i, c] of claims.entries()) {
        if (!send.mail || !c.token) {
          results.push({ id: c.id, status: 'skipped', reason: 'email_not_configured' });
          sum.emailSkipped++;
          continue;
        }
        if (i > 0) await sleep(releaseNoticePacing.emailGapMs);
        try {
          await send.mail(
            releaseNoteEmail({
              to: c.email,
              name: c.name,
              brandName: c.brandName,
              note,
              readUrl: `${base}${whatsNewPath(c.brandSlug, note.id)}`,
              unsubscribeUrl: `${base}/changelog/unsubscribe/${c.token}`,
            }),
          );
          results.push({ id: c.id, status: 'sent' });
          sum.emailSent++;
        } catch (err) {
          results.push({
            id: c.id,
            status: 'failed',
            reason: String((err as Error).message ?? err).slice(0, 80),
          });
          sum.emailFailed++;
        }
      }
      await recordReleaseNotices(pool, results);
    }

    if (note.push) {
      const claims = await claimReleaseNotices(
        pool,
        p.noteId,
        'push',
        releaseNoticePacing.pushBatch,
      );
      const results: ReleaseResult[] = [];
      const byBrand = new Map<string, typeof claims>();
      for (const c of claims) byBrand.set(c.brandId, [...(byBrand.get(c.brandId) ?? []), c]);
      for (const [brandId, group] of byBrand) {
        const targets = await releasePushTargets(
          pool,
          brandId,
          group.map((c) => c.userId),
        );
        const deviceResults: { subscriptionId: string; status: number; error?: string }[] = [];
        for (const c of group) {
          const mine = targets.filter((t) => t.userId === c.userId);
          if (!mine.length) {
            results.push({ id: c.id, status: 'skipped', reason: 'no_device' });
            sum.pushSkipped++;
            continue;
          }
          const payload = releaseNotePushPayload({ slug: c.brandSlug, note });
          let ok = false;
          let reason = 'push_failed';
          for (const t of mine) {
            await sleep(releaseNoticePacing.pushGapMs);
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
          if (ok) sum.pushSent++;
          else if (reason === 'push_not_configured') sum.pushSkipped++;
          else sum.pushFailed++;
          results.push(
            ok
              ? { id: c.id, status: 'sent' }
              : {
                  id: c.id,
                  status: reason === 'push_not_configured' ? 'skipped' : 'failed',
                  reason,
                },
          );
        }
        await recordReleasePushDevices(pool, brandId, deviceResults);
      }
      await recordReleaseNotices(pool, results);
    }

    const left = await finishReleaseNotices(pool, p.noteId);
    if (left > 0) enqueue(releaseNotesNotify, { noteId: p.noteId }, { delayMs: 1000 });
    log(sum.emailFailed || sum.pushFailed ? 'warn' : 'info', 'release note notices', {
      noteId: p.noteId,
      left,
      ...sum,
    });
  },
});

/** Every minute: publish scheduled notes that are due, and pick up notices still to send. */
export const releaseNotesSweep: ScheduleDef = {
  name: 'release-notes-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, enqueue }) {
    for (const noteId of await releaseNotesDue(pool, 100)) enqueue(releaseNotesNotify, { noteId });
  },
};

import { dpdpEmail } from '@nudgely/core';
import {
  claimDpdpMail,
  dpdpHousekeeping,
  expireConsents,
  recordDpdpMail,
  workspacesWithExpiredConsents,
} from '@nudgely/db';
import { defineTask, uuidPayload, type ScheduleDef, type TaskServices } from '../task';
import { appBaseUrl } from './release-notes';

/**
 * DPDP + TRAI pack (F5, migration 093), every minute:
 * - consent expiry: granted consent past its expiry gets an expiry event (source
 *   'consent_expired'), so audiences and every send path treat it as no consent. The central send
 *   gate also checks expiry itself, so nothing is sent in the minute before the sweep.
 * - the pack's emails (DPA versions, sub-processor notices, breach notices, privacy-request
 *   confirmation links) from the outbox, each row sent at most once.
 * - housekeeping: unused confirmation links and old outbox rows.
 */

type Mail = { to: string; subject: string; text: string; html: string };
let envMail: ((m: Mail) => Promise<void>) | null | undefined;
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

/** Pacing between emails. Tests set it to 0. */
export const dpdpMailPacing = { batch: 40, gapMs: 600 };
const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

export async function sendDpdpMail(
  pool: Parameters<typeof claimDpdpMail>[0],
  services: TaskServices,
): Promise<{ sent: number; failed: number; skipped: number }> {
  const mail = services.systemMail ?? mailFromEnv();
  const claims = await claimDpdpMail(pool, dpdpMailPacing.batch);
  const base = appBaseUrl();
  const sum = { sent: 0, failed: 0, skipped: 0 };
  const results: { id: string; status: 'sent' | 'skipped' | 'failed'; reason?: string }[] = [];
  for (const [i, c] of claims.entries()) {
    if (!mail) {
      results.push({ id: c.id, status: 'skipped', reason: 'email_not_configured' });
      sum.skipped++;
      continue;
    }
    if (i > 0) await sleep(dpdpMailPacing.gapMs);
    try {
      await mail(dpdpEmail(c.kind, c.to, c.payload, base));
      results.push({ id: c.id, status: 'sent' });
      sum.sent++;
    } catch (err) {
      results.push({
        id: c.id,
        status: 'failed',
        reason: String((err as Error).message ?? err).slice(0, 80),
      });
      sum.failed++;
    }
  }
  if (results.length) await recordDpdpMail(pool, results);
  return sum;
}

/** Sends one batch of the pack's emails and queues the next batch while rows are left. */
export const dpdpMailSend = defineTask<Record<string, never>>({
  name: 'dpdp-mail-send',
  queue: 'notify',
  retries: 2,
  concurrencyKey: () => 'dpdp-mail',
  parse: (raw) => (uuidPayload()(raw), {}),
  async run(_p, { pool, log, services, enqueue }) {
    const sum = await sendDpdpMail(pool, services);
    if (sum.sent + sum.failed + sum.skipped >= dpdpMailPacing.batch)
      enqueue(dpdpMailSend, {}, { delayMs: 1000 });
    if (sum.sent || sum.failed || sum.skipped)
      log(sum.failed ? 'warn' : 'info', 'dpdp emails', sum);
  },
});

export const dpdpSweep: ScheduleDef = {
  name: 'dpdp-sweep',
  cron: '* * * * *',
  offsetMinutes: 0,
  catchUpMinutes: 5,
  async run({ pool, log, enqueue, slot }) {
    let expired = 0;
    for (const ws of await workspacesWithExpiredConsents(pool, 200))
      expired += await expireConsents(pool, ws, 1000);
    enqueue(dpdpMailSend, {});
    const house = slot.getUTCMinutes() === 7 ? await dpdpHousekeeping(pool) : null;
    if (expired || house) log('info', 'dpdp sweep', { expired, ...(house ?? {}) });
  },
};

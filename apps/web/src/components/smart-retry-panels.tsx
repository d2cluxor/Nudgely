import { retrySkipLabel, skipInfo } from '@nudgely/core';
import type { CampaignRetrySettings, CampaignRetryStats, ResendCounts } from '@nudgely/db';
import type { FormState } from '@/app/actions';
import { ActionButton } from './forms';
import { CampaignRetryForm } from './smart-retry-forms';

/** Smart retries (F2) on the campaign page: settings, results and "Resend to failed". */
const num = (n: number) => n.toLocaleString('en-IN');
const IST_MS = 330 * 60_000;
const istLocal = (d: Date | null) =>
  d ? new Date(d.getTime() + IST_MS).toISOString().slice(0, 16) : '';

/** Backup skip reasons are stored as "sms:no_consent,email:frequency_cap". */
function backupReason(code: string): string {
  return code
    .split(',')
    .map((part) => {
      const [ch, why] = part.includes(':') ? part.split(':') : ['', part];
      const label = why === 'expired' ? 'Too late to send' : skipInfo(why ?? '').label;
      return ch ? `${ch === 'sms' ? 'SMS' : 'Email'}: ${label.toLowerCase()}` : label;
    })
    .join(' · ');
}

export function CampaignRetrySettingsPanel({
  settings,
  action,
}: {
  settings: CampaignRetrySettings;
  action: (prev: FormState, form: FormData) => Promise<FormState>;
}) {
  return (
    <section
      aria-labelledby="retry-settings-title"
      className="rounded-lg border border-border bg-surface p-5"
      data-testid="retry-settings"
    >
      <h2 id="retry-settings-title" className="font-semibold">
        Resend and backup
      </h2>
      <p className="mb-4 text-sm text-fg-muted">
        WhatsApp limits how many marketing messages one person gets from all brands. Messages it
        holds back can be sent once more later; customers WhatsApp does not reach can get an SMS or
        email instead (once each).
      </p>
      {settings.problems.length ? (
        <ul role="alert" className="mb-4 list-disc rounded-md bg-warning-bg p-3 pl-8 text-sm">
          {settings.problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      ) : null}
      <CampaignRetryForm
        action={action}
        initial={{
          autoRetryHours: settings.autoRetryHours,
          offerEndsAt: istLocal(settings.offerEndsAt),
          fallbackSmsTemplateId: settings.fallbackSmsTemplateId ?? '',
          fallbackEmailTemplateId: settings.fallbackEmailTemplateId ?? '',
        }}
        editable={settings.editable}
        sms={settings.sms}
        email={settings.email}
      />
    </section>
  );
}

export function CampaignRetryResults({
  stats,
  resend,
  resendAction,
}: {
  stats: CampaignRetryStats;
  resend: ResendCounts | null;
  /** Shown when the member may create campaigns and segments. */
  resendAction: ((prev: FormState) => Promise<FormState>) | null;
}) {
  const r = stats.resend;
  const f = stats.fallback;
  const backups = f.sms.queued + f.sms.sent + f.sms.failed + f.email.sent + f.email.failed;
  const skipped = Object.entries(r.skipped);
  const backupSkipped = Object.entries(f.skipped);
  return (
    <section
      aria-labelledby="retry-results-title"
      className="space-y-4 rounded-lg border border-border bg-surface p-5"
      data-testid="retry-results"
    >
      <h2 id="retry-results-title" className="font-semibold">
        Resends and backups
      </h2>
      <dl className="grid gap-3 sm:grid-cols-3">
        <div className="rounded-md border border-border bg-bg p-4">
          <dt className="text-sm text-fg-muted">Held back by WhatsApp’s marketing limit</dt>
          <dd className="text-2xl font-semibold">{num(stats.limitFailures)}</dd>
        </div>
        <div className="rounded-md border border-border bg-bg p-4">
          <dt className="text-sm text-fg-muted">Resent after Meta’s limit</dt>
          <dd className="text-2xl font-semibold" data-testid="resent-count">
            {num(r.sent)}
          </dd>
          <dd className="text-sm text-fg-muted">
            delivered {num(r.delivered)}
            {r.failed ? ` · not delivered ${num(r.failed)}` : ''}
            {r.waiting ? ` · ${num(r.waiting)} waiting` : ''}
          </dd>
        </div>
        <div className="rounded-md border border-border bg-bg p-4">
          <dt className="text-sm text-fg-muted">Sent by SMS or email instead</dt>
          <dd className="text-2xl font-semibold">{num(backups)}</dd>
          <dd className="text-sm text-fg-muted">
            SMS {num(f.sms.sent + f.sms.queued)} (delivered {num(f.sms.delivered)}) · email{' '}
            {num(f.email.sent)} (delivered {num(f.email.delivered)})
            {f.sms.failed + f.email.failed ? ` · failed ${num(f.sms.failed + f.email.failed)}` : ''}
            {f.waiting ? ` · ${num(f.waiting)} waiting` : ''}
          </dd>
        </div>
      </dl>
      {stats.autoRetryHours === 0 && stats.limitFailures > 0 ? (
        <p className="text-sm text-fg-muted">
          Automatic resend is off for this campaign. Use “Resend to failed” below to try these
          people again.
        </p>
      ) : null}
      {skipped.length || backupSkipped.length ? (
        <details className="text-sm">
          <summary className="cursor-pointer text-primary">Why some were not resent</summary>
          <ul className="mt-2 space-y-1">
            {skipped.map(([k, n]) => (
              <li key={`r-${k}`}>
                Resend · {retrySkipLabel(k)}: {num(n)}
              </li>
            ))}
            {backupSkipped.map(([k, n]) => (
              <li key={`b-${k}`}>
                Backup · {backupReason(k)}: {num(n)}
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {resend ? (
        <div className="border-t border-border pt-4" data-testid="resend-to-failed">
          <h3 className="font-medium">Resend to failed</h3>
          <p className="mb-2 text-sm text-fg-muted">
            A draft campaign for the people whose message failed for a reason that may clear with
            time. Wrong numbers, people not on WhatsApp, opt-outs and blocks are left out.
          </p>
          {resend.included.length ? (
            <ul className="mb-2 space-y-1 text-sm">
              {resend.included.map((x) => (
                <li key={x.code}>
                  {x.label}: <span className="font-medium">{num(x.n)}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {resend.excluded.length ? (
            <details className="mb-2 text-sm">
              <summary className="cursor-pointer text-fg-muted">
                Left out: {num(resend.excluded.reduce((a, x) => a + x.n, 0))}
              </summary>
              <ul className="mt-1 space-y-1">
                {resend.excluded.map((x) => (
                  <li key={x.code}>
                    {x.label}: {num(x.n)}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
          {resend.total > 0 && resendAction ? (
            <ActionButton
              action={resendAction}
              label={`Create draft for ${num(resend.total)} ${resend.total === 1 ? 'person' : 'people'}`}
            />
          ) : resend.total === 0 ? (
            <p className="text-sm text-fg-muted">Nobody to resend to.</p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

import { CheckCircle2, CircleDashed, Mail, XCircle } from 'lucide-react';
import type { EmailSender, EmailSettings } from '@nudgely/db';
import {
  addEmailDomainAction,
  addSandboxEmailAction,
  checkEmailDomainAction,
  removeEmailSenderAction,
  saveEmailSettingsAction,
  updateEmailSenderAction,
} from '@/app/email-actions';
import { CopyField } from './channel-forms';
import { EmailDomainForm, EmailFooterForm, EmailSenderForm } from './email-forms';
import { ActionButton } from './forms';

const STATUS: Record<string, { label: string; cls: string }> = {
  pending: { label: 'Waiting for DNS', cls: 'bg-info-bg text-info' },
  active: { label: 'Ready to send', cls: 'bg-success-bg text-success' },
  error: { label: 'A DNS record is missing', cls: 'bg-danger-bg text-danger' },
  restricted: { label: 'Paused', cls: 'bg-warning-bg text-warning' },
};

function RecordStatus({ ok, pending }: { ok: boolean; pending?: boolean }) {
  if (ok)
    return (
      <span className="inline-flex items-center gap-1 text-xs font-medium text-success">
        <CheckCircle2 aria-hidden className="size-3.5" /> Found
      </span>
    );
  return pending ? (
    <span className="inline-flex items-center gap-1 text-xs font-medium text-fg-muted">
      <CircleDashed aria-hidden className="size-3.5" /> Not found yet
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 text-xs font-medium text-danger">
      <XCircle aria-hidden className="size-3.5" /> Failed
    </span>
  );
}

function SenderCard({ s, slug, canManage }: { s: EmailSender; slug: string; canManage: boolean }) {
  const st = STATUS[s.status] ?? STATUS.pending!;
  const records = [
    ...s.records.map((r) => ({
      ...r,
      ok: r.status === 'verified',
      pending: r.status !== 'failed',
    })),
    ...(s.sandbox
      ? []
      : [
          {
            purpose: 'DMARC',
            type: 'TXT',
            name: s.suggestedDmarc.name,
            value: s.dmarc.present
              ? `(already set: p=${s.dmarc.policy ?? '?'})`
              : s.suggestedDmarc.value,
            ok: s.dmarc.present,
            pending: true,
            priority: undefined,
          },
        ]),
  ];
  return (
    <li className="rounded-lg border border-border bg-bg p-4" data-testid="email-sender">
      <div className="flex flex-wrap items-start gap-3">
        <span className="grid size-11 place-items-center rounded-full bg-primary/10 text-primary">
          <Mail aria-hidden className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="font-semibold">
            {s.fromName || s.domain} &lt;{s.fromAddress}&gt;
            {s.sandbox ? (
              <span className="ml-2 rounded-full bg-warning-bg px-2 py-0.5 text-xs font-medium text-warning">
                Test sender
              </span>
            ) : null}
          </p>
          <p className="text-sm text-fg-muted">
            {s.sandbox
              ? 'Nothing is delivered. Addresses ending in bounce, softbounce or complaint simulate those results.'
              : s.replyTo
                ? `Replies go to ${s.replyTo}`
                : 'Replies come back to the sender address'}
          </p>
        </div>
        <span
          className={`rounded-full px-2 py-0.5 text-sm font-medium ${st.cls}`}
          data-testid="email-sender-status"
        >
          {st.label}
        </span>
      </div>

      {!s.sandbox && s.status !== 'active' ? (
        <div className="mt-4 space-y-3">
          <p className="text-sm">
            Add these records where your domain is managed (GoDaddy, Hostinger, Cloudflare…).
            Changes can take from a few minutes to a few hours. We check every 15 minutes, or press{' '}
            <strong>Check now</strong>.
          </p>
          <ol className="space-y-3">
            {records.map((r, i) => (
              <li key={`${r.purpose}-${i}`} className="rounded-md bg-surface-2 p-3">
                <div className="mb-2 flex items-center gap-2 text-sm">
                  <span className="font-semibold">{r.purpose}</span>
                  <span className="rounded bg-bg px-1.5 font-mono text-xs">{r.type}</span>
                  {r.priority != null ? (
                    <span className="text-xs text-fg-muted">priority {r.priority}</span>
                  ) : null}
                  <span className="flex-1" />
                  <RecordStatus ok={r.ok} pending={r.pending} />
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <CopyField label="Name / host" value={r.name} />
                  <CopyField label="Value" value={r.value} />
                </div>
              </li>
            ))}
          </ol>
          <p className="text-xs text-fg-muted">
            DMARC tells inboxes what to do with mail that fails the checks. Gmail and Yahoo require
            it from bulk senders. Start with <code>p=none</code>; tighten it later.
          </p>
        </div>
      ) : null}

      {!s.sandbox && s.status === 'active' ? (
        <dl className="mt-4 grid gap-3 sm:grid-cols-3">
          <div className="rounded-md bg-surface-2 p-3">
            <dt className="text-xs font-medium text-fg-muted">Daily marketing limit</dt>
            <dd className="mt-1 text-sm font-semibold">
              {s.warmupCap == null
                ? 'No limit'
                : `${s.warmupCap.toLocaleString('en-IN')} (warming up)`}
            </dd>
            <dd className="text-xs text-fg-muted">
              New domains start small and double each day for two weeks, so inboxes learn to trust
              you.
            </dd>
          </div>
          <div className="rounded-md bg-surface-2 p-3">
            <dt className="text-xs font-medium text-fg-muted">Sent today</dt>
            <dd className="mt-1 text-sm font-semibold">{s.sentToday.toLocaleString('en-IN')}</dd>
          </div>
          <div className="rounded-md bg-surface-2 p-3">
            <dt className="text-xs font-medium text-fg-muted">DMARC</dt>
            <dd className="mt-1 text-sm font-semibold">
              {s.dmarc.present ? `p=${s.dmarc.policy ?? 'none'}` : 'Missing'}
            </dd>
          </div>
        </dl>
      ) : null}

      {canManage ? (
        <div className="mt-4 space-y-3 border-t border-border pt-4">
          <EmailSenderForm
            action={updateEmailSenderAction.bind(null, slug, s.id)}
            initial={{
              fromName: s.fromName,
              fromLocal: s.fromAddress.split('@')[0] ?? '',
              replyTo: s.replyTo ?? '',
            }}
            domain={s.domain}
          />
          <div className="flex flex-wrap gap-2">
            {!s.sandbox ? (
              <ActionButton
                action={checkEmailDomainAction.bind(null, slug, s.id)}
                label="Check now"
              />
            ) : null}
            <ActionButton
              action={removeEmailSenderAction.bind(null, slug, s.id)}
              label="Remove"
              tone="danger"
              confirmText="Remove this sender? Email campaigns and journeys stop until you add another."
            />
          </div>
        </div>
      ) : null}
    </li>
  );
}

export function EmailChannelSection({
  slug,
  senders,
  settings,
  canManage,
  configured,
  sandboxEnabled,
}: {
  slug: string;
  senders: EmailSender[];
  settings: EmailSettings;
  canManage: boolean;
  configured: boolean;
  sandboxEnabled: boolean;
}) {
  const hasSandbox = senders.some((s) => s.sandbox);
  return (
    <section
      aria-labelledby="email-title"
      className="rounded-xl border border-border bg-surface p-5 shadow-sm"
      data-testid="email-channel"
    >
      <div className="flex items-center gap-2">
        <Mail aria-hidden className="size-5 text-primary" />
        <h2 id="email-title" className="text-h3 font-semibold">
          Email
        </h2>
      </div>
      <p className="mt-2 text-sm text-fg-muted">
        Send campaigns and journey emails from your own domain. Bounces, spam reports and
        unsubscribes are handled for you.
      </p>
      {senders.length ? (
        <ul className="mt-4 space-y-3">
          {senders.map((s) => (
            <SenderCard key={s.id} s={s} slug={slug} canManage={canManage} />
          ))}
        </ul>
      ) : null}
      {canManage && !senders.some((s) => !s.sandbox) ? (
        <div className="mt-4 rounded-lg border border-dashed border-border p-4">
          <h3 className="mb-3 font-semibold">Add your sending domain</h3>
          {!configured ? (
            <p className="mb-3 rounded-md bg-warning-bg p-3 text-sm text-warning">
              This server isn’t set up to send email yet. Set <code>RESEND_API_KEY</code> and{' '}
              <code>RESEND_WEBHOOK_SECRET</code> (see the deploy guide), then reload this page.
            </p>
          ) : null}
          <EmailDomainForm action={addEmailDomainAction.bind(null, slug)} configured={configured} />
          {sandboxEnabled && !hasSandbox ? (
            <div className="mt-3 flex flex-wrap items-center gap-2 text-sm text-fg-muted">
              <span>Just trying things out?</span>
              <ActionButton
                action={addSandboxEmailAction.bind(null, slug)}
                label="Use a test sender"
              />
            </div>
          ) : null}
        </div>
      ) : null}
      {canManage ? (
        <div className="mt-4 border-t border-border pt-4">
          <h3 className="mb-3 font-semibold">Email footer</h3>
          <EmailFooterForm
            action={saveEmailSettingsAction.bind(null, slug)}
            initial={{ address: settings.address ?? '', privacyUrl: settings.privacyUrl ?? '' }}
          />
        </div>
      ) : null}
    </section>
  );
}

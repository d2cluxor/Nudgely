import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can } from '@nudgely/core';
import {
  META_MIGRATION_DOC_URL,
  MIGRATION_STEPS,
  PROVIDER_LABEL,
  type MoveInProvider,
} from '@nudgely/core/move-in';
import { listChannelAccounts, listMoveInJobs } from '@nudgely/db';
import {
  confirmChatImportAction,
  discardChatUploadAction,
  importTemplatesAction,
  queueMoveInContactsAction,
  uploadChatExportAction,
} from '@/app/export-import-actions';
import { AudienceTabs } from '@/components/audience-tabs';
import { AutoRefresh } from '@/components/auto-refresh';
import {
  ChatImportForm,
  ImportTemplatesButton,
  MoveInContactsForm,
} from '@/components/move-in-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Moving from another provider' };

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const fmt = (n: unknown) => Number(n ?? 0).toLocaleString('en-IN');

export default async function MoveInPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'contacts.import')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const [jobs, accounts] = await Promise.all([
    listMoveInJobs(appPool(), actor),
    listChannelAccounts(appPool(), actor),
  ]);
  const connected = accounts.some(
    (a) => a.channel === 'whatsapp' && a.status === 'active' && a.provider === 'meta_cloud',
  );
  const shown = jobs.filter((j) => j.status !== 'draft');
  const running = shown.some((j) => j.status === 'queued' || j.status === 'running');
  const canChats = can(membership.role, 'inbox.reply');

  return (
    <>
      <TopBar title="Audience" />
      <main className="max-w-4xl space-y-8 p-4 lg:p-6">
        <AudienceTabs slug={slug} current="move-in" canImport />
        {running ? <AutoRefresh seconds={5} /> : null}

        <section aria-labelledby="checklist-title">
          <h2 id="checklist-title" className="text-h3 font-semibold">
            Moving from another provider
          </h2>
          <p className="mt-1 text-sm text-fg-muted">
            Coming from WATI, Interakt, AiSensy, Gallabox, Gupshup or the WhatsApp Business app?
            Follow these steps. Nudgely does not move the number for you: Meta and your old provider
            do that.
          </p>
          <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm">
            {MIGRATION_STEPS.map((s) => (
              <li key={s.title}>
                <span className="font-medium">{s.title}.</span> {s.body}
              </li>
            ))}
          </ol>
          <p className="mt-3 text-sm">
            Meta’s own guide:{' '}
            <a
              href={META_MIGRATION_DOC_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary hover:underline"
            >
              moving a phone number to a different WhatsApp Business Account
            </a>
            . Connect the number in{' '}
            <Link href={`/w/${slug}/settings/channels`} className="text-primary hover:underline">
              Settings, Channels
            </Link>
            .
          </p>
        </section>

        <section
          aria-labelledby="contacts-title"
          className="rounded-lg border border-border bg-surface p-4"
        >
          <h2 id="contacts-title" className="font-semibold">
            1. Contacts
          </h2>
          <p className="mt-1 text-sm text-fg-muted">
            Contacts are matched by mobile number, so importing twice does not make duplicates. Rows
            that cannot be imported are listed in a row report you can download.
          </p>
          <div className="mt-3">
            <MoveInContactsForm
              canDeclareConsent={can(membership.role, 'consents.opt_in')}
              queue={queueMoveInContactsAction.bind(null, slug)}
            />
          </div>
        </section>

        <section
          aria-labelledby="templates-title"
          className="rounded-lg border border-border bg-surface p-4"
        >
          <h2 id="templates-title" className="font-semibold">
            2. Approved templates
          </h2>
          <p className="mt-1 text-sm text-fg-muted">
            Your approved templates belong to your WhatsApp Business Account. Once the number is
            connected, bring them in without sending them for review again.
          </p>
          <div className="mt-3">
            {!can(membership.role, 'templates.write') ? (
              <p className="text-sm text-fg-muted">Your role cannot add templates.</p>
            ) : connected ? (
              <ImportTemplatesButton run={importTemplatesAction.bind(null, slug)} />
            ) : (
              <p className="text-sm">
                Connect your number first in{' '}
                <Link
                  href={`/w/${slug}/settings/channels`}
                  className="text-primary hover:underline"
                >
                  Settings, Channels
                </Link>
                .
              </p>
            )}
          </div>
        </section>

        <section
          aria-labelledby="chats-title"
          className="rounded-lg border border-border bg-surface p-4"
        >
          <h2 id="chats-title" className="font-semibold">
            3. Old chats (optional)
          </h2>
          <p className="mt-1 text-sm text-fg-muted">
            In the WhatsApp app, open a chat, tap More, then Export chat, and upload the file. The
            messages show on the customer’s page marked “Imported”. They are history only: never
            sent again, not counted in reports or billing. Numbers you keep using in the WhatsApp
            Business app bring up to 6 months of chats over automatically.
          </p>
          <div className="mt-3">
            {canChats ? (
              <ChatImportForm
                upload={uploadChatExportAction.bind(null, slug)}
                confirm={confirmChatImportAction.bind(null, slug)}
                discard={discardChatUploadAction.bind(null, slug)}
              />
            ) : (
              <p className="text-sm text-fg-muted">Your role cannot import chats.</p>
            )}
          </div>
        </section>

        {shown.length ? (
          <section aria-labelledby="jobs-title">
            <h2 id="jobs-title" className="text-h3 font-semibold">
              Uploads
            </h2>
            <ul className="mt-2 divide-y divide-border text-sm">
              {shown.map((j) => (
                <li key={j.id} className="py-2">
                  <div className="font-medium">
                    {j.fileName}{' '}
                    <span className="font-normal text-fg-muted">
                      ·{' '}
                      {j.kind === 'contacts'
                        ? `contacts from ${PROVIDER_LABEL[(j.provider ?? 'other') as MoveInProvider] ?? 'a file'}`
                        : 'chat'}{' '}
                      · {timeFmt.format(j.createdAt)} · {j.by ?? '—'}
                    </span>
                  </div>
                  {j.status === 'queued' || j.status === 'running' ? (
                    <div className="mt-1">
                      <progress
                        value={j.progress}
                        max={100}
                        className="w-48"
                        aria-label={`${j.fileName} progress`}
                      />{' '}
                      {j.progress}%{j.total ? ` (${fmt(j.processed)} of ${fmt(j.total)})` : ''}
                    </div>
                  ) : j.status === 'failed' ? (
                    <div className="text-danger">Stopped: {j.error ?? 'unknown error'}</div>
                  ) : j.kind === 'contacts' ? (
                    <div>
                      {fmt(j.result.created)} new · {fmt(j.result.updated)} updated ·{' '}
                      {fmt(j.result.skipped)} skipped · {fmt(j.result.consentGranted)} with
                      marketing consent · {fmt(j.result.optedOut)} opted out
                      {j.importJobId ? (
                        <>
                          {' '}
                          ·{' '}
                          <a
                            href={`/w/${slug}/audience/import/${j.importJobId}/report`}
                            className="text-primary hover:underline"
                          >
                            Row report
                          </a>
                        </>
                      ) : null}
                    </div>
                  ) : (
                    <div>
                      {fmt(j.result.messages)} messages imported
                      {Number(j.result.duplicates)
                        ? `, ${fmt(j.result.duplicates)} already here`
                        : ''}
                      {Number(j.result.media) ? `, ${fmt(j.result.media)} files` : ''}
                      {typeof j.result.contactId === 'string' ? (
                        <>
                          {' '}
                          ·{' '}
                          <Link
                            href={`/w/${slug}/audience/${j.result.contactId}`}
                            className="text-primary hover:underline"
                          >
                            Open contact
                          </Link>
                        </>
                      ) : null}
                      {j.issueCount ? (
                        <>
                          {' '}
                          ·{' '}
                          <a
                            href={`/w/${slug}/audience/move-in/${j.id}/report`}
                            className="text-primary hover:underline"
                          >
                            Report ({j.issueCount})
                          </a>
                        </>
                      ) : null}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </main>
    </>
  );
}

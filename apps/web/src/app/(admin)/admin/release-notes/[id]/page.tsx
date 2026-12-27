import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { RELEASE_CATEGORY_LABELS, type ReleaseCategory } from '@nudgely/core';
import { getReleaseNote, type DeliveryCounts } from '@nudgely/db';
import {
  deleteReleaseNoteAction,
  publishReleaseNoteAction,
  saveReleaseNoteAction,
  unpublishReleaseNoteAction,
} from '@/app/release-note-actions';
import { Card, PageHead, Stat, fmtDate, fmtTime } from '@/components/admin-ui';
import { CategoryBadge, ReleaseMarkdown } from '@/components/release-markdown';
import { ConfirmButton, PublishForm, ReleaseNoteForm } from '@/components/release-note-forms';
import { appPool } from '@/lib/db';
import { isoToIstLocal } from '@/lib/ist';
import { can, requireStaff } from '@/lib/staff';
import { NoteStatus, audienceLabel, noteDefaults } from '../note-ui';

export const metadata: Metadata = { title: 'Release note' };
export const dynamic = 'force-dynamic';

const ACTION_LABEL: Record<string, string> = {
  created: 'Created',
  edited: 'Edited',
  published: 'Published',
  scheduled: 'Scheduled',
  unpublished: 'Taken down',
  auto_published: 'Published at the scheduled time',
};

function Counts({ label, c, on }: { label: string; c: DeliveryCounts; on: boolean }) {
  if (!on && !c.sent && !c.failed) return <Stat label={label} value="Off" />;
  return (
    <Stat
      label={label}
      value={c.sent}
      note={`sent · ${c.pending} waiting · ${c.skipped} skipped · ${c.failed} failed`}
      tone={c.failed ? 'warn' : undefined}
    />
  );
}

export default async function ReleaseNotePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { user, staff } = await requireStaff();
  const n = await getReleaseNote(appPool(), user.id, id);
  if (!n) notFound();
  const writer = can.writeReleaseNotes(staff.level);

  return (
    <>
      <PageHead
        title={n.title}
        subtitle={`${RELEASE_CATEGORY_LABELS[n.category as ReleaseCategory]} · ${audienceLabel(n)}`}
      >
        <Link
          href="/admin/release-notes"
          className="text-sm font-medium text-primary hover:underline"
        >
          All release notes
        </Link>
      </PageHead>
      <div className="space-y-6 p-4 lg:p-8">
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <NoteStatus status={n.status} />
          {n.status === 'scheduled' ? (
            <span>Goes live {fmtTime(n.publishAt)} (India time)</span>
          ) : null}
          {n.publishedAt ? (
            <span className="text-fg-muted">First published {fmtTime(n.publishedAt)}</span>
          ) : null}
          <span className="text-fg-muted">Version {n.version}</span>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="release-note-stats">
          <Stat label="Brands it is for" value={n.stats.brands} />
          <Stat
            label="People who read it"
            value={n.stats.read}
            note={`${n.stats.dismissed} dismissed the banner`}
          />
          <Counts label="Emails" c={n.stats.email} on={n.notifyEmail} />
          <Counts label="Pushes" c={n.stats.push} on={n.notifyPush} />
        </div>

        <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_22rem]">
          <div className="space-y-6">
            <Card title="Preview: how brands see it">
              <article className="rounded-lg border border-border bg-bg p-4">
                <div className="flex items-center gap-2">
                  <CategoryBadge category={n.category} />
                  <span className="text-xs text-fg-subtle">{fmtDate(n.noteDate)}</span>
                </div>
                <h2 className="mt-2 text-h4 font-semibold">{n.title}</h2>
                <p className="mt-1 text-sm text-fg-muted">{n.summary}</p>
                <ReleaseMarkdown body={n.body} className="mt-3" />
                {n.docsUrl ? (
                  <a
                    href={n.docsUrl}
                    rel="noopener noreferrer"
                    target="_blank"
                    className="mt-3 inline-block text-sm font-medium text-primary underline"
                  >
                    Read the docs
                  </a>
                ) : null}
              </article>
            </Card>
            <Card title={writer ? 'Edit' : 'Details'}>
              {n.status === 'published' && writer ? (
                <p className="mb-4 text-sm text-fg-muted">
                  It is live: saving changes it for brands straight away. The earlier version stays
                  in the history below. Notices already sent are not sent again.
                </p>
              ) : null}
              <ReleaseNoteForm
                action={saveReleaseNoteAction.bind(null, n.id)}
                defaults={noteDefaults(n)}
                isNew={false}
                readOnly={!writer}
              />
            </Card>
          </div>
          <div className="space-y-6">
            {writer ? (
              <Card title={n.status === 'published' ? 'Published' : 'Publish'}>
                {n.status === 'published' ? (
                  <p className="mb-3 text-sm text-fg-muted">
                    You can still turn on email or push: only people who have not had this note get
                    it.
                  </p>
                ) : null}
                <PublishForm
                  action={publishReleaseNoteAction.bind(null, n.id)}
                  status={n.status}
                  defaults={{
                    email: n.notifyEmail,
                    push: n.notifyPush,
                    publishAt: n.publishAt ? isoToIstLocal(new Date(n.publishAt)) : '',
                  }}
                />
                {n.status === 'published' || n.status === 'scheduled' ? (
                  <div className="mt-4 border-t border-border pt-4">
                    <ConfirmButton
                      action={unpublishReleaseNoteAction.bind(null, n.id)}
                      label={n.status === 'scheduled' ? 'Cancel the schedule' : 'Take it down'}
                      confirm="Brands stop seeing this note, and emails or pushes not yet sent are dropped. Continue?"
                    />
                  </div>
                ) : null}
                {n.status === 'draft' && !n.publishedAt ? (
                  <div className="mt-4 border-t border-border pt-4">
                    <ConfirmButton
                      action={deleteReleaseNoteAction.bind(null, n.id)}
                      label="Delete draft"
                      confirm="Delete this draft for good?"
                    />
                  </div>
                ) : null}
              </Card>
            ) : null}
            <Card title="History">
              <ol className="space-y-3 text-sm" data-testid="release-note-history">
                {(n.history ?? []).map((h) => (
                  <li key={`${h.version}-${h.action}`}>
                    <p className="font-medium">
                      {ACTION_LABEL[h.action] ?? h.action} · v{h.version}
                    </p>
                    <p className="text-xs text-fg-muted">
                      {fmtTime(h.at)}
                      {h.by ? ` · ${h.by}` : ' · automatic'}
                    </p>
                    {h.action === 'edited' || h.action === 'created' ? (
                      <details className="mt-1">
                        <summary className="cursor-pointer text-xs text-primary">
                          Show this version
                        </summary>
                        <div className="mt-1 rounded border border-border bg-bg p-2 text-xs">
                          <p className="font-semibold">{String(h.snapshot.title ?? '')}</p>
                          <p className="text-fg-muted">{String(h.snapshot.summary ?? '')}</p>
                          <ReleaseMarkdown
                            body={String(h.snapshot.body ?? '')}
                            className="mt-1 text-xs"
                          />
                        </div>
                      </details>
                    ) : null}
                  </li>
                ))}
              </ol>
            </Card>
          </div>
        </div>
      </div>
    </>
  );
}

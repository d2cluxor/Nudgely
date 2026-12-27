import type { Metadata } from 'next';
import Link from 'next/link';
import { listReleaseNotes } from '@nudgely/db';
import { saveReleaseNoteAction } from '@/app/release-note-actions';
import { Card, PageHead, fmtDate, fmtTime } from '@/components/admin-ui';
import { CategoryBadge } from '@/components/release-markdown';
import { ReleaseNoteForm } from '@/components/release-note-forms';
import { appPool } from '@/lib/db';
import { can, requireStaff } from '@/lib/staff';
import { NoteStatus, audienceLabel, emptyNote } from './note-ui';

export const metadata: Metadata = { title: 'Release notes' };
export const dynamic = 'force-dynamic';

export default async function ReleaseNotesPage() {
  const { user, staff } = await requireStaff();
  const notes = await listReleaseNotes(appPool(), user.id);
  const writer = can.writeReleaseNotes(staff.level);

  return (
    <>
      <PageHead
        title="Release notes"
        subtitle="What changed in Nudgely. Published notes show in every brand's “What's new”; you choose whether to also email or push."
      >
        <Link href="/changelog" className="text-sm font-medium text-primary hover:underline">
          Public changelog
        </Link>
      </PageHead>
      <div className="space-y-6 p-4 lg:p-8">
        <div className="overflow-x-auto rounded-xl border border-border bg-surface shadow-xs">
          <table className="w-full min-w-[52rem] text-sm" data-testid="release-note-list">
            <thead className="border-b border-border bg-surface-2 text-left text-xs uppercase tracking-wide text-fg-muted">
              <tr>
                <th className="px-4 py-2.5 font-medium">Title</th>
                <th className="px-3 py-2.5 font-medium">Category</th>
                <th className="px-3 py-2.5 font-medium">Status</th>
                <th className="px-3 py-2.5 font-medium">Who sees it</th>
                <th className="px-3 py-2.5 font-medium">Read by</th>
                <th className="px-3 py-2.5 font-medium">Emails</th>
                <th className="px-3 py-2.5 font-medium">Pushes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {notes.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-6 text-fg-muted">
                    No release notes yet.
                  </td>
                </tr>
              ) : null}
              {notes.map((n) => (
                <tr key={n.id}>
                  <td className="px-4 py-2">
                    <Link
                      href={`/admin/release-notes/${n.id}`}
                      className="font-medium hover:underline"
                    >
                      {n.title}
                    </Link>
                    <span className="block text-xs text-fg-subtle">{fmtDate(n.noteDate)}</span>
                  </td>
                  <td className="px-3 py-2">
                    <CategoryBadge category={n.category} />
                  </td>
                  <td className="px-3 py-2">
                    <NoteStatus status={n.status} />
                    {n.status === 'scheduled' ? (
                      <span className="block text-xs text-fg-subtle">{fmtTime(n.publishAt)}</span>
                    ) : null}
                  </td>
                  <td className="px-3 py-2">{audienceLabel(n)}</td>
                  <td className="px-3 py-2 tabular-nums">{n.stats.read.toLocaleString('en-IN')}</td>
                  <td className="px-3 py-2 tabular-nums">
                    {n.notifyEmail ? `${n.stats.email.sent} sent` : '—'}
                  </td>
                  <td className="px-3 py-2 tabular-nums">
                    {n.notifyPush ? `${n.stats.push.sent} sent` : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {writer ? (
          <Card title="New release note" className="max-w-3xl">
            <p className="mb-4 text-sm text-fg-muted">
              Saved as a draft. Preview it, then publish now or at a set time from its page.
            </p>
            <ReleaseNoteForm
              action={saveReleaseNoteAction.bind(null, null)}
              defaults={emptyNote()}
              isNew
            />
          </Card>
        ) : (
          <p className="text-sm text-fg-muted">
            You can read release notes. Owners and developers write and publish them.
          </p>
        )}
      </div>
    </>
  );
}

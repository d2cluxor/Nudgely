import type { Metadata } from 'next';
import { publicReleaseNotes, whatsNewFeed } from '@nudgely/db';
import {
  dismissReleaseNoteAction,
  markWhatsNewReadAction,
  setReleaseEmailsAction,
} from '@/app/release-note-actions';
import { CategoryBadge, ReleaseMarkdown } from '@/components/release-markdown';
import { DismissButton, EmailToggle, MarkSeen } from '@/components/release-note-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: "What's new" };
export const dynamic = 'force-dynamic';

const dateFmt = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' });

export default async function WhatsNewPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership, viewAs } = await requireMembership(slug);
  // Nudgely support viewing the brand is not a member: show the public notes, mark nothing read
  // and offer no email setting (the brand's own read state stays untouched).
  const { emailOff, items } = viewAs
    ? {
        emailOff: true,
        items: (await publicReleaseNotes(appPool())).map((n) => ({
          ...n,
          read: true,
          dismissed: false,
        })),
      }
    : await whatsNewFeed(appPool(), { workspaceId: membership.workspaceId, userId: user.id });
  const unread = viewAs ? [] : items.filter((i) => !i.read).map((i) => i.id);
  const canEmail = !viewAs && (membership.role === 'owner' || membership.role === 'admin');

  return (
    <>
      <TopBar title="What's new" />
      <main className="max-w-3xl space-y-4 p-4 lg:p-6">
        {viewAs ? null : <MarkSeen ids={unread} action={markWhatsNewReadAction.bind(null, slug)} />}
        <p className="text-sm text-fg-muted">
          New features, improvements and fixes in Nudgely, newest first.
        </p>
        {canEmail ? (
          <EmailToggle on={!emailOff} action={setReleaseEmailsAction.bind(null, slug)} />
        ) : null}
        {items.length === 0 ? (
          <p className="rounded-lg border border-border bg-surface p-6 text-sm text-fg-muted">
            Nothing yet. When Nudgely ships something new, it shows up here.
          </p>
        ) : (
          <ul aria-label="Release notes" className="space-y-4">
            {items.map((n) => (
              <li
                key={n.id}
                id={`note-${n.id}`}
                className={`scroll-mt-20 rounded-lg border p-5 ${n.read ? 'border-border' : 'border-primary/40 bg-surface'}`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <CategoryBadge category={n.category} />
                  <span className="text-xs text-fg-subtle">
                    {dateFmt.format(new Date(n.noteDate))}
                  </span>
                  {n.read ? null : (
                    <span className="rounded-full bg-primary px-2 py-0.5 text-xs font-semibold text-primary-fg">
                      New
                    </span>
                  )}
                </div>
                <h2 className="mt-2 text-h4 font-semibold">{n.title}</h2>
                <p className="mt-1 text-sm text-fg-muted">{n.summary}</p>
                <ReleaseMarkdown body={n.body} className="mt-3" />
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  {n.docsUrl ? (
                    <a
                      href={n.docsUrl}
                      rel="noopener noreferrer"
                      target="_blank"
                      className="text-sm font-medium text-primary underline underline-offset-2"
                    >
                      Read the docs
                    </a>
                  ) : null}
                  {!viewAs && n.category === 'action_needed' && !n.dismissed ? (
                    <DismissButton action={dismissReleaseNoteAction.bind(null, slug, n.id)} />
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </main>
    </>
  );
}

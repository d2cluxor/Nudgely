import type { Metadata } from 'next';
import { publicReleaseNotes } from '@nudgely/db';
import { CategoryBadge, ReleaseMarkdown } from '@/components/release-markdown';
import { appPool } from '@/lib/db';

export const metadata: Metadata = {
  title: 'Changelog · Nudgely',
  description: 'New features, improvements and fixes in Nudgely.',
};
export const dynamic = 'force-dynamic';

const dateFmt = new Intl.DateTimeFormat('en-IN', { dateStyle: 'long', timeZone: 'Asia/Kolkata' });

/** Public changelog (E9): only release notes staff marked public. No sign-in. */
export default async function ChangelogPage() {
  const notes = await publicReleaseNotes(appPool(), 100);
  return (
    <>
      <h1>Changelog</h1>
      <p>New features, improvements and fixes in Nudgely.</p>
      {notes.length === 0 ? <p>Nothing here yet.</p> : null}
      <div className="space-y-8 pt-2">
        {notes.map((n) => (
          <article key={n.id} id={`note-${n.id}`} className="border-t border-border pt-6">
            <div className="flex flex-wrap items-center gap-2">
              <CategoryBadge category={n.category} />
              <time className="text-sm text-fg-muted" dateTime={n.noteDate}>
                {dateFmt.format(new Date(n.noteDate))}
              </time>
            </div>
            <h2 className="!pt-2">{n.title}</h2>
            <p className="text-fg-muted">{n.summary}</p>
            <ReleaseMarkdown body={n.body} className="mt-3 [&_li]:list-[inherit]" />
            {n.docsUrl ? (
              <p className="mt-3">
                <a
                  href={n.docsUrl}
                  rel="noopener noreferrer"
                  target="_blank"
                  className="font-medium text-primary underline"
                >
                  Read the docs
                </a>
              </p>
            ) : null}
          </article>
        ))}
      </div>
    </>
  );
}

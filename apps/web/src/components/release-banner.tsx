import Link from 'next/link';
import { dismissReleaseNoteAction } from '@/app/release-note-actions';
import { DismissButton } from './release-note-forms';

/** Action-needed release notes (E9): a banner at the top of the dashboard until dismissed. */
export function ReleaseBanners({
  slug,
  banners,
}: {
  slug: string;
  banners: { id: string; title: string; summary: string }[];
}) {
  if (!banners.length) return null;
  return (
    <>
      {banners.map((b) => (
        <div
          key={b.id}
          role="status"
          data-testid="release-banner"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-warning-bg px-4 py-2 text-sm text-warning lg:px-6"
        >
          <p className="min-w-0 flex-1">
            <span className="font-semibold">Action needed: {b.title}.</span> {b.summary}{' '}
            <Link
              href={`/w/${slug}/whats-new#note-${b.id}`}
              className="font-medium underline underline-offset-2"
            >
              Read more
            </Link>
          </p>
          <DismissButton action={dismissReleaseNoteAction.bind(null, slug, b.id)} />
        </div>
      ))}
    </>
  );
}

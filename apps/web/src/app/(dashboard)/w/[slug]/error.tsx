'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Eye } from 'lucide-react';
import { ErrorView } from '@/components/error-view';
import { useViewAsMode } from '@/components/view-as-mode';

/** Inside a brand: the sidebar stays, so only the page area shows the error. */
export default function BrandError({ error, retry }: { error: unknown; retry: () => void }) {
  const { slug } = useParams<{ slug: string }>();
  const homeHref = slug ? `/w/${encodeURIComponent(slug)}` : '/workspaces';
  // Staff viewing a brand read only: any change is refused on purpose (migration 103). Production
  // hides error messages, so say what most likely happened instead of a generic error.
  if (useViewAsMode() === 'read') {
    return (
      <div className="px-4">
        <div
          role="alert"
          data-testid="view-as-blocked"
          className="mx-auto my-16 max-w-md rounded-lg border border-border bg-bg p-8 text-center shadow-sm"
        >
          <Eye aria-hidden className="mx-auto size-10 text-fg-muted" />
          <h1 className="mt-4 text-h3 font-semibold">Read only</h1>
          <p className="mt-2 text-fg-muted">
            You are viewing this brand read only, so nothing can be changed or sent. If the brand
            needs a change, ask them to turn on “Allow Nudgely support to make changes” and start a
            new session.
          </p>
          <div className="mt-6 flex justify-center gap-3">
            <button
              type="button"
              onClick={retry}
              className="min-h-11 rounded-md bg-primary px-4 font-medium text-primary-fg"
            >
              Back to the page
            </button>
            <Link
              href={homeHref}
              className="inline-flex min-h-11 items-center rounded-md border border-border px-4 font-medium"
            >
              Go to Home
            </Link>
          </div>
        </div>
      </div>
    );
  }
  return <ErrorView error={error} retry={retry} homeHref={homeHref} homeLabel="Go to Home" />;
}

'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Eye, MessageCircleOff } from 'lucide-react';
import { ErrorView } from '@/components/error-view';
import { useViewAsMode } from '@/components/view-as-mode';
import { viewAsErrorKind, type ViewAsErrorKind } from '@/lib/view-as';

const CARD: Record<ViewAsErrorKind, { title: string; body: string }> = {
  read_only: {
    title: 'Read only',
    body: 'You are viewing this brand read only, so nothing can be changed or sent. If the brand needs a change, ask them to turn on “Allow Nudgely support to make changes” and start a new session.',
  },
  no_send: {
    title: 'Staff can’t start sending for a brand',
    body: 'Turning on journeys or playbooks, sending or scheduling campaigns, test sends, replies and calls, ad launches, group posts and the voice agent’s outbound calls always need the brand’s own team. You can still edit drafts and settings; ask the brand to switch it on when they are ready.',
  },
  blocked: {
    title: 'Not available while viewing as support',
    body: 'Nudgely support can never change billing, payment or API credentials, the team, exports or erasure, or act in the inbox. Ask the brand’s owner or admin to do this.',
  },
};

/** Inside a brand: the sidebar stays, so only the page area shows the error. */
export default function BrandError({ error, retry }: { error: unknown; retry: () => void }) {
  const { slug } = useParams<{ slug: string }>();
  const homeHref = slug ? `/w/${encodeURIComponent(slug)}` : '/workspaces';
  // Staff viewing a brand: changes and sending are refused on purpose (migrations 103 and 109).
  // Production hides error messages, so say what most likely happened instead of a generic error.
  const kind = viewAsErrorKind(error, useViewAsMode());
  if (kind) {
    const card = CARD[kind];
    const Icon = kind === 'no_send' ? MessageCircleOff : Eye;
    return (
      <div className="px-4">
        <div
          role="alert"
          data-testid={kind === 'no_send' ? 'view-as-no-send' : 'view-as-blocked'}
          className="mx-auto my-16 max-w-md rounded-lg border border-border bg-bg p-8 text-center shadow-sm"
        >
          <Icon aria-hidden className="mx-auto size-10 text-fg-muted" />
          <h1 className="mt-4 text-h3 font-semibold">{card.title}</h1>
          <p className="mt-2 text-fg-muted">{card.body}</p>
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

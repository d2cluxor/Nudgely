import type { Metadata } from 'next';
import { unsubscribeReleaseEmailsAction } from '@/app/release-note-actions';
import { UnsubscribeForm } from '@/components/release-note-forms';

export const metadata: Metadata = {
  title: 'Product update emails · Nudgely',
  robots: { index: false },
};

/**
 * The link at the bottom of every release-note email. Opening it changes nothing (mail apps
 * open links to scan them); the button does.
 */
export default async function UnsubscribePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return (
    <>
      <h1>Product update emails</h1>
      <p>
        Nudgely emails brand owners and admins when something new ships or needs your action. You
        still see every update on the &ldquo;What&rsquo;s new&rdquo; page in Nudgely.
      </p>
      <UnsubscribeForm action={unsubscribeReleaseEmailsAction.bind(null, token)} />
    </>
  );
}

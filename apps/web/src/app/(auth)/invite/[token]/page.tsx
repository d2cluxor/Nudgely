import type { Metadata } from 'next';
import Link from 'next/link';
import { previewInvitation } from '@nudgely/db';
import { acceptInvitationAction } from '@/app/actions';
import { AcceptInviteForm } from '@/components/forms';
import { appPool } from '@/lib/db';
import { requireUser } from '@/lib/session';

export const metadata: Metadata = { title: 'Invitation', referrer: 'no-referrer' };

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const user = await requireUser(`/invite/${token}`);
  const invite = await previewInvitation(appPool(), user.id, token);

  if (!invite) {
    return (
      <>
        <h1 className="text-h2 font-semibold">Invitation not valid</h1>
        <p className="mt-2 text-fg-muted">
          It may have expired, been revoked or already been used. Ask for a new one.
        </p>
        <Link
          href="/workspaces"
          className="mt-6 inline-block font-medium text-primary underline underline-offset-2"
        >
          Go to your workspaces
        </Link>
      </>
    );
  }

  const emailMatches = invite.email.toLowerCase() === user.email.toLowerCase();
  return (
    <>
      <h1 className="text-h2 font-semibold">Join {invite.workspaceName}</h1>
      <p className="mt-2 text-fg-muted">
        You have been invited as <strong className="capitalize text-fg">{invite.role}</strong>.
      </p>
      {emailMatches ? (
        <AcceptInviteForm action={acceptInvitationAction.bind(null, token)} />
      ) : (
        <p role="alert" className="mt-6 rounded-md bg-warning-bg p-3 text-sm text-warning">
          This invitation is for {invite.email}, but you are signed in as {user.email}. Sign out and
          sign in with the invited email.
        </p>
      )}
    </>
  );
}

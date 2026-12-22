import Link from 'next/link';
import { resendVerificationAction } from '@/app/actions';
import { Sidebar } from '@/components/sidebar';
import { VerifyBanner } from '@/components/verify-banner';
import { requireMembership } from '@/lib/session';
import { trialDaysLeft } from '@/lib/trial';
import { needsVerification } from '@/lib/verification';

export default async function WorkspaceLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const daysLeft = trialDaysLeft(membership.trialEndsAt);

  return (
    <div className="flex min-h-dvh">
      <Sidebar
        workspaceSlug={slug}
        workspaceName={membership.name}
        userEmail={user.email}
        role={membership.role}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        {needsVerification(user) ? (
          <VerifyBanner email={user.email} action={resendVerificationAction} />
        ) : null}
        {membership.status === 'trialing' && daysLeft !== null ? (
          <div className="border-b border-border bg-warning-bg px-4 py-1.5 text-center text-sm text-warning lg:px-6">
            Trial: {daysLeft} {daysLeft === 1 ? 'day' : 'days'} left ·{' '}
            <Link href={`/w/${slug}/settings`} className="font-medium underline underline-offset-2">
              Choose a plan
            </Link>
          </div>
        ) : null}
        {children}
      </div>
    </div>
  );
}

import Link from 'next/link';
import { Suspense } from 'react';
import { can } from '@nudgely/core';
import { resendVerificationAction } from '@/app/actions';
import { endViewAsAction } from '@/app/staff-actions';
import { ViewAsBanner } from '@/components/view-as-banner';
import { ViewAsModeProvider } from '@/components/view-as-mode';
import { CallBar } from '@/components/call-bar';
import { MobileNav } from '@/components/mobile-nav';
import { ServiceWorkerRegister } from '@/components/pwa';
import { Sidebar } from '@/components/sidebar';
import { VerifyBanner } from '@/components/verify-banner';
import { ReleaseBanners } from '@/components/release-banner';
import { IncidentBanner } from '@/components/incident-banner';
import { staffMe, whatsNewSummary, workspaceAgencyBadge, workspaceSendStanding } from '@nudgely/db';
import { callIceServers } from '@/lib/call-ice';
import { appPool } from '@/lib/db';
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
  const { user, membership, viewAs } = await requireMembership(slug);
  const daysLeft = trialDaysLeft(membership.trialEndsAt);
  const [staff, standing, agency, whatsNew] = await Promise.all([
    staffMe(appPool(), user.id),
    workspaceSendStanding(appPool(), membership.workspaceId),
    workspaceAgencyBadge(appPool(), { userId: user.id, workspaceId: membership.workspaceId }),
    // Release notes (E9): never let them break the dashboard.
    whatsNewSummary(appPool(), { workspaceId: membership.workspaceId, userId: user.id }).catch(
      () => ({ unread: 0, banners: [] }),
    ),
  ]);

  return (
    <ViewAsModeProvider mode={viewAs?.mode ?? null}>
      <div className="flex min-h-dvh">
        <Sidebar
          workspaceSlug={slug}
          workspaceName={membership.name}
          userEmail={user.email}
          role={membership.role}
          agency={agency}
          whatsNewUnread={whatsNew.unread}
        />
        <div className="flex min-w-0 flex-1 flex-col">
          {viewAs ? (
            <ViewAsBanner
              brand={viewAs.brandName}
              mode={viewAs.mode}
              expiresAt={viewAs.expiresAt}
              end={endViewAsAction.bind(null, membership.workspaceId)}
            />
          ) : staff ? (
            <div
              data-testid="staff-banner"
              className="border-b border-slate-800 bg-slate-900 px-4 py-1.5 text-center text-sm text-slate-100 lg:px-6"
            >
              Nudgely team view of {membership.name} ·{' '}
              <Link
                href="/admin"
                className="font-medium text-amber-300 underline underline-offset-2"
              >
                Back to the console
              </Link>
            </div>
          ) : null}
          {membership.status === 'suspended' ? (
            <div
              role="alert"
              className="border-b border-danger bg-danger-bg px-4 py-2 text-center text-sm text-danger lg:px-6"
            >
              This account is suspended, so no messages are sent. Contact Nudgely support to restore
              it.
            </div>
          ) : null}
          <ReleaseBanners slug={slug} banners={whatsNew.banners} />
          <IncidentBanner />
          {needsVerification(user) ? (
            <VerifyBanner email={user.email} action={resendVerificationAction} />
          ) : null}
          {membership.status !== 'suspended' && standing !== 'ok' ? (
            <div
              role="alert"
              data-testid="billing-hold-banner"
              className="border-b border-danger bg-danger-bg px-4 py-2 text-center text-sm text-danger lg:px-6"
            >
              {standing === 'paused'
                ? 'Sending is paused until a plan is paid. '
                : 'Campaigns are paused until a plan is paid; order updates still go. '}
              <Link
                href={`/w/${slug}/settings/billing`}
                className="font-medium underline underline-offset-2"
              >
                Go to Billing
              </Link>
            </div>
          ) : membership.status === 'past_due' ? (
            <div className="border-b border-border bg-warning-bg px-4 py-1.5 text-center text-sm text-warning lg:px-6">
              Your plan has ended ·{' '}
              <Link
                href={`/w/${slug}/settings/billing`}
                className="font-medium underline underline-offset-2"
              >
                Renew now
              </Link>
            </div>
          ) : null}
          {membership.status === 'trialing' && daysLeft !== null ? (
            <div className="border-b border-border bg-warning-bg px-4 py-1.5 text-center text-sm text-warning lg:px-6">
              Trial: {daysLeft} {daysLeft === 1 ? 'day' : 'days'} left ·{' '}
              <Link
                href={`/w/${slug}/settings/billing`}
                className="font-medium underline underline-offset-2"
              >
                Choose a plan
              </Link>
            </div>
          ) : null}
          <div
            className="flex flex-1 flex-col pb-[calc(3.5rem+env(safe-area-inset-bottom))] lg:pb-0"
            data-mobile-pad
          >
            {children}
          </div>
        </div>
        <ServiceWorkerRegister />
        {/* No calls for Nudgely support viewing the brand, in any mode (109). */}
        {can(membership.role, 'inbox.reply') && membership.status !== 'suspended' && !viewAs ? (
          <CallBar slug={slug} iceServers={callIceServers()} />
        ) : null}
        <Suspense fallback={null}>
          <MobileNav workspaceSlug={slug} workspaceName={membership.name} />
        </Suspense>
      </div>
    </ViewAsModeProvider>
  );
}

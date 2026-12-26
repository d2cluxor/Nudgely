import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { agencyByCode, listMyWorkspaces, myAgency } from '@nudgely/db';
import { createWorkspaceAction } from '@/app/actions';
import { CreateWorkspaceForm } from '@/components/forms';
import { SignOutButton } from '@/components/sign-out-button';
import { appPool } from '@/lib/db';
import { pendingReferral } from '@/lib/referral';
import { requireUser } from '@/lib/session';
import { currentStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Workspaces' };

export default async function WorkspacesPage({
  searchParams,
}: {
  searchParams: Promise<{ source?: string; go?: string }>;
}) {
  const sp = await searchParams;
  const user = await requireUser('/workspaces');
  const [workspaces, staff, agency, refCode] = await Promise.all([
    listMyWorkspaces(appPool(), user.id),
    currentStaff(),
    myAgency(appPool(), user.id),
    pendingReferral(),
  ]);
  const referrer = refCode ? await agencyByCode(appPool(), refCode) : null;
  // Opened from the installed app: with one brand, go straight in (the inbox for that shortcut).
  if ((sp.source === 'app' || sp.go === 'inbox') && workspaces.length === 1 && !staff && !agency)
    redirect(`/w/${workspaces[0]!.slug}${sp.go === 'inbox' ? '/inbox' : ''}`);

  return (
    <>
      {staff ? (
        <Link
          href="/admin"
          data-testid="console-link"
          className="mb-6 flex min-h-12 items-center justify-between rounded-md bg-slate-900 px-4 text-white hover:bg-slate-800"
        >
          <span className="font-medium">Nudgely console</span>
          <span className="text-sm capitalize text-amber-300">{staff.level} →</span>
        </Link>
      ) : null}
      {agency ? (
        <Link
          href="/agency"
          data-testid="agency-link"
          className="mb-6 flex min-h-12 items-center justify-between rounded-md border border-primary/30 bg-primary/5 px-4 hover:bg-primary/10"
        >
          <span className="font-medium">{agency.name}</span>
          <span className="text-sm text-primary">Agency dashboard →</span>
        </Link>
      ) : null}
      {workspaces.length > 0 ? (
        <section aria-labelledby="ws-title" className="mb-8">
          <h1 id="ws-title" className="text-h2 font-semibold">
            Your workspaces
          </h1>
          <ul className="mt-4 space-y-2">
            {workspaces.map((w) => (
              <li key={w.workspaceId}>
                <Link
                  href={`/w/${w.slug}`}
                  className="flex min-h-11 items-center justify-between rounded-md border border-border-input px-3 hover:bg-surface-2"
                >
                  <span className="font-medium">{w.name}</span>
                  <span className="text-xs capitalize text-fg-muted">{w.role}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section aria-labelledby="create-title">
        <h2
          id="create-title"
          className={workspaces.length ? 'text-h4 font-semibold' : 'text-h2 font-semibold'}
        >
          {workspaces.length ? 'Create another workspace' : 'Create your workspace'}
        </h2>
        <p className="mb-4 mt-1 text-fg-muted">
          One workspace per brand. Your 14-day trial starts now — no card needed.
        </p>
        {referrer ? (
          <p
            data-testid="referral-note"
            className="mb-4 rounded-md border border-info bg-info-bg p-3 text-sm"
          >
            Invited by {referrer.name}. Your new brand will be linked to them; you choose their
            access later in Settings → Agency.
          </p>
        ) : null}
        <CreateWorkspaceForm action={createWorkspaceAction} />
      </section>
      <div className="mt-6 border-t border-border pt-4">
        <p className="mb-2 text-sm text-fg-subtle">Signed in as {user.email}</p>
        {!agency ? (
          <Link
            href="/new-agency"
            data-testid="start-agency-link"
            className="mb-1 flex min-h-10 items-center rounded-md px-3 text-sm text-fg-muted hover:bg-surface-2 hover:text-fg"
          >
            Run an agency? Start an agency account
          </Link>
        ) : null}
        <Link
          href="/account/security"
          data-testid="security-link"
          className="mb-1 flex min-h-10 items-center rounded-md px-3 text-sm text-fg-muted hover:bg-surface-2 hover:text-fg"
        >
          Two-step sign-in
        </Link>
        <SignOutButton />
      </div>
    </>
  );
}

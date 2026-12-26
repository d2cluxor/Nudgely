import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Handshake } from 'lucide-react';
import { PARTNER_TIER_INFO } from '@nudgely/core';
import { myAgency } from '@nudgely/db';
import { AgencyNav } from '@/components/agency-nav';
import { SignOutButton } from '@/components/sign-out-button';
import { appPool } from '@/lib/db';
import { requireUser } from '@/lib/session';

export const metadata: Metadata = {
  title: { template: '%s · Agency · Nudgely', default: 'Agency · Nudgely' },
};

export default async function AgencyLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser('/agency');
  const agency = await myAgency(appPool(), user.id);
  if (!agency) redirect('/new-agency');
  const color = agency.brandColor ?? '#4f46e5';
  return (
    <div className="min-h-dvh bg-surface">
      <header className="border-b border-border bg-bg">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-3 px-4 py-3 lg:px-6">
          <span
            className="grid size-10 place-items-center rounded-xl text-white shadow-sm"
            style={{ backgroundColor: color }}
          >
            <Handshake aria-hidden className="size-5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate font-semibold" data-testid="agency-name">
              {agency.name}
            </span>
            <span className="block text-xs text-fg-subtle">
              Agency · {PARTNER_TIER_INFO[agency.tier].label} partner · code{' '}
              <span className="font-mono">{agency.code}</span>
            </span>
          </span>
          <Link
            href="/workspaces"
            className="min-h-9 rounded-md px-3 py-2 text-sm text-fg-muted hover:bg-surface-2"
          >
            My workspaces
          </Link>
          <div className="shrink-0">
            <SignOutButton />
          </div>
        </div>
        <div className="mx-auto max-w-6xl px-2 lg:px-4">
          <AgencyNav owner={agency.role === 'owner'} />
        </div>
      </header>
      {agency.status !== 'active' ? (
        <p
          role="alert"
          className="border-b border-danger bg-danger-bg px-4 py-2 text-center text-sm text-danger"
        >
          Your agency account is paused, so client brands cannot be opened from here. Contact
          Nudgely.
        </p>
      ) : null}
      <main className="mx-auto max-w-6xl p-4 lg:p-6">{children}</main>
    </div>
  );
}

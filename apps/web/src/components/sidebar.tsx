'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ChevronsUpDown } from 'lucide-react';
import { SignOutButton } from './sign-out-button';
import { NAV_AREAS } from '@/lib/nav';

export function Sidebar({
  workspaceSlug,
  workspaceName,
  userEmail,
  role,
}: {
  workspaceSlug: string;
  workspaceName: string;
  userEmail: string;
  role: string;
}) {
  const pathname = usePathname();
  const base = `/w/${workspaceSlug}`;

  return (
    <aside className="hidden w-60 shrink-0 flex-col border-r border-border bg-surface lg:flex">
      <Link
        href="/workspaces"
        className="m-3 flex min-h-11 items-center justify-between rounded-md border border-border-input bg-bg px-3 text-left text-body font-semibold"
        aria-label={`Current workspace: ${workspaceName}. Switch workspace`}
      >
        <span className="truncate">{workspaceName}</span>
        <ChevronsUpDown aria-hidden className="size-4 text-fg-muted" />
      </Link>
      <nav aria-label="Main" className="flex-1 px-2">
        <ul className="space-y-0.5">
          {NAV_AREAS.map((area) => {
            const href = area.slug ? `${base}/${area.slug}` : base;
            const active = area.slug ? pathname.startsWith(href) : pathname === base;
            const Icon = area.icon;
            return (
              <li key={area.label}>
                <Link
                  href={href}
                  aria-current={active ? 'page' : undefined}
                  className={clsx(
                    'flex min-h-10 items-center gap-3 rounded-md px-3 text-body transition-colors duration-[120ms] ease-standard',
                    active
                      ? 'bg-surface-2 font-semibold text-fg'
                      : 'text-fg-muted hover:bg-surface-2 hover:text-fg',
                  )}
                >
                  <Icon aria-hidden className={clsx('size-5', active && 'text-primary')} />
                  {area.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="border-t border-border p-3">
        <p className="truncate px-3 text-sm font-medium" title={userEmail}>
          {userEmail}
        </p>
        <p className="mb-2 px-3 text-xs capitalize text-fg-subtle">{role}</p>
        <SignOutButton />
      </div>
    </aside>
  );
}

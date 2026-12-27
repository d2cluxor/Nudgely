'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ChevronsUpDown, MessageCircleHeart, ShieldCheck, Sparkles } from 'lucide-react';
import { SignOutButton } from './sign-out-button';
import { NAV_AREAS } from '@/lib/nav';

export function Sidebar({
  workspaceSlug,
  workspaceName,
  userEmail,
  role,
  agency,
  whatsNewUnread = 0,
}: {
  workspaceSlug: string;
  workspaceName: string;
  userEmail: string;
  role: string;
  /** White label: the agency that runs this brand, shown in place of the Nudgely mark. */
  agency?: { name: string; color: string | null } | null;
  /** Release notes this person has not read yet (E9). */
  whatsNewUnread?: number;
}) {
  const pathname = usePathname();
  const base = `/w/${workspaceSlug}`;

  return (
    <aside className="sticky top-0 hidden h-dvh w-64 shrink-0 flex-col border-r border-border bg-surface lg:flex">
      {agency ? (
        <div className="flex items-center gap-2.5 px-5 pt-5 pb-3" data-testid="agency-brand">
          <span
            className="grid size-9 shrink-0 place-items-center rounded-xl text-base font-bold text-white shadow-md"
            style={{ backgroundColor: agency.color ?? '#4f46e5' }}
          >
            {agency.name.trim().charAt(0).toUpperCase() || 'A'}
          </span>
          <span className="min-w-0">
            <span className="block truncate font-bold tracking-tight">{agency.name}</span>
            <span className="block text-xs text-fg-subtle">Powered by Nudgely</span>
          </span>
        </div>
      ) : (
        <div className="flex items-center gap-2.5 px-5 pt-5 pb-3">
          <span className="grid size-9 place-items-center rounded-xl bg-gradient-to-br from-[#25d366] via-[#14a37f] to-primary text-white shadow-md">
            <MessageCircleHeart aria-hidden className="size-5" />
          </span>
          <span className="text-h4 font-bold tracking-tight">Nudgely</span>
        </div>
      )}
      <Link
        href="/workspaces"
        className="mx-3 mb-3 flex min-h-12 items-center gap-2.5 rounded-xl border border-border bg-bg px-2.5 text-left shadow-xs transition hover:border-border-input"
        aria-label={`Current workspace: ${workspaceName}. Switch workspace`}
      >
        <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-sm font-bold text-primary">
          {workspaceName.trim().charAt(0).toUpperCase() || 'W'}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold">{workspaceName}</span>
          <span className="block text-xs text-fg-subtle">Switch workspace</span>
        </span>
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
                    'relative flex min-h-10 items-center gap-3 rounded-lg px-3 text-body transition-colors duration-[120ms] ease-standard',
                    active
                      ? 'bg-primary/10 font-semibold text-primary before:absolute before:inset-y-2 before:-left-2 before:w-1 before:rounded-full before:bg-primary'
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
        <div className="mb-2 flex items-center gap-2.5 px-2">
          <span className="grid size-8 shrink-0 place-items-center rounded-full bg-gradient-to-br from-primary to-[#7c3aed] text-xs font-bold text-white">
            {userEmail.charAt(0).toUpperCase()}
          </span>
          <span className="min-w-0">
            <span className="block truncate text-sm font-medium" title={userEmail}>
              {userEmail}
            </span>
            <span className="block text-xs capitalize text-fg-subtle">{role}</span>
          </span>
        </div>
        <Link
          href={`${base}/whats-new`}
          aria-current={pathname.startsWith(`${base}/whats-new`) ? 'page' : undefined}
          className="flex min-h-10 w-full items-center gap-2 rounded-md px-3 text-sm text-fg-muted hover:bg-surface-2 hover:text-fg"
        >
          <Sparkles aria-hidden className="size-4" />
          What&rsquo;s new
          {whatsNewUnread ? (
            <span className="ml-auto rounded-full bg-primary px-1.5 text-xs font-semibold text-primary-fg">
              {whatsNewUnread > 9 ? '9+' : whatsNewUnread}
              <span className="sr-only"> unread</span>
            </span>
          ) : null}
        </Link>
        <Link
          href="/account/security"
          className="flex min-h-10 w-full items-center gap-2 rounded-md px-3 text-sm text-fg-muted hover:bg-surface-2 hover:text-fg"
        >
          <ShieldCheck aria-hidden className="size-4" />
          Two-step sign-in
        </Link>
        <SignOutButton />
      </div>
    </aside>
  );
}

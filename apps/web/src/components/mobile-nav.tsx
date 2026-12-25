'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { ArrowLeftRight, BellRing, Menu, ShieldCheck, X } from 'lucide-react';
import { NAV_AREAS } from '@/lib/nav';
import { SignOutButton } from './sign-out-button';

/** The tabs a phone shows at the bottom; the rest live under "More". */
const TABS = ['inbox', '', 'campaigns', 'audience'];

/**
 * Bottom tab bar for phones (BUILD-PLAN B10). Hidden on large screens (the sidebar is there)
 * and inside an open chat, where the message box needs the space.
 */
export function MobileNav({
  workspaceSlug,
  workspaceName,
}: {
  workspaceSlug: string;
  workspaceName: string;
}) {
  const pathname = usePathname();
  const sp = useSearchParams();
  // The sheet belongs to the page it was opened on: navigating closes it.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === pathname;
  const setOpen = (v: boolean | ((o: boolean) => boolean)) =>
    setOpenOn((typeof v === 'function' ? v(open) : v) ? pathname : null);
  const base = `/w/${workspaceSlug}`;
  const inChat = pathname === `${base}/inbox` && sp.has('c');
  if (inChat) return null;
  const isActive = (slug: string) => {
    const href = slug ? `${base}/${slug}` : base;
    return slug ? pathname.startsWith(href) : pathname === base;
  };
  const tabs = TABS.map((s) => NAV_AREAS.find((a) => a.slug === s)!).filter(Boolean);
  const rest = NAV_AREAS.filter((a) => !TABS.includes(a.slug));

  return (
    <>
      {open ? (
        <div
          className="fixed inset-0 z-40 bg-black/40 lg:hidden"
          onClick={() => setOpen(false)}
          aria-hidden
        />
      ) : null}
      {open ? (
        <div
          role="dialog"
          aria-label="More"
          data-testid="mobile-more"
          className="fixed inset-x-0 bottom-0 z-50 max-h-[80dvh] overflow-y-auto rounded-t-2xl bg-surface p-3 pb-[calc(env(safe-area-inset-bottom)+0.75rem)] shadow-xl lg:hidden"
        >
          <div className="mb-2 flex items-center justify-between px-2">
            <span className="truncate font-semibold">{workspaceName}</span>
            <button
              type="button"
              aria-label="Close"
              onClick={() => setOpen(false)}
              className="grid size-10 place-items-center rounded-full hover:bg-surface-2"
            >
              <X aria-hidden className="size-5" />
            </button>
          </div>
          <ul className="grid grid-cols-3 gap-2">
            {rest.map((a) => {
              const Icon = a.icon;
              return (
                <li key={a.label}>
                  <Link
                    href={a.slug ? `${base}/${a.slug}` : base}
                    className={clsx(
                      'flex min-h-20 flex-col items-center justify-center gap-1.5 rounded-xl border border-border text-center text-xs',
                      isActive(a.slug) ? 'bg-primary/10 text-primary' : 'text-fg-muted',
                    )}
                  >
                    <Icon aria-hidden className="size-5" />
                    {a.label}
                  </Link>
                </li>
              );
            })}
          </ul>
          <div className="mt-3 border-t border-border pt-2">
            <Link
              href={`${base}/settings/notifications`}
              className="flex min-h-11 items-center gap-2 rounded-md px-3 text-sm text-fg-muted hover:bg-surface-2"
            >
              <BellRing aria-hidden className="size-4" /> Phone and notifications
            </Link>
            <Link
              href="/workspaces"
              className="flex min-h-11 items-center gap-2 rounded-md px-3 text-sm text-fg-muted hover:bg-surface-2"
            >
              <ArrowLeftRight aria-hidden className="size-4" /> Switch workspace
            </Link>
            <Link
              href="/account/security"
              className="flex min-h-11 items-center gap-2 rounded-md px-3 text-sm text-fg-muted hover:bg-surface-2"
            >
              <ShieldCheck aria-hidden className="size-4" /> Two-step sign-in
            </Link>
            <SignOutButton />
          </div>
        </div>
      ) : null}
      <nav
        aria-label="Main"
        data-testid="mobile-nav"
        className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-surface/95 pb-[env(safe-area-inset-bottom)] backdrop-blur lg:hidden"
      >
        <ul className="grid grid-cols-5">
          {tabs.map((a) => {
            const Icon = a.icon;
            const active = isActive(a.slug);
            return (
              <li key={a.label}>
                <Link
                  href={a.slug ? `${base}/${a.slug}` : base}
                  aria-current={active ? 'page' : undefined}
                  className={clsx(
                    'flex h-14 flex-col items-center justify-center gap-0.5 text-[11px]',
                    active ? 'font-semibold text-primary' : 'text-fg-muted',
                  )}
                >
                  <Icon aria-hidden className="size-5" />
                  {a.label}
                </Link>
              </li>
            );
          })}
          <li>
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen((o) => !o)}
              className={clsx(
                'flex h-14 w-full flex-col items-center justify-center gap-0.5 text-[11px]',
                open ? 'font-semibold text-primary' : 'text-fg-muted',
              )}
            >
              <Menu aria-hidden className="size-5" />
              More
            </button>
          </li>
        </ul>
      </nav>
    </>
  );
}

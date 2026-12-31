'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  Activity,
  BarChart3,
  Building2,
  ClipboardCheck,
  Handshake,
  LifeBuoy,
  Radio,
  LayoutDashboard,
  Megaphone,
  Percent,
  ScrollText,
  ShieldCheck,
  Siren,
  Users,
} from 'lucide-react';

const ICONS = {
  overview: LayoutDashboard,
  brands: Building2,
  partners: Handshake,
  team: Users,
  health: Activity,
  audit: ScrollText,
  compliance: ClipboardCheck,
  releases: Megaphone,
  alerts: Siren,
  support: LifeBuoy,
  status: Radio,
  outcome: Percent,
  benchmarks: BarChart3,
};

export function AdminNav({
  items,
}: {
  items: Array<{ key: keyof typeof ICONS; href: string; label: string }>;
}) {
  const pathname = usePathname();
  return (
    <nav
      aria-label="Console"
      className="flex gap-1 overflow-x-auto px-2 lg:flex-1 lg:flex-col lg:overflow-visible"
    >
      {items.map((i) => {
        const active = i.href === '/admin' ? pathname === '/admin' : pathname.startsWith(i.href);
        const Icon = ICONS[i.key];
        return (
          <Link
            key={i.href}
            href={i.href}
            aria-current={active ? 'page' : undefined}
            className={clsx(
              'flex min-h-10 shrink-0 items-center gap-3 rounded-lg px-3 text-body transition-colors',
              active
                ? 'bg-white/10 font-semibold text-white'
                : 'text-slate-300 hover:bg-white/5 hover:text-white',
            )}
          >
            <Icon aria-hidden className="size-5" />
            {i.label}
          </Link>
        );
      })}
    </nav>
  );
}

/** Tabs inside a console section (for example Compliance). */
export function SubNav({
  label,
  items,
}: {
  label: string;
  items: Array<{ href: string; label: string; exact?: boolean }>;
}) {
  const pathname = usePathname();
  return (
    <nav
      aria-label={label}
      className="flex gap-1 overflow-x-auto border-b border-border px-4 lg:px-8"
    >
      {items.map((i) => {
        const active = i.exact ? pathname === i.href : pathname.startsWith(i.href);
        return (
          <Link
            key={i.href}
            href={i.href}
            aria-current={active ? 'page' : undefined}
            className={clsx(
              '-mb-px flex min-h-11 shrink-0 items-center border-b-2 px-3 text-sm transition-colors',
              active
                ? 'border-amber-500 font-semibold text-fg'
                : 'border-transparent text-fg-muted hover:text-fg',
            )}
          >
            {i.label}
          </Link>
        );
      })}
    </nav>
  );
}

export function ConsoleMark() {
  return (
    <span className="grid size-9 place-items-center rounded-xl bg-gradient-to-br from-amber-400 to-orange-600 text-white shadow-md">
      <ShieldCheck aria-hidden className="size-5" />
    </span>
  );
}

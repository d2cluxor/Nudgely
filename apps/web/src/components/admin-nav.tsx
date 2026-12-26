'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  Activity,
  Building2,
  Handshake,
  LayoutDashboard,
  ScrollText,
  ShieldCheck,
  Users,
} from 'lucide-react';

const ICONS = {
  overview: LayoutDashboard,
  brands: Building2,
  partners: Handshake,
  team: Users,
  health: Activity,
  audit: ScrollText,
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

export function ConsoleMark() {
  return (
    <span className="grid size-9 place-items-center rounded-xl bg-gradient-to-br from-amber-400 to-orange-600 text-white shadow-md">
      <ShieldCheck aria-hidden className="size-5" />
    </span>
  );
}

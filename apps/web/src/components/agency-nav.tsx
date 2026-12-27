'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

export function AgencyNav({ owner }: { owner: boolean }) {
  const pathname = usePathname();
  const items = [
    { href: '/agency', label: 'Client brands' },
    { href: '/agency/pricing', label: 'Pricing' },
    { href: '/agency/earnings', label: 'Earnings' },
    { href: '/agency/settings', label: owner ? 'Team & settings' : 'Team' },
  ];
  return (
    <nav aria-label="Agency" className="flex gap-1 overflow-x-auto">
      {items.map((i) => {
        const active = i.href === '/agency' ? pathname === '/agency' : pathname.startsWith(i.href);
        return (
          <Link
            key={i.href}
            href={i.href}
            aria-current={active ? 'page' : undefined}
            className={clsx(
              'min-h-11 shrink-0 border-b-2 px-3 py-3 text-sm',
              active
                ? 'border-primary font-semibold text-fg'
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

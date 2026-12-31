import type { Metadata } from 'next';
import Link from 'next/link';
import { STAFF_LEVEL_INFO } from '@nudgely/db';
import { AdminNav, ConsoleMark } from '@/components/admin-nav';
import { SignOutButton } from '@/components/sign-out-button';
import { can, requireStaff } from '@/lib/staff';

export const metadata: Metadata = {
  title: { template: '%s · Nudgely console', default: 'Nudgely console' },
};

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const { staff } = await requireStaff();
  const items = [
    { key: 'overview' as const, href: '/admin', label: 'Overview' },
    {
      key: 'brands' as const,
      href: '/admin/brands',
      label: staff.level === 'sales' ? 'My brands' : 'All brands',
    },
    { key: 'partners' as const, href: '/admin/partners', label: 'Agencies' },
    ...(can.manageStaff(staff.level)
      ? [{ key: 'team' as const, href: '/admin/team', label: 'Nudgely team' }]
      : []),
    ...(can.health(staff.level)
      ? [{ key: 'health' as const, href: '/admin/health', label: 'System health' }]
      : []),
    ...(can.audit(staff.level)
      ? [{ key: 'audit' as const, href: '/admin/audit', label: 'Audit log' }]
      : []),
    ...(can.compliance(staff.level)
      ? [{ key: 'compliance' as const, href: '/admin/compliance', label: 'Compliance' }]
      : []),
    { key: 'releases' as const, href: '/admin/release-notes', label: 'Release notes' },
    { key: 'alerts' as const, href: '/admin/alerts', label: 'Brand alerts' },
    { key: 'benchmarks' as const, href: '/admin/benchmarks', label: 'Benchmarks' },
    ...(can.support(staff.level)
      ? [
          { key: 'support' as const, href: '/admin/support', label: 'Support' },
          { key: 'status' as const, href: '/admin/status', label: 'Status page' },
          { key: 'outcome' as const, href: '/admin/outcome-pricing', label: 'Outcome pricing' },
        ]
      : []),
  ];
  return (
    <div className="flex min-h-dvh flex-col lg:flex-row">
      <aside className="flex shrink-0 flex-col gap-3 bg-slate-900 py-4 text-white lg:sticky lg:top-0 lg:h-dvh lg:w-64">
        <div className="flex items-center gap-2.5 px-5">
          <ConsoleMark />
          <span>
            <span className="block text-h4 font-bold tracking-tight">Nudgely</span>
            <span className="block text-xs text-amber-300" data-testid="console-level">
              {STAFF_LEVEL_INFO[staff.level].label} console
            </span>
          </span>
        </div>
        <AdminNav items={items} />
        <div className="hidden border-t border-white/10 px-5 pt-3 text-sm lg:block">
          <p className="truncate text-slate-300" title={staff.email}>
            {staff.email}
          </p>
          <Link
            href="/workspaces"
            className="mt-1 block text-slate-300 underline-offset-2 hover:text-white hover:underline"
          >
            My own workspaces
          </Link>
          <Link
            href="/account/security"
            className="mt-1 block text-slate-300 underline-offset-2 hover:text-white hover:underline"
          >
            Two-step sign-in
          </Link>
          <div className="mt-2 [&_button]:text-slate-300">
            <SignOutButton />
          </div>
        </div>
      </aside>
      <main className="min-w-0 flex-1 bg-bg">{children}</main>
    </div>
  );
}

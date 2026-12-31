import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can } from '@nudgely/core';
import { getBenchmarkSettings } from '@nudgely/db';
import { saveBenchmarkSettingsAction } from '@/app/warehouse-actions';
import { TopBar } from '@/components/top-bar';
import { BenchmarkSettingsForm } from '@/components/warehouse-forms';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Benchmarks' };
export const dynamic = 'force-dynamic';

// H4: the brand's category for "You vs similar brands", and whether it contributes.
export default async function BenchmarkSettingsPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'workspace.settings.read')) notFound();
  const s = await getBenchmarkSettings(appPool(), {
    workspaceId: membership.workspaceId,
    userId: user.id,
    role: membership.role,
  });
  return (
    <>
      <TopBar title="Benchmarks" />
      <main className="max-w-3xl space-y-6 p-4 lg:p-6">
        <Link href={`/w/${slug}/settings`} className="text-sm text-primary hover:underline">
          ← Settings
        </Link>
        <section className="rounded-lg border border-border bg-surface p-5">
          <h2 className="mb-1 font-semibold">Compare with similar Indian brands</h2>
          <p className="mb-5 text-sm text-fg-muted">
            Every night we work out read, click and reply rates, opt-outs, cart recovery, COD to
            prepaid and revenue per message for brands on Nudgely, grouped by what they sell and how
            many orders they get. You see where you stand in{' '}
            <Link href={`/w/${slug}/analytics?view=peers`} className="text-primary hover:underline">
              Analytics → You vs similar brands
            </Link>
            . No brand sees another brand’s numbers, and Nudgely staff see only the group middle
            values.
          </p>
          <BenchmarkSettingsForm
            action={saveBenchmarkSettingsAction.bind(null, slug)}
            category={s.category}
            contribute={s.contribute}
            canEdit={can(membership.role, 'workspace.settings.edit')}
          />
        </section>
      </main>
    </>
  );
}

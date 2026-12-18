import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can } from '@nudgely/core';
import { getAttributionSettings } from '@nudgely/db';
import { saveAttributionSettingsAction } from '@/app/attribution-actions';
import { AttributionSettingsForm } from '@/components/attribution-form';
import { AutoRefresh } from '@/components/campaign-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Attribution' };
export const dynamic = 'force-dynamic';

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});

// Doc 14 §5.1 and §6: last-click attribution, its window and what counts as revenue.
export default async function AttributionSettingsPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'workspace.settings.read')) notFound();
  const s = await getAttributionSettings(appPool(), {
    workspaceId: membership.workspaceId,
    userId: user.id,
    role: membership.role,
  });
  const canEdit = can(membership.role, 'workspace.settings.edit');
  return (
    <>
      <TopBar title="Attribution" />
      <main className="max-w-3xl space-y-6 p-4 lg:p-6">
        <Link href={`/w/${slug}/settings`} className="text-sm text-primary hover:underline">
          ← Settings
        </Link>
        <section
          aria-labelledby="how-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="how-title" className="font-semibold">
            How orders are credited to messages
          </h2>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-fg-muted">
            <li>
              Last click: an order goes to the marketing message the customer last clicked before
              ordering, within the click window below. Nothing else gets credit for that order.
            </li>
            <li>
              Messages that were delivered or read but not clicked never get credit, and order
              updates, COD confirmations and test orders are never counted.
            </li>
            <li>
              This shows which messages came before an order. It does not prove the message caused
              it.
            </li>
          </ul>
        </section>

        <section
          aria-labelledby="rules-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="rules-title" className="font-semibold">
            Rules
          </h2>
          <p className="mb-4 text-sm text-fg-muted">
            {s.saved
              ? `Version ${s.version}${s.updatedAt ? `, changed ${timeFmt.format(s.updatedAt)}` : ''}${s.updatedBy ? ` by ${s.updatedBy}` : ''}.`
              : 'Using the recommended rules. Saving keeps a record of who changed what.'}{' '}
            Changing a rule recalculates orders from the last 90 days.
          </p>
          <AttributionSettingsForm
            action={saveAttributionSettingsAction.bind(null, slug)}
            current={s}
            canEdit={canEdit}
          />
          {s.recomputePending ? (
            <p role="status" className="mt-4 rounded-md bg-surface-2 p-3 text-sm">
              Recalculating: {s.recomputePending} orders left. This page updates by itself.
              <AutoRefresh seconds={10} />
            </p>
          ) : null}
        </section>
      </main>
    </>
  );
}

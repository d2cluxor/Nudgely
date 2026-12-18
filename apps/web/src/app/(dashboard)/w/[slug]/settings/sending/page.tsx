import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can } from '@nudgely/core';
import { getSendingRules } from '@nudgely/db';
import { saveSendingRulesAction } from '@/app/sending-rules-actions';
import { SendingRulesForm } from '@/components/sending-rules-form';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Sending rules' };
export const dynamic = 'force-dynamic';

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});

// FR-WS-010 and doc 07 §9: marketing quiet hours and per-customer message limits.
export default async function SendingRulesPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'workspace.settings.read')) notFound();
  const s = await getSendingRules(appPool(), {
    workspaceId: membership.workspaceId,
    userId: user.id,
    role: membership.role,
  });
  const canEdit = can(membership.role, 'workspace.settings.edit');
  const held = s.heldBack;
  return (
    <>
      <TopBar title="Sending rules" />
      <main className="max-w-3xl space-y-6 p-4 lg:p-6">
        <Link href={`/w/${slug}/settings`} className="text-sm text-primary hover:underline">
          ← Settings
        </Link>
        <section
          aria-labelledby="rules-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="rules-title" className="font-semibold">
            Marketing sending rules
          </h2>
          <p className="mb-5 text-sm text-fg-muted">
            {s.updatedAt
              ? `Changed ${timeFmt.format(s.updatedAt)}. Every change is in the audit log.`
              : 'Using the recommended rules. Every change is recorded in the audit log.'}{' '}
            Journeys can be set to ignore these rules one by one; campaigns sent in quiet hours need
            an owner or admin.
          </p>
          <SendingRulesForm
            action={saveSendingRulesAction.bind(null, slug)}
            current={{ quiet: s.quiet, dailyCap: s.dailyCap, weeklyCap: s.weeklyCap }}
            canEdit={canEdit}
          />
        </section>
        <section
          aria-labelledby="held-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="held-title" className="font-semibold">
            Last 7 days
          </h2>
          <ul className="mt-2 space-y-1 text-sm">
            <li>
              {held.frequencyCap} {held.frequencyCap === 1 ? 'message' : 'messages'} skipped because
              the customer had reached the limit.
            </li>
            <li>
              {held.quietHoursExpired} journey{' '}
              {held.quietHoursExpired === 1 ? 'message' : 'messages'} dropped because quiet hours
              outlasted the step’s maximum delay.
            </li>
          </ul>
          <Link
            href={`/w/${slug}/analytics?view=delivery&days=7`}
            className="mt-2 inline-block text-sm text-primary hover:underline"
          >
            See every reason in Analytics
          </Link>
        </section>
      </main>
    </>
  );
}

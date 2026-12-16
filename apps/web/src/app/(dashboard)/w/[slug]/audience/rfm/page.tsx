import type { Metadata } from 'next';
import Link from 'next/link';
import { Gauge } from 'lucide-react';
import { RFM_COHORTS, RFM_INFO, RFM_MIN_CUSTOMERS, can } from '@nudgely/core';
import { getRfmOverview } from '@nudgely/db';
import { recalculateRfmAction } from '@/app/segment-actions';
import { AudienceTabs } from '@/components/audience-tabs';
import { EmptyState } from '@/components/empty-state';
import { ActionButton } from '@/components/forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'RFM' };

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});
const pct = (part: number, whole: number) =>
  whole > 0 ? `${Math.round((part / whole) * 100)}%` : '—';

export default async function RfmPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const { latest, orderingContacts } = await getRfmOverview(appPool(), {
    workspaceId: membership.workspaceId,
    userId: user.id,
    role: membership.role,
  });
  const canWrite = can(membership.role, 'segments.write');
  const scored = latest ? RFM_COHORTS.reduce((a, c) => a + latest.cohorts[c].contacts, 0) : 0;

  return (
    <>
      <TopBar title="Audience" />
      <main className="max-w-6xl space-y-6 p-4 lg:p-6">
        <AudienceTabs
          slug={slug}
          current="rfm"
          canImport={can(membership.role, 'contacts.import')}
        />
        <div className="flex flex-wrap items-start gap-3">
          <div className="flex-1 space-y-1">
            <p className="text-sm text-fg-muted">
              Customers grouped by how <strong className="text-fg">recently</strong> and how{' '}
              <strong className="text-fg">often</strong> they order and how much they{' '}
              <strong className="text-fg">spend</strong>, over the last {latest?.windowDays ?? 365}{' '}
              days. Worked out every night at 2:30 am.
            </p>
            {latest ? (
              <p className="text-xs text-fg-subtle">
                Last worked out {timeFmt.format(latest.computedAt)}
                {latest.trigger === 'manual' ? ' (by hand)' : ''} ·{' '}
                {latest.customers.toLocaleString('en-IN')} customers ordered in the window ·{' '}
                {inr.format(latest.revenue)} revenue
              </p>
            ) : null}
          </div>
          {canWrite && orderingContacts > 0 ? (
            <ActionButton action={recalculateRfmAction.bind(null, slug)} label="Work it out now" />
          ) : null}
        </div>

        {latest?.lowConfidence ? (
          <p role="note" className="rounded-md bg-warning-bg p-3 text-sm text-warning">
            Only {latest.customers.toLocaleString('en-IN')} customers ordered in the window. With
            fewer than {RFM_MIN_CUSTOMERS}, these groups are a rough guide; small changes move
            people between them.
          </p>
        ) : null}

        {!latest ? (
          <EmptyState
            icon={Gauge}
            title={orderingContacts ? 'Not worked out yet' : 'RFM needs orders'}
            body={
              orderingContacts
                ? `${orderingContacts.toLocaleString('en-IN')} contacts have orders. RFM is worked out tonight at 2:30 am${canWrite ? ', or now with the button above' : ''}.`
                : 'Once your store is connected and orders come in, customers are grouped here every night.'
            }
          />
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" aria-label="RFM groups">
            {RFM_COHORTS.map((c) => {
              const s = latest.cohorts[c];
              return (
                <li
                  key={c}
                  className="flex flex-col rounded-lg border border-border bg-surface p-4"
                >
                  <h2 className="font-semibold">{RFM_INFO[c].label}</h2>
                  <p className="text-xs text-fg-muted">{RFM_INFO[c].hint}</p>
                  <p className="mt-2 text-h3 font-semibold tabular-nums">
                    {s.contacts.toLocaleString('en-IN')}
                  </p>
                  <p className="text-xs text-fg-muted">
                    {pct(s.contacts, scored)} of customers · {pct(s.revenue, latest.revenue)} of
                    revenue
                  </p>
                  {canWrite && s.contacts > 0 ? (
                    <Link
                      href={`/w/${slug}/audience/segments/new?rfm=${c}`}
                      className="mt-3 self-start text-sm font-medium text-primary hover:underline"
                    >
                      Create segment<span className="sr-only"> from {RFM_INFO[c].label}</span>
                    </Link>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </main>
    </>
  );
}

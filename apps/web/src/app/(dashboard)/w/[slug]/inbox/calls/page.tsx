import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { CALL_STATUS_LABELS, can, formatCallDuration } from '@nudgely/core';
import { listCalls } from '@nudgely/db';
import { CallIcon, callKind } from '@/components/call-history';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Calls' };
export const dynamic = 'force-dynamic';

const FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'missed', label: 'Missed' },
  { key: 'inbound', label: 'Incoming' },
  { key: 'outbound', label: 'Outgoing' },
] as const;
type Filter = (typeof FILTERS)[number]['key'];

const when = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
  timeZone: 'Asia/Kolkata',
});
const rupees = (n: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(n);

export default async function CallsPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ filter?: string }>;
}) {
  const { slug } = await params;
  const raw = (await searchParams).filter;
  const filter: Filter = FILTERS.some((f) => f.key === raw) ? (raw as Filter) : 'all';
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  if (!can(membership.role, 'inbox.reply'))
    return (
      <>
        <TopBar title="Calls" />
        <main className="p-4 lg:p-6">
          <p className="text-fg-muted">
            Your role cannot see customer calls. Ask an owner or admin.
          </p>
        </main>
      </>
    );
  const { calls, summary } = await listCalls(appPool(), actor, { filter, limit: 200 });
  const tiles = [
    { label: 'Calls', value: summary.total.toLocaleString('en-IN') },
    { label: 'Answered', value: summary.answered.toLocaleString('en-IN') },
    { label: 'Missed', value: summary.missed.toLocaleString('en-IN') },
    {
      label: 'Outgoing minutes',
      value: (Math.round(summary.outboundMinutes * 10) / 10).toLocaleString('en-IN'),
    },
    { label: 'Estimated cost', value: rupees(summary.costInr) },
  ];

  return (
    <>
      <TopBar title="Calls" />
      <main className="max-w-6xl space-y-5 p-4 lg:p-6">
        <div className="flex flex-wrap items-center gap-3">
          <Link
            href={`/w/${slug}/inbox`}
            className="inline-flex items-center gap-1.5 text-sm text-fg-muted hover:text-fg"
          >
            <ArrowLeft aria-hidden className="size-4" />
            Back to inbox
          </Link>
          <p className="flex-1 text-right text-sm text-fg-muted">
            Calls customers make to you are free. Calls you make are charged by Meta per 6 seconds.
          </p>
        </div>

        <nav
          aria-label="Filter calls"
          className="flex flex-wrap gap-1.5"
          data-testid="calls-filter"
        >
          {FILTERS.map((f) => (
            <Link
              key={f.key}
              href={`/w/${slug}/inbox/calls${f.key === 'all' ? '' : `?filter=${f.key}`}`}
              aria-current={f.key === filter ? 'page' : undefined}
              className={`rounded-full px-3 py-1 text-sm ${f.key === filter ? 'bg-primary font-medium text-primary-fg' : 'bg-surface-2 text-fg-muted hover:bg-surface-2/70'}`}
            >
              {f.label}
            </Link>
          ))}
        </nav>

        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5" data-testid="calls-summary">
          {tiles.map((t) => (
            <div key={t.label} className="rounded-lg border border-border bg-surface p-4">
              <dt className="text-xs text-fg-muted">{t.label}</dt>
              <dd className="mt-1 text-h4 font-semibold tabular-nums">{t.value}</dd>
            </div>
          ))}
        </dl>

        <div className="overflow-x-auto rounded-lg border border-border bg-surface">
          <table className="w-full text-sm" data-testid="calls-table">
            <thead className="bg-surface-2 text-left text-xs text-fg-muted">
              <tr>
                <th className="px-3 py-2 font-medium">When</th>
                <th className="px-3 py-2 font-medium">Customer</th>
                <th className="px-3 py-2 font-medium">Call</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="px-3 py-2 font-medium">Agent</th>
                <th className="px-3 py-2 text-right font-medium">Duration</th>
                <th className="px-3 py-2 text-right font-medium">Cost</th>
              </tr>
            </thead>
            <tbody>
              {calls.map((c) => (
                <tr key={c.id} className="border-t border-border">
                  <td className="px-3 py-2 whitespace-nowrap">
                    {when
                      .format(new Date(c.ringingAt))
                      .replace(/\b(AM|PM)\b/, (m) => m.toLowerCase())}
                  </td>
                  <td className="px-3 py-2">
                    {c.contactId ? (
                      <Link
                        href={`/w/${slug}/inbox?c=${c.contactId}`}
                        className="font-medium text-primary hover:underline"
                      >
                        {c.contactName ?? c.phone ?? 'Customer'}
                      </Link>
                    ) : (
                      <span className="font-medium">{c.contactName ?? c.phone ?? 'Customer'}</span>
                    )}
                    {c.contactName && c.phone ? (
                      <span className="block text-xs text-fg-muted">{c.phone}</span>
                    ) : null}
                  </td>
                  <td className="px-3 py-2">
                    <span className="inline-flex items-center gap-1.5">
                      <CallIcon c={c} />
                      {c.direction === 'inbound' ? 'Incoming' : 'Outgoing'}
                    </span>
                  </td>
                  <td className="px-3 py-2" title={callKind(c)}>
                    {CALL_STATUS_LABELS[c.status]}
                  </td>
                  <td className="px-3 py-2 text-fg-muted">
                    {c.agentName ?? (c.handledBy === 'ai' ? 'AI agent' : '—')}
                    {c.aiSummary ? (
                      <span className="block max-w-xs text-xs text-fg-subtle">{c.aiSummary}</span>
                    ) : null}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {c.durationSeconds ? formatCallDuration(c.durationSeconds) : '—'}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {c.direction === 'inbound'
                      ? 'Free'
                      : c.costInr != null
                        ? rupees(c.costInr)
                        : '—'}
                  </td>
                </tr>
              ))}
              {calls.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-3 py-10 text-center text-fg-muted">
                    {filter === 'all'
                      ? 'No calls yet. Switch on WhatsApp calling in Settings → Channels and customers can call you from WhatsApp.'
                      : 'No calls match this filter.'}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-fg-muted">
          Costs are estimates at Meta’s India rate card, before GST. Your Meta invoice is final.
        </p>
      </main>
    </>
  );
}

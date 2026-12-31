import type { Metadata } from 'next';
import Link from 'next/link';
import { Megaphone, Sparkles } from 'lucide-react';
import { can } from '@nudgely/core';
import { campaignOptions, listCampaigns, pendingApprovals } from '@nudgely/db';
import { createCampaignAction } from '@/app/campaign-actions';
import { NewCampaignForm } from '@/components/campaign-forms';
import { CampaignStatusBadge } from '@/components/campaign-status';
import { EmptyState } from '@/components/empty-state';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Campaigns' };

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});

const PLAN_LABELS = {
  repeat: 'Repeats',
  ab: 'A/B test',
  drip: 'With follow-ups',
  follow_up: 'Follow-up',
} as const;

export default async function CampaignsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  if (!can(membership.role, 'campaigns.read'))
    return (
      <>
        <TopBar title="Campaigns" />
        <main className="p-4 lg:p-6">
          <p className="text-fg-muted">Your role cannot see campaigns.</p>
        </main>
      </>
    );
  const canWrite = can(membership.role, 'campaigns.write');
  const [campaigns, options, waiting] = await Promise.all([
    listCampaigns(appPool(), actor),
    canWrite ? campaignOptions(appPool(), actor) : Promise.resolve(null),
    pendingApprovals(appPool(), actor),
  ]);
  const approver = membership.role === 'owner' || membership.role === 'admin';

  return (
    <>
      <TopBar title="Campaigns" />
      <main className="max-w-6xl space-y-6 p-4 lg:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <p className="max-w-2xl text-sm text-fg-muted">
            One-time WhatsApp or email broadcasts to a segment. Consent, opt-outs, quiet hours and
            the frequency cap are checked again for every message at send time.
          </p>
          <Link
            href={`/w/${slug}/campaigns/ai`}
            data-testid="ai-plan-link"
            className="inline-flex min-h-11 items-center gap-2 rounded-md border border-primary/40 bg-primary/5 px-4 text-sm font-semibold text-primary hover:bg-primary/10"
          >
            <Sparkles aria-hidden className="size-4" />
            Plan with AI
          </Link>
          <Link
            href={`/w/${slug}/ads`}
            className="inline-flex min-h-11 items-center gap-2 rounded-md border border-border px-4 text-sm font-medium hover:bg-surface-2"
          >
            Promote a winner as an ad
          </Link>
        </div>
        {waiting.length ? (
          <section
            aria-labelledby="waiting-title"
            className="rounded-lg border border-warning bg-surface p-5"
            data-testid="waiting-approval"
          >
            <h2 id="waiting-title" className="flex items-center gap-2 font-semibold">
              Waiting for approval
              <span className="rounded-full bg-warning-bg px-2 text-xs text-warning">
                {waiting.length}
              </span>
            </h2>
            <p className="mb-2 text-sm text-fg-muted">
              {approver
                ? 'Open a campaign to approve or reject it.'
                : 'An owner or admin must approve these before they go out.'}
            </p>
            <ul className="divide-y divide-border text-sm">
              {waiting.map((w) => (
                <li key={w.id} className="flex flex-wrap items-center gap-2 py-2">
                  <Link
                    href={`/w/${slug}/campaigns/${w.id}`}
                    className="font-medium text-primary hover:underline"
                  >
                    {w.name}
                  </Link>
                  <span className="text-fg-muted">
                    {w.mine ? 'asked by you' : w.requestedBy ? `asked by ${w.requestedBy}` : ''}
                    {w.recipients !== null
                      ? ` · about ${w.recipients.toLocaleString('en-IN')} people`
                      : ''}{' '}
                    · {timeFmt.format(w.requestedAt)}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {options ? (
          <section
            aria-labelledby="new-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="new-title" className="mb-3 font-semibold">
              New campaign
            </h2>
            <NewCampaignForm
              action={createCampaignAction.bind(null, slug)}
              segments={options.segments}
            />
          </section>
        ) : null}
        {campaigns.length === 0 ? (
          <EmptyState
            icon={Megaphone}
            title="No campaigns yet"
            body="Pick a segment and an approved WhatsApp template, review who will get it, then send now or schedule it."
          />
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="text-fg-muted">
              <tr>
                <th scope="col" className="py-2 pr-4 font-medium">
                  Campaign
                </th>
                <th scope="col" className="py-2 pr-4 font-medium">
                  Status
                </th>
                <th scope="col" className="py-2 pr-4 font-medium">
                  Segment
                </th>
                <th scope="col" className="py-2 pr-4 text-right font-medium">
                  Sent
                </th>
                <th scope="col" className="py-2 font-medium">
                  When
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {campaigns.map((c) => (
                <tr key={c.id}>
                  <td className="py-2 pr-4">
                    <Link
                      href={`/w/${slug}/campaigns/${c.id}`}
                      className="font-medium text-primary hover:underline"
                    >
                      {c.name}
                    </Link>
                    {c.plan ? (
                      <span
                        className="ml-2 rounded bg-surface-2 px-1.5 py-0.5 text-xs text-fg-muted"
                        data-testid="campaign-plan"
                      >
                        {PLAN_LABELS[c.plan]}
                      </span>
                    ) : null}
                    {c.templateName ? (
                      <p className="text-xs text-fg-muted">
                        {c.channel === 'email' ? 'Email · ' : ''}
                        {c.templateName}
                      </p>
                    ) : null}
                  </td>
                  <td className="py-2 pr-4">
                    <CampaignStatusBadge status={c.status} />
                  </td>
                  <td className="py-2 pr-4">{c.segmentName ?? '—'}</td>
                  <td className="py-2 pr-4 text-right tabular-nums">
                    {c.sent === null ? '—' : c.sent.toLocaleString('en-IN')}
                    {c.audience !== null && c.sent !== null
                      ? ` / ${c.audience.toLocaleString('en-IN')}`
                      : ''}
                  </td>
                  <td className="py-2 text-fg-muted">
                    {c.scheduledAt
                      ? timeFmt.format(c.scheduledAt)
                      : `Edited ${timeFmt.format(c.updatedAt)}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </main>
    </>
  );
}

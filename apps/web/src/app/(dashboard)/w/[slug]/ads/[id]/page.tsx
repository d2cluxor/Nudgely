import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  AD_AUDIENCE_SYNC_NOTICE,
  AD_PLACEMENT_LABEL,
  AD_PROMOTION_STATUS_LABEL,
  META_AD_STATE_LABEL,
  can,
  canLaunchAdSpend,
  metaAdState,
  promotionRatios,
  promotionWarnings,
} from '@nudgely/core';
import {
  adImageChoices,
  adVideoChoices,
  consentedAudienceCount,
  getAdsSetup,
  listChannelAccounts,
  promotionReport,
} from '@nudgely/db';
import {
  approvePromotionAction,
  cancelPromotionAction,
  estimateReachAction,
  refreshPromotionAction,
  rejectPromotionAction,
  searchGeoAction,
  setPromotionRunningAction,
  submitPromotionAction,
  updatePromotionAction,
} from '@/app/ad-actions';
import {
  PromotionApproval,
  PromotionEditor,
  type PromotionFormValues,
} from '@/components/ad-promotion-forms';
import { ActionButton } from '@/components/forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { isoToIstLocal } from '@/lib/ist';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Promotion' };
export const dynamic = 'force-dynamic';

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const dateFmt = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'UTC' });
const rupees = (n: number, digits = 0) =>
  `₹${n.toLocaleString('en-IN', { maximumFractionDigits: digits, minimumFractionDigits: digits })}`;
const n0 = (n: number) => n.toLocaleString('en-IN');

export default async function PromotionPage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  const { user, membership, viewAs } = await requireMembership(slug);
  if (!can(membership.role, 'campaigns.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const report = await promotionReport(appPool(), actor, id);
  if (!report) notFound();
  const { promotion: p, totals, days } = report;
  const W = `/w/${slug}`;
  const canSend = can(membership.role, 'campaigns.send') && !viewAs;
  const canSpend = canLaunchAdSpend(membership.role) && !viewAs;
  const editable =
    canSend &&
    (p.status === 'draft' ||
      p.status === 'pending_approval' ||
      (p.status === 'failed' && !p.meta.campaignId));
  const [setup, images, videos, numbers, consented] = await Promise.all([
    getAdsSetup(appPool(), actor),
    editable ? adImageChoices(appPool(), actor) : Promise.resolve([]),
    editable ? adVideoChoices(appPool(), actor) : Promise.resolve([]),
    editable && can(membership.role, 'channels.read')
      ? listChannelAccounts(appPool(), actor)
      : Promise.resolve([]),
    consentedAudienceCount(appPool(), actor),
  ]);
  const ratios = promotionRatios(totals);
  const warnings = promotionWarnings(p.input, p.input.useCustomAudience ? consented : null);
  const metaState = metaAdState(p.metaStatus);
  const initial: PromotionFormValues = {
    name: p.input.name,
    placement: p.input.placement,
    primaryText: p.input.primaryText,
    headline: p.input.headline ?? '',
    welcomeText: p.input.welcomeText,
    mediaFileId: p.input.mediaFileId ?? '',
    videoFileId: p.input.videoFileId ?? '',
    channelAccountId: p.input.channelAccountId,
    dailyBudgetInr: String(p.input.dailyBudgetInr),
    startAt: isoToIstLocal(p.input.startAt),
    endAt: isoToIstLocal(p.input.endAt),
    regions: p.input.targeting.regions,
    cities: p.input.targeting.cities,
    ageMin: String(p.input.targeting.ageMin),
    ageMax: String(p.input.targeting.ageMax),
    gender: p.input.targeting.gender,
    useCustomAudience: p.input.useCustomAudience,
    launchAs: p.input.launchAs,
  };
  const t = p.input.targeting;
  const where = [...t.regions, ...t.cities].map((g) => g.name).join(', ') || 'All of India';

  return (
    <>
      <TopBar title={p.input.name} />
      <main className="max-w-4xl space-y-6 p-4 lg:p-6">
        <Link href={`${W}/ads`} className="text-sm text-primary hover:underline">
          ← Ads
        </Link>

        <section
          aria-labelledby="sum-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 id="sum-title" className="font-semibold">
                {AD_PROMOTION_STATUS_LABEL[p.status]}
                {['live', 'paused', 'completed'].includes(p.status)
                  ? ` · ${META_AD_STATE_LABEL[metaState]}`
                  : ''}
              </h2>
              <p className="mt-1 text-sm text-fg-muted">
                {AD_PLACEMENT_LABEL[p.input.placement]} · {rupees(p.input.dailyBudgetInr)} a day ·{' '}
                {timeFmt.format(p.input.startAt)} to {timeFmt.format(p.input.endAt)} · most it can
                spend {rupees(p.maxSpendInr)}
              </p>
              <p className="mt-1 text-sm text-fg-muted">
                {where}, ages {t.ageMin}–{t.ageMax}
                {t.ageMax === 65 ? '+' : ''},{' '}
                {t.gender === 'all' ? 'everyone' : t.gender === 'female' ? 'women' : 'men'}
                {p.input.useCustomAudience ? ', only opted-in customers' : ''}.
                {p.input.videoFileId ? ' Video ad.' : ''}
              </p>
              {p.input.useCustomAudience ? (
                <p className="mt-1 text-sm text-fg-muted" data-testid="audience-sync-notice">
                  {AD_AUDIENCE_SYNC_NOTICE}
                </p>
              ) : null}
              {p.sourceCampaignId ? (
                <p className="mt-1 text-sm">
                  From{' '}
                  <Link
                    href={`${W}/campaigns/${p.sourceCampaignId}`}
                    className="text-primary hover:underline"
                  >
                    {p.sourceCampaignName ?? 'a campaign'}
                  </Link>
                  {p.sourceVariant ? ` (version ${p.sourceVariant.toUpperCase()})` : ''}
                  {typeof p.sourceStats.sent === 'number'
                    ? `: ${n0(p.sourceStats.sent)} sent, ${n0(p.sourceStats.read ?? 0)} read, ${n0(p.sourceStats.clicked ?? 0)} clicked, ${n0(p.sourceStats.orders ?? 0)} orders, ${rupees(p.sourceStats.revenue ?? 0)} sales.`
                    : ''}
                </p>
              ) : null}
            </div>
            <div className="flex flex-wrap gap-2">
              {canSend && p.status === 'live' ? (
                <ActionButton
                  action={setPromotionRunningAction.bind(null, slug, id, false)}
                  label="Pause"
                />
              ) : null}
              {canSpend && p.status === 'paused' && p.input.endAt > new Date() ? (
                <ActionButton
                  action={setPromotionRunningAction.bind(null, slug, id, true)}
                  label="Turn on"
                  confirmText={`Turn this ad on? It can spend up to ${rupees(p.input.dailyBudgetInr)} a day until ${timeFmt.format(p.input.endAt)}.`}
                />
              ) : null}
              {p.meta.adId ? (
                <ActionButton
                  action={refreshPromotionAction.bind(null, slug, id)}
                  label="Refresh numbers"
                />
              ) : null}
              {canSend && ['draft', 'pending_approval', 'failed'].includes(p.status) ? (
                <ActionButton
                  action={cancelPromotionAction.bind(null, slug, id)}
                  label="Cancel"
                  tone="danger"
                  confirmText="Cancel this promotion?"
                />
              ) : null}
            </div>
          </div>
          {p.rejectedNote && p.status === 'draft' ? (
            <p className="mt-3 rounded-md bg-warning-bg p-3 text-sm text-warning">
              Sent back: {p.rejectedNote}
            </p>
          ) : null}
          {p.lastError ? (
            <p className="mt-3 rounded-md bg-danger-bg p-3 text-sm text-danger">{p.lastError}</p>
          ) : null}
          {metaState === 'rejected' || metaState === 'issues' ? (
            <p className="mt-3 rounded-md bg-danger-bg p-3 text-sm text-danger">
              {META_AD_STATE_LABEL[metaState]}. Open the ad in Meta Ads Manager to see why
              {p.metaFeedback ? ` (${p.metaFeedback})` : ''}.
            </p>
          ) : null}
          {warnings.length ? (
            <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-warning">
              {warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          ) : null}
          {p.audienceUploaded !== null ? (
            <p className="mt-3 text-sm text-fg-muted">
              Custom audience: {n0(p.audienceUploaded)} opted-in contacts sent as SHA-256 codes.
              {p.audienceDeletedAt
                ? ` Deleted from Meta ${timeFmt.format(p.audienceDeletedAt)}.`
                : ' Deleted from Meta when the promotion ends.'}
            </p>
          ) : null}
          <p className="mt-3 text-xs text-fg-muted">
            {p.requestedAt
              ? `Asked for approval by ${p.requestedByName ?? 'a team member'} ${timeFmt.format(p.requestedAt)}. `
              : ''}
            {p.approvedAt
              ? `Approved by ${p.approvedByName ?? 'an owner or admin'} ${timeFmt.format(p.approvedAt)} for up to ${rupees(p.approvedMaxInr ?? 0)}. `
              : ''}
            {p.lastSyncedAt ? `Numbers from Meta checked ${timeFmt.format(p.lastSyncedAt)}.` : ''}
          </p>
        </section>

        {p.status === 'draft' && canSend ? (
          <section
            aria-labelledby="ask-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="ask-title" className="font-semibold">
              Ready?
            </h2>
            <p className="mt-1 text-sm text-fg-muted">
              {canSpend
                ? 'Send it for approval, then approve it below. Nothing is created on Meta before that.'
                : 'An owner or admin approves the spend. They get a notification.'}
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <ActionButton
                action={submitPromotionAction.bind(null, slug, id)}
                label="Send for approval"
              />
              <ActionButton
                action={estimateReachAction.bind(null, slug, id)}
                label="Estimate reach"
              />
            </div>
          </section>
        ) : null}

        {(p.status === 'pending_approval' || p.status === 'failed') && canSpend ? (
          <section
            aria-labelledby="approve-title"
            className="rounded-lg border border-primary/40 bg-surface p-5"
          >
            <h2 id="approve-title" className="font-semibold">
              {p.status === 'failed' ? 'Finish creating this ad' : 'Approve the spend'}
            </h2>
            <p className="mt-1 mb-3 text-sm text-fg-muted">
              {p.input.launchAs === 'ACTIVE'
                ? 'After approval the ad is created on Meta and switched on. Meta reviews it before it runs.'
                : 'After approval the ad is created on Meta, paused. Turn it on when you are ready.'}{' '}
              Daily cap: {rupees(setup.capInr)} for all ads; running now{' '}
              {rupees(setup.runningDailyInr)} a day.
            </p>
            <PromotionApproval
              approve={approvePromotionAction.bind(null, slug, id)}
              reject={
                p.status === 'pending_approval' ? rejectPromotionAction.bind(null, slug, id) : null
              }
              maxSpend={p.maxSpendInr}
              retry={p.status === 'failed'}
            />
          </section>
        ) : p.status === 'pending_approval' ? (
          <p className="rounded-md bg-surface-2 p-3 text-sm">
            Waiting for an owner or admin to approve the spend.
          </p>
        ) : null}

        {p.estimate ? (
          <p className="text-sm">
            Meta estimates this can reach{' '}
            <strong>
              {n0(p.estimate.lower)}–{n0(p.estimate.upper)}
            </strong>{' '}
            people (checked {timeFmt.format(p.estimate.at)}
            {p.input.useCustomAudience ? ', before your customer list is added' : ''}).
          </p>
        ) : null}

        {p.meta.adId ? (
          <section
            aria-labelledby="rep-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="rep-title" className="font-semibold">
              Results
            </h2>
            <dl className="mt-3 grid grid-cols-2 gap-4 text-sm sm:grid-cols-4">
              {(
                [
                  ['Spent', rupees(totals.spendInr, 2)],
                  ['Seen (impressions)', n0(totals.impressions)],
                  [
                    'Clicks',
                    `${n0(totals.clicks)}${ratios.ctr !== null ? ` (${ratios.ctr}%)` : ''}`,
                  ],
                  ['Chats started (Meta)', n0(totals.conversations)],
                  ['Chats that reached you', n0(totals.chats)],
                  ['New contacts', n0(totals.newContacts)],
                  ['Orders within 7 days', n0(totals.orders)],
                  ['Sales', rupees(totals.revenueInr)],
                  [
                    'Cost per chat',
                    ratios.costPerChat !== null ? rupees(ratios.costPerChat, 2) : '—',
                  ],
                  ['Sales per ₹1 spent', ratios.roas !== null ? `₹${ratios.roas}` : '—'],
                ] as const
              ).map(([k, v]) => (
                <div key={k}>
                  <dt className="text-fg-muted">{k}</dt>
                  <dd className="font-semibold">{v}</dd>
                </div>
              ))}
            </dl>
            <p className="mt-3 text-xs text-fg-muted">
              Spend, impressions, clicks and chats come from Meta once a day. Chats that reached you
              and orders come from Nudgely: a chat that starts from the ad carries its ad id, and
              orders by that shopper within 7 days count. This shows what came after the ad; it does
              not prove the ad caused it.
            </p>
            {days.length ? (
              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="text-left text-fg-muted">
                    <tr>
                      <th className="py-2 pr-3 font-medium">Day</th>
                      <th className="py-2 pr-3 text-right font-medium">Spent</th>
                      <th className="py-2 pr-3 text-right font-medium">Impressions</th>
                      <th className="py-2 pr-3 text-right font-medium">Clicks</th>
                      <th className="py-2 text-right font-medium">Chats</th>
                    </tr>
                  </thead>
                  <tbody>
                    {days.map((d) => (
                      <tr key={d.day} className="border-t border-border">
                        <td className="py-2 pr-3">
                          {dateFmt.format(new Date(`${d.day}T00:00:00Z`))}
                        </td>
                        <td className="py-2 pr-3 text-right">{rupees(d.spendInr, 2)}</td>
                        <td className="py-2 pr-3 text-right">{n0(d.impressions)}</td>
                        <td className="py-2 pr-3 text-right">{n0(d.clicks)}</td>
                        <td className="py-2 text-right">{n0(d.conversations)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="mt-3 text-sm text-fg-muted">
                No numbers from Meta yet. They arrive once the ad has run for a day.
              </p>
            )}
          </section>
        ) : null}

        {editable ? (
          <section
            aria-labelledby="edit-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="edit-title" className="mb-3 font-semibold">
              Edit
            </h2>
            {p.status === 'pending_approval' ? (
              <p className="mb-3 text-sm text-fg-muted">
                Saving changes takes it back to draft; ask for approval again after.
              </p>
            ) : null}
            <PromotionEditor
              action={updatePromotionAction.bind(null, slug, id)}
              initial={initial}
              numbers={numbers
                .filter(
                  (n) =>
                    n.status !== 'disconnected' &&
                    (n.provider === 'meta_cloud' || setup.account?.provider === 'sandbox'),
                )
                .map((n) => ({
                  id: n.id,
                  name: `${n.displayName}${n.phone ? ` (${n.phone})` : ''}`,
                }))}
              images={[
                ...(p.input.mediaFileId && !images.some((i) => i.id === p.input.mediaFileId)
                  ? [{ id: p.input.mediaFileId, label: 'Current image' }]
                  : []),
                ...images.map((i) => ({ id: i.id, label: i.filename ?? 'Image' })),
              ]}
              videos={[
                ...(p.input.videoFileId && !videos.some((i) => i.id === p.input.videoFileId)
                  ? [{ id: p.input.videoFileId, label: 'Current video' }]
                  : []),
                ...videos.map((i) => ({ id: i.id, label: i.filename ?? 'Video' })),
              ]}
              sourceCampaignId={null}
              capInr={setup.capInr}
              consentedContacts={consented}
              search={searchGeoAction.bind(null, slug)}
              submitLabel="Save changes"
            />
          </section>
        ) : null}
      </main>
    </>
  );
}

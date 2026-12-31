import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { campaignDiscountPool, usableDiscountPools } from '@nudgely/db';
import { setCampaignDiscountPoolAction } from '@/app/commerce-offer-actions';
import { AB_METRIC_LABELS, DRIP_RULE_LABELS, can, failureInfo, skipInfo } from '@nudgely/core';
import {
  APPROVAL_NOTE_MAX,
  FOLLOW_UP_LABELS,
  FOLLOW_UP_RULES,
  campaignApproval,
  campaignOptions,
  campaignResults,
  campaignPreSendScore,
  campaignTemplateId,
  campaignRetrySettings,
  campaignRetryStats,
  followUpCounts,
  getApprovalSettings,
  getCampaign,
  needsApproval,
  resendToFailedCounts,
  reviewCampaign,
  getCampaignAudienceOptions,
  type CampaignDetail,
  type CampaignResults,
  type CampaignReview,
  type RunProgress,
} from '@nudgely/db';
import {
  approveCampaignAction,
  campaignStateAction,
  chooseAbWinnerAction,
  deleteCampaignAction,
  duplicateCampaignAction,
  followUpCampaignAction,
  rejectCampaignAction,
  saveCampaignAction,
  scheduleCampaignAction,
} from '@/app/campaign-actions';
import { resendToFailedAction, saveCampaignRetryAction } from '@/app/smart-retry-actions';
import { ApprovalDecision } from '@/components/campaign-approval';
import { CampaignScorePanel } from '@/components/campaign-score';
import { runTemplatePrecheckAction } from '@/app/copilot-actions';
import { AutoRefresh, CampaignEditor, ScheduleForm } from '@/components/campaign-forms';
import { CampaignStatusBadge } from '@/components/campaign-status';
import { SafetyBrakePanel } from '@/components/safety-brake-panel';
import { CampaignMaxPricePanel, LinkOpensPanel } from '@/components/campaign-cost-links';
import { ActionButton } from '@/components/forms';
import { CampaignRetryResults, CampaignRetrySettingsPanel } from '@/components/smart-retry-panels';
import { BestHourChart, CampaignAudienceOptionsPanel } from '@/components/engagement-panels';
import { saveCampaignAudienceOptionsAction } from '@/app/engagement-actions';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { isoToIstLocal } from '@/lib/ist';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Campaign' };

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const num = (n: number) => n.toLocaleString('en-IN');

export default async function CampaignPage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'campaigns.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const c = await getCampaign(appPool(), actor, id);
  if (!c) notFound();
  const canWrite = can(membership.role, 'campaigns.write');
  const canSend = can(membership.role, 'campaigns.send');
  const isDraft = c.status === 'draft';
  const waiting = c.status === 'pending_approval';
  const sentOnce = c.status === 'running' || c.status === 'completed';
  const [review, options, results, followUps, approvalRule, approval] = await Promise.all([
    isDraft || waiting || c.status === 'scheduled'
      ? reviewCampaign(appPool(), actor, id)
      : Promise.resolve(null),
    isDraft && canWrite ? campaignOptions(appPool(), actor) : Promise.resolve(null),
    c.run ? campaignResults(appPool(), actor, id) : Promise.resolve(null),
    sentOnce ? followUpCounts(appPool(), actor, id) : Promise.resolve(null),
    isDraft ? getApprovalSettings(appPool(), actor) : Promise.resolve(null),
    waiting ? campaignApproval(appPool(), actor, id) : Promise.resolve(null),
  ]);
  // Smart retries (F2): resend after Meta's limit, SMS / email backup, "Resend to failed".
  const whatsapp = c.channel === 'whatsapp';
  const [retrySettings, retryStats, resendCounts] = await Promise.all([
    whatsapp && canWrite ? campaignRetrySettings(appPool(), actor, id) : Promise.resolve(null),
    whatsapp && c.run ? campaignRetryStats(appPool(), actor, id) : Promise.resolve(null),
    whatsapp && (sentOnce || c.status === 'paused')
      ? resendToFailedCounts(appPool(), actor, id)
      : Promise.resolve(null),
  ]);
  // G5/G6: best-time sending and leaving out people likely to block.
  const audienceOptions =
    whatsapp && (isDraft || waiting)
      ? await getCampaignAudienceOptions(appPool(), actor, id)
      : null;
  // Pre-send score and AI template check (A4): on the review and in the approval step.
  const [score, scoreTemplateId] =
    review && (isDraft || waiting)
      ? await Promise.all([
          campaignPreSendScore(appPool(), actor, id).catch(() => null),
          campaignTemplateId(appPool(), actor, id),
        ])
      : [null, null];
  const runAiCheck =
    score && !score.aiChecked && scoreTemplateId && can(membership.role, 'templates.write')
      ? runTemplatePrecheckAction.bind(
          null,
          slug,
          scoreTemplateId,
          true,
          `/w/${slug}/campaigns/${id}`,
        )
      : undefined;
  const scorePanel = score ? <CampaignScorePanel score={score} runAiCheck={runAiCheck} /> : null;
  const asksApproval =
    !!review && !!approvalRule && needsApproval(approvalRule, membership.role, review.sendable);
  const live = c.status === 'running' || c.status === 'scheduled';
  const state = (a: 'unschedule' | 'withdraw' | 'pause' | 'resume' | 'cancel') =>
    campaignStateAction.bind(null, slug, c.id, a);

  return (
    <>
      <TopBar title={c.name} />
      {live ? <AutoRefresh seconds={5} /> : null}
      <main className="max-w-6xl space-y-6 p-4 lg:p-6">
        <div className="flex flex-wrap items-center gap-3">
          <Link
            href={`/w/${slug}/campaigns`}
            className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
          >
            <ArrowLeft aria-hidden className="size-4" /> Campaigns
          </Link>
          <span className="flex-1" />
          <CampaignStatusBadge status={c.status} />
          {c.createdBy ? (
            <span className="text-sm text-fg-muted">Created by {c.createdBy}</span>
          ) : null}
        </div>

        {c.statusReason ? (
          <p role="alert" className="rounded-md bg-warning-bg p-3 text-sm text-warning">
            {c.statusReason}
          </p>
        ) : null}

        {c.status === 'paused' || c.status === 'cancelled' || c.status === 'running' ? (
          <SafetyBrakePanel
            slug={slug}
            actor={actor}
            campaignId={c.id}
            remaining={c.run?.queued ?? 0}
          />
        ) : null}

        {waiting ? (
          <section
            aria-labelledby="approval-title"
            className="space-y-3 rounded-lg border border-warning bg-surface p-5"
            data-testid="approval-panel"
          >
            <h2 id="approval-title" className="font-semibold">
              Waiting for approval
            </h2>
            <p className="text-sm">
              {approval?.requestedBy ? `${approval.requestedBy} asked` : 'Asked'}
              {approval ? ` on ${timeFmt.format(approval.requestedAt)}` : ''} to send this to about{' '}
              {num(review?.sendable ?? c.estimatedAudience ?? 0)} people
              {c.scheduledAt ? `, at ${timeFmt.format(c.scheduledAt)}` : ', straight away'}. It is
              checked again when approved.
            </p>
            {review?.problems.length ? (
              <div role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
                <p className="font-medium">It cannot be sent right now:</p>
                <ul className="mt-1 list-disc pl-5">
                  {review.problems.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {scorePanel}
            {approval?.canDecide && review ? (
              <ApprovalDecision
                approve={approveCampaignAction.bind(null, slug, c.id)}
                reject={rejectCampaignAction.bind(null, slug, c.id)}
                sendable={review.sendable}
                largeSend={review.largeSend}
                noteMax={APPROVAL_NOTE_MAX}
              />
            ) : (
              <p className="text-sm text-fg-muted">
                {approval?.requestedByMe
                  ? 'An owner or admin has been asked to approve it. To change it, edit it: that takes it back to draft.'
                  : 'An owner or admin can approve or reject it.'}
              </p>
            )}
          </section>
        ) : null}

        {isDraft && options ? (
          <div className="grid gap-6 lg:grid-cols-[3fr_2fr]">
            <section
              aria-labelledby="settings-title"
              className="rounded-lg border border-border bg-surface p-5"
            >
              <h2 id="settings-title" className="mb-3 font-semibold">
                Settings
              </h2>
              <CampaignEditor
                action={saveCampaignAction.bind(null, slug, c.id)}
                initial={{
                  name: c.name,
                  segmentId: c.segmentId ?? '',
                  templateId: c.templateId ?? '',
                  sendAt: c.recurrence ? 'repeat' : c.scheduledAt ? 'later' : 'now',
                  ...(c.recurrence
                    ? { repeat: { ...c.recurrence, until: c.recurrence.until ?? '' } }
                    : {}),
                  oncePerContact: c.oncePerContact,
                  ab: c.ab ? { ...c.ab, variantTemplateId: c.ab.variantTemplateId ?? '' } : null,
                  dripSteps: c.dripSteps.map(({ delayDays, templateId, rule }) => ({
                    delayDays,
                    templateId,
                    rule,
                  })),
                  scheduledAt: isoToIstLocal(c.scheduledAt),
                  quietHoursOverride: c.quietHoursOverride,
                  linkUrl: c.linkUrl ?? '',
                  channel: c.channel,
                  emailTemplateId: c.emailTemplateId ?? '',
                }}
                segments={options.segments}
                templates={options.templates}
                emailTemplates={options.emailTemplates}
                emailTemplatesHref={`/w/${slug}/templates/email`}
                uploadHref={
                  can(membership.role, 'contacts.import')
                    ? `/w/${slug}/audience/import?campaign=${c.id}`
                    : undefined
                }
                canOverride={membership.role === 'owner' || membership.role === 'admin'}
                editable
                quietHours={review ? `${review.quietHours.start}–${review.quietHours.end}` : ''}
              />
            </section>
            {review ? (
              <ReviewPanel review={review} score={scorePanel}>
                {canSend && review.problems.length === 0 ? (
                  <>
                    {asksApproval ? (
                      <p className="text-sm text-fg-muted" data-testid="approval-needed">
                        An owner or admin must approve this campaign before it goes out. They get a
                        notification.
                      </p>
                    ) : null}
                    <ScheduleForm
                      action={scheduleCampaignAction.bind(null, slug, c.id)}
                      sendable={review.sendable}
                      largeSend={review.largeSend}
                      label={
                        asksApproval
                          ? 'Ask for approval'
                          : c.recurrence
                            ? 'Start repeating'
                            : c.scheduledAt
                              ? 'Schedule'
                              : 'Send now'
                      }
                    />
                  </>
                ) : !canSend ? (
                  <p className="text-sm text-fg-muted">
                    Ask an owner, admin or marketer to send it.
                  </p>
                ) : null}
              </ReviewPanel>
            ) : null}
          </div>
        ) : (
          <section
            aria-labelledby="summary-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="summary-title" className="font-semibold">
              Summary
            </h2>
            <dl className="mt-3 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
              <dt className="text-fg-muted">Segment</dt>
              <dd>{c.segmentName ?? '—'}</dd>
              <dt className="text-fg-muted">Template</dt>
              <dd>
                {c.abResult?.winner
                  ? `${(c.abResult.winner === 'a' ? c.abResult.a : c.abResult.b).templateName ?? '—'} (version ${c.abResult.winner.toUpperCase()}, the winner)`
                  : (c.templateName ?? '—')}
              </dd>
              {whatsapp && c.run && canSend ? (
                <>
                  <dt className="text-fg-muted">Ads</dt>
                  <dd>
                    <Link
                      href={`/w/${slug}/ads/new?campaign=${c.id}`}
                      className="text-primary hover:underline"
                    >
                      Promote this message as a Meta ad
                    </Link>
                  </dd>
                </>
              ) : null}
              {c.parent ? (
                <>
                  <dt className="text-fg-muted">Follow-up of</dt>
                  <dd>
                    <Link
                      href={`/w/${slug}/campaigns/${c.parent.id}`}
                      className="text-primary hover:underline"
                    >
                      {c.parent.name}
                    </Link>{' '}
                    (step {c.parent.step})
                  </dd>
                </>
              ) : null}
              {c.recurrenceText ? (
                <>
                  <dt className="text-fg-muted">Repeats</dt>
                  <dd data-testid="recurrence-text">
                    {c.recurrenceText}
                    {c.oncePerContact ? ' · each person once' : ''}
                  </dd>
                  {c.status === 'scheduled' && c.scheduledAt ? (
                    <>
                      <dt className="text-fg-muted">Next send</dt>
                      <dd>{timeFmt.format(c.scheduledAt)}</dd>
                    </>
                  ) : null}
                </>
              ) : null}
              <dt className="text-fg-muted">
                {c.run?.startedAt ? (c.recurrence ? 'Last send' : 'Started') : 'Sends'}
              </dt>
              <dd>
                {c.run?.startedAt
                  ? timeFmt.format(c.run.startedAt)
                  : c.scheduledAt
                    ? timeFmt.format(c.scheduledAt)
                    : '—'}
              </dd>
              {c.run?.finishedAt ? (
                <>
                  <dt className="text-fg-muted">Finished</dt>
                  <dd>{timeFmt.format(c.run.finishedAt)}</dd>
                </>
              ) : null}
            </dl>
            {c.status === 'scheduled' && review ? (
              <p className="mt-3 text-sm text-fg-muted">
                About {num(review.sendable)} people will get it. Everyone is checked again when it
                starts.
              </p>
            ) : null}
          </section>
        )}

        {c.abResult ? (
          <AbResults
            ab={c.abResult}
            canPick={
              canSend &&
              !c.abResult.winner &&
              c.status === 'running' &&
              c.runs.length === 1 &&
              c.run?.status === 'completed'
            }
            pick={(w) => chooseAbWinnerAction.bind(null, slug, c.id, w)}
          />
        ) : null}
        {c.dripSteps.length && !isDraft ? <DripList steps={c.dripSteps} slug={slug} /> : null}
        {c.run ? (
          <Progress run={c.run} email={c.channel === 'email'} latestOf={c.runs.length} />
        ) : null}
        {c.recurrence && c.runs.length ? <RunHistory runs={c.runs} /> : null}
        {c.run && results ? (
          <Results results={results} sent={c.run.sent} linkUrl={c.linkUrl} />
        ) : null}
        {audienceOptions &&
        audienceOptions.channel === 'whatsapp' &&
        audienceOptions.editable &&
        canWrite ? (
          <CampaignAudienceOptionsPanel
            options={audienceOptions}
            action={saveCampaignAudienceOptionsAction.bind(null, slug, c.id)}
          />
        ) : null}
        {(isDraft || c.status === 'scheduled') && canWrite ? (
          <CampaignDiscountPoolPanel slug={slug} actor={actor} campaignId={c.id} />
        ) : null}
        {retrySettings && retrySettings.editable.autoRetry ? (
          <CampaignRetrySettingsPanel
            settings={retrySettings}
            action={saveCampaignRetryAction.bind(null, slug, c.id)}
          />
        ) : null}
        {retryStats ? (
          <CampaignRetryResults
            stats={retryStats}
            resend={resendCounts}
            resendAction={
              canWrite && can(membership.role, 'segments.write')
                ? resendToFailedAction.bind(null, slug, c.id)
                : null
            }
          />
        ) : null}
        {whatsapp ? (
          <CampaignMaxPricePanel
            slug={slug}
            actor={actor}
            campaignId={c.id}
            sendable={review?.sendable ?? c.estimatedAudience ?? 0}
            editable={isDraft || c.status === 'scheduled' || c.status === 'paused'}
          />
        ) : null}
        {whatsapp && c.run ? <LinkOpensPanel actor={actor} by={{ campaignId: c.id }} /> : null}
        {followUps ? (
          <section
            aria-labelledby="followup-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="followup-title" className="font-semibold">
              Follow up (retarget)
            </h2>
            <p className="mb-4 text-sm text-fg-muted">
              Send a second message only to the people who did not act. Creates a snapshot segment
              and a draft campaign with the same template, which you can change before sending.
              Marketing limits and opt-outs still apply.
            </p>
            <ul className="grid gap-3 sm:grid-cols-3">
              {FOLLOW_UP_RULES.map((rule) => (
                <li key={rule} className="rounded-md border border-border bg-bg p-4">
                  <p className="text-sm text-fg-muted">{FOLLOW_UP_LABELS[rule]}</p>
                  <p className="mb-2 text-2xl font-semibold">{num(followUps[rule])}</p>
                  {canWrite && can(membership.role, 'segments.write') && followUps[rule] > 0 ? (
                    <ActionButton
                      action={followUpCampaignAction.bind(null, slug, c.id, rule)}
                      label="Create follow-up"
                    />
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <div className="flex flex-wrap gap-2">
          {canSend && c.status === 'scheduled' ? (
            <ActionButton action={state('unschedule')} label="Unschedule (back to draft)" />
          ) : null}
          {canWrite && waiting ? (
            <ActionButton action={state('withdraw')} label="Back to draft to edit" />
          ) : null}
          {canSend && c.status === 'running' ? (
            <ActionButton action={state('pause')} label="Pause" />
          ) : null}
          {canSend &&
          c.status === 'paused' &&
          !c.statusReason?.startsWith('Paused by the safety brake') ? (
            <ActionButton action={state('resume')} label="Resume" />
          ) : null}
          {canSend && ['scheduled', 'running', 'paused'].includes(c.status) ? (
            <ActionButton
              action={state('cancel')}
              label="Cancel campaign"
              tone="danger"
              confirmText="Cancel this campaign? Messages not yet sent will not be sent. This cannot be undone."
            />
          ) : null}
          {canWrite ? (
            <ActionButton
              action={duplicateCampaignAction.bind(null, slug, c.id)}
              label="Duplicate"
            />
          ) : null}
          {canWrite && isDraft && !c.run ? (
            <ActionButton
              action={deleteCampaignAction.bind(null, slug, c.id)}
              label="Delete draft"
              tone="danger"
              confirmText={`Delete ${c.name}? This cannot be undone.`}
            />
          ) : null}
        </div>
      </main>
    </>
  );
}

function ReviewPanel({
  review,
  score,
  children,
}: {
  review: CampaignReview;
  score?: React.ReactNode;
  children: React.ReactNode;
}) {
  const ex = review.excluded;
  return (
    <section
      aria-labelledby="review-title"
      className="space-y-4 rounded-lg border border-border bg-surface p-5"
    >
      <h2 id="review-title" className="font-semibold">
        Review
      </h2>
      <dl className="grid grid-cols-[1fr_auto] gap-y-1 text-sm">
        <dt>In the segment</dt>
        <dd className="text-right tabular-nums">{num(review.audience)}</dd>
        <dt className="pl-3 text-fg-muted">
          {review.channel === 'email' ? 'No email address' : 'No phone number'}
        </dt>
        <dd className="text-right tabular-nums text-fg-muted">−{num(ex.noPhone)}</dd>
        <dt className="pl-3 text-fg-muted">
          {review.channel === 'email' ? 'No email consent' : 'No WhatsApp consent'}
        </dt>
        <dd className="text-right tabular-nums text-fg-muted">−{num(ex.noConsent)}</dd>
        <dt className="pl-3 text-fg-muted">Opted out or blocked</dt>
        <dd className="text-right tabular-nums text-fg-muted">−{num(ex.suppressed)}</dd>
        <dt className="pl-3 text-fg-muted">
          Message limit ({review.frequencyCap} a day, {review.weeklyCap} a week)
        </dt>
        <dd className="text-right tabular-nums text-fg-muted">−{num(ex.frequencyCap)}</dd>
        {review.heldOut ? (
          <>
            <dt className="pl-3 text-fg-muted">In your holdout group (on purpose)</dt>
            <dd className="text-right tabular-nums text-fg-muted">−{num(review.heldOut)}</dd>
          </>
        ) : null}
        {review.blockRisk ? (
          <>
            <dt className="pl-3 text-fg-muted">Likely to block (left out)</dt>
            <dd className="text-right tabular-nums text-fg-muted">
              −{num(review.blockRisk.leftOut)}
            </dd>
          </>
        ) : null}
        <dt className="font-semibold">Will receive it</dt>
        <dd className="text-right font-semibold tabular-nums">{num(review.sendable)}</dd>
      </dl>
      {review.estimatedCost !== null ? (
        <p className="text-sm">
          About <strong>{inr.format(review.estimatedCost)}</strong> in WhatsApp charges
          {review.category ? ` (${review.category})` : ''}.{' '}
          <span className="text-fg-muted">
            {review.costIncludesAgency
              ? 'Estimate at your agency’s message prices. Meta bills its fees to you directly; your agency bills the rest.'
              : 'Estimate. Meta bills you directly.'}
          </span>
          {review.account?.sandbox ? (
            <span className="text-fg-muted"> Test number: nothing is actually sent or billed.</span>
          ) : null}
        </p>
      ) : null}
      {review.deferredTo ? (
        <p className="text-sm">Sending starts {timeFmt.format(review.deferredTo)}.</p>
      ) : null}
      {review.sendTime ? (
        <BestHourChart
          distribution={review.sendTime.distribution}
          brandBestHour={review.sendTime.brandBestHour}
          ownData={review.sendTime.ownData}
        />
      ) : null}
      {review.plan.length ? (
        <ul
          className="space-y-1 rounded-md bg-info-bg p-3 text-sm text-info"
          data-testid="review-plan"
        >
          {review.plan.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      ) : null}
      {review.problems.length ? (
        <div role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
          <p className="font-medium">Before you can send:</p>
          <ul className="mt-1 list-disc pl-5">
            {review.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {review.warnings.length ? (
        <ul className="list-disc space-y-1 pl-5 text-sm text-warning">
          {review.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      ) : null}
      {score}
      {children}
    </section>
  );
}

function Progress({
  run,
  email = false,
  latestOf = 1,
}: {
  run: RunProgress;
  email?: boolean;
  /** How many sends the campaign has had; above 1 this box shows only the latest. */
  latestOf?: number;
}) {
  const skipped = Object.values(run.skipped).reduce((a, b) => a + b, 0);
  const pending = run.queued + run.sending;
  const tiles = [
    { label: 'Sent', value: run.sent },
    { label: 'Delivered', value: run.delivered },
    { label: email ? 'Opened' : 'Read', value: run.read },
    { label: 'Failed', value: run.failed },
    { label: 'Skipped', value: skipped },
    { label: run.cancelled ? 'Cancelled' : 'Waiting', value: run.cancelled || pending },
  ];
  return (
    <section
      aria-labelledby="progress-title"
      className="rounded-lg border border-border bg-surface p-5"
    >
      <h2 id="progress-title" className="font-semibold">
        {latestOf > 1 ? `Delivery of the latest send (${latestOf} sends so far)` : 'Delivery'}
      </h2>
      <p className="mt-1 text-sm text-fg-muted">
        {latestOf > 1
          ? `${num(run.audience)} people were in this send.`
          : `${num(run.audience)} people were in the segment when sending started.`}
      </p>
      <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {tiles.map((t) => (
          <div key={t.label} className="rounded-md bg-surface-2 p-3">
            <dt className="text-xs text-fg-muted">{t.label}</dt>
            <dd className="text-h3 font-semibold tabular-nums">{num(t.value)}</dd>
          </div>
        ))}
      </dl>
      {skipped || run.failed ? (
        <div className="mt-4 grid gap-4 text-sm sm:grid-cols-2">
          {skipped ? (
            <div>
              <h3 className="font-medium">Not sent, and why</h3>
              <ul className="mt-1 space-y-0.5 text-fg-muted">
                {Object.entries(run.skipped).map(([k, n]) => (
                  <li key={k}>
                    {skipInfo(k).label}: {num(n)}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {run.failed ? (
            <div>
              <h3 className="font-medium">Failed</h3>
              <ul className="mt-1 space-y-0.5 text-fg-muted">
                {Object.entries(run.failedBy).map(([k, n]) => (
                  <li key={k}>
                    {failureInfo(k).label}: {num(n)}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function Results({
  results,
  sent,
  linkUrl,
}: {
  results: CampaignResults;
  sent: number;
  linkUrl: string | null;
}) {
  const ctr = sent ? Math.round((results.uniqueClickers / sent) * 1000) / 10 : 0;
  const tiles = [
    {
      label: 'People who clicked',
      value: num(results.uniqueClickers),
      note: sent ? `${ctr}% of sent` : '',
    },
    { label: 'Clicks', value: num(results.clicks), note: 'repeats within 30 s count once' },
    {
      label: 'Orders',
      value: num(results.orders),
      note: `within ${results.windowHours} h of a click`,
    },
    { label: 'Revenue', value: inr.format(results.revenue), note: 'order totals' },
  ];
  return (
    <section
      aria-labelledby="results-title"
      className="rounded-lg border border-border bg-surface p-5"
    >
      <h2 id="results-title" className="font-semibold">
        Results
      </h2>
      {linkUrl ? (
        <>
          <dl className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
            {tiles.map((t) => (
              <div key={t.label} className="rounded-md bg-surface-2 p-3">
                <dt className="text-xs text-fg-muted">{t.label}</dt>
                <dd className="text-h3 font-semibold tabular-nums">{t.value}</dd>
                {t.note ? <dd className="text-xs text-fg-subtle">{t.note}</dd> : null}
              </div>
            ))}
          </dl>
          <p className="mt-3 text-xs text-fg-muted">
            Last-click attribution; does not prove causation. An order counts when it is placed
            within {results.windowHours} hours after the person last clicked a link in this
            campaign, and no other message was clicked in between. Link previews and scanners are
            not counted.
          </p>
        </>
      ) : (
        <p className="mt-2 text-sm text-fg-muted">
          This campaign had no tracked link, so clicks and orders cannot be counted. Use a template
          with a tracked-link button next time.
        </p>
      )}
    </section>
  );
}

const pct = (n: number) => `${Math.round(n * 1000) / 10}%`;

function AbResults({
  ab,
  canPick,
  pick,
}: {
  ab: NonNullable<CampaignDetail['abResult']>;
  canPick: boolean;
  pick: (
    w: 'a' | 'b',
  ) => (prev: { error?: string; ok?: boolean }) => Promise<{ error?: string; ok?: boolean }>;
}) {
  const rows = [
    { key: 'a' as const, label: 'Version A', v: ab.a },
    { key: 'b' as const, label: 'Version B', v: ab.b },
  ];
  return (
    <section aria-labelledby="ab-title" className="rounded-lg border border-border bg-surface p-5">
      <h2 id="ab-title" className="font-semibold">
        A/B test
      </h2>
      <p className="mt-1 text-sm text-fg-muted">
        {ab.percent === 100
          ? 'Everyone was split evenly between the two versions.'
          : `${ab.percent}% of the audience was in the test.`}{' '}
        Winner: {AB_METRIC_LABELS[ab.metric].toLowerCase()}.
        {ab.winner
          ? ` Version ${ab.winner.toUpperCase()} won${ab.decidedAt ? ` (${timeFmt.format(ab.decidedAt)})` : ''} and went to everyone else.`
          : ab.decideAt
            ? ` The winner is picked at ${timeFmt.format(ab.decideAt)}.`
            : ''}
      </p>
      <table className="mt-3 w-full text-left text-sm" data-testid="ab-results">
        <thead className="text-fg-muted">
          <tr>
            <th scope="col" className="py-2 pr-4 font-medium">
              Version
            </th>
            <th scope="col" className="py-2 pr-4 font-medium">
              Template
            </th>
            <th scope="col" className="py-2 pr-4 text-right font-medium">
              Sent
            </th>
            <th scope="col" className="py-2 pr-4 text-right font-medium">
              Read
            </th>
            <th scope="col" className="py-2 pr-4 text-right font-medium">
              Tapped
            </th>
            <th scope="col" className="py-2 text-right font-medium">
              Ordered
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map(({ key, label, v }) => (
            <tr key={key} className={ab.winner === key ? 'font-semibold' : ''}>
              <td className="py-2 pr-4">
                {label}
                {ab.winner === key ? (
                  <span className="ml-2 rounded bg-success-bg px-1.5 text-xs text-success">
                    Winner
                  </span>
                ) : null}
              </td>
              <td className="py-2 pr-4">{v.templateName ?? '—'}</td>
              <td className="py-2 pr-4 text-right tabular-nums">{num(v.sent)}</td>
              <td className="py-2 pr-4 text-right tabular-nums">
                {num(v.read)}{' '}
                <span className="text-fg-muted">({pct(v.sent ? v.read / v.sent : 0)})</span>
              </td>
              <td className="py-2 pr-4 text-right tabular-nums">
                {num(v.clicked)}{' '}
                <span className="text-fg-muted">({pct(v.sent ? v.clicked / v.sent : 0)})</span>
              </td>
              <td className="py-2 text-right tabular-nums">
                {num(v.ordered)}{' '}
                <span className="text-fg-muted">({pct(v.sent ? v.ordered / v.sent : 0)})</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-2 text-xs text-fg-muted">
        Counts the test group only. Small tests can be won by chance: treat a gap of a few people as
        a tie.
      </p>
      {canPick ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <ActionButton
            action={pick('a')}
            label="Send version A to everyone else now"
            confirmText="Send version A to everyone else now?"
          />
          <ActionButton
            action={pick('b')}
            label="Send version B to everyone else now"
            confirmText="Send version B to everyone else now?"
          />
        </div>
      ) : null}
    </section>
  );
}

function DripList({ steps, slug }: { steps: CampaignDetail['dripSteps']; slug: string }) {
  return (
    <section
      aria-labelledby="drip-title"
      className="rounded-lg border border-border bg-surface p-5"
    >
      <h2 id="drip-title" className="font-semibold">
        Follow-up messages
      </h2>
      <ol className="mt-3 space-y-2 text-sm" data-testid="drip-steps">
        {steps.map((st, i) => (
          <li key={i} className="flex flex-wrap items-center gap-2 rounded-md bg-surface-2 p-3">
            <span className="font-medium">
              {i + 1}. Day {st.delayDays}: {st.templateName ?? 'Template'}
            </span>
            <span className="text-fg-muted">to {DRIP_RULE_LABELS[st.rule].toLowerCase()}</span>
            <span className="flex-1" />
            {st.campaignId ? (
              <Link
                href={`/w/${slug}/campaigns/${st.campaignId}`}
                className="text-primary hover:underline"
              >
                {st.campaignStatus === 'completed'
                  ? 'Sent'
                  : st.campaignStatus === 'cancelled'
                    ? 'Not sent'
                    : 'Sending'}{' '}
                — view
              </Link>
            ) : (
              <span className="text-fg-muted">
                {st.dueAt ? `Due ${timeFmt.format(st.dueAt)}` : 'After the first send'}
              </span>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

function RunHistory({ runs }: { runs: CampaignDetail['runs'] }) {
  return (
    <section
      aria-labelledby="runs-title"
      className="rounded-lg border border-border bg-surface p-5"
    >
      <h2 id="runs-title" className="font-semibold">
        Sends so far
      </h2>
      <table className="mt-3 w-full text-left text-sm" data-testid="run-history">
        <thead className="text-fg-muted">
          <tr>
            <th scope="col" className="py-2 pr-4 font-medium">
              #
            </th>
            <th scope="col" className="py-2 pr-4 font-medium">
              Started
            </th>
            <th scope="col" className="py-2 pr-4 text-right font-medium">
              In segment
            </th>
            <th scope="col" className="py-2 pr-4 text-right font-medium">
              Sent
            </th>
            <th scope="col" className="py-2 text-right font-medium">
              Skipped
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {runs.map((r) => (
            <tr key={r.runNumber}>
              <td className="py-2 pr-4">{r.runNumber}</td>
              <td className="py-2 pr-4">{r.startedAt ? timeFmt.format(r.startedAt) : '—'}</td>
              <td className="py-2 pr-4 text-right tabular-nums">{num(r.audience)}</td>
              <td className="py-2 pr-4 text-right tabular-nums">{num(r.sent)}</td>
              <td className="py-2 text-right tabular-nums">{num(r.skipped)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** G2: give every recipient their own code from a pool ({{discount_code}} / copy-code button). */
async function CampaignDiscountPoolPanel({
  slug,
  actor,
  campaignId,
}: {
  slug: string;
  actor: Parameters<typeof usableDiscountPools>[1];
  campaignId: string;
}) {
  const [pools, current] = await Promise.all([
    usableDiscountPools(appPool(), actor),
    campaignDiscountPool(appPool(), actor, campaignId),
  ]);
  return (
    <section
      aria-labelledby="pool-title"
      className="rounded-lg border border-border bg-surface p-5"
    >
      <h2 id="pool-title" className="font-semibold">
        Unique discount codes
      </h2>
      <p className="mt-1 text-sm text-fg-muted">
        If the message uses the unique code (the &ldquo;Offer: their unique code&rdquo; variable, a
        copy-code button, or {'{{discount_code}}'} in an email), each person gets their own code
        from this pool.{' '}
        <Link href={`/w/${slug}/settings/offers`} className="text-primary hover:underline">
          Manage code pools
        </Link>
      </p>
      <form
        action={setCampaignDiscountPoolAction.bind(null, slug, campaignId)}
        className="mt-3 flex flex-wrap gap-2"
      >
        <select
          name="discountPoolId"
          defaultValue={current ?? ''}
          aria-label="Code pool"
          className="min-h-10 rounded-md border border-border-input bg-bg px-3 text-sm"
        >
          <option value="">No unique codes</option>
          {pools.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} ({p.description})
            </option>
          ))}
        </select>
        <button type="submit" className="min-h-10 rounded-md border border-border px-4 text-sm">
          Save
        </button>
      </form>
    </section>
  );
}

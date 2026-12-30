import type { Metadata } from 'next';
import Link from 'next/link';
import { REVIEW_DELAY_DAYS, REVIEW_REWARD_LABELS, can } from '@nudgely/core';
import { getReviewSetup, listReviews, reviewsReport } from '@nudgely/db';
import {
  resendReviewAction,
  reviewFollowedUpAction,
  saveReviewSettingsAction,
} from '@/app/review-subscription-actions';
import { ActionButton } from '@/components/forms';
import { StateForm } from '@/components/review-subscription-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Reviews' };

const when = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  timeZone: 'Asia/Kolkata',
});
const PUSH: Record<string, string> = {
  pending: 'Sending to Judge.me',
  sent: 'On Judge.me',
  failed: 'Not sent',
  skipped: 'Not sent',
  not_sent: 'Kept here only',
};
const input = 'min-h-11 w-full rounded-md border border-border bg-bg px-3 text-sm';

export default async function ReviewsSettingsPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const canRead = can(membership.role, 'workspace.settings.read');
  const canEdit = can(membership.role, 'workspace.settings.edit');
  const canSee = can(membership.role, 'analytics.read');
  if (!canRead)
    return (
      <>
        <TopBar title="Reviews" />
        <main className="max-w-3xl p-4 lg:p-6">
          <p className="rounded-md border border-border bg-surface p-4 text-sm">
            You do not have access to this page.
          </p>
        </main>
      </>
    );
  const [setup, report, reviews] = await Promise.all([
    getReviewSetup(appPool(), actor),
    canSee ? reviewsReport(appPool(), actor, 30) : Promise.resolve(null),
    canSee ? listReviews(appPool(), actor, { limit: 50 }) : Promise.resolve([]),
  ]);
  const s = setup.settings;

  return (
    <>
      <TopBar title="Reviews" />
      <main className="max-w-3xl space-y-6 p-4 lg:p-6">
        <p className="text-sm text-fg-muted">
          A few days after an order is delivered, Nudgely asks the customer on WhatsApp to rate what
          they bought (1 to 5 stars), then to add a few words and a photo if they like. Reviews are
          saved here and, if you choose, sent to Judge.me.
        </p>
        <p
          className="rounded-md border border-primary bg-surface p-4 text-sm"
          data-testid="reviews-no-filter"
        >
          <strong>Every review is treated the same, good or bad.</strong> Nudgely never hides,
          filters or holds back low ratings: either all reviews go to Judge.me or none do. Low
          ratings (1 or 2 stars) also open a follow-up in your inbox so the team can help that
          customer.
        </p>

        {report ? (
          <section
            aria-labelledby="rv-report"
            className="space-y-3 rounded-lg border border-border bg-bg p-5"
          >
            <h2 id="rv-report" className="text-h4 font-semibold">
              Last 30 days
            </h2>
            <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
              <div>
                <dt className="text-fg-muted">Asked</dt>
                <dd className="text-lg font-semibold">{report.requested}</dd>
              </div>
              <div>
                <dt className="text-fg-muted">Reviews</dt>
                <dd className="text-lg font-semibold">
                  {report.answered}
                  {report.responseRate !== null ? (
                    <span className="ml-1 text-sm font-normal text-fg-muted">
                      ({Math.round(report.responseRate * 100)}%)
                    </span>
                  ) : null}
                </dd>
              </div>
              <div>
                <dt className="text-fg-muted">Average</dt>
                <dd className="text-lg font-semibold">
                  {report.average !== null ? `${report.average.toFixed(1)} ★` : '–'}
                </dd>
              </div>
              <div>
                <dt className="text-fg-muted">With photos</dt>
                <dd className="text-lg font-semibold">{report.withPhotos}</dd>
              </div>
            </dl>
            <ul className="space-y-1 text-sm" aria-label="Reviews by stars">
              {([5, 4, 3, 2, 1] as const).map((n) => (
                <li key={n} className="flex items-center gap-2">
                  <span className="w-10">{n} ★</span>
                  <span className="h-2 flex-1 rounded bg-surface-2">
                    <span
                      className="block h-2 rounded bg-primary"
                      style={{
                        width: `${report.answered ? (report.distribution[n] / report.answered) * 100 : 0}%`,
                      }}
                    />
                  </span>
                  <span className="w-8 text-right">{report.distribution[n]}</span>
                </li>
              ))}
            </ul>
            <p className="text-xs text-fg-muted">
              On Judge.me: {report.pushed} · Not sent: {report.pushFailed} · Open follow-ups:{' '}
              {report.lowOpen}
            </p>
          </section>
        ) : null}

        <section
          aria-labelledby="rv-settings"
          className="space-y-4 rounded-lg border border-border bg-bg p-5"
        >
          <h2 id="rv-settings" className="text-h4 font-semibold">
            Settings
          </h2>
          {canEdit ? (
            <StateForm
              action={saveReviewSettingsAction.bind(null, slug)}
              submitLabel="Save"
              testId="reviews-settings"
            >
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" name="enabled" defaultChecked={s.enabled} /> Ask for reviews
                after delivery
              </label>
              <label className="block text-sm">
                Days after delivery
                <input
                  className={input}
                  type="number"
                  name="delayDays"
                  min={REVIEW_DELAY_DAYS.min}
                  max={REVIEW_DELAY_DAYS.max}
                  defaultValue={s.delayDays}
                />
              </label>
              <fieldset className="space-y-1 text-sm">
                <legend className="font-medium">How to ask (when the chat is open)</legend>
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="askMode"
                    value="buttons"
                    defaultChecked={s.askMode !== 'form'}
                  />{' '}
                  A list of 1 to 5 stars, then words and a photo as normal messages
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="askMode"
                    value="form"
                    defaultChecked={s.askMode === 'form'}
                  />{' '}
                  One of my WhatsApp forms
                </label>
                <select
                  name="formId"
                  defaultValue={s.formId ?? ''}
                  className={input}
                  aria-label="Review form"
                >
                  <option value="">Choose a published form…</option>
                  {setup.forms.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>
              </fieldset>
              <label className="block text-sm">
                Template for chats older than 24 hours
                <select name="templateId" defaultValue={s.templateId ?? ''} className={input}>
                  <option value="">None (only ask when the chat is open)</option>
                  {setup.templates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} ({t.category})
                    </option>
                  ))}
                </select>
                <span className="text-xs text-fg-muted">
                  Use an approved template with quick-reply buttons such as “Rate now”. A tap opens
                  the star list.
                </span>
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  name="publishToJudgeme"
                  defaultChecked={s.publishToJudgeme}
                />{' '}
                Send every review to Judge.me (all ratings, nothing filtered)
              </label>
              {!setup.judgeme.connected ? (
                <p className="text-xs text-warning">
                  Judge.me is not connected yet. Add the API token in{' '}
                  <Link
                    className="text-primary underline"
                    href={`/w/${slug}/settings/integrations`}
                  >
                    Integrations
                  </Link>
                  .
                </p>
              ) : null}
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  name="lowRatingFollowup"
                  defaultChecked={s.lowRatingFollowup}
                />{' '}
                Open an inbox follow-up for 1 or 2 stars
              </label>
              <fieldset className="space-y-2 text-sm">
                <legend className="font-medium">
                  Thank-you reward (sent for every review, whatever the rating)
                </legend>
                <select
                  name="rewardMode"
                  defaultValue={s.rewardMode}
                  className={input}
                  aria-label="Reward"
                >
                  {Object.entries(REVIEW_REWARD_LABELS).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
                <input
                  className={input}
                  name="rewardCode"
                  placeholder="Code, e.g. THANKS10"
                  defaultValue={s.rewardCode ?? ''}
                />
                <select
                  name="rewardPoolId"
                  defaultValue={s.rewardPoolId ?? ''}
                  className={input}
                  aria-label="Code pool"
                >
                  <option value="">Unique codes: choose a code pool…</option>
                  {setup.pools.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                <input
                  className={input}
                  name="rewardMessage"
                  placeholder="Message, e.g. 10% off your next order"
                  defaultValue={s.rewardMessage ?? ''}
                />
              </fieldset>
            </StateForm>
          ) : (
            <p className="text-sm text-fg-muted">
              {s.enabled ? `Asking ${s.delayDays} days after delivery.` : 'Off.'} Only the owner or
              an admin can change this.
            </p>
          )}
        </section>

        {canSee ? (
          <section
            aria-labelledby="rv-list"
            className="space-y-3 rounded-lg border border-border bg-bg p-5"
          >
            <h2 id="rv-list" className="text-h4 font-semibold">
              Latest reviews
            </h2>
            {reviews.length === 0 ? (
              <p className="text-sm text-fg-muted">No reviews yet.</p>
            ) : (
              <ul className="divide-y divide-border" data-testid="reviews-list">
                {reviews.map((r) => (
                  <li key={r.id} className="space-y-1 py-3 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold" aria-label={`${r.rating} stars`}>
                        {'★'.repeat(r.rating)}
                        <span className="text-fg-muted">{'★'.repeat(5 - r.rating)}</span>
                      </span>
                      <span>{r.productTitle ?? 'Order'}</span>
                      {r.orderNumber ? (
                        <span className="text-fg-muted">{r.orderNumber}</span>
                      ) : null}
                      {r.verifiedBuyer ? (
                        <span className="text-xs text-success">Verified buyer</span>
                      ) : null}
                      <span className="text-xs text-fg-muted">{when.format(r.createdAt)}</span>
                    </div>
                    {r.body ? <p>“{r.body}”</p> : null}
                    <p className="text-xs text-fg-muted">
                      {r.contactName ?? ''}
                      {r.photoFileIds.length
                        ? ` · ${r.photoFileIds.length} photo${r.photoFileIds.length > 1 ? 's' : ''}`
                        : ''}
                      {r.status === 'collecting'
                        ? ' · waiting for their words'
                        : ` · ${PUSH[r.pushStatus] ?? r.pushStatus}`}
                      {r.pushError ? ` (${r.pushError})` : ''}
                      {r.rewardCode ? ` · reward ${r.rewardCode}` : ''}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {r.followupStatus === 'open' ? (
                        <>
                          <span className="text-xs font-semibold text-warning">Follow-up open</span>
                          {r.contactId ? (
                            <Link
                              className="text-xs text-primary underline"
                              href={`/w/${slug}/inbox?c=${r.contactId}`}
                            >
                              Open chat
                            </Link>
                          ) : null}
                          {can(membership.role, 'inbox.reply') ? (
                            <ActionButton
                              action={reviewFollowedUpAction.bind(null, slug, r.id)}
                              label="Mark done"
                            />
                          ) : null}
                        </>
                      ) : null}
                      {canEdit && (r.pushStatus === 'failed' || r.pushStatus === 'not_sent') ? (
                        <ActionButton
                          action={resendReviewAction.bind(null, slug, r.id)}
                          label="Send to Judge.me"
                          confirmText="Check this review is not on Judge.me already, then send it."
                        />
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : null}
      </main>
    </>
  );
}

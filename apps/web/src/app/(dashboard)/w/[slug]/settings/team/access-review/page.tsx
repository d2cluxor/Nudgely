import type { Metadata } from 'next';
import Link from 'next/link';
import { can } from '@nudgely/core';
import { TEAM_REVIEW_EVERY_DAYS, teamReviewState, type TeamReviewItem } from '@nudgely/db';
import {
  completeTeamReviewAction,
  decideTeamAccessAction,
  startTeamReviewAction,
} from '@/app/team-review-actions';
import { AccessDecisionForm, CompleteReviewForm, RunButton } from '@/components/security-forms';
import { DecisionBadge, TwoStepBadge, nowMs } from '@/components/security-ui';
import { SupportAccessSection } from '@/components/support-access';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Team access review' };
export const dynamic = 'force-dynamic';

const ROLE_OPTIONS = [
  { value: 'admin', label: 'Admin' },
  { value: 'marketer', label: 'Marketer' },
  { value: 'analyst', label: 'Analyst' },
  { value: 'support', label: 'Support' },
  { value: 'developer', label: 'Developer' },
];

const dateFmt = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' });
const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const fmt = (iso: string) => dateFmt.format(new Date(iso));
const DAY = 86_400_000;

export default async function TeamAccessReviewPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const W = `/w/${slug}`;
  const back = (
    <Link href={`${W}/settings/team`} className="text-sm text-primary hover:underline">
      ← Team
    </Link>
  );
  if (!can(membership.role, 'members.manage'))
    return (
      <>
        <TopBar title="Team access review" />
        <main className="max-w-4xl space-y-4 p-4 lg:p-6">
          {back}
          <p className="text-fg-muted">Only owners and admins can review the team.</p>
        </main>
      </>
    );

  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const state = await teamReviewState(appPool(), actor);
  const open = state.open;
  const now = nowMs();
  const dueAt = state.lastCompletedAt
    ? Date.parse(state.lastCompletedAt) + TEAM_REVIEW_EVERY_DAYS * DAY
    : null;
  const due = dueAt === null || dueAt <= now;
  const undecided = open ? open.items.filter((i) => !i.decision).length : 0;
  const card = 'rounded-lg border border-border bg-surface p-5';

  const decisionForm = (reviewId: string, i: TeamReviewItem) => {
    const locked = i.me || i.role === 'owner';
    return (
      <AccessDecisionForm
        action={decideTeamAccessAction.bind(null, slug, reviewId, i.userId)}
        email={i.email}
        current={i.newRole ?? i.role}
        options={ROLE_OPTIONS}
        self={locked}
        lockedReason={
          i.me
            ? 'This is you. You can only keep your own access here.'
            : 'The owner can only be kept. Transfer ownership first to change it.'
        }
        testPrefix="team-review"
        changeLabel="role"
      />
    );
  };

  return (
    <>
      <TopBar title="Team access review" />
      <main className="max-w-4xl space-y-6 p-4 lg:p-6">
        {back}
        <section className={card} aria-labelledby="why-title">
          <h2 id="why-title" className="text-h3 font-semibold">
            Every 3 months, check who can use this brand
          </h2>
          <p className="mt-1 text-sm text-fg-muted">
            Remove people who left, and lower roles that are more than someone needs. It keeps
            customer data safe and gives you a record if anyone asks.
          </p>
          <p className="mt-3 text-sm" data-testid="team-review-status">
            {state.lastCompletedAt ? (
              <>Last review completed {fmt(state.lastCompletedAt)}. </>
            ) : (
              <>No review completed yet. </>
            )}
            {open ? (
              <span className="font-medium text-warning">A review is in progress.</span>
            ) : due ? (
              <span className="font-medium text-danger">A review is due now.</span>
            ) : (
              <span className="text-success">
                Next one due {fmt(new Date(dueAt!).toISOString())}.
              </span>
            )}
          </p>
          {!open ? (
            <div className="mt-4">
              <RunButton
                action={startTeamReviewAction.bind(null, slug)}
                label="Start review"
                testId="team-review-start"
              />
            </div>
          ) : null}
        </section>

        {open ? (
          <section className={card} aria-labelledby="open-title">
            <h2 id="open-title" className="text-h3 font-semibold">
              Review started {fmt(open.startedAt)}
            </h2>
            <p
              role="note"
              className="mt-3 rounded-md border border-warning bg-warning-bg p-3 text-sm"
            >
              <strong>Remove</strong> and <strong>Change role</strong> apply immediately.
            </p>
            <ul className="mt-2 divide-y divide-border">
              {open.items.map((i) => (
                <li
                  key={i.userId}
                  data-testid={`team-review-row-${i.email}`}
                  className="grid gap-3 py-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]"
                >
                  <div className="min-w-0 space-y-1">
                    <p className="font-medium break-all">
                      {i.email}
                      {i.me ? <span className="ml-1 text-xs text-fg-subtle">(you)</span> : null}
                    </p>
                    <p className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="rounded-full bg-surface-2 px-2 py-0.5 text-xs font-medium capitalize">
                        {i.role}
                      </span>
                      <TwoStepBadge on={i.twoFactor} />
                    </p>
                    <p className="text-xs text-fg-subtle">
                      Last sign-in:{' '}
                      {i.lastSignIn ? timeFmt.format(new Date(i.lastSignIn)) : 'never'}
                    </p>
                  </div>
                  <div className="space-y-3">
                    {i.decision ? (
                      <div className="space-y-1 text-sm">
                        <DecisionBadge decision={i.decision} newValue={i.newRole} />
                        {i.note ? <p className="text-fg-muted">{i.note}</p> : null}
                      </div>
                    ) : null}
                    {i.decision === 'remove' ? null : i.decision ? (
                      <details>
                        <summary className="cursor-pointer text-sm text-primary">
                          Decide again
                        </summary>
                        <div className="mt-2">{decisionForm(open.id, i)}</div>
                      </details>
                    ) : (
                      decisionForm(open.id, i)
                    )}
                  </div>
                </li>
              ))}
            </ul>
            <div className="mt-4 border-t border-border pt-4">
              <CompleteReviewForm
                action={completeTeamReviewAction.bind(null, slug, open.id)}
                undecided={undecided}
                testId="team-review-complete"
              />
            </div>
          </section>
        ) : null}

        {state.history.some((h) => h.completedAt) ? (
          <section aria-labelledby="history-title">
            <h2 id="history-title" className="text-h3 font-semibold">
              Past reviews
            </h2>
            <table className="mt-3 w-full text-left text-sm">
              <thead className="text-fg-muted">
                <tr>
                  <th scope="col" className="py-2 font-medium">
                    Completed
                  </th>
                  <th scope="col" className="py-2 text-right font-medium">
                    People
                  </th>
                  <th scope="col" className="py-2 text-right font-medium">
                    Removed
                  </th>
                  <th scope="col" className="py-2 text-right font-medium">
                    Changed
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {state.history
                  .filter((h) => h.completedAt)
                  .map((h) => (
                    <tr key={h.id}>
                      <td className="py-2">{fmt(h.completedAt!)}</td>
                      <td className="py-2 text-right tabular-nums">{h.people}</td>
                      <td className="py-2 text-right tabular-nums">{h.removed}</td>
                      <td className="py-2 text-right tabular-nums">{h.changed}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </section>
        ) : null}
        {membership.role === 'owner' || membership.role === 'admin' ? (
          <SupportAccessSection
            slug={slug}
            actor={{ workspaceId: membership.workspaceId, userId: user.id, role: membership.role }}
          />
        ) : null}
      </main>
    </>
  );
}

import type { Metadata } from 'next';
import {
  STAFF_LEVELS,
  STAFF_LEVEL_INFO,
  staffReview,
  staffReviews,
  type StaffReviewItem,
} from '@nudgely/db';
import {
  completeStaffReviewAction,
  decideStaffAccessAction,
  startStaffReviewAction,
} from '@/app/security-program-actions';
import { Card, fmtDate, fmtTime } from '@/components/admin-ui';
import { AccessDecisionForm, CompleteReviewForm, RunButton } from '@/components/security-forms';
import { DecisionBadge, TwoStepBadge } from '@/components/security-ui';
import { appPool } from '@/lib/db';
import { can, requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Staff access review' };
export const dynamic = 'force-dynamic';

const LEVEL_OPTIONS = STAFF_LEVELS.map((l) => ({ value: l, label: STAFF_LEVEL_INFO[l].label }));

function Decided({ item }: { item: StaffReviewItem }) {
  if (!item.decision) return <span className="text-sm text-fg-muted">Not decided</span>;
  return (
    <div className="space-y-1 text-sm">
      <DecisionBadge
        decision={item.decision}
        newValue={item.newLevel ? STAFF_LEVEL_INFO[item.newLevel].label : null}
      />
      {item.note ? <p className="text-fg-muted">{item.note}</p> : null}
      <p className="text-xs text-fg-subtle">
        {item.decidedBy ? `${item.decidedBy}, ` : ''}
        {fmtTime(item.decidedAt)}
      </p>
    </div>
  );
}

export default async function StaffAccessReviewPage() {
  const { user, staff } = await requireStaff(['owner', 'developer']);
  const isOwner = can.complianceOwner(staff.level);
  const [current, history] = await Promise.all([
    staffReview(appPool(), user.id),
    staffReviews(appPool(), user.id),
  ]);
  const open = current && !current.completedAt ? current : null;
  const undecided = open ? open.items.filter((i) => !i.decision).length : 0;

  return (
    <div className="space-y-6 p-4 lg:p-8">
      <p className="max-w-3xl text-fg-muted">
        Every 3 months, check everyone with console access: do they still need it, at this level?
        Remove anyone who left. The review is kept as evidence.
      </p>

      {open ? (
        <Card title={`Review started ${fmtDate(open.startedAt)} by ${open.startedBy}`}>
          <p
            role="note"
            className="mb-4 rounded-md border border-warning bg-warning-bg p-3 text-sm"
          >
            <strong>Remove</strong> and <strong>Change</strong> apply immediately: the person loses
            or changes console access as soon as you click.
          </p>
          <ul className="divide-y divide-border">
            {open.items.map((i) => (
              <li
                key={i.adminUserId}
                data-testid={`review-row-${i.email}`}
                className="grid gap-3 py-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]"
              >
                <div className="min-w-0 space-y-1">
                  <p className="font-medium break-all">
                    {i.email}
                    {i.me ? <span className="ml-1 text-xs text-fg-subtle">(you)</span> : null}
                  </p>
                  <p className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="rounded-full bg-surface-2 px-2 py-0.5 text-xs font-medium">
                      {STAFF_LEVEL_INFO[i.level].label}
                    </span>
                    <TwoStepBadge on={i.twoFactor} />
                  </p>
                  <p className="text-xs text-fg-subtle">
                    Last sign-in: {i.lastSignIn ? fmtTime(i.lastSignIn) : 'never'}
                  </p>
                </div>
                <div className="space-y-3">
                  {i.decision ? <Decided item={i} /> : null}
                  {isOwner && i.decision !== 'remove' ? (
                    i.decision ? (
                      <details>
                        <summary className="cursor-pointer text-sm text-primary">
                          Decide again
                        </summary>
                        <div className="mt-2">
                          <DecisionFor reviewId={open.id} item={i} />
                        </div>
                      </details>
                    ) : (
                      <DecisionFor reviewId={open.id} item={i} />
                    )
                  ) : null}
                  {!isOwner && !i.decision ? (
                    <span className="text-sm text-fg-muted">Waiting for an owner to decide.</span>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
          {isOwner ? (
            <div className="mt-4 border-t border-border pt-4">
              <CompleteReviewForm
                action={completeStaffReviewAction.bind(null, open.id)}
                undecided={undecided}
                testId="review-complete"
              />
            </div>
          ) : null}
        </Card>
      ) : (
        <Card title="No review open">
          {isOwner ? (
            <>
              <p className="mb-3 text-sm text-fg-muted">
                Starting a review takes a snapshot of everyone with console access today.
              </p>
              <RunButton
                action={startStaffReviewAction}
                label="Start access review"
                testId="review-start"
              />
            </>
          ) : (
            <p className="text-sm text-fg-muted">Only an owner can start a review.</p>
          )}
        </Card>
      )}

      <Card title="Past reviews">
        {history.length ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[32rem] text-sm" data-testid="review-history">
              <thead className="text-left text-xs uppercase tracking-wide text-fg-muted">
                <tr>
                  <th className="py-2 font-medium">Started</th>
                  <th className="py-2 font-medium">Completed</th>
                  <th className="py-2 text-right font-medium">People</th>
                  <th className="py-2 text-right font-medium">Removed</th>
                  <th className="py-2 text-right font-medium">Changed</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {history.map((h) => (
                  <tr key={h.id}>
                    <td className="py-2">{fmtDate(h.startedAt)}</td>
                    <td className="py-2">
                      {h.completedAt ? (
                        fmtDate(h.completedAt)
                      ) : (
                        <span className="text-warning">In progress</span>
                      )}
                    </td>
                    <td className="py-2 text-right tabular-nums">{h.people}</td>
                    <td className="py-2 text-right tabular-nums">{h.removed}</td>
                    <td className="py-2 text-right tabular-nums">{h.changed}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-sm text-fg-muted">No reviews yet.</p>
        )}
      </Card>
    </div>
  );
}

function DecisionFor({ reviewId, item }: { reviewId: string; item: StaffReviewItem }) {
  return (
    <AccessDecisionForm
      action={decideStaffAccessAction.bind(null, reviewId, item.adminUserId)}
      email={item.email}
      current={item.newLevel ?? item.level}
      options={LEVEL_OPTIONS}
      self={item.me}
      lockedReason="This is you. You can only keep your own access; ask another owner to change it."
      testPrefix="review"
      changeLabel="level"
    />
  );
}

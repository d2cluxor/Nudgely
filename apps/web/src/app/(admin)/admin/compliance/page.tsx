import type { Metadata } from 'next';
import Link from 'next/link';
import clsx from 'clsx';
import {
  findingsSummary,
  securityOverview,
  taskState,
  type ComplianceTask,
  type TaskState,
} from '@nudgely/db';
import { markTaskDoneAction } from '@/app/security-program-actions';
import { Card, fmtDate, fmtTime } from '@/components/admin-ui';
import { TaskDoneForm } from '@/components/security-forms';
import { daysSince, nowMs } from '@/components/security-ui';
import { appPool } from '@/lib/db';
import { requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Compliance' };
export const dynamic = 'force-dynamic';

const REVIEW_EVERY_DAYS = 91;
const istToday = () => new Date(nowMs() + 330 * 60_000).toISOString().slice(0, 10);

const GROUPS: Array<{ state: TaskState; label: string; tone: string }> = [
  { state: 'overdue', label: 'Overdue', tone: 'text-danger' },
  { state: 'due_soon', label: 'Due soon', tone: 'text-warning' },
  { state: 'ok', label: 'Up to date', tone: 'text-success' },
];

function Control({
  testId,
  title,
  value,
  note,
  tone,
  href,
  linkLabel,
}: {
  testId: string;
  title: string;
  value: string;
  note: string;
  tone: 'good' | 'warn' | 'bad';
  href?: string;
  linkLabel?: string;
}) {
  return (
    <section
      data-testid={testId}
      data-tone={tone}
      className={clsx(
        'rounded-xl border bg-surface p-4 shadow-xs',
        tone === 'bad' ? 'border-danger' : tone === 'warn' ? 'border-warning' : 'border-border',
      )}
    >
      <h2 className="text-sm text-fg-muted">{title}</h2>
      <p
        className={clsx(
          'mt-1 text-h3 font-semibold',
          tone === 'good' && 'text-success',
          tone === 'warn' && 'text-warning',
          tone === 'bad' && 'text-danger',
        )}
      >
        {value}
      </p>
      <p className="mt-0.5 text-xs text-fg-subtle">{note}</p>
      {href ? (
        <Link href={href} className="mt-2 inline-block text-sm text-primary hover:underline">
          {linkLabel}
        </Link>
      ) : null}
    </section>
  );
}

function TaskCard({ task, today }: { task: ComplianceTask; today: string }) {
  return (
    <li
      data-testid={`task-${task.key}`}
      className="rounded-xl border border-border bg-surface p-4 shadow-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold">{task.title}</h3>
          <p className="mt-0.5 text-sm text-fg-muted">{task.description}</p>
          <p className="mt-1 text-xs text-fg-subtle">{task.frameworks}</p>
        </div>
        <div className="text-right text-sm">
          <p>
            Due <span className="font-medium">{fmtDate(task.dueOn)}</span>
          </p>
          <p className="text-xs text-fg-subtle">Every {task.everyDays} days</p>
        </div>
      </div>
      <p className="mt-2 text-sm">
        {task.lastDone ? (
          <>
            Last done {fmtDate(task.lastDone)}
            {task.lastBy ? ` by ${task.lastBy}` : ''}
            {task.lastEvidenceUrl ? (
              <>
                {' · '}
                <a
                  href={task.lastEvidenceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-primary hover:underline"
                >
                  evidence
                </a>
              </>
            ) : null}
          </>
        ) : (
          <span className="text-fg-muted">Never done.</span>
        )}
      </p>
      {task.lastNotes ? (
        <p className="mt-1 line-clamp-2 text-xs text-fg-muted">{task.lastNotes}</p>
      ) : null}
      <details className="mt-3">
        <summary className="cursor-pointer text-sm font-medium text-primary">Mark done</summary>
        <div className="mt-3">
          <TaskDoneForm
            action={markTaskDoneAction.bind(null, task.key)}
            taskKey={task.key}
            today={today}
          />
        </div>
      </details>
    </li>
  );
}

export default async function ComplianceOverviewPage() {
  const { user } = await requireStaff(['owner', 'developer']);
  const [o, fs] = await Promise.all([
    securityOverview(appPool(), user.id),
    findingsSummary(appPool(), user.id),
  ]);
  const today = istToday();
  const now = nowMs();

  const allTwoStep = o.staff > 0 && o.staffWithTwoFactor >= o.staff;
  const reviewAge = o.lastStaffReview ? daysSince(o.lastStaffReview, now) : null;
  const reviewOverdue = reviewAge === null || reviewAge > REVIEW_EVERY_DAYS;
  const ret = o.lastRetention;
  const retAge = ret ? (now - Date.parse(ret.at)) / 86_400_000 : null;
  const retWarn = !ret || !!ret.error || (retAge ?? 0) > 2;
  const retRemoved = ret ? Object.values(ret.removed ?? {}).reduce((a, b) => a + b, 0) : 0;

  const grouped = GROUPS.map((g) => ({
    ...g,
    tasks: o.tasks.filter((t) => taskState(t.dueOn, today) === g.state),
  }));

  return (
    <div className="space-y-6 p-4 lg:p-8" data-testid="compliance-overview">
      <p className="max-w-3xl text-fg-muted">
        Evidence for ISO 27001 and SOC 2 builds up here. No certificate yet. Do each task when it is
        due and write down what you did; an auditor will later ask to see this record. The policies
        and registers live in the repo under <code>docs/compliance</code>.
      </p>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        <Control
          testId="control-2fa"
          title="Two-step sign-in"
          value={`${o.staffWithTwoFactor} of ${o.staff} staff`}
          note={allTwoStep ? 'Everyone has it on.' : 'Everyone with console access needs it.'}
          tone={allTwoStep ? 'good' : 'bad'}
          href="/admin/team"
          linkLabel="Nudgely team"
        />
        <Control
          testId="control-incidents"
          title="Security incidents"
          value={`${o.openIncidents} open`}
          note={
            o.certInOverdue
              ? `${o.certInOverdue} not reported to CERT-In within 6 hours`
              : 'No CERT-In report overdue.'
          }
          tone={o.certInOverdue || o.openIncidents ? 'bad' : 'good'}
          href="/admin/compliance/incidents"
          linkLabel="Incidents"
        />
        <Control
          testId="control-findings"
          title="Audit findings"
          value={`${fs.open} open`}
          note={
            fs.overdue
              ? `${fs.overdue} past the fix-by date`
              : fs.awaitingCheck
                ? `${fs.awaitingCheck} fixed, waiting to be checked`
                : 'Nothing overdue.'
          }
          tone={fs.overdue || fs.openHigh ? 'bad' : fs.open ? 'warn' : 'good'}
          href="/admin/compliance/findings"
          linkLabel="Findings"
        />
        <Control
          testId="control-review"
          title="Staff access review"
          value={
            o.openStaffReview
              ? 'In progress'
              : o.lastStaffReview
                ? fmtDate(o.lastStaffReview)
                : 'Never done'
          }
          note={
            reviewOverdue
              ? `Overdue: due every ${REVIEW_EVERY_DAYS} days.`
              : `Done ${reviewAge} days ago.`
          }
          tone={reviewOverdue ? 'bad' : 'good'}
          href="/admin/compliance/access-review"
          linkLabel={o.openStaffReview ? 'Continue the review' : 'Access review'}
        />
        <Control
          testId="control-retention"
          title="Data clean-up"
          value={ret ? fmtTime(ret.at) : 'Never ran'}
          note={
            !ret
              ? 'The nightly clean-up has not run yet. Is the worker running?'
              : ret.error
                ? `Last run failed: ${ret.error}`
                : (retAge ?? 0) > 2
                  ? 'No run in the last 2 days. Is the worker running?'
                  : `${retRemoved.toLocaleString('en-IN')} rows removed in the last run.`
          }
          tone={retWarn ? 'warn' : 'good'}
          href="/admin/compliance/retention"
          linkLabel="Clean-up runs"
        />
      </div>

      {grouped.map((g) =>
        g.tasks.length ? (
          <section key={g.state} aria-labelledby={`tasks-${g.state}`}>
            <h2 id={`tasks-${g.state}`} className={clsx('mb-3 text-h4 font-semibold', g.tone)}>
              {g.label} <span className="text-fg-muted">({g.tasks.length})</span>
            </h2>
            <ul className="grid gap-3 lg:grid-cols-2">
              {g.tasks.map((t) => (
                <TaskCard key={t.key} task={t} today={today} />
              ))}
            </ul>
          </section>
        ) : null,
      )}
      {o.tasks.length === 0 ? (
        <Card>
          <p className="text-sm text-fg-muted">No compliance tasks are set up.</p>
        </Card>
      ) : null}
    </div>
  );
}

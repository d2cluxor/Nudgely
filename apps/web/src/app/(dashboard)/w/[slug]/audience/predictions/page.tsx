import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { TrendingUp } from 'lucide-react';
import { CHURN_RISK_INFO, PREDICTION_MIN, can } from '@nudgely/core';
import { getPredictionsOverview, type PredictedCustomer } from '@nudgely/db';
import { recalculatePredictionsAction } from '@/app/predictions-actions';
import { AudienceTabs } from '@/components/audience-tabs';
import { EmptyState } from '@/components/empty-state';
import { PredictionsRecalcButton } from '@/components/predictions-recalc';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Predictions' };

const RISKS = ['low', 'medium', 'high'] as const;
type Risk = (typeof RISKS)[number];

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const dayFmt = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'Asia/Kolkata',
});
const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});
const num = (n: number) => n.toLocaleString('en-IN');
const pct = (part: number, whole: number) =>
  whole > 0 ? `${Math.round((part / whole) * 100)}%` : '—';
/** A YYYY-MM-DD calendar date (India) as a readable date. */
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
/** A predicted date stays put until the customer orders again, so a past one means overdue. */
const formatDay = (d: string) =>
  d < istToday()
    ? `Overdue since ${dayFmt.format(new Date(`${d}T12:00:00+05:30`))}`
    : dayFmt.format(new Date(`${d}T12:00:00+05:30`));

const RISK_BAR: Record<Risk, string> = {
  low: 'bg-success',
  medium: 'bg-warning',
  high: 'bg-danger',
};
const RISK_BADGE: Record<Risk, string> = {
  low: 'bg-success-bg text-success',
  medium: 'bg-warning-bg text-warning',
  high: 'bg-danger-bg text-danger',
};

const REASON_TEXT: Record<string, string> = {
  too_few_customers: 'Not enough customers with orders yet.',
  too_few_repeat_customers: 'Not enough customers have ordered more than once yet.',
  fit_failed:
    'The full model could not fit your order history reliably, so we used the simple estimate.',
};

export default async function PredictionsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const { latest, history, atRisk, dueSoon, topValue } = await getPredictionsOverview(appPool(), {
    workspaceId: membership.workspaceId,
    userId: user.id,
    role: membership.role,
  });
  const canWrite = can(membership.role, 'segments.write');
  const canJourneys = can(membership.role, 'playbooks.install');
  const recalc = recalculatePredictionsAction.bind(null, slug);

  return (
    <>
      <TopBar title="Audience" />
      <main className="max-w-6xl space-y-6 p-4 lg:p-6">
        <AudienceTabs
          slug={slug}
          current="predictions"
          canImport={can(membership.role, 'contacts.import')}
        />
        <div className="flex flex-wrap items-start gap-3">
          <div className="flex-1 space-y-1">
            <p className="text-sm text-fg-muted">
              For each customer we estimate what they are likely to{' '}
              <strong className="text-fg">spend next year</strong>, how likely they are to{' '}
              <strong className="text-fg">stop buying</strong> and{' '}
              <strong className="text-fg">when their next order is due</strong>, from the rhythm of
              their past orders. Worked out every night after orders sync.
            </p>
            {latest ? (
              <p className="text-xs text-fg-subtle">
                Last worked out {timeFmt.format(latest.computedAt)}
                {latest.trigger === 'manual' ? ' (by hand)' : ''}
              </p>
            ) : null}
          </div>
          {canWrite ? (
            <PredictionsRecalcButton
              action={recalc}
              label={latest ? 'Work out again' : 'Work it out now'}
            />
          ) : null}
        </div>

        {!latest ? (
          <EmptyState
            icon={TrendingUp}
            title="No predictions yet"
            body={`Predictions are worked out every night after your orders sync, once customers have placed orders${canWrite ? '. You can also run them now with the button above' : ''}.`}
            note={`The full model needs at least ${num(PREDICTION_MIN.customers)} customers and ${num(PREDICTION_MIN.repeatCustomers)} repeat customers; smaller stores get a simple estimate.`}
          />
        ) : (
          <>
            <section aria-labelledby="summary-title" data-testid="predictions-summary">
              <h2 id="summary-title" className="sr-only">
                Summary
              </h2>
              <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <Tile
                  label="Predicted revenue, next 12 months"
                  value={inr.format(latest.predictedValue)}
                  extra={history.length >= 2 ? <Sparkline values={history} /> : null}
                />
                <Tile label="Customers" value={num(latest.customers)} />
                <Tile
                  label="Repeat customers"
                  value={num(latest.repeatCustomers)}
                  hint={`${pct(latest.repeatCustomers, latest.customers)} ordered more than once`}
                />
                <Tile
                  label="Orders due in the next 30 days"
                  value={num(latest.dueNext30Days)}
                  hint="Customers whose next order is predicted soon"
                />
              </dl>
            </section>

            <RiskSection slug={slug} run={latest} canWrite={canWrite} />

            <AccuracyCard run={latest} />

            <CustomerTable
              slug={slug}
              testId="predictions-at-risk"
              title="Valuable customers at risk"
              hint="Your best customers by spend who now look likely to stop buying."
              empty="No high-value customers at high risk right now."
              rows={atRisk}
            />
            <CustomerTable
              slug={slug}
              testId="predictions-due-soon"
              title="Due to order in the next 14 days"
              hint="A friendly reminder around these dates often brings the order in."
              empty="No orders are predicted in the next 14 days."
              rows={dueSoon}
            />
            <CustomerTable
              slug={slug}
              testId="predictions-top-value"
              title="Most valuable next year"
              hint="Customers predicted to spend the most over the next 12 months."
              empty="No predicted values yet."
              rows={topValue}
            />

            <section
              aria-labelledby="journeys-title"
              data-testid="predictions-journeys"
              className="rounded-lg border border-border bg-surface p-4"
            >
              <h2 id="journeys-title" className="font-semibold">
                Ready-made journeys
              </h2>
              <p className="text-xs text-fg-muted">
                Put these predictions to work automatically. Each runs only for customers who opted
                in.
              </p>
              <ul className="mt-3 grid gap-3 sm:grid-cols-2">
                <JourneyLink
                  slug={slug}
                  playbook="churn_rescue"
                  title="Win back customers at risk"
                  body="Sends a message when a customer moves into high churn risk."
                  enabled={canJourneys}
                />
                <JourneyLink
                  slug={slug}
                  playbook="order_due_reminder"
                  title="Running low? (predicted)"
                  body="Nudges each customer on their own predicted next order date. Shares one reorder slot with “Time to reorder” (each product’s usual reorder time): the first to trigger wins."
                  enabled={canJourneys}
                />
              </ul>
            </section>
          </>
        )}
      </main>
    </>
  );
}

function Tile({
  label,
  value,
  hint,
  extra,
}: {
  label: string;
  value: string;
  hint?: string;
  extra?: ReactNode;
}) {
  return (
    <div className="flex flex-col rounded-lg border border-border bg-surface p-4">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="mt-2 text-h3 font-semibold tabular-nums">{value}</dd>
      {hint ? <dd className="text-xs text-fg-muted">{hint}</dd> : null}
      {extra ? <dd className="mt-2">{extra}</dd> : null}
    </div>
  );
}

function Sparkline({ values }: { values: Array<{ computedAt: Date; predictedValue: number }> }) {
  const w = 160;
  const h = 32;
  const ys = values.map((v) => v.predictedValue);
  const min = Math.min(...ys);
  const max = Math.max(...ys);
  const span = max - min || 1;
  const points = ys
    .map((y, i) => {
      const x = (i / (ys.length - 1)) * (w - 4) + 2;
      const py = h - 2 - ((y - min) / span) * (h - 4);
      return `${x.toFixed(1)},${py.toFixed(1)}`;
    })
    .join(' ');
  const first = values[0]!;
  const last = values[values.length - 1]!;
  return (
    <figure>
      <svg
        viewBox={`0 0 ${w} ${h}`}
        width={w}
        height={h}
        role="img"
        aria-label={`Predicted revenue over the last ${values.length} runs: ${inr.format(first.predictedValue)} on ${dayFmt.format(first.computedAt)}, now ${inr.format(last.predictedValue)}`}
        className="text-primary"
      >
        <polyline
          points={points}
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      </svg>
      <figcaption className="text-xs text-fg-subtle">Over the last {values.length} runs</figcaption>
    </figure>
  );
}

function RiskSection({
  slug,
  run,
  canWrite,
}: {
  slug: string;
  run: { byRisk: Record<Risk, { contacts: number; value: number }> };
  canWrite: boolean;
}) {
  const total = RISKS.reduce((a, r) => a + run.byRisk[r].contacts, 0);
  const totalValue = RISKS.reduce((a, r) => a + run.byRisk[r].value, 0);
  return (
    <section aria-labelledby="risk-title" data-testid="predictions-risk" className="space-y-3">
      <h2 id="risk-title" className="text-h3 font-semibold">
        Churn risk
      </h2>
      {total > 0 ? (
        <div
          className="flex h-3 overflow-hidden rounded-full bg-surface-2"
          role="img"
          aria-label={RISKS.map(
            (r) => `${CHURN_RISK_INFO[r].label}: ${pct(run.byRisk[r].contacts, total)}`,
          ).join(', ')}
        >
          {RISKS.map((r) =>
            run.byRisk[r].contacts > 0 ? (
              <div
                key={r}
                className={RISK_BAR[r]}
                style={{ width: `${(run.byRisk[r].contacts / total) * 100}%` }}
              />
            ) : null,
          )}
        </div>
      ) : null}
      <ul className="grid gap-3 sm:grid-cols-3" aria-label="Churn risk bands">
        {RISKS.map((r) => {
          const b = run.byRisk[r];
          return (
            <li key={r} className="flex flex-col rounded-lg border border-border bg-surface p-4">
              <h3 className="flex items-center gap-2 font-semibold">
                <span aria-hidden className={`size-2.5 rounded-full ${RISK_BAR[r]}`} />
                {CHURN_RISK_INFO[r].label}
              </h3>
              <p className="text-xs text-fg-muted">{CHURN_RISK_INFO[r].hint}</p>
              <p className="mt-2 text-h3 font-semibold tabular-nums">{num(b.contacts)}</p>
              <p className="text-xs text-fg-muted">
                {pct(b.contacts, total)} of customers · {inr.format(b.value)} predicted (
                {pct(b.value, totalValue)})
              </p>
              {canWrite && b.contacts > 0 ? (
                <Link
                  href={`/w/${slug}/audience/segments/new?risk=${r}`}
                  className="mt-3 self-start text-sm font-medium text-primary hover:underline"
                >
                  Create segment<span className="sr-only"> from {CHURN_RISK_INFO[r].label}</span>
                </Link>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function AccuracyCard({
  run,
}: {
  run: {
    model: 'bgnbd' | 'heuristic';
    reason: string | null;
    medianGapDays: number | null;
    backtest: {
      predictedOrders: number;
      actualOrders: number;
      rankCorrelation: number | null;
      topDecileCapture: number | null;
    } | null;
  };
}) {
  const bt = run.backtest;
  return (
    <section
      aria-labelledby="accuracy-title"
      data-testid="predictions-accuracy"
      className="rounded-lg border border-border bg-surface p-4"
    >
      <h2 id="accuracy-title" className="font-semibold">
        Model and accuracy
      </h2>
      <dl className="mt-2 grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[12rem_1fr]">
        <dt className="text-fg-muted">Model</dt>
        <dd>
          {run.model === 'bgnbd' ? (
            <>
              <strong>BG/NBD</strong>, a statistical model of each customer’s buying rhythm
            </>
          ) : (
            <>
              <strong>Simple estimate.</strong> Your store needs at least{' '}
              {num(PREDICTION_MIN.customers)} customers and {num(PREDICTION_MIN.repeatCustomers)}{' '}
              repeat customers for the full model.
              {run.reason ? (
                <span className="block text-xs text-fg-muted">
                  {REASON_TEXT[run.reason] ?? run.reason}
                </span>
              ) : null}
            </>
          )}
        </dd>
        <dt className="text-fg-muted">Typical gap between orders</dt>
        <dd>
          {run.medianGapDays != null
            ? `${num(Math.round(run.medianGapDays))} days (median)`
            : 'Not enough repeat orders yet'}
        </dd>
        <dt className="text-fg-muted">How accurate is it?</dt>
        <dd>
          {bt ? (
            <>
              We hid the last 90 days, predicted them, and compared: predicted{' '}
              <strong className="tabular-nums">{num(Math.round(bt.predictedOrders))}</strong>{' '}
              orders, actual <strong className="tabular-nums">{num(bt.actualOrders)}</strong>
              {bt.topDecileCapture != null ? (
                <>
                  ; the top 10% of customers we ranked made{' '}
                  <strong className="tabular-nums">{Math.round(bt.topDecileCapture * 100)}%</strong>{' '}
                  of the orders
                </>
              ) : null}
              {bt.rankCorrelation != null ? (
                <>
                  ; rank correlation{' '}
                  <strong className="tabular-nums">{bt.rankCorrelation.toFixed(2)}</strong> (1 is a
                  perfect ranking)
                </>
              ) : null}
              .
            </>
          ) : (
            'Not enough data yet to check accuracy.'
          )}
        </dd>
      </dl>
    </section>
  );
}

function CustomerTable({
  slug,
  testId,
  title,
  hint,
  empty,
  rows,
}: {
  slug: string;
  testId: string;
  title: string;
  hint: string;
  empty: string;
  rows: PredictedCustomer[];
}) {
  const id = `${testId}-title`;
  return (
    <section aria-labelledby={id} data-testid={testId} className="space-y-2">
      <div>
        <h2 id={id} className="text-h3 font-semibold">
          {title}
        </h2>
        <p className="text-sm text-fg-muted">{hint}</p>
      </div>
      {rows.length === 0 ? (
        <p className="rounded-lg border border-border bg-surface p-4 text-sm text-fg-muted">
          {empty}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border bg-surface">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-fg-muted">
              <tr className="border-b border-border">
                <th scope="col" className="px-3 py-2 font-medium">
                  Customer
                </th>
                <th scope="col" className="px-3 py-2 text-right font-medium">
                  Orders
                </th>
                <th scope="col" className="px-3 py-2 text-right font-medium">
                  Spent
                </th>
                <th scope="col" className="px-3 py-2 text-right font-medium">
                  Predicted, 12 months
                </th>
                <th scope="col" className="px-3 py-2 text-right font-medium">
                  Chance still active
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Next order
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((c) => (
                <tr key={c.contactId}>
                  <td className="px-3 py-2">
                    <Link
                      href={`/w/${slug}/audience/${c.contactId}`}
                      className="font-medium text-primary hover:underline"
                    >
                      {c.name ?? 'Unnamed contact'}
                    </Link>
                    {c.churnRisk ? (
                      <span
                        className={`ml-2 rounded-full px-2 text-xs leading-5 ${RISK_BADGE[c.churnRisk]}`}
                      >
                        {CHURN_RISK_INFO[c.churnRisk].label}
                      </span>
                    ) : null}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{num(c.totalOrders)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{inr.format(c.totalSpent)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {c.predictedValue != null ? inr.format(c.predictedValue) : '—'}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {c.pAlive != null ? `${Math.round(c.pAlive * 100)}%` : '—'}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    {c.nextOrderOn ? formatDay(c.nextOrderOn) : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function JourneyLink({
  slug,
  playbook,
  title,
  body,
  enabled,
}: {
  slug: string;
  playbook: string;
  title: string;
  body: string;
  enabled: boolean;
}) {
  return (
    <li className="rounded-md border border-border p-3">
      {enabled ? (
        <Link
          href={`/w/${slug}/journeys/new?playbook=${playbook}`}
          className="font-medium text-primary hover:underline"
        >
          {title}
        </Link>
      ) : (
        <span className="font-medium">{title}</span>
      )}
      <p className="text-xs text-fg-muted">{body}</p>
    </li>
  );
}

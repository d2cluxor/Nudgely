import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Workflow } from 'lucide-react';
import { REORDER_SLOT_SKIP_LABEL, can } from '@nudgely/core';
import {
  describePrepaidDiscount,
  exitLabel,
  getJourney,
  skipLabel,
  type PrepaidPeriod,
} from '@nudgely/db';
import {
  applyPlaybookUpdateAction,
  setJourneyStatusAction,
  setPrepaidDiscountAction,
  setWelcomeCodeAction,
} from '@/app/journey-actions';
import { AutoRefresh } from '@/components/campaign-forms';
import { ActionButton } from '@/components/forms';
import {
  PlaybookUpdateForm,
  PrepaidDiscountForm,
  WelcomeCodeForm,
} from '@/components/journey-forms';
import { EnrollmentStatusBadge, JourneyStatusBadge } from '@/components/journey-status';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';
import { VIEW_AS_NO_SEND_MESSAGE, viewAsBlocksLiveJourneyChange } from '@/lib/view-as';

export const metadata: Metadata = { title: 'Journey' };

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const n = (v: number) => v.toLocaleString('en-IN');
const pct = (part: number, whole: number) =>
  whole ? ` (${Math.round((part / whole) * 100)}%)` : '';

const OUTCOME_LABELS: Record<string, string> = {
  'choice:confirm': 'Confirmed',
  'choice:cancel': 'Asked to cancel',
  'choice:change_address': 'Asked to change address',
  timeout: 'No reply in time',
  paid: 'Paid online',
  link_created: 'Link created',
  'branch:true': 'Yes',
  'branch:false': 'No',
};
const outcomeLabel = (o: string) =>
  OUTCOME_LABELS[o] ??
  (o.startsWith('tag:')
    ? `Tagged ${o.slice(4)}`
    : o.startsWith('choice:')
      ? `Answered “${o.slice(7).replace(/_/g, ' ')}”`
      : o.replace(/_/g, ' '));

export default async function JourneyPage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  const { user, membership, viewAs } = await requireMembership(slug);
  if (!can(membership.role, 'journeys.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const j = await getJourney(appPool(), actor, id);
  if (!j) notFound();
  const canPublish = can(membership.role, 'journeys.publish');

  return (
    <>
      <TopBar title={j.name} />
      {j.status === 'active' && j.totals.inProgress ? <AutoRefresh seconds={10} /> : null}
      <main className="max-w-6xl space-y-6 p-4 lg:p-6">
        <p className="text-sm">
          <Link href={`/w/${slug}/journeys`} className="text-primary hover:underline">
            ← Journeys
          </Link>
        </p>
        <section
          aria-labelledby="state-title"
          className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="state-title" className="sr-only">
            Status
          </h2>
          <JourneyStatusBadge status={j.status} />
          <p className="text-sm text-fg-muted">Starts when: {j.trigger}</p>
          {j.playbookKey === 'cod_confirmation' && can(membership.role, 'cod.read') ? (
            <Link href={`/w/${slug}/cod`} className="text-sm text-primary hover:underline">
              COD orders
            </Link>
          ) : null}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Link
              href={`/w/${slug}/journeys/${j.id}/edit`}
              className="inline-flex min-h-11 items-center gap-2 rounded-md border border-border px-4 font-medium hover:bg-bg"
              data-testid="edit-canvas"
            >
              <Workflow aria-hidden className="size-4" />
              {can(membership.role, 'journeys.write') ? 'Edit on canvas' : 'View on canvas'}
            </Link>
            {canPublish && j.status !== 'active' ? (
              <ActionButton
                action={setJourneyStatusAction.bind(null, slug, j.id, 'active')}
                label={j.status === 'paused' ? 'Turn back on' : 'Turn on'}
              />
            ) : null}
            {canPublish && j.status === 'active' ? (
              <ActionButton
                action={setJourneyStatusAction.bind(null, slug, j.id, 'paused')}
                label="Pause"
                confirmText="Pause this journey? Nobody new starts it, and people in it wait where they are until you turn it back on."
              />
            ) : null}
          </div>
        </section>

        {j.update && (j.status !== 'active' || canPublish) ? (
          <section
            aria-labelledby="update-title"
            className="rounded-lg border border-info bg-info-bg p-5"
          >
            <h2 id="update-title" className="font-semibold">
              A newer version of this playbook is available
            </h2>
            <p className="mt-1 text-sm text-fg-muted">
              We improved the playbook this journey came from. Nothing changes until you apply it;
              your templates and setup choices are kept.
            </p>
            <h3 className="mt-3 text-sm font-medium">What changes</h3>
            <ul className="mt-1 mb-4 list-disc space-y-1 pl-5 text-sm">
              {j.update.changes.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
            {viewAsBlocksLiveJourneyChange(viewAs, j.status) ? (
              // 113: a live journey's update changes what customers receive; the brand applies it.
              <p className="text-sm text-fg-muted" data-testid="view-as-update-note">
                {VIEW_AS_NO_SEND_MESSAGE}
              </p>
            ) : (
              <PlaybookUpdateForm
                action={applyPlaybookUpdateAction.bind(null, slug, j.id)}
                needs={j.update.needs}
                templates={j.update.templates}
                live={j.status === 'active'}
              />
            )}
          </section>
        ) : null}

        {j.problems.length && j.status !== 'active' ? (
          <section
            aria-labelledby="problems-title"
            className="rounded-lg border border-warning bg-warning-bg p-5"
          >
            <h2 id="problems-title" className="font-semibold text-warning">
              Fix before turning on
            </h2>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
              {j.problems.map((p) => (
                <li key={p.message}>{p.message}</li>
              ))}
            </ul>
          </section>
        ) : null}

        <section aria-labelledby="totals-title">
          <h2 id="totals-title" className="sr-only">
            Totals
          </h2>
          <dl
            className={`grid grid-cols-2 gap-3 ${j.totals.skippedReorderSlot ? 'sm:grid-cols-6' : 'sm:grid-cols-5'}`}
          >
            {(
              [
                ['Started', j.totals.entered, ''],
                ['In progress', j.totals.inProgress, ''],
                ['Goal reached', j.totals.goalMet, pct(j.totals.goalMet, j.totals.entered)],
                ['Reached the end', j.totals.completed, ''],
                ['Left early', j.totals.exited, ''],
                ...(j.totals.skippedReorderSlot
                  ? [[REORDER_SLOT_SKIP_LABEL, j.totals.skippedReorderSlot, ''] as const]
                  : []),
              ] as ReadonlyArray<readonly [string, number, string]>
            ).map(([label, value, rate]) => (
              <div key={label} className="rounded-lg border border-border bg-surface p-3">
                <dt className="text-xs text-fg-muted">{label}</dt>
                <dd className="text-xl font-semibold tabular-nums">
                  {n(value)}
                  {rate ? <span className="text-sm font-normal text-fg-muted">{rate}</span> : null}
                </dd>
              </div>
            ))}
          </dl>
          {j.totals.skippedReorderSlot ? (
            <p className="mt-2 text-sm text-fg-muted" data-testid="journey-skipped-slot">
              {n(j.totals.skippedReorderSlot)} customer
              {j.totals.skippedReorderSlot === 1 ? ' was' : 's were'} skipped because the other
              reorder journey had already reminded them. They are not counted as started or in the
              goal rate.
            </p>
          ) : null}
          {j.goals.length ? (
            <p className="mt-2 text-sm text-fg-muted">
              Leaves early when: {j.goals.join(' or ').toLowerCase()}.
            </p>
          ) : null}
        </section>

        <section aria-labelledby="steps-title">
          <h2 id="steps-title" className="mb-2 font-semibold">
            Steps
          </h2>
          <ol className="space-y-2">
            {j.steps.map((s, i) => (
              <li key={s.id} className="rounded-lg border border-border bg-surface p-4">
                <div className="flex flex-wrap items-baseline gap-x-3">
                  <span className="text-xs text-fg-muted tabular-nums">{i + 1}</span>
                  <span className="font-medium">{s.label}</span>
                  <span className="text-xs text-fg-muted">{s.typeLabel}</span>
                </div>
                <p className="mt-1 text-sm text-fg-muted">{s.summary}</p>
                <p className="mt-1 text-sm">
                  {[
                    s.here ? `${n(s.here)} here now` : null,
                    s.type === 'send_whatsapp'
                      ? `${n(s.sent)} sent`
                      : s.done
                        ? `${n(s.done)} done`
                        : null,
                    ...s.skipped.map((k) => `${n(k.count)} skipped (${skipLabel(k.reason)})`),
                    s.failed ? `${n(s.failed)} failed` : null,
                    ...s.outcomes.map((o) => `${outcomeLabel(o.outcome)}: ${n(o.count)}`),
                  ]
                    .filter(Boolean)
                    .join(' · ') || 'Nobody has reached this step yet.'}
                </p>
              </li>
            ))}
          </ol>
          {j.notes.length ? (
            <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-fg-muted">
              {j.notes.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
          ) : null}
        </section>

        {j.prepaid ? (
          <section
            aria-labelledby="pay-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="pay-title" className="font-semibold">
              Paid online instead
            </h2>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[32rem] text-sm">
                <caption className="sr-only">Payment offers by period</caption>
                <thead>
                  <tr className="border-b border-border text-left text-fg-muted">
                    <th scope="col" className="py-2 pr-4 font-medium">
                      <span className="sr-only">Measure</span>
                    </th>
                    {j.prepaid.report.map((p) => (
                      <th key={p.label} scope="col" className="py-2 pr-4 text-right font-medium">
                        {p.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border tabular-nums">
                  {(
                    [
                      ['Offers sent', (p) => n(p.offers)],
                      ['Tapped the link', (p) => `${n(p.tapped)}${pct(p.tapped, p.offers)}`],
                      ['Paid online', (p) => n(p.paid)],
                      [
                        'Offers that were paid',
                        (p) => (p.conversion == null ? '—' : `${Math.round(p.conversion * 100)}%`),
                      ],
                      ['Collected online', (p) => `₹${n(p.collected)}`],
                      ['Discounts given', (p) => `₹${n(p.discounts)}`],
                      [
                        'COD orders paid online instead',
                        (p) =>
                          `${n(p.converted)} of ${n(p.codOrders)}${pct(p.converted, p.codOrders)}`,
                      ],
                    ] as Array<[string, (p: PrepaidPeriod) => string]>
                  ).map(([label, cell]) => (
                    <tr key={label}>
                      <th scope="row" className="py-2 pr-4 text-left font-normal">
                        {label}
                      </th>
                      {j.prepaid!.report.map((p) => (
                        <td key={p.label} className="py-2 pr-4 text-right">
                          {cell(p)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-2 text-xs text-fg-muted">
              Offers, taps and payments count from when the offer or link was created; COD orders
              from when they were placed. Taps leave out link checks by bots and message previews.
            </p>
            <p className="mt-3 text-sm text-fg-muted">
              Discount for paying online: {describePrepaidDiscount(j.prepaid.discount)}.
            </p>
            {j.prepaid.discount.kind !== 'none' && can(membership.role, 'journeys.write') ? (
              <div className="mt-3">
                <PrepaidDiscountForm
                  action={setPrepaidDiscountAction.bind(null, slug, j.id)}
                  current={j.prepaid.discount}
                />
              </div>
            ) : null}
          </section>
        ) : null}

        {j.welcomeCode ? (
          <section
            aria-labelledby="code-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="code-title" className="font-semibold">
              Welcome code
            </h2>
            <p className="mb-3 text-sm text-fg-muted">
              The welcome messages quote this code. If you replace it in Shopify, change it here
              too.
            </p>
            {can(membership.role, 'journeys.write') ? (
              <WelcomeCodeForm
                action={setWelcomeCodeAction.bind(null, slug, j.id)}
                code={j.welcomeCode.code}
              />
            ) : (
              <p className="font-mono text-sm">{j.welcomeCode.code ?? 'Not set'}</p>
            )}
          </section>
        ) : null}

        <section aria-labelledby="people-title">
          <h2 id="people-title" className="mb-2 font-semibold">
            Latest people
          </h2>
          {j.enrollments.length ? (
            <table className="w-full text-left text-sm">
              <thead className="text-fg-muted">
                <tr>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Contact
                  </th>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Status
                  </th>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Step
                  </th>
                  <th scope="col" className="py-2 font-medium">
                    Started
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {j.enrollments.map((e) => (
                  <tr key={e.id}>
                    <td className="py-2 pr-4">
                      <Link
                        href={`/w/${slug}/audience/${e.contactId}`}
                        className="text-primary hover:underline"
                      >
                        {e.contact}
                      </Link>
                    </td>
                    <td className="py-2 pr-4">
                      <EnrollmentStatusBadge status={e.status} />
                    </td>
                    <td className="py-2 pr-4 text-fg-muted">
                      {e.status === 'active' || e.status === 'waiting'
                        ? `${e.step ?? 'Starting'}${e.waitingUntil ? ` until ${timeFmt.format(e.waitingUntil)}` : ''}`
                        : exitLabel(e.exitReason)}
                    </td>
                    <td className="py-2 text-fg-muted">{timeFmt.format(e.enteredAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="text-sm text-fg-muted">
              {j.status === 'active'
                ? 'Nobody has started this journey yet.'
                : 'Nobody starts this journey until it is turned on.'}
            </p>
          )}
        </section>
      </main>
    </>
  );
}

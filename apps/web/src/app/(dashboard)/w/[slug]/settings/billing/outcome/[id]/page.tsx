import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  OUTCOME_CHANNEL_LABELS,
  OUTCOME_DISPUTE_REASONS,
  OUTCOME_FALLBACK_STATE_LABELS,
  OUTCOME_LINE_LABELS,
  SHOPIFY_OUTCOME_CYCLE_NOTE,
  SHOPIFY_OUTCOME_OPT_OUT_NOTE,
  can,
  outcomeFallbackNote,
  formatPaise,
  formatRateBp,
  type OutcomeChannel,
} from '@nudgely/core';
import { outcomeStatement } from '@nudgely/db';
import { payOutcomeAction, raiseOutcomeDisputeAction } from '@/app/outcome-actions';
import { OutcomeDisputeForm, OutcomePayForm } from '@/components/outcome-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Outcome statement' };
export const dynamic = 'force-dynamic';

const day = (d: Date) =>
  new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' }).format(d);
const time = (d: Date) =>
  new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata',
  }).format(d);

const DISPUTE_STATUS: Record<string, string> = {
  open: 'Flagged: we are checking it',
  accepted: 'Accepted: credit on its way',
  credited: 'Accepted and credited',
  rejected: 'Not accepted',
};

const REASONS = Object.entries(OUTCOME_DISPUTE_REASONS).map(([value, label]) => ({ value, label }));

/** H5: one month's statement, listing every attributed order so the brand can check it. */
export default async function OutcomeStatementPage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'subscription.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const s = await outcomeStatement(appPool(), actor, id);
  if (!s) notFound();
  const canManage = can(membership.role, 'subscription.manage');
  const net = Math.max(0, s.countedMinor + s.adjustmentsMinor);
  const channel = (c: string | null) =>
    c ? (OUTCOME_CHANNEL_LABELS[c as OutcomeChannel] ?? c) : '—';

  return (
    <>
      <TopBar title={`Outcome statement: ${s.label}`} />
      <main className="max-w-5xl space-y-6 p-4 lg:p-6">
        <p className="text-sm">
          <Link
            href={`/w/${slug}/settings/billing/outcome`}
            className="text-primary hover:underline"
          >
            ← Outcome pricing
          </Link>
        </p>
        <section
          className="rounded-lg border border-border bg-surface p-5"
          aria-labelledby="sum-title"
        >
          <h2 id="sum-title" className="text-h3 font-semibold">
            {s.planName} outcome plan · {s.label}
          </h2>
          <p className="text-sm text-fg-muted">
            {day(s.periodStart)} to {day(new Date(s.periodEnd.getTime() - 1))}
            {s.activeDays < s.monthDays ? ` (${s.activeDays} of ${s.monthDays} days)` : ''} ·{' '}
            {s.status === 'draft'
              ? `Draft: it updates every day and becomes final on ${day(s.finalAt)}.`
              : s.status === 'final'
                ? `Final. ${s.dueAt ? `Due ${day(s.dueAt)}.` : ''}`
                : s.status === 'paid'
                  ? `Paid${s.paidAt ? ` on ${day(s.paidAt)}` : ''}.`
                  : 'Void.'}
          </p>
          <dl className="mt-4 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
            <dt className="text-fg-muted">Revenue counted ({s.ordersCounted} orders)</dt>
            <dd className="tabular-nums">{formatPaise(s.countedMinor)}</dd>
            {s.adjustmentsMinor ? (
              <>
                <dt className="text-fg-muted">
                  Taken off (refunded or returned after an earlier statement)
                </dt>
                <dd className="tabular-nums">{formatPaise(s.adjustmentsMinor)}</dd>
              </>
            ) : null}
            <dt className="text-fg-muted">Refunds already taken off the orders above</dt>
            <dd className="tabular-nums">{formatPaise(s.deductedMinor)}</dd>
            <dt className="text-fg-muted">
              {s.basis === 'lift'
                ? 'Extra (lift) revenue the percentage applies to'
                : 'Revenue the percentage applies to'}
            </dt>
            <dd className="tabular-nums">
              {formatPaise(s.basisMinor)}
              {s.basis === 'lift' ? ` of ${formatPaise(net)}` : ''}
            </dd>
            <dt className="text-fg-muted">Fixed fee</dt>
            <dd className="tabular-nums">{formatPaise(s.fixedMinor)}</dd>
            <dt className="text-fg-muted">{formatRateBp(s.terms.rateBp)} of that revenue</dt>
            <dd className="tabular-nums">{formatPaise(s.variableMinor)}</dd>
            {s.adjustmentMinor < 0 ? (
              <>
                <dt className="text-fg-muted">Monthly cap ({formatPaise(s.capMinor)}) applied</dt>
                <dd className="tabular-nums">{formatPaise(s.adjustmentMinor)}</dd>
              </>
            ) : null}
            {s.adjustmentMinor > 0 ? (
              <>
                <dt className="text-fg-muted">
                  Top-up to the monthly minimum ({formatPaise(s.minimumMinor)})
                </dt>
                <dd className="tabular-nums">{formatPaise(s.adjustmentMinor)}</dd>
              </>
            ) : null}
            <dt className="font-semibold">Fee (before 18% GST)</dt>
            <dd className="font-semibold tabular-nums">{formatPaise(s.feeMinor)}</dd>
            {s.invoiceTotalMinor !== null ? (
              <>
                <dt className="text-fg-muted">Invoice total with GST</dt>
                <dd className="tabular-nums">
                  {formatPaise(s.invoiceTotalMinor)}{' '}
                  {s.invoiceId ? (
                    <Link
                      href={`/w/${slug}/settings/billing/invoices/${s.invoiceId}`}
                      className="text-primary underline"
                    >
                      GST invoice
                    </Link>
                  ) : null}
                </dd>
              </>
            ) : null}
            {s.creditAppliedMinor > 0 ? (
              <>
                <dt className="text-fg-muted">
                  {s.channel === 'shopify'
                    ? 'Credit from accepted disputes (taken off)'
                    : 'Credit used'}
                </dt>
                <dd className="tabular-nums">{formatPaise(s.creditAppliedMinor)}</dd>
              </>
            ) : null}
          </dl>
          {s.basisNote ? <p className="mt-3 text-sm">{s.basisNote}</p> : null}
          {s.fallback ? (
            <div
              className="mt-4 space-y-1 rounded-md border border-warning bg-warning-bg p-3 text-sm"
              data-testid="outcome-invoice-fallback"
            >
              <p className="font-medium">
                Billed by Nudgely instead of Shopify ·{' '}
                {OUTCOME_FALLBACK_STATE_LABELS[s.fallback.state]}
              </p>
              <p>{outcomeFallbackNote(s.fallback.reason, s.fallback.state)}</p>
              {s.fallback.state === 'awaiting_billing_details' ? (
                <p>
                  <Link
                    href={`/w/${slug}/settings/billing#details-title`}
                    className="font-medium underline"
                  >
                    Add billing details
                  </Link>
                </p>
              ) : null}
              {s.chargeNote ? <p className="text-fg-muted">{s.chargeNote}</p> : null}
            </div>
          ) : null}
          {s.status === 'final' &&
          (s.channel === 'direct' || s.chargePath === 'invoice_fallback') &&
          s.invoiceId &&
          canManage ? (
            <div className="mt-4">
              <OutcomePayForm
                action={payOutcomeAction.bind(null, slug, s.id)}
                label="Pay now (UPI, card or net banking)"
              />
            </div>
          ) : null}
          {s.channel === 'shopify' && s.overlapCreditMinor > 0 ? (
            <p className="mt-3 text-sm" data-testid="outcome-overlap-credit">
              Fixed fee Shopify billed after you switched back, taken off this month:{' '}
              <strong>{formatPaise(s.overlapCreditMinor)}</strong>
            </p>
          ) : null}
          {s.channel === 'shopify' ? (
            <div
              className="mt-3 space-y-1 text-sm text-fg-muted"
              data-testid="outcome-shopify-disclosure"
            >
              <p>{SHOPIFY_OUTCOME_CYCLE_NOTE}</p>
              <p>{SHOPIFY_OUTCOME_OPT_OUT_NOTE}</p>
            </div>
          ) : null}
          {s.channel === 'shopify' && s.status !== 'draft' && !s.fallback ? (
            <div className="mt-3 space-y-1 text-sm" data-testid="outcome-shopify-charge">
              <p className="text-fg-muted">
                Charged on your Shopify bill. Shopify bills the fixed fee on its 30-day recurring
                charge; the rest of the fee is one usage charge, capped at the plan&apos;s monthly
                cap. Shopify adds any tax on its own bill.
              </p>
              {s.shopifyChargedMinor !== null ? (
                <p>
                  Shopify usage charge: <strong>{formatPaise(s.shopifyChargedMinor)}</strong>
                </p>
              ) : null}
              {s.chargeNote ? <p>{s.chargeNote}</p> : null}
              {s.status === 'final' && s.chargeError ? (
                <p className="text-warning">{s.chargeError}</p>
              ) : null}
              <p className="text-fg-muted">
                Shopify cannot refund a usage charge: an order we accept after this month was
                charged comes off your next Shopify charge.
              </p>
            </div>
          ) : null}
        </section>

        <section
          className="rounded-lg border border-border bg-surface p-5"
          aria-labelledby="rules-title"
        >
          <h2 id="rules-title" className="text-h3 font-semibold">
            How orders were counted
          </h2>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
            {s.rules.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        </section>

        <section
          className="rounded-lg border border-border bg-surface p-5"
          aria-labelledby="orders-title"
        >
          <h2 id="orders-title" className="text-h3 font-semibold">
            Every attributed order ({s.lines.length})
          </h2>
          <p className="mb-3 text-sm text-fg-muted">
            {s.canDispute
              ? 'Think an order should not count? Flag it and we will check it within a few working days. Accepted orders come back as a GST credit note.'
              : s.status === 'draft'
                ? 'You can flag orders once this statement is final.'
                : 'The 60 days to flag orders on this statement are over. Contact support if something is wrong.'}
          </p>
          {s.lines.length === 0 ? (
            <p className="text-sm text-fg-muted">No attributed orders in this period.</p>
          ) : null}
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-sm">
              <thead className="text-left text-xs text-fg-muted">
                <tr>
                  <th className="py-1 font-medium">Order</th>
                  <th className="py-1 font-medium">Clicked</th>
                  <th className="py-1 font-medium">Channel</th>
                  <th className="py-1 font-medium">Order value</th>
                  <th className="py-1 font-medium">Counted</th>
                  <th className="py-1 font-medium">Why</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {s.lines.map((l) => (
                  <tr key={l.id} className="align-top">
                    <td className="py-2">
                      <span className="font-medium">{l.orderNumber ?? 'Order'}</span>
                      <span className="block text-xs text-fg-muted">{time(l.placedAt)}</span>
                    </td>
                    <td className="py-2 text-xs">{l.clickAt ? time(l.clickAt) : '—'}</td>
                    <td className="py-2">{channel(l.channel)}</td>
                    <td className="py-2 tabular-nums">
                      {formatPaise(l.measureMinor)}
                      {l.refundedMinor > 0 ? (
                        <span className="block text-xs text-fg-muted">
                          refunded {formatPaise(l.refundedMinor)} (incl. tax)
                        </span>
                      ) : null}
                    </td>
                    <td className="py-2 tabular-nums">{formatPaise(l.countedMinor)}</td>
                    <td className="py-2">
                      {OUTCOME_LINE_LABELS[l.status]}
                      {l.dispute ? (
                        <span className="block text-xs">
                          {DISPUTE_STATUS[l.dispute.status] ?? l.dispute.status}
                          {l.dispute.creditMinor
                            ? `: ${formatPaise(l.dispute.creditMinor)} + GST`
                            : ''}
                          {l.dispute.status === 'rejected' && l.dispute.decisionNote
                            ? ` (${l.dispute.decisionNote})`
                            : ''}
                        </span>
                      ) : s.canDispute &&
                        (l.status === 'counted' || l.status === 'counted_late') ? (
                        <OutcomeDisputeForm
                          action={raiseOutcomeDisputeAction.bind(null, slug, l.id)}
                          reasons={REASONS}
                        />
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </main>
    </>
  );
}

import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  OUTCOME_FALLBACK_STATE_LABELS,
  SHOPIFY_MANAGED_OUTCOME_NOTE,
  SHOPIFY_OUTCOME_CYCLE_NOTE,
  SHOPIFY_OUTCOME_OPT_OUT_NOTE,
  SHOPIFY_OUTCOME_REFUND_NOTE,
  can,
  formatPaise,
  formatRateBp,
  shopifyPricingMode,
} from '@nudgely/core';
import { outcomeOverview, type OutcomeStatementSummary } from '@nudgely/db';
import {
  optInOutcomeAction,
  optOutOutcomeAction,
  startShopifyOutcomeAction,
} from '@/app/outcome-actions';
import { OutcomeOptInForm, OutcomeOptOutForm } from '@/components/outcome-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Outcome pricing' };
export const dynamic = 'force-dynamic';

const day = (d: Date) =>
  new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' }).format(d);

const STATUS: Record<OutcomeStatementSummary['status'], string> = {
  draft: 'Draft (changes daily)',
  final: 'Final, to pay',
  paid: 'Paid',
  void: 'Void',
};

/**
 * H5: outcome-based pricing for the brand. Shows the offer per plan (only when Nudgely has turned
 * it on), "you'd have paid ₹X last month", the exact rules, opt-in and switching back, and the
 * monthly statements.
 */
const SHOPIFY_RETURN: Record<string, { cls: string; text: string }> = {
  active: {
    cls: 'border-success bg-success-bg',
    text: 'Approved on Shopify. You are on outcome pricing from today.',
  },
  pending: {
    cls: 'border-info bg-info-bg',
    text: 'Shopify has not confirmed the approval yet. We check again shortly; this page updates by itself after that.',
  },
  declined: {
    cls: 'border-warning bg-warning-bg',
    text: 'The Shopify approval was declined or has expired, so nothing changed: you are still on your flat plan.',
  },
};

export default async function OutcomePricingPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ shopify?: string }>;
}) {
  const { slug } = await params;
  const sp = await searchParams;
  const shopifyMode = shopifyPricingMode(process.env);
  const returned = sp.shopify ? SHOPIFY_RETURN[sp.shopify] : undefined;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'subscription.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const o = await outcomeOverview(appPool(), actor);
  const canManage = can(membership.role, 'subscription.manage');
  const e = o.enrolment;

  if (!e && o.offers.length === 0 && o.statements.length === 0) notFound();

  return (
    <>
      <TopBar title="Outcome pricing" />
      <main className="max-w-5xl space-y-6 p-4 lg:p-6">
        <p className="text-sm">
          <Link href={`/w/${slug}/settings/billing`} className="text-primary hover:underline">
            ← Billing
          </Link>
        </p>
        {returned ? (
          <p
            role="status"
            className={`rounded-md border p-3 text-sm ${returned.cls}`}
            data-testid="outcome-shopify-return"
          >
            {returned.text}
          </p>
        ) : null}
        <section
          className="rounded-lg border border-border bg-surface p-5"
          aria-labelledby="how-title"
        >
          <h2 id="how-title" className="text-h3 font-semibold">
            Pay for results, not for a flat fee
          </h2>
          <p className="mt-1 text-sm text-fg-muted">
            A lower fixed fee each month plus a small share of the sales our messages bring in,
            never more than a monthly cap and never less than a monthly minimum. Every order we
            count is listed on your monthly statement, and you can flag any order you disagree with.
          </p>
          <p className="mt-2 text-sm text-fg-muted">{o.walletNote}</p>
        </section>

        {e && e.status === 'pending' ? (
          <section
            className="rounded-lg border border-info bg-surface p-5"
            aria-labelledby="pending-title"
            data-testid="outcome-shopify-pending"
          >
            <h2 id="pending-title" className="text-h3 font-semibold">
              Waiting for your approval on Shopify
            </h2>
            <p className="mt-1 text-sm">
              You asked to move to the {e.planName} outcome plan. It starts once you approve the
              charge on Shopify: {formatPaise(e.terms.fixedFeeMinor)} every 30 days plus usage of at
              most {formatPaise(e.shopify?.cappedMinor ?? e.terms.capMinor)} a month. Until then
              nothing changes.
              {e.shopify?.test ? ' (Test charge: nothing is billed.)' : ''}
            </p>
            {e.shopify?.confirmationUrl && canManage ? (
              <p className="mt-3">
                <a
                  href={e.shopify.confirmationUrl}
                  className="inline-flex min-h-10 items-center rounded-md bg-primary px-3 text-sm font-medium text-primary-fg"
                >
                  Open Shopify to approve
                </a>
              </p>
            ) : null}
            {canManage ? (
              <div className="mt-3">
                <OutcomeOptOutForm
                  action={optOutOutcomeAction.bind(null, slug)}
                  shopify="pending"
                />
              </div>
            ) : null}
          </section>
        ) : null}

        {e && e.status === 'active' ? (
          <section
            className="rounded-lg border border-primary bg-surface p-5"
            aria-labelledby="enrolled-title"
            data-testid="outcome-enrolled"
          >
            <h2 id="enrolled-title" className="text-h3 font-semibold">
              You are on the {e.planName} outcome plan
            </h2>
            <p className="mt-1 text-sm">
              Since {day(e.startedAt)}: {formatPaise(e.terms.fixedFeeMinor)} a month +{' '}
              {formatRateBp(e.terms.rateBp)} of{' '}
              {e.mode === 'lift' ? 'the extra revenue your holdout shows' : 'counted revenue'}, at
              most {formatPaise(e.terms.capMinor)} and at least {formatPaise(e.terms.minimumMinor)}{' '}
              a month, before 18% GST.
              {e.mode === 'lift'
                ? e.liftFallbackAgreed
                  ? ' When the holdout lacks data, the percentage applies to all counted revenue (as you agreed).'
                  : ' When the holdout lacks data, only the fixed fee and minimum apply.'
                : ''}
            </p>
            <h3 className="mt-4 text-sm font-semibold">How orders are counted</h3>
            <ul className="mt-1 list-disc space-y-1 pl-5 text-sm">
              {e.rules.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
            {e.channel === 'shopify' ? (
              <div className="mt-3 space-y-1 text-sm" data-testid="outcome-shopify-how">
                <p>
                  Paid through your Shopify bill: Shopify charges the fixed fee every 30 days, and
                  after each month&apos;s statement is final we add the rest of that month&apos;s
                  fee as one Shopify usage charge, never more than{' '}
                  {formatPaise(e.shopify?.cappedMinor ?? e.terms.capMinor)}. Shopify adds any tax on
                  its own bill, so there is no separate Nudgely GST invoice for these charges.
                </p>
                <p className="text-fg-muted">{SHOPIFY_OUTCOME_REFUND_NOTE}</p>
                <p className="text-fg-muted">{SHOPIFY_OUTCOME_CYCLE_NOTE}</p>
                <p className="text-fg-muted">{SHOPIFY_OUTCOME_OPT_OUT_NOTE}</p>
              </div>
            ) : null}
            {o.creditAvailableMinor > 0 ? (
              <p className="mt-3 text-sm">
                Credit waiting to come off your next{' '}
                {e.channel === 'shopify' ? 'Shopify charge' : 'payment'}:{' '}
                {formatPaise(o.creditAvailableMinor)}
                {e.channel === 'shopify' ? ' (before tax).' : ' (incl. GST).'}
              </p>
            ) : null}
            {canManage ? (
              <div className="mt-4">
                <OutcomeOptOutForm
                  action={optOutOutcomeAction.bind(null, slug)}
                  {...(e.channel === 'shopify' ? { shopify: 'active' as const } : {})}
                />
              </div>
            ) : null}
          </section>
        ) : null}

        {!e && o.offers.length ? (
          <section aria-labelledby="offers-title" className="space-y-4">
            <h2 id="offers-title" className="text-h3 font-semibold">
              Plans you can switch to
            </h2>
            {!o.hasProfile && o.current.channel === 'direct' ? (
              <p className="rounded-md border border-warning bg-warning-bg p-3 text-sm">
                Add your billing details on the{' '}
                <Link href={`/w/${slug}/settings/billing#details-title`} className="underline">
                  Billing page
                </Link>{' '}
                first: they go on the GST invoice.
              </p>
            ) : null}
            {o.current.channel === 'shopify' ? (
              shopifyMode === 'managed' ? (
                <p
                  className="rounded-md border border-warning bg-warning-bg p-3 text-sm"
                  data-testid="outcome-shopify-managed"
                >
                  {SHOPIFY_MANAGED_OUTCOME_NOTE}
                </p>
              ) : (
                <>
                  <p className="rounded-md border border-info bg-info-bg p-3 text-sm">
                    Your plan is paid through Shopify, so outcome pricing is too. You approve one
                    Shopify charge: the fixed fee every 30 days plus a monthly usage charge capped
                    at the plan&apos;s cap. It replaces your current Shopify plan charge once
                    approved. {SHOPIFY_OUTCOME_REFUND_NOTE}
                  </p>
                  <div
                    className="space-y-1 rounded-md border border-border bg-surface p-3 text-sm"
                    data-testid="outcome-shopify-disclosure"
                  >
                    <p className="font-medium">Before you approve</p>
                    <p>{SHOPIFY_OUTCOME_CYCLE_NOTE}</p>
                    <p>{SHOPIFY_OUTCOME_OPT_OUT_NOTE}</p>
                  </div>
                </>
              )
            ) : null}
            {o.offers.map((offer) => (
              <article
                key={offer.planCode}
                className="rounded-lg border border-border bg-surface p-5"
                data-testid={`outcome-offer-${offer.planCode}`}
              >
                <h3 className="text-h4 font-semibold">{offer.planName} outcome plan</h3>
                <p className="mt-1 text-sm">
                  {formatPaise(offer.terms.fixedFeeMinor)} a month +{' '}
                  {formatRateBp(offer.terms.rateBp)} of counted revenue · cap{' '}
                  {formatPaise(offer.terms.capMinor)} · minimum{' '}
                  {formatPaise(offer.terms.minimumMinor)} · before 18% GST
                  {offer.flatMonthlyMinor !== null
                    ? ` (flat ${offer.planName}: ${formatPaise(offer.flatMonthlyMinor)} a month)`
                    : ''}
                </p>
                <p
                  className="mt-3 rounded-md bg-surface-2 p-3 text-sm"
                  data-testid="outcome-comparison"
                >
                  <strong>{o.lastMonthLabel}:</strong> {offer.comparison.sentence}
                </p>
                <h4 className="mt-4 text-sm font-semibold">How orders are counted</h4>
                <ul className="mt-1 list-disc space-y-1 pl-5 text-sm">
                  {offer.rules.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
                <p className="mt-2 text-sm text-fg-muted">
                  Switching mid-month is fair both ways: the fixed fee, cap and minimum count only
                  the days you are on the plan, and unused days you already paid for come back as a
                  credit note.
                </p>
                {canManage && o.current.channel === 'direct' && o.hasProfile ? (
                  <div className="mt-4">
                    <OutcomeOptInForm
                      action={optInOutcomeAction.bind(null, slug)}
                      planCode={offer.planCode}
                      planName={offer.planName}
                      liftModeAllowed={offer.terms.liftModeAllowed}
                      holdoutReady={o.holdout.ready}
                      holdoutNote={o.holdout.note}
                    />
                  </div>
                ) : canManage &&
                  o.current.channel === 'shopify' &&
                  shopifyMode === 'billing_api' ? (
                  <div className="mt-4">
                    <OutcomeOptInForm
                      action={startShopifyOutcomeAction.bind(null, slug)}
                      planCode={offer.planCode}
                      planName={offer.planName}
                      liftModeAllowed={offer.terms.liftModeAllowed}
                      holdoutReady={o.holdout.ready}
                      holdoutNote={o.holdout.note}
                      shopify
                    />
                  </div>
                ) : !canManage ? (
                  <p className="mt-3 text-sm text-fg-muted">Only the workspace owner can switch.</p>
                ) : null}
              </article>
            ))}
          </section>
        ) : null}

        {o.statements.length ? (
          <section
            aria-labelledby="statements-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="statements-title" className="text-h3 font-semibold">
              Monthly statements
            </h2>
            <p className="mb-3 text-sm text-fg-muted">
              A month&apos;s statement becomes final 15 days after the month ends, so cash on
              delivery orders, refunds and returns can settle.
            </p>
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-fg-muted">
                <tr>
                  <th className="py-1 font-medium">Month</th>
                  <th className="py-1 font-medium">Orders counted</th>
                  <th className="py-1 font-medium">Revenue counted</th>
                  <th className="py-1 font-medium">Fee (before GST)</th>
                  <th className="py-1 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {o.statements.map((s) => (
                  <tr key={s.id}>
                    <td className="py-2">
                      <Link
                        href={`/w/${slug}/settings/billing/outcome/${s.id}`}
                        className="font-medium text-primary hover:underline"
                      >
                        {s.label}
                      </Link>
                      {s.activeDays < s.monthDays ? (
                        <span className="block text-xs text-fg-muted">
                          {s.activeDays} of {s.monthDays} days
                        </span>
                      ) : null}
                    </td>
                    <td className="py-2 tabular-nums">{s.ordersCounted}</td>
                    <td className="py-2 tabular-nums">
                      {formatPaise(Math.max(0, s.countedMinor + s.adjustmentsMinor))}
                    </td>
                    <td className="py-2 tabular-nums">{formatPaise(s.feeMinor)}</td>
                    <td className="py-2">
                      {STATUS[s.status]}
                      {s.status === 'draft' ? (
                        <span className="block text-xs text-fg-muted">
                          Final on {day(s.finalAt)}
                        </span>
                      ) : null}
                      {s.status === 'final' && s.dueAt ? (
                        <span className="block text-xs text-warning">Due {day(s.dueAt)}</span>
                      ) : null}
                      {s.channel === 'shopify' && s.status === 'final' && !s.fallback ? (
                        <span className="block text-xs text-fg-muted">
                          {s.chargeError ?? 'Charging on your Shopify bill'}
                        </span>
                      ) : null}
                      {s.fallback ? (
                        <span className="block text-xs text-warning">
                          Nudgely invoice (Shopify could not charge it):{' '}
                          {OUTCOME_FALLBACK_STATE_LABELS[s.fallback.state].toLowerCase()}
                        </span>
                      ) : null}
                      {s.channel === 'shopify' &&
                      s.status === 'paid' &&
                      s.shopifyChargedMinor !== null ? (
                        <span className="block text-xs text-fg-muted">
                          Shopify usage charge {formatPaise(s.shopifyChargedMinor)}
                        </span>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ) : null}
      </main>
    </>
  );
}

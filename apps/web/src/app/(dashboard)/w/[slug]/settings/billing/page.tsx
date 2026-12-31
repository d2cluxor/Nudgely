import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AlertTriangle, CheckCircle2, FileText, Wallet } from 'lucide-react';
import { GST_STATES, can, formatPaise, usageLevel, type BillingInterval } from '@nudgely/core';
import {
  billingOverview,
  outcomeTeaser,
  quotePlan,
  shopifyBillingState,
  walletRefunds,
  type BillingOverview,
  type PlanQuote,
} from '@nudgely/db';
import {
  cancelPlanAction,
  checkoutAction,
  keepPlanAction,
  saveBillingProfileAction,
} from '@/app/billing-actions';
import {
  BillingProfileForm,
  CancelPlanForm,
  KeepPlanButton,
  PlanPicker,
  TopupForm,
  type PlanCard,
  type QuoteView,
} from '@/components/billing-forms';
import { TopBar } from '@/components/top-bar';
import { cancelRefundAction, requestRefundAction } from '@/app/support-actions';
import { PlainActionButton, RefundRequestForm } from '@/components/support-forms';
import { ShopifyBillingCard } from '@/components/shopify-billing-card';
import { platformBilling } from '@/lib/billing';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Billing' };
export const dynamic = 'force-dynamic';

const day = (d: Date) =>
  new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' }).format(d);
const num = (n: number) => n.toLocaleString('en-IN');

const toView = (q: PlanQuote): QuoteView => ({
  kind: q.kind,
  lines: q.lines,
  taxableMinor: q.tax.taxableMinor,
  cgstMinor: q.tax.cgstMinor,
  sgstMinor: q.tax.sgstMinor,
  igstMinor: q.tax.igstMinor,
  totalMinor: q.tax.totalMinor,
  note: q.note,
});

const FEATURES: Record<string, string[]> = {
  starter: [
    'WhatsApp + email campaigns',
    'Order updates and COD confirmation',
    'Abandoned cart journeys',
  ],
  growth: ['Everything in Starter', 'AI replies and chat menu', 'RFM segments and revenue reports'],
  scale: ['Everything in Growth', 'Priority support', 'Webhooks to your own systems'],
};

function Meter({ label, value, limit }: { label: string; value: number; limit: number | null }) {
  const level = usageLevel(value, limit);
  const pct = limit ? Math.min(100, Math.round((value / limit) * 100)) : 0;
  const bar = level === 'over' ? 'bg-danger' : level === 'warn' ? 'bg-warning' : 'bg-primary';
  return (
    <div>
      <div className="flex justify-between text-sm">
        <span className="font-medium">{label}</span>
        <span className="tabular-nums text-fg-muted">
          {num(value)} {limit ? `of ${num(limit)}` : ''}
        </span>
      </div>
      <div
        className="mt-1 h-2 overflow-hidden rounded-full bg-surface-2"
        role="meter"
        aria-label={label}
        aria-valuenow={value}
        aria-valuemin={0}
        aria-valuemax={limit ?? undefined}
      >
        <div className={`h-full ${bar}`} style={{ width: `${pct}%` }} />
      </div>
      {level === 'over' ? (
        <p className="mt-1 text-xs text-danger">Over your plan. Upgrade to stay within limits.</p>
      ) : null}
    </div>
  );
}

const REFUND_WORD: Record<string, string> = {
  requested: 'waiting for approval',
  approved: 'approved',
  refunding: 'on its way back',
  refunded: 'paid back',
  rejected: 'not approved',
  cancelled: 'withdrawn',
  failed: 'could not be paid back; support will contact you',
};

function StatusLine({ o }: { o: BillingOverview }) {
  if (o.hold !== 'none')
    return (
      <p
        role="alert"
        className="flex gap-2 rounded-md border border-danger bg-danger-bg p-3 text-sm text-danger"
        data-testid="billing-hold"
      >
        <AlertTriangle aria-hidden className="size-4 shrink-0" />
        {o.hold === 'all'
          ? 'Sending is paused. Choose a plan below and it starts again as soon as the payment goes through.'
          : 'Campaigns and journeys that market are paused; order updates still go. Pay below to restart them.'}
      </p>
    );
  if (o.status === 'past_due' && o.periodEnd)
    return (
      <p
        role="alert"
        className="rounded-md border border-warning bg-warning-bg p-3 text-sm text-warning"
      >
        Your plan ended on {day(o.periodEnd)}. Renew within 7 days of that date to keep campaigns
        running.
      </p>
    );
  return null;
}

export default async function BillingPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ paid?: string; pending?: string; shopify?: string; outcome?: string }>;
}) {
  const { slug } = await params;
  const sp = await searchParams;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'subscription.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const pb = platformBilling();
  const o = await billingOverview(appPool(), actor);
  const refunds = await walletRefunds(appPool(), actor);
  const openRefund = refunds.find((r) => ['requested', 'approved', 'refunding'].includes(r.status));
  const canPay = can(membership.role, 'subscription.manage');
  const shopify = await shopifyBillingState(appPool(), actor);
  const outcome = await outcomeTeaser(appPool(), actor);
  // Paid through Shopify: plan changes happen in the Shopify section until that is cancelled.
  const viaShopify = o.channel === 'shopify' && !o.cancelAtPeriodEnd;
  const ready = Boolean(o.profile) && pb.mode !== 'off';

  const plans: PlanCard[] = [];
  for (const p of o.plans) {
    if (!p.monthlyMinor || !p.annualMinor) continue;
    const quotes = {} as Record<BillingInterval, QuoteView>;
    for (const i of ['month', 'year'] as const)
      quotes[i] = toView(await quotePlan(appPool(), actor, p.code, i, pb.supplier));
    plans.push({
      code: p.code,
      name: p.name,
      monthlyMinor: p.monthlyMinor,
      annualMinor: p.annualMinor,
      current: o.status !== 'trialing' && o.plan.code === p.code,
      scheduled: o.scheduled?.code === p.code,
      features: [
        `${num(p.limits.mmh ?? 0)} messages a month`,
        `${num(p.limits.contacts ?? 0)} contacts`,
        `${p.limits.seats ?? 0} team seats`,
        ...(FEATURES[p.code] ?? []),
      ],
      quotes,
    });
  }
  const profile = o.profile
    ? {
        legal_name: o.profile.legalName,
        gstin: o.profile.gstin ?? '',
        address_line1: o.profile.addressLine1,
        address_line2: o.profile.addressLine2 ?? '',
        city: o.profile.city,
        state_code: o.profile.stateCode,
        pincode: o.profile.pincode,
        emails: o.profile.emails.join(', '),
      }
    : null;
  const s = o.spend;
  const metaCount =
    s.metaMessages.marketing + s.metaMessages.utility + s.metaMessages.authentication;

  return (
    <>
      <TopBar title="Billing" />
      <main className="max-w-5xl space-y-6 p-4 lg:p-6">
        {sp.paid ? (
          <p
            role="status"
            className="flex items-center gap-2 rounded-md border border-success bg-success-bg p-3 text-sm"
            data-testid="paid-banner"
          >
            <CheckCircle2 aria-hidden className="size-4 text-success" /> Payment received. Your
            invoice is below.
          </p>
        ) : null}
        {sp.shopify === 'declined' ? (
          <p role="status" className="rounded-md border border-warning bg-warning-bg p-3 text-sm">
            The Shopify charge was not approved. Choose a plan again to retry.
          </p>
        ) : null}
        {sp.outcome === 'ended' ? (
          <p role="status" className="rounded-md border border-info bg-info-bg p-3 text-sm">
            Outcome pricing has ended. Choose a flat plan below to keep sending; your last outcome
            statement covers the days up to today.
          </p>
        ) : null}
        {viaShopify ? (
          <p role="status" className="rounded-md border border-info bg-info-bg p-3 text-sm">
            Your plan is paid through Shopify. Change or stop it in the Shopify section below.
          </p>
        ) : null}
        {sp.pending ? (
          <p role="status" className="rounded-md border border-info bg-info-bg p-3 text-sm">
            We have not seen the payment yet. If you paid, it shows here within 5 minutes.
          </p>
        ) : null}
        {pb.mode === 'sandbox' ? (
          <p className="rounded-md border border-dashed border-warning p-3 text-sm text-warning">
            Test mode: payments open a test page and no money moves. Set Nudgely&apos;s Cashfree or
            Razorpay keys to take real payments.
          </p>
        ) : null}
        {pb.mode === 'off' ? (
          <p className="rounded-md border border-warning bg-warning-bg p-3 text-sm text-warning">
            Payments are not set up on this server yet. Contact Nudgely support to change your plan.
          </p>
        ) : null}
        <StatusLine o={o} />

        <section
          aria-labelledby="plan-title"
          className="rounded-lg border border-border bg-surface p-5"
          data-testid="current-plan"
        >
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <h2 id="plan-title" className="text-h3 font-semibold">
                {o.status === 'trialing' ? 'Free trial' : `${o.plan.name} plan`}
                {o.status !== 'trialing' ? (
                  <span className="font-normal text-fg-muted">
                    {' '}
                    · {o.interval === 'year' ? 'yearly' : 'monthly'}
                  </span>
                ) : null}
              </h2>
              <p className="text-sm text-fg-muted">
                {o.status === 'trialing' && o.trialEndsAt
                  ? `Trial ends on ${day(o.trialEndsAt)}. Choose a plan to keep sending after that.`
                  : o.periodEnd
                    ? o.cancelAtPeriodEnd
                      ? `Cancelled: works until ${day(o.periodEnd)}, then sending pauses.`
                      : `Paid until ${day(o.periodEnd)}. We email you 7 days and 1 day before it renews.`
                    : null}
              </p>
              {o.priceLock ? (
                <p className="mt-1 text-sm" data-testid="price-lock">
                  Your price is locked until <strong>{day(o.priceLock.until)}</strong>:{' '}
                  {formatPaise(o.priceLock.priceMinor)} a {o.priceLock.interval} for{' '}
                  {o.priceLock.planName}, before GST.
                  {o.priceLock.pendingChange
                    ? ` From ${day(o.priceLock.pendingChange.appliesAt)} it becomes ${formatPaise(o.priceLock.pendingChange.newMinor)} a ${o.priceLock.interval}; you can change plan or cancel before then.`
                    : ''}{' '}
                  <Link href="/billing-policy" className="text-primary underline">
                    Billing policy
                  </Link>
                </p>
              ) : null}
              {o.scheduled && o.periodEnd ? (
                <p className="mt-1 text-sm">
                  Switching to <strong>{o.scheduled.name}</strong> (
                  {o.scheduled.interval === 'year' ? 'yearly' : 'monthly'}) from {day(o.periodEnd)}.
                </p>
              ) : null}
            </div>
            {canPay && (o.scheduled || o.cancelAtPeriodEnd) ? (
              <KeepPlanButton
                action={keepPlanAction.bind(null, slug)}
                label={o.cancelAtPeriodEnd ? 'Undo cancellation' : `Stay on ${o.plan.name}`}
              />
            ) : null}
          </div>
          <div className="mt-5 grid gap-4 sm:grid-cols-3">
            <Meter label="Messages this period" value={o.usage.mmh} limit={o.limits.mmh} />
            <Meter label="Contacts" value={o.usage.contacts} limit={o.limits.contacts} />
            <Meter label="Team seats" value={o.usage.seats} limit={o.limits.seats} />
          </div>
          {o.openPayment ? (
            <p className="mt-4 rounded-md bg-surface-2 p-3 text-sm" data-testid="open-payment">
              Waiting for payment: {o.openPayment.label}, {formatPaise(o.openPayment.totalMinor)}.{' '}
              {o.openPayment.url ? (
                <a href={o.openPayment.url} className="font-medium text-primary underline">
                  Open the payment page
                </a>
              ) : null}
            </p>
          ) : null}
        </section>

        <ShopifyBillingCard slug={slug} state={shopify} overview={o} canPay={canPay} />

        {outcome.enrolledPlan || outcome.offered.length ? (
          <section
            className="rounded-lg border border-border bg-surface p-5"
            data-testid="outcome-teaser"
          >
            <h2 className="text-h4 font-semibold">
              {outcome.enrolledPlan
                ? `You pay by results (${outcome.enrolledPlan} outcome plan)`
                : 'Pay by results instead'}
            </h2>
            <p className="mt-1 text-sm text-fg-muted">
              {outcome.enrolledPlan
                ? outcome.unpaid
                  ? `${outcome.unpaid} monthly statement${outcome.unpaid === 1 ? '' : 's'} to pay.`
                  : 'See each month’s statement and every order we counted.'
                : `A lower fixed fee plus a small share of the sales our messages bring in, on ${outcome.offered.join(', ')}. See what you would have paid last month.`}
            </p>
            <Link
              href={`/w/${slug}/settings/billing/outcome`}
              className="mt-2 inline-block text-sm font-medium text-primary underline"
            >
              {outcome.enrolledPlan ? 'Statements' : 'Compare'}
            </Link>
          </section>
        ) : null}

        <section aria-labelledby="plans-title" className="space-y-3">
          <h2 id="plans-title" className="text-h3 font-semibold">
            Plans
          </h2>
          <p className="text-sm text-fg-muted">
            Prices are before 18% GST. You pay for each period up front; upgrades charge only for
            the days left, and smaller plans start at your next renewal. Meta bills WhatsApp
            conversation fees to your own Meta account separately.
          </p>
          <PlanPicker
            action={checkoutAction.bind(null, slug)}
            plans={plans}
            initialInterval={o.interval}
            canPay={canPay && pb.mode !== 'off' && !viaShopify}
            ready={ready}
          />
        </section>

        <section
          aria-labelledby="spend-title"
          className="rounded-lg border border-border bg-surface p-5"
          data-testid="spend"
        >
          <h2 id="spend-title" className="text-h3 font-semibold">
            This month&apos;s spend
          </h2>
          <p className="mb-3 text-sm text-fg-muted">
            Three different bills, shown apart so nothing is mixed up.
          </p>
          <dl className="divide-y divide-border text-sm">
            <div className="flex justify-between gap-3 py-2">
              <dt>
                Nudgely (plans and top-ups)
                <span className="block text-fg-muted">
                  Billed by Nudgely, on the invoices below
                </span>
              </dt>
              <dd className="tabular-nums">{formatPaise(s.nudgelyTaxableMinor)}</dd>
            </div>
            <div className="flex justify-between gap-3 py-2">
              <dt>
                GST on Nudgely
                <span className="block text-fg-muted">18%, claimable with your GSTIN</span>
              </dt>
              <dd className="tabular-nums">{formatPaise(s.nudgelyGstMinor)}</dd>
            </div>
            <div className="flex justify-between gap-3 py-2">
              <dt>
                {s.messagingIncludesAgency
                  ? 'WhatsApp message fees (estimate)'
                  : 'Meta WhatsApp fees (estimate)'}
                <span className="block text-fg-muted">
                  {num(metaCount)} paid messages ({num(s.metaMessages.marketing)} marketing,{' '}
                  {num(s.metaMessages.utility)} utility, {num(s.metaMessages.authentication)}{' '}
                  authentication)
                  {s.groups.posts > 0
                    ? `, plus ${num(s.groups.posts)} WhatsApp group post${s.groups.posts === 1 ? '' : 's'} reaching ${num(s.groups.deliveries)} members (≈ ${formatPaise(s.groups.amountMinor)}; Meta charges each member reached)`
                    : ''}
                  .{' '}
                  {s.messagingIncludesAgency
                    ? 'At your agency’s message prices: Meta bills its fees to you directly and your agency bills the rest.'
                    : 'Meta bills you directly; your Meta invoice is the final figure.'}
                </span>
              </dt>
              <dd className="tabular-nums">≈ {formatPaise(s.metaEstimateMinor)}</dd>
            </div>
            {s.voice.amountMinor > 0 ? (
              <div className="flex justify-between gap-3 py-2" data-testid="spend-voice">
                <dt>
                  AI voice agent minutes
                  <span className="block text-fg-muted">
                    {s.voice.minutes} min over {num(s.voice.calls)} answered call
                    {s.voice.calls === 1 ? '' : 's'}, paid from your wallet. GST of{' '}
                    {formatPaise(s.voice.gstMinor)} (18%) was on the top-up invoices that paid for
                    it, so it is not billed again. Never part of an outcome fee.
                  </span>
                </dt>
                <dd className="tabular-nums">{formatPaise(s.voice.amountMinor)}</dd>
              </div>
            ) : null}
          </dl>
        </section>

        <div className="grid gap-6 lg:grid-cols-2">
          <section
            aria-labelledby="wallet-title"
            className="rounded-lg border border-border bg-surface p-5"
            data-testid="wallet"
          >
            <div className="mb-3 flex items-center gap-3">
              <span className="grid size-10 place-items-center rounded-full bg-info-bg text-info">
                <Wallet aria-hidden className="size-5" />
              </span>
              <div>
                <h2 id="wallet-title" className="text-h3 font-semibold">
                  Wallet
                </h2>
                <p className="text-sm text-fg-muted">
                  Balance{' '}
                  <strong className="text-fg tabular-nums" data-testid="wallet-balance">
                    {formatPaise(o.wallet.balanceMinor)}
                  </strong>
                </p>
              </div>
            </div>
            <p className="mb-3 text-sm text-fg-muted">
              Prepaid credit for usage beyond your plan and paid add-ons. A GST invoice is issued
              for every top-up.
            </p>
            {can(membership.role, 'wallet.topup') ? (
              <TopupForm
                action={checkoutAction.bind(null, slug)}
                supplierState={pb.supplier.stateCode}
                buyerState={o.profile?.stateCode ?? null}
                canPay={pb.mode !== 'off'}
                ready={ready}
              />
            ) : (
              <p className="text-sm text-fg-muted">
                Only the workspace owner can top up the wallet.
              </p>
            )}
            <div
              className="mt-4 space-y-2 border-t border-border pt-4"
              data-testid="wallet-refunds"
            >
              {openRefund ? (
                <div className="space-y-2 text-sm">
                  <p>
                    Refund of {formatPaise(openRefund.amountMinor)} asked for on{' '}
                    {day(openRefund.requestedAt)}:{' '}
                    <strong>
                      {openRefund.status === 'requested'
                        ? 'waiting for Nudgely to approve'
                        : 'approved, money on its way back'}
                    </strong>
                    .
                  </p>
                  {openRefund.status === 'requested' && can(membership.role, 'wallet.topup') ? (
                    <PlainActionButton
                      action={cancelRefundAction.bind(null, slug, openRefund.id)}
                      label="Withdraw request"
                    />
                  ) : null}
                </div>
              ) : can(membership.role, 'wallet.topup') && o.wallet.balanceMinor > 0 ? (
                <RefundRequestForm
                  action={requestRefundAction.bind(null, slug)}
                  balance={formatPaise(o.wallet.balanceMinor)}
                />
              ) : null}
              {refunds
                .filter((r) => r !== openRefund)
                .slice(0, 3)
                .map((r) => (
                  <p key={r.id} className="text-sm text-fg-muted">
                    {day(r.requestedAt)}: refund of {formatPaise(r.amountMinor)}{' '}
                    {REFUND_WORD[r.status]}
                    {r.decisionNote ? ` (${r.decisionNote})` : ''}.
                  </p>
                ))}
              <p className="text-xs text-fg-muted">
                Unused balance is refundable any time.{' '}
                <Link href="/billing-policy" className="underline">
                  How refunds work
                </Link>
              </p>
            </div>
            {o.wallet.entries.length ? (
              <table className="mt-4 w-full text-sm">
                <caption className="sr-only">Wallet statement</caption>
                <tbody className="divide-y divide-border">
                  {o.wallet.entries.map((e, i) => (
                    <tr key={i}>
                      <td className="py-1.5 text-fg-muted">{day(e.at)}</td>
                      <td className="py-1.5">{e.label}</td>
                      <td
                        className={`py-1.5 text-right tabular-nums ${e.amountMinor < 0 ? 'text-danger' : 'text-success'}`}
                      >
                        {e.amountMinor > 0 ? '+' : ''}
                        {formatPaise(e.amountMinor)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : null}
          </section>

          <section
            aria-labelledby="invoices"
            id="invoices"
            className="rounded-lg border border-border bg-surface p-5"
            data-testid="invoices"
          >
            <div className="mb-3 flex items-center gap-3">
              <span className="grid size-10 place-items-center rounded-full bg-surface-2">
                <FileText aria-hidden className="size-5" />
              </span>
              <h2 className="text-h3 font-semibold">Invoices</h2>
            </div>
            {o.invoices.length ? (
              <ul className="divide-y divide-border text-sm">
                {o.invoices.map((i) => (
                  <li key={i.id} className="flex items-center justify-between gap-3 py-2">
                    <span className="min-w-0">
                      <Link
                        href={`/w/${slug}/settings/billing/invoices/${i.id}`}
                        className="font-medium text-primary underline"
                      >
                        {i.number}
                      </Link>
                      <span className="block truncate text-fg-muted">
                        {day(i.issuedAt)} · {i.description}
                      </span>
                    </span>
                    <span className="shrink-0 tabular-nums">{formatPaise(i.totalMinor)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-fg-muted">
                No invoices yet. One is issued for every payment.
              </p>
            )}
          </section>
        </div>

        <section
          aria-labelledby="details-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="details-title" className="text-h3 font-semibold">
            Billing details
          </h2>
          <p className="mb-4 text-sm text-fg-muted">
            {o.profile
              ? `Invoices go to ${o.profile.legalName}, ${GST_STATES[o.profile.stateCode] ?? o.profile.stateCode}${o.profile.gstin ? ` (GSTIN ${o.profile.gstin})` : ''}.`
              : 'Needed before your first payment: they go on the GST invoice.'}
          </p>
          <BillingProfileForm
            action={saveBillingProfileAction.bind(null, slug)}
            initial={profile}
            canEdit={canPay}
          />
        </section>

        {canPay && !viaShopify && o.status !== 'trialing' && !o.cancelAtPeriodEnd && o.periodEnd ? (
          <CancelPlanForm action={cancelPlanAction.bind(null, slug)} until={day(o.periodEnd)} />
        ) : null}
      </main>
    </>
  );
}

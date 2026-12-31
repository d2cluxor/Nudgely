import type { Metadata } from 'next';
import Link from 'next/link';
import {
  DEFAULT_OUTCOME_TERMS,
  OUTCOME_CHANNEL_LABELS,
  OUTCOME_DISPUTE_REASONS,
  OUTCOME_FALLBACK_REASON_LABELS,
  OUTCOME_FALLBACK_STATE_LABELS,
  OUTCOME_LINE_LABELS,
  formatPaise,
  formatRateBp,
  istMonth,
  monthLabel,
} from '@nudgely/core';
import {
  listOutcomeDisputes,
  listOutcomeFallbacks,
  listOutcomeTerms,
  outcomeRevenue,
  type ConsoleOutcomePlan,
  type OutcomeDisputeStatus,
} from '@nudgely/db';
import { decideOutcomeDisputeAction, saveOutcomeTermsAction } from '@/app/outcome-actions';
import { Card, PageHead, fmtTime } from '@/components/admin-ui';
import {
  OutcomeDisputeDecisionForm,
  OutcomeTermsForm,
  type TermsFormValues,
} from '@/components/outcome-forms';
import { appPool } from '@/lib/db';
import { can, requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Outcome pricing' };
export const dynamic = 'force-dynamic';

const STATUS_LABEL: Record<OutcomeDisputeStatus, string> = {
  open: 'Open',
  accepted: 'Accepted (credit pending)',
  credited: 'Credited',
  rejected: 'Rejected',
};
const STATUSES = Object.keys(STATUS_LABEL) as OutcomeDisputeStatus[];
const CHANNELS = Object.entries(OUTCOME_CHANNEL_LABELS).map(([value, label]) => ({ value, label }));
const rupees = (minor: number) => String(minor / 100);
/** "2026-10" to "October 2026". */
const monthOf = (key: string) => monthLabel(istMonth(new Date(`${key}-15T00:00:00+05:30`)));

function formValues(p: ConsoleOutcomePlan): TermsFormValues {
  const t = p.terms ?? { ...DEFAULT_OUTCOME_TERMS, enabled: false };
  return {
    enabled: p.terms?.enabled ?? false,
    fixedFee: rupees(t.fixedFeeMinor),
    rate: String(t.rateBp / 100),
    cap: rupees(t.capMinor),
    minimum: rupees(t.minimumMinor),
    liftMode: t.liftModeAllowed,
    windowHours: String(t.rules.windowHours),
    channels: [...t.rules.channels],
    revenueMeasure: t.rules.revenueMeasure,
  };
}

/**
 * H5: outcome-based pricing in the console. Owners turn it on per plan and set the fee, rate,
 * cap and minimum; they see the revenue it brings and decide brands' disputed orders.
 */
export default async function OutcomePricingConsolePage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string }>;
}) {
  const sp = await searchParams;
  const { user, staff } = await requireStaff(['owner', 'developer', 'support']);
  const owner = can.seeRevenue(staff.level);
  const status = STATUSES.includes(sp.status as OutcomeDisputeStatus)
    ? (sp.status as OutcomeDisputeStatus)
    : sp.status === 'all'
      ? null
      : 'open';
  const [plans, revenue, disputes, fallbacks] = await Promise.all([
    listOutcomeTerms(appPool(), user.id),
    owner ? outcomeRevenue(appPool(), user.id) : Promise.resolve(null),
    listOutcomeDisputes(appPool(), user.id, status),
    listOutcomeFallbacks(appPool(), user.id),
  ]);

  return (
    <>
      <PageHead
        title="Outcome pricing"
        subtitle="Off unless you turn it on for a plan. Brands on it pay a lower fixed fee plus a share of the revenue our messages bring in, between a monthly minimum and cap. Brands already on it keep the terms they agreed to."
      />
      <div className="space-y-6 p-4 lg:p-8">
        {revenue ? (
          <Card className="space-y-3">
            <h2 className="text-h4 font-semibold">Revenue</h2>
            <p className="text-sm">
              {revenue.activeBrands} brands on outcome pricing · {revenue.openDisputes} open
              disputes · {revenue.unpaid} final statements unpaid
            </p>
            {revenue.months.length ? (
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-fg-muted">
                  <tr>
                    <th className="py-1 font-medium">Month</th>
                    <th className="py-1 font-medium">Brands</th>
                    <th className="py-1 font-medium">Revenue counted</th>
                    <th className="py-1 font-medium">Fees (before GST)</th>
                    <th className="py-1 font-medium">Credited</th>
                    <th className="py-1 font-medium">Final / paid</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {revenue.months.map((m) => (
                    <tr key={m.month}>
                      <td className="py-1">{monthOf(m.month)}</td>
                      <td className="py-1 tabular-nums">{m.brands}</td>
                      <td className="py-1 tabular-nums">{formatPaise(m.countedMinor)}</td>
                      <td className="py-1 tabular-nums">{formatPaise(m.feeMinor)}</td>
                      <td className="py-1 tabular-nums">{formatPaise(m.creditMinor)}</td>
                      <td className="py-1 tabular-nums">
                        {m.final} / {m.paid} of {m.statements}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="text-sm text-fg-muted">No statements yet.</p>
            )}
          </Card>
        ) : null}

        <Card className="space-y-3">
          <h2 className="text-h4 font-semibold" id="fallback-title">
            Billed by Nudgely instead of Shopify
          </h2>
          <p className="text-sm text-fg-muted">
            Shopify-billed months that Shopify could no longer charge (app uninstalled or charge
            cancelled before the usage charge). The part Shopify did not charge goes on a Nudgely
            GST invoice paid through the gateway; without billing details it waits until the brand
            adds them.
          </p>
          {fallbacks.length ? (
            <table className="w-full text-sm" data-testid="outcome-fallbacks">
              <thead className="text-left text-xs text-fg-muted">
                <tr>
                  <th className="py-1 font-medium">Brand</th>
                  <th className="py-1 font-medium">Month</th>
                  <th className="py-1 font-medium">Why</th>
                  <th className="py-1 font-medium">State</th>
                  <th className="py-1 font-medium">Invoice</th>
                  <th className="py-1 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {fallbacks.map((f) => (
                  <tr key={f.statementId}>
                    <td className="py-1">
                      <Link
                        href={`/admin/brands/${f.brand.id}`}
                        className="text-primary hover:underline"
                      >
                        {f.brand.name}
                      </Link>
                    </td>
                    <td className="py-1">{monthOf(f.month)}</td>
                    <td className="py-1">
                      {f.reason ? OUTCOME_FALLBACK_REASON_LABELS[f.reason] : '—'}
                    </td>
                    <td className="py-1">{OUTCOME_FALLBACK_STATE_LABELS[f.state]}</td>
                    <td className="py-1 tabular-nums">
                      {f.invoiceNumber
                        ? `${f.invoiceNumber} · ${formatPaise(f.invoiceTotalMinor ?? 0)}`
                        : '—'}
                      {f.overlapCreditMinor > 0 ? (
                        <span className="block text-xs text-fg-muted">
                          Overlapping fixed fee credited {formatPaise(f.overlapCreditMinor)}
                        </span>
                      ) : null}
                    </td>
                    <td className="py-1">
                      {f.status === 'paid'
                        ? `Paid ${fmtTime(f.paidAt)}`
                        : f.dueAt
                          ? `Due ${fmtTime(f.dueAt)}`
                          : 'Not issued yet'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="text-sm text-fg-muted">None so far.</p>
          )}
        </Card>

        <section className="space-y-3" aria-labelledby="terms-title">
          <h2 id="terms-title" className="text-h4 font-semibold">
            Terms per plan
          </h2>
          {!owner ? (
            <p className="text-sm text-fg-muted">Only owner-level staff can change terms.</p>
          ) : null}
          {plans.map((p) => (
            <Card key={p.planCode} className="space-y-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="font-semibold">
                  {p.planName}{' '}
                  <span className="font-normal text-fg-muted">
                    (flat {formatPaise(p.flatMonthlyMinor)} a month)
                  </span>
                </h3>
                <p className="text-xs text-fg-muted">
                  {p.terms?.enabled
                    ? `On: ${formatPaise(p.terms.fixedFeeMinor)} + ${formatRateBp(p.terms.rateBp)}`
                    : 'Off'}{' '}
                  · {p.enrolled} brands enrolled
                  {p.version ? ` · version ${p.version}, saved ${fmtTime(p.updatedAt)}` : ''}
                </p>
              </div>
              <OutcomeTermsForm
                action={saveOutcomeTermsAction.bind(null, p.planCode)}
                initial={formValues(p)}
                channels={CHANNELS}
                canEdit={owner}
              />
            </Card>
          ))}
        </section>

        <section className="space-y-3" aria-labelledby="disputes-title">
          <h2 id="disputes-title" className="text-h4 font-semibold">
            Disputed orders
          </h2>
          <nav className="flex flex-wrap gap-3 text-sm" aria-label="Filter">
            {STATUSES.map((s) => (
              <Link
                key={s}
                href={`/admin/outcome-pricing?status=${s}`}
                className={status === s ? 'font-semibold' : 'text-primary hover:underline'}
              >
                {STATUS_LABEL[s]}
              </Link>
            ))}
            <Link
              href="/admin/outcome-pricing?status=all"
              className={!status ? 'font-semibold' : 'text-primary hover:underline'}
            >
              All
            </Link>
          </nav>
          {disputes.length === 0 ? <p className="text-sm text-fg-muted">Nothing here.</p> : null}
          {disputes.map((d) => (
            <Card key={d.id} className="space-y-2">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="font-semibold">
                    {d.brand ? (
                      <Link href={`/admin/brands/${d.brand.id}`} className="hover:underline">
                        {d.brand.name}
                      </Link>
                    ) : (
                      'Brand'
                    )}{' '}
                    · {d.line?.orderNumber ?? 'Order'} · {d.month ? monthOf(d.month) : ''}
                  </p>
                  <p className="text-sm">
                    {OUTCOME_DISPUTE_REASONS[d.reason]}
                    {d.note ? `: “${d.note}”` : ''}
                  </p>
                  <p className="text-xs text-fg-muted">Flagged {fmtTime(d.raisedAt)}</p>
                </div>
                <span className="rounded-full bg-surface-2 px-2 py-0.5 text-xs">
                  {STATUS_LABEL[d.status]}
                </span>
              </div>
              {d.line ? (
                <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
                  <dt className="text-fg-muted">Counted</dt>
                  <dd className="tabular-nums">
                    {formatPaise(d.line.countedMinor)} ({OUTCOME_LINE_LABELS[d.line.status]})
                  </dd>
                  <dt className="text-fg-muted">Click</dt>
                  <dd>
                    {d.line.channel ?? '—'} at {fmtTime(d.line.clickAt)}, order{' '}
                    {fmtTime(d.line.placedAt)} · matched by {d.line.matchMethod ?? '—'}
                  </dd>
                  {d.line.orderNow ? (
                    <>
                      <dt className="text-fg-muted">Order now</dt>
                      <dd>
                        {d.line.orderNow.paymentMethod} ·{' '}
                        {d.line.orderNow.financialStatus ?? 'unknown'}
                        {d.line.orderNow.cancelled ? ' · cancelled' : ''}
                        {d.line.orderNow.returned ? ' · returned' : ''} · refunded ₹
                        {d.line.orderNow.refundedTotal}
                      </dd>
                    </>
                  ) : null}
                </dl>
              ) : null}
              {d.status === 'open' && owner ? (
                <OutcomeDisputeDecisionForm action={decideOutcomeDisputeAction.bind(null, d.id)} />
              ) : null}
              {d.status !== 'open' ? (
                <p className="text-sm text-fg-muted">
                  Decided {fmtTime(d.decidedAt)}
                  {d.creditMinor ? ` · credit ${formatPaise(d.creditMinor)} + GST` : ''}
                  {d.decisionNote ? ` · “${d.decisionNote}”` : ''}
                </p>
              ) : null}
            </Card>
          ))}
        </section>
      </div>
    </>
  );
}

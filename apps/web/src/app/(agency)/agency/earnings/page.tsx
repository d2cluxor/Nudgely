import type { Metadata } from 'next';
import { COMMISSION_MONTHS, PARTNER_TIER_INFO, PARTNER_TIERS, formatPaise } from '@nudgely/core';
import { agencyEarnings, agencyMarkupEarnings, myAgency } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireUser } from '@/lib/session';

export const metadata: Metadata = { title: 'Earnings' };

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const dateFmt = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

export default async function EarningsPage() {
  const user = await requireUser('/agency/earnings');
  const [agency, earnings, markup] = await Promise.all([
    myAgency(appPool(), user.id),
    agencyEarnings(appPool(), user.id),
    agencyMarkupEarnings(appPool(), user.id),
  ]);
  if (!agency) return null;
  return (
    <div className="space-y-8">
      <section aria-labelledby="earn-title">
        <h1 id="earn-title" className="text-h2 font-semibold">
          Earnings
        </h1>
        <p className="mt-1 max-w-3xl text-sm text-fg-muted">
          You earn your share of each plan payment (before GST) from a linked brand for its first{' '}
          {COMMISSION_MONTHS} months with you. Wallet top-ups and WhatsApp charges do not count.
          Nudgely pays by bank transfer and marks each payout here with its reference.
        </p>
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          <Box
            label="Waiting to be paid"
            value={inr.format(earnings.pending)}
            testId="earn-pending"
          />
          <Box label="Paid to you" value={inr.format(earnings.paid)} testId="earn-paid" />
          <Box label="Your share now" value={`${agency.ratePercent}%`} />
        </div>
      </section>

      <section aria-labelledby="markup-title">
        <h2 id="markup-title" className="text-h4 font-semibold">
          Your earnings from markup
        </h2>
        <p className="mt-1 max-w-3xl text-sm text-fg-muted">
          The plan markup and monthly fees your brands paid with their Nudgely plan (before GST),
          per brand and month. Nudgely pays these to you with the commission. The message markup
          column is an estimate from WhatsApp messages sent at your current message markup: Meta
          bills message fees to the brand, so you bill that part to the brand yourself.
        </p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <Box
            label="Markup waiting to be paid"
            value={formatPaise(markup.pendingMinor)}
            testId="markup-pending"
          />
          <Box label="Markup paid to you" value={formatPaise(markup.paidMinor)} />
        </div>
        {markup.months.length === 0 ? (
          <p className="mt-3 rounded-lg border border-dashed border-border-input bg-bg p-6 text-center text-sm text-fg-muted">
            Nothing yet. Set your prices under Pricing; markup appears the day after a brand pays.
          </p>
        ) : (
          <div className="mt-3 overflow-x-auto rounded-lg border border-border bg-bg">
            <table className="w-full min-w-[640px] text-left text-sm" data-testid="markup-months">
              <thead className="border-b border-border text-fg-muted">
                <tr>
                  {[
                    'Month',
                    'Brand',
                    'Collected by Nudgely',
                    'Waiting',
                    'Paid',
                    'Message markup (you bill)',
                  ].map((h) => (
                    <th key={h} scope="col" className="px-4 py-2.5 font-medium">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {markup.months.map((m) => (
                  <tr key={`${m.brandId}-${m.month}`}>
                    <td className="px-4 py-3">{m.month}</td>
                    <td className="px-4 py-3 font-medium">{m.brand}</td>
                    <td className="px-4 py-3 tabular-nums">{formatPaise(m.collectedMinor)}</td>
                    <td className="px-4 py-3 tabular-nums text-warning">
                      {formatPaise(m.pendingMinor)}
                    </td>
                    <td className="px-4 py-3 tabular-nums text-success">
                      {formatPaise(m.paidMinor)}
                    </td>
                    <td className="px-4 py-3 tabular-nums">
                      ≈ {formatPaise(m.messageMarkupMinor)}
                      <span className="block text-xs text-fg-subtle">{m.messages} messages</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section aria-labelledby="tiers-title" className="rounded-lg border border-border bg-bg p-5">
        <h2 id="tiers-title" className="text-h4 font-semibold">
          Partner tiers
        </h2>
        <ul className="mt-3 grid gap-3 sm:grid-cols-3">
          {PARTNER_TIERS.map((t) => {
            const info = PARTNER_TIER_INFO[t];
            const current = t === agency.tier;
            return (
              <li
                key={t}
                className={`rounded-lg border p-4 ${current ? 'border-primary bg-primary/5' : 'border-border'}`}
              >
                <p className="font-semibold">
                  {info.label}
                  {current ? <span className="ml-2 text-xs text-primary">You are here</span> : null}
                </p>
                <p className="text-h3 font-semibold">{info.ratePercent}%</p>
                <p className="text-sm text-fg-muted">
                  {info.minPaying === 0
                    ? 'From your first brand'
                    : `${info.minPaying}+ paying brands`}
                </p>
              </li>
            );
          })}
        </ul>
        {agency.rateOverride !== null ? (
          <p className="mt-3 text-sm text-fg-muted">
            Nudgely has agreed a custom share of {agency.rateOverride}% with you.
          </p>
        ) : null}
      </section>

      <section aria-labelledby="rows-title">
        <h2 id="rows-title" className="text-h4 font-semibold">
          Commission by invoice
        </h2>
        {earnings.rows.length === 0 ? (
          <p className="mt-3 rounded-lg border border-dashed border-border-input bg-bg p-6 text-center text-sm text-fg-muted">
            Nothing yet. Commission appears the day after a linked brand pays for its plan.
          </p>
        ) : (
          <div className="mt-3 overflow-x-auto rounded-lg border border-border bg-bg">
            <table className="w-full min-w-[640px] text-left text-sm" data-testid="earn-table">
              <thead className="border-b border-border text-fg-muted">
                <tr>
                  {['Brand', 'Invoice', 'Plan amount', 'Share', 'Commission', 'Status'].map((h) => (
                    <th key={h} scope="col" className="px-4 py-2.5 font-medium">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {earnings.rows.map((r) => (
                  <tr key={r.invoice}>
                    <td className="px-4 py-3 font-medium">{r.brand}</td>
                    <td className="px-4 py-3">
                      {r.invoice}
                      <span className="block text-xs text-fg-subtle">
                        Paid {dateFmt.format(new Date(r.invoicePaidAt))}
                      </span>
                    </td>
                    <td className="px-4 py-3 tabular-nums">{inr.format(r.base)}</td>
                    <td className="px-4 py-3 tabular-nums">{r.ratePercent}%</td>
                    <td className="px-4 py-3 font-medium tabular-nums">{inr.format(r.amount)}</td>
                    <td className="px-4 py-3">
                      {r.status === 'paid' ? (
                        <span className="text-success">
                          Paid{r.paidAt ? ` ${dateFmt.format(new Date(r.paidAt))}` : ''}
                          {r.reference ? (
                            <span className="block text-xs text-fg-subtle">Ref {r.reference}</span>
                          ) : null}
                        </span>
                      ) : r.status === 'void' ? (
                        <span className="text-fg-subtle">Cancelled</span>
                      ) : (
                        <span className="text-warning">Waiting</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function Box({ label, value, testId }: { label: string; value: string; testId?: string }) {
  return (
    <div className="rounded-lg border border-border bg-bg p-4">
      <p className="text-sm text-fg-muted">{label}</p>
      <p className="mt-1 text-h3 font-semibold tabular-nums" data-testid={testId}>
        {value}
      </p>
    </div>
  );
}

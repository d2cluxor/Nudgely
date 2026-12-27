import type { Metadata } from 'next';
import {
  MARKUP_FEE_MAX_INR,
  MARKUP_PERCENT_MAX,
  formatPaise,
  formatRateInr,
  markupPreview,
  type MarkupTerms,
} from '@nudgely/core';
import { agencyPricing, type AgencyPricing } from '@nudgely/db';
import {
  clearBrandMarkupAction,
  setBrandMarkupAction,
  setDefaultMarkupAction,
} from '@/app/agency-markup-actions';
import { ActionButton } from '@/components/forms';
import { PartnerForm, type PartnerField } from '@/components/partner-forms';
import { appPool } from '@/lib/db';
import { requireUser } from '@/lib/session';

export const metadata: Metadata = { title: 'Pricing' };

const dateFmt = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'Asia/Kolkata',
});

const termsText = (t: MarkupTerms) =>
  `${t.planPercent}% on plans · ${t.messagePercent}% on messages · ${formatPaise(Math.round(t.monthlyFeeInr * 100))} a month`;

function fields(t: MarkupTerms): PartnerField[] {
  return [
    {
      kind: 'number',
      name: 'planPercent',
      label: 'Markup on plan price (%)',
      defaultValue: String(t.planPercent),
      step: '0.01',
      hint: `0 to ${MARKUP_PERCENT_MAX}%`,
    },
    {
      kind: 'number',
      name: 'messagePercent',
      label: 'Markup on WhatsApp message charges (%)',
      defaultValue: String(t.messagePercent),
      step: '0.01',
      hint: `0 to ${MARKUP_PERCENT_MAX}%`,
    },
    {
      kind: 'number',
      name: 'monthlyFeeInr',
      label: 'Fixed fee per brand per month (₹)',
      defaultValue: String(t.monthlyFeeInr),
      step: '0.01',
      hint: `₹0 to ₹${MARKUP_FEE_MAX_INR.toLocaleString('en-IN')}; twelve months on a yearly plan`,
    },
  ];
}

/** "Brand pays ₹X for Growth (monthly), ₹Z per marketing message." */
function brandPreview(pricing: AgencyPricing, b: AgencyPricing['brands'][number]): string {
  const p = markupPreview(pricing.plans, b.effective);
  const paid = p.plans.find((x) => x.code === b.planCode);
  const plan = paid ?? p.plans.find((x) => x.code === 'growth') ?? p.plans[0];
  const interval = paid && b.interval === 'year' ? 'year' : 'month';
  const price = plan ? (interval === 'year' ? plan.year : plan.month) : null;
  const rate = formatRateInr(p.messages.marketing.rateInr);
  if (!plan || !price) return `Brand pays ${rate} per marketing message.`;
  return `${paid ? 'Pays' : 'Would pay'} ${formatPaise(price.totalMinor)} for ${plan.name} (${
    interval === 'year' ? 'yearly' : 'monthly'
  }), ${rate} per marketing message.`;
}

export default async function AgencyPricingPage() {
  const user = await requireUser('/agency/pricing');
  const pricing = await agencyPricing(appPool(), user.id);
  const preview = markupPreview(pricing.plans, pricing.defaults);
  return (
    <div className="space-y-8">
      <section aria-labelledby="pricing-title">
        <h1 id="pricing-title" className="text-h2 font-semibold">
          Pricing for your brands
        </h1>
        <p className="mt-1 max-w-3xl text-sm text-fg-muted">
          Add your own markup to Nudgely&rsquo;s prices. Your brands see only the final prices, on
          their billing page and in cost estimates; they never see Nudgely&rsquo;s price or your
          markup. Brands pay Nudgely the plan price with your markup and monthly fee, and Nudgely
          pays that part to you (see Earnings). Meta bills WhatsApp message fees to the brand
          directly, so Nudgely cannot collect the message markup: it only changes the estimates your
          brands see, and you bill it to them yourself. All amounts are before GST.
        </p>
      </section>

      <section
        aria-labelledby="default-title"
        className="rounded-lg border border-border bg-bg p-5"
      >
        <h2 id="default-title" className="text-h4 font-semibold">
          Default for all your brands
        </h2>
        <p className="mt-1 text-sm text-fg-muted" data-testid="markup-default">
          {termsText(pricing.defaults)}
          {pricing.defaults.updatedAt
            ? ` · changed ${dateFmt.format(new Date(pricing.defaults.updatedAt))}`
            : ''}
        </p>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[560px] text-left text-sm" data-testid="markup-preview">
            <thead className="border-b border-border text-fg-muted">
              <tr>
                {['Plan', 'Nudgely price', 'Your markup', 'Monthly fee', 'Brand pays'].map((h) => (
                  <th key={h} scope="col" className="px-3 py-2 font-medium">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {preview.plans.flatMap((p) =>
                (['month', 'year'] as const).map((iv) => {
                  const x = iv === 'year' ? p.year : p.month;
                  if (!x) return null;
                  return (
                    <tr key={`${p.code}-${iv}`}>
                      <td className="px-3 py-2">
                        {p.name}{' '}
                        <span className="text-fg-subtle">
                          ({iv === 'year' ? 'yearly' : 'monthly'})
                        </span>
                      </td>
                      <td className="px-3 py-2 tabular-nums">{formatPaise(x.baseMinor)}</td>
                      <td className="px-3 py-2 tabular-nums">{formatPaise(x.markupMinor)}</td>
                      <td className="px-3 py-2 tabular-nums">{formatPaise(x.feeMinor)}</td>
                      <td className="px-3 py-2 font-semibold tabular-nums">
                        {formatPaise(x.totalMinor)}
                      </td>
                    </tr>
                  );
                }),
              )}
              {(['marketing', 'utility', 'authentication'] as const).map((c) => (
                <tr key={c}>
                  <td className="px-3 py-2">Per {c} message (estimate)</td>
                  <td className="px-3 py-2 tabular-nums">
                    {formatRateInr(preview.messages[c].baseRateInr)}
                  </td>
                  <td className="px-3 py-2 text-fg-subtle" colSpan={2}>
                    {pricing.defaults.messagePercent}%
                  </td>
                  <td className="px-3 py-2 font-semibold tabular-nums">
                    {formatRateInr(preview.messages[c].rateInr)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {pricing.canEdit ? (
          <div className="mt-4 border-t border-border pt-4">
            <PartnerForm
              action={setDefaultMarkupAction}
              fields={fields(pricing.defaults)}
              submit="Save default"
              ok="Saved. Brands without their own price see it now."
              testId="markup-default-form"
            />
          </div>
        ) : (
          <p className="mt-3 text-sm text-fg-subtle">Only the agency owner can change prices.</p>
        )}
      </section>

      <section aria-labelledby="brands-title">
        <h2 id="brands-title" className="text-h4 font-semibold">
          Per brand
        </h2>
        {pricing.brands.length === 0 ? (
          <p className="mt-3 rounded-lg border border-dashed border-border-input bg-bg p-6 text-center text-sm text-fg-muted">
            No client brands yet.
          </p>
        ) : (
          <ul
            className="mt-3 divide-y divide-border rounded-lg border border-border bg-bg"
            data-testid="markup-brands"
          >
            {pricing.brands.map((b) => (
              <li key={b.id} className="space-y-2 p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <p className="font-medium">{b.name}</p>
                    <p className="text-sm text-fg-muted">
                      {b.override ? 'Own price: ' : 'Default: '}
                      {termsText(b.effective)}
                    </p>
                    <p className="text-sm">{brandPreview(pricing, b)}</p>
                  </div>
                  {pricing.canEdit && b.override ? (
                    <ActionButton
                      action={clearBrandMarkupAction.bind(null, b.id)}
                      label="Use the default"
                      confirmText={`Use your default markup for ${b.name}?`}
                    />
                  ) : null}
                </div>
                {pricing.canEdit ? (
                  <details>
                    <summary className="cursor-pointer text-sm font-medium text-primary">
                      {b.override ? 'Change this brand’s price' : 'Set a price for this brand'}
                    </summary>
                    <div className="mt-3">
                      <PartnerForm
                        action={setBrandMarkupAction.bind(null, b.id)}
                        fields={fields(b.effective)}
                        submit="Save for this brand"
                        ok="Saved."
                      />
                    </div>
                  </details>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      {pricing.log.length ? (
        <section aria-labelledby="log-title">
          <h2 id="log-title" className="text-h4 font-semibold">
            Changes
          </h2>
          <ul className="mt-3 space-y-1 text-sm text-fg-muted" data-testid="markup-log">
            {pricing.log.map((l, i) => (
              <li key={`${l.at}-${i}`}>
                {dateFmt.format(new Date(l.at))} · {l.by ?? 'Someone'} ·{' '}
                {l.action === 'markup.default'
                  ? 'default'
                  : l.action === 'markup.payout'
                    ? 'Nudgely recorded a payout'
                    : l.action === 'markup.brand_cleared'
                      ? `${l.brand ?? 'brand'} back to default`
                      : (l.brand ?? 'brand')}
                {l.after && 'planPercent' in l.after
                  ? `: ${termsText(l.after as MarkupTerms)}`
                  : ''}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

import { ShoppingBag } from 'lucide-react';
import { formatPaise, shopifyBillingTestMode } from '@nudgely/core';
import type { BillingOverview, ShopifyBillingState } from '@nudgely/db';
import {
  cancelShopifyBillingAction,
  startShopifyBillingAction,
} from '@/app/shopify-billing-actions';
import { ShopifyCancelForm, ShopifyPlanForm } from './shopify-billing-forms';

const day = (d: Date) =>
  new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' }).format(d);

/**
 * Billing page: pay for the plan through the brand's Shopify bill (only when the workspace is
 * linked to a Shopify store). Shows which way the plan is paid now.
 */
export function ShopifyBillingCard({
  slug,
  state,
  overview,
  canPay,
}: {
  slug: string;
  state: ShopifyBillingState;
  overview: BillingOverview;
  canPay: boolean;
}) {
  if (!state.shop) return null;
  const active = state.active;
  const test = active?.test ?? shopifyBillingTestMode(process.env);
  const plans = overview.plans
    .filter((p) => state.prices[p.code])
    .map((p) => ({
      code: p.code,
      name: p.name,
      price: formatPaise(Math.round(state.prices[p.code]! * 100)),
      current: active?.planCode === p.code,
    }));
  return (
    <section
      id="shopify-billing"
      aria-labelledby="shopify-billing-title"
      className="rounded-lg border border-border bg-surface p-5"
      data-testid="shopify-billing"
    >
      <div className="mb-3 flex items-center gap-3">
        <span className="grid size-10 place-items-center rounded-full bg-gradient-to-br from-[#95bf47] to-[#5e8e3e] text-white">
          <ShoppingBag aria-hidden className="size-5" />
        </span>
        <div>
          <h2 id="shopify-billing-title" className="text-h3 font-semibold">
            Pay through Shopify
          </h2>
          <p className="text-sm text-fg-muted" data-testid="billing-method">
            {overview.channel === 'shopify'
              ? `Your plan is paid on the Shopify bill of ${state.shop}.`
              : `Your plan is paid to Nudgely directly. You can pay on the Shopify bill of ${state.shop} instead.`}
          </p>
        </div>
      </div>
      {active ? (
        <p className="mb-3 rounded-md bg-surface-2 p-3 text-sm" data-testid="shopify-active">
          {active.planName} plan, {formatPaise(active.amountMinor)} every 30 days
          {active.currentPeriodEnd
            ? `, next Shopify bill around ${day(active.currentPeriodEnd)}`
            : ''}
          .
          {active.status === 'frozen'
            ? ' Shopify has paused this charge because the store’s Shopify bill is unpaid.'
            : ''}
          {active.test ? ' Test charge: no money moves.' : ''}
        </p>
      ) : null}
      {state.pending?.confirmationUrl ? (
        <p className="mb-3 rounded-md bg-info-bg p-3 text-sm" data-testid="shopify-pending">
          Waiting for you to approve the {state.pending.planName} plan in Shopify.{' '}
          <a href={state.pending.confirmationUrl} className="font-medium text-primary underline">
            Open the approval page
          </a>
        </p>
      ) : null}
      <p className="mb-3 text-sm text-fg-muted">
        Monthly plans only, billed by Shopify every 30 days at the prices below. Shopify sends the
        invoice; changing plan replaces the current charge.
        {test ? ' This server makes test charges.' : ''}
      </p>
      {canPay ? (
        <div className="space-y-3">
          <ShopifyPlanForm
            action={startShopifyBillingAction.bind(null, slug)}
            plans={plans}
            disabled={false}
          />
          {active ? (
            <ShopifyCancelForm
              action={cancelShopifyBillingAction.bind(null, slug)}
              until={overview.periodEnd ? day(overview.periodEnd) : null}
            />
          ) : null}
        </div>
      ) : (
        <p className="text-sm text-fg-muted">
          Only the workspace owner can change how the plan is paid.
        </p>
      )}
    </section>
  );
}

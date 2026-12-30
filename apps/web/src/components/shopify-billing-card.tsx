import { ShoppingBag } from 'lucide-react';
import { formatPaise, shopifyBillingTestMode, shopifyPricingMode } from '@nudgely/core';
import type { BillingOverview, ShopifyBillingState } from '@nudgely/db';
import {
  cancelShopifyBillingAction,
  openShopifyPlansAction,
  startShopifyBillingAction,
} from '@/app/shopify-billing-actions';
import { ActionButton } from './forms';
import { ShopifyCancelForm, ShopifyPlanForm } from './shopify-billing-forms';

/** Managed pricing plans are priced in USD by Shopify; our own charges are INR. */
const money = (minor: number, currency: string) =>
  currency === 'INR'
    ? formatPaise(minor)
    : `${currency} ${(minor / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;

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
  const managed = shopifyPricingMode(process.env) === 'managed';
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
          {active.planName} plan, {money(active.amountMinor, active.currency)} every 30 days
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
      {managed ? (
        <>
          <p className="mb-3 text-sm text-fg-muted">
            Choose, change or cancel your plan on Shopify’s plan page. Shopify bills it with your
            store’s Shopify bill and sends the invoice. Back here, press Check my Shopify plan if
            the new plan does not show within a few minutes.
          </p>
          {canPay ? (
            <div className="flex flex-wrap items-center gap-2" data-testid="shopify-managed">
              <ActionButton
                action={openShopifyPlansAction.bind(null, slug)}
                label="Choose a plan on Shopify"
              />
              <a
                href={`/w/${slug}/settings/billing/shopify-return`}
                className="min-h-9 rounded-md px-3 py-2 text-sm font-medium text-primary hover:bg-surface-2"
              >
                Check my Shopify plan
              </a>
            </div>
          ) : (
            <p className="text-sm text-fg-muted">
              Only the workspace owner can change how the plan is paid.
            </p>
          )}
        </>
      ) : null}
      {!managed ? (
        <p className="mb-3 text-sm text-fg-muted">
          Monthly plans only, billed by Shopify every 30 days at the prices below. Shopify sends the
          invoice; changing plan replaces the current charge.
          {test ? ' This server makes test charges.' : ''}
        </p>
      ) : null}
      {managed ? null : canPay ? (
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

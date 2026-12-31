'use client';

import { useActionState, useState } from 'react';
import { SHOPIFY_OUTCOME_OPT_OUT_NOTE } from '@nudgely/core';
import type { FormState } from '@/app/actions';
import { Alerts, areaCls, btnPrimary, inputCls, stateKey } from './security-forms';

// Forms for H5 outcome-based pricing: opt in / out, flag an order, pay a statement, and the
// console's terms and dispute decisions.

type Action = (prev: FormState, form: FormData) => Promise<FormState>;
type Plain = () => Promise<FormState>;

const btnSecondary =
  'inline-flex min-h-10 items-center rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2 disabled:opacity-60';

export function OutcomeOptInForm({
  action,
  planCode,
  planName,
  liftModeAllowed,
  holdoutReady,
  holdoutNote,
  shopify = false,
}: {
  action: Action;
  planCode: string;
  planName: string;
  liftModeAllowed: boolean;
  holdoutReady: boolean;
  holdoutNote: string;
  /** Paid through Shopify: the button opens Shopify's approval page. */
  shopify?: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [mode, setMode] = useState<'attributed' | 'lift'>('attributed');
  return (
    <form action={formAction} key={stateKey(state)} className="space-y-3">
      <input type="hidden" name="plan" value={planCode} />
      {liftModeAllowed ? (
        <fieldset className="space-y-1 text-sm">
          <legend className="font-medium">What the percentage applies to</legend>
          <label className="flex items-start gap-2">
            <input
              type="radio"
              name="mode"
              value="attributed"
              checked={mode === 'attributed'}
              onChange={() => setMode('attributed')}
              className="mt-1"
            />
            <span>All counted revenue (simplest)</span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="radio"
              name="mode"
              value="lift"
              checked={mode === 'lift'}
              onChange={() => setMode('lift')}
              className="mt-1"
            />
            <span>
              Only the extra revenue your holdout group shows (pay only for lift).{' '}
              <span className="text-fg-muted">{holdoutNote}</span>
            </span>
          </label>
          {mode === 'lift' ? (
            <label className="ml-6 flex items-start gap-2">
              <input type="checkbox" name="lift_fallback" className="mt-1" />
              <span>
                In months when the holdout does not have enough data, charge the percentage on all
                counted revenue.{' '}
                <span className="text-fg-muted">
                  If you leave this off, those months cost only the fixed fee (and the minimum).
                  {holdoutReady ? '' : ' Your holdout is not ready yet.'}
                </span>
              </span>
            </label>
          ) : null}
        </fieldset>
      ) : (
        <input type="hidden" name="mode" value="attributed" />
      )}
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" name="accept" required className="mt-1" />
        <span>
          I have read how orders are counted for the {planName} outcome plan and agree to be billed
          this way from {shopify ? 'the day I approve it on Shopify' : 'today'}.
          {shopify
            ? ' I understand Shopify bills the fixed fee every 30 days while the statement runs by calendar month, so amounts can differ slightly month to month, and that after switching back Shopify may bill one more fixed fee before the final month is settled (taken off the final charge where possible).'
            : ''}
        </span>
      </label>
      <Alerts state={state} ok="Done. You are on outcome pricing from today." />
      <button type="submit" disabled={pending} className={btnPrimary}>
        {shopify ? 'Approve on Shopify' : 'Switch to outcome pricing'}
      </button>
    </form>
  );
}

export function OutcomeOptOutForm({
  action,
  shopify,
}: {
  action: Plain;
  /** pending: drop a Shopify approval not given yet; active: an outcome plan billed by Shopify. */
  shopify?: 'pending' | 'active';
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [sure, setSure] = useState(false);
  if (shopify === 'pending')
    return (
      <form action={formAction} className="space-y-2">
        <Alerts state={state} />
        <button type="submit" disabled={pending} className={btnSecondary}>
          Cancel this request
        </button>
      </form>
    );
  return (
    <form action={formAction} className="space-y-2">
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          checked={sure}
          onChange={(e) => setSure(e.target.checked)}
          className="mt-1"
        />
        <span>
          Switch back to the flat plan from today. This month&apos;s statement covers the days up to
          today, and you pay for the flat plan from today.
          {shopify === 'active'
            ? ` ${SHOPIFY_OUTCOME_OPT_OUT_NOTE} Until then, pay for the flat plan directly.`
            : ''}
        </span>
      </label>
      <Alerts state={state} />
      <button type="submit" disabled={pending || !sure} className={btnSecondary}>
        Switch back to a flat plan
      </button>
    </form>
  );
}

export function OutcomeDisputeForm({
  action,
  reasons,
}: {
  action: Action;
  reasons: Array<{ value: string; label: string }>;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  if (state.ok) return <p className="text-xs text-success">Flagged. We will check it.</p>;
  return (
    <details>
      <summary className="cursor-pointer text-xs font-medium text-primary">Flag this order</summary>
      <form action={formAction} key={stateKey(state)} className="mt-2 space-y-2">
        <label className="block text-xs font-medium">
          Why should it not count?
          <select
            name="reason"
            required
            defaultValue={state.values?.reason ?? ''}
            className={inputCls}
          >
            <option value="" disabled>
              Choose a reason
            </option>
            {reasons.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-xs font-medium">
          Details <span className="font-normal text-fg-muted">(needed for “Something else”)</span>
          <textarea
            name="note"
            rows={2}
            maxLength={1000}
            defaultValue={state.values?.note}
            className={areaCls}
          />
        </label>
        <Alerts state={state} />
        <button type="submit" disabled={pending} className={btnSecondary}>
          Send to Nudgely
        </button>
      </form>
    </details>
  );
}

export function OutcomePayForm({ action, label }: { action: Plain; label: string }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-2">
      <Alerts state={state} ok="Paid with your credit." />
      <button type="submit" disabled={pending} className={btnPrimary}>
        {label}
      </button>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Console
// ---------------------------------------------------------------------------
export interface TermsFormValues {
  enabled: boolean;
  fixedFee: string;
  rate: string;
  cap: string;
  minimum: string;
  liftMode: boolean;
  windowHours: string;
  channels: string[];
  revenueMeasure: 'subtotal' | 'order_total';
}

export function OutcomeTermsForm({
  action,
  initial,
  channels,
  canEdit,
}: {
  action: Action;
  initial: TermsFormValues;
  channels: Array<{ value: string; label: string }>;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.values;
  return (
    <form action={formAction} key={stateKey(state)} className="space-y-3">
      <fieldset disabled={!canEdit} className="space-y-3">
        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" name="enabled" defaultChecked={initial.enabled} />
          Offer outcome pricing on this plan
        </label>
        <div className="grid gap-3 sm:grid-cols-4">
          <label className="block text-sm font-medium">
            Fixed fee a month (₹)
            <input
              name="fixed_fee"
              inputMode="decimal"
              required
              defaultValue={v?.fixed_fee ?? initial.fixedFee}
              className={inputCls}
            />
          </label>
          <label className="block text-sm font-medium">
            Percentage of revenue (%)
            <input
              name="rate"
              inputMode="decimal"
              required
              defaultValue={v?.rate ?? initial.rate}
              className={inputCls}
            />
          </label>
          <label className="block text-sm font-medium">
            Monthly cap (₹)
            <input
              name="cap"
              inputMode="decimal"
              required
              defaultValue={v?.cap ?? initial.cap}
              className={inputCls}
            />
          </label>
          <label className="block text-sm font-medium">
            Monthly minimum (₹)
            <input
              name="minimum"
              inputMode="decimal"
              required
              defaultValue={v?.minimum ?? initial.minimum}
              className={inputCls}
            />
          </label>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="block text-sm font-medium">
            Click window (hours)
            <input
              name="window_hours"
              inputMode="numeric"
              required
              defaultValue={v?.window_hours ?? initial.windowHours}
              className={inputCls}
            />
          </label>
          <label className="block text-sm font-medium">
            Revenue counted
            <select
              name="revenue_measure"
              defaultValue={v?.revenue_measure ?? initial.revenueMeasure}
              className={inputCls}
            >
              <option value="subtotal">After discounts, without shipping and tax</option>
              <option value="order_total">Full order total</option>
            </select>
          </label>
          <fieldset className="text-sm">
            <legend className="font-medium">Channels that count</legend>
            <div className="mt-1 flex flex-wrap gap-3">
              {channels.map((c) => (
                <label key={c.value} className="flex items-center gap-1">
                  <input
                    type="checkbox"
                    name="channels"
                    value={c.value}
                    defaultChecked={initial.channels.includes(c.value)}
                  />
                  {c.label}
                </label>
              ))}
            </div>
          </fieldset>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="lift_mode" defaultChecked={initial.liftMode} />
          Let brands choose “pay only for lift” (needs their account holdout)
        </label>
        <label className="block text-sm font-medium">
          Why this change <span className="font-normal text-fg-muted">(audit log)</span>
          <input name="reason" maxLength={300} defaultValue={v?.reason} className={inputCls} />
        </label>
        <Alerts
          state={state}
          ok="Saved. Brands that opt in from now get these terms; enrolled brands keep theirs."
        />
        {canEdit ? (
          <button type="submit" disabled={pending} className={btnPrimary}>
            Save terms
          </button>
        ) : null}
      </fieldset>
    </form>
  );
}

export function OutcomeDisputeDecisionForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} key={stateKey(state)} className="space-y-2">
      <label className="block text-sm font-medium">
        Note for the brand <span className="font-normal text-fg-muted">(needed to reject)</span>
        <input
          name="note"
          maxLength={1000}
          defaultValue={state.values?.note}
          className={inputCls}
        />
      </label>
      <Alerts state={state} ok="Done." />
      <div className="flex gap-2">
        <button
          type="submit"
          name="decision"
          value="accept"
          disabled={pending}
          className={btnPrimary}
        >
          Accept and credit
        </button>
        <button
          type="submit"
          name="decision"
          value="reject"
          disabled={pending}
          className={btnSecondary}
        >
          Reject
        </button>
      </div>
    </form>
  );
}

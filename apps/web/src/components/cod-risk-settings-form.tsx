'use client';

import { useActionState } from 'react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

export interface CodRiskSettingsValues {
  enabled: boolean;
  mediumAt: number;
  highAt: number;
  rtoTags: string[];
  shopifyTags: boolean;
}

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs disabled:opacity-70';

export function CodRiskSettingsForm({
  action,
  current,
  canEdit,
  tag,
}: {
  action: Action;
  current: CodRiskSettingsValues;
  canEdit: boolean;
  /** The Shopify tag written to high-risk orders. */
  tag: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.values;
  // React resets the form after an action; key it on the saved values so defaults refresh.
  const enabled = v ? v.enabled === 'on' : current.enabled;
  const shopifyTags = v ? v.shopifyTags === 'on' : current.shopifyTags;
  const mediumAt = v?.mediumAt ?? String(current.mediumAt);
  const highAt = v?.highAt ?? String(current.highAt);
  const rtoTags = v?.rtoTags ?? current.rtoTags.join(', ');
  return (
    <form
      action={formAction}
      key={JSON.stringify(v ?? null)}
      className="space-y-4"
      aria-label="COD risk settings"
    >
      <label className="flex items-start gap-3 rounded-lg border border-border bg-bg p-4">
        <input
          type="checkbox"
          name="enabled"
          defaultChecked={enabled}
          disabled={!canEdit}
          className="mt-1 size-5 accent-[var(--color-primary)]"
        />
        <span>
          <span className="block font-medium">Score new COD orders for RTO risk</span>
          <span className="block text-sm text-fg-muted">
            Every new cash-on-delivery order gets a score from your own store&apos;s history. The
            address check runs either way.
          </span>
        </span>
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="cod-risk-medium" className="block text-sm font-medium">
            Medium risk from score
          </label>
          <input
            id="cod-risk-medium"
            data-testid="cod-risk-medium"
            name="mediumAt"
            type="number"
            inputMode="numeric"
            min={1}
            max={99}
            step={1}
            required
            disabled={!canEdit}
            defaultValue={mediumAt}
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor="cod-risk-high" className="block text-sm font-medium">
            High risk from score
          </label>
          <input
            id="cod-risk-high"
            data-testid="cod-risk-high"
            name="highAt"
            type="number"
            inputMode="numeric"
            min={2}
            max={100}
            step={1}
            required
            disabled={!canEdit}
            defaultValue={highAt}
            className={inputCls}
          />
        </div>
      </div>
      <p className="-mt-2 text-sm text-fg-muted">
        Scores go from 0 to 100. Below the medium score an order is low risk.
      </p>
      <div>
        <label htmlFor="cod-risk-tags" className="block text-sm font-medium">
          RTO tags
        </label>
        <input
          id="cod-risk-tags"
          data-testid="cod-risk-tags"
          name="rtoTags"
          type="text"
          disabled={!canEdit}
          defaultValue={rtoTags}
          aria-describedby="cod-risk-tags-help"
          className={inputCls}
        />
        <p id="cod-risk-tags-help" className="mt-1 text-sm text-fg-muted">
          Separate with commas. If your team tags returned orders in Shopify (for example
          &ldquo;RTO&rdquo;), we count those orders as returned. Failed deliveries from Shopify and
          Shiprocket count too.
        </p>
      </div>
      <label className="flex items-start gap-3">
        <input
          type="checkbox"
          name="shopifyTags"
          defaultChecked={shopifyTags}
          disabled={!canEdit}
          className="mt-1 size-5 accent-[var(--color-primary)]"
        />
        <span>
          <span className="block font-medium">
            Tag high-risk orders in Shopify (<code className="font-mono text-sm">{tag}</code>)
          </span>
          <span className="block text-sm text-fg-muted">
            So your team can see them in the Shopify orders list before shipping.
          </span>
        </span>
      </label>
      <div data-testid="cod-risk-status" aria-live="polite">
        {state.error ? (
          <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
            {state.error}
          </p>
        ) : state.ok && v?.result ? (
          <p role="status" className="text-sm text-success">
            {v.result}
          </p>
        ) : null}
      </div>
      {canEdit ? (
        <button
          type="submit"
          data-testid="cod-risk-save"
          disabled={pending}
          className="min-h-11 rounded-md border border-border-input px-4 font-medium hover:bg-surface-2 disabled:opacity-60"
        >
          {pending ? 'Saving…' : 'Save'}
        </button>
      ) : (
        <p className="text-sm text-fg-muted">
          Your role can see these settings but not change them.
        </p>
      )}
    </form>
  );
}

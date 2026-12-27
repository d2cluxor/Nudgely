'use client';

import { useActionState } from 'react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const primaryBtn =
  'inline-flex min-h-11 items-center justify-center rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60';
const secondaryBtn =
  'inline-flex min-h-11 items-center justify-center rounded-md border border-border-input bg-surface px-4 font-medium hover:bg-surface-2 disabled:opacity-60';

export interface ShopifyPlanOption {
  code: string;
  name: string;
  price: string;
  current: boolean;
}

/** One button per plan; the chosen plan goes to Shopify's approval page. */
export function ShopifyPlanForm({
  action,
  plans,
  disabled,
}: {
  action: Action;
  plans: ShopifyPlanOption[];
  disabled: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-3" data-testid="shopify-plan-form">
      <div className="flex flex-wrap gap-2">
        {plans.map((p) => (
          <button
            key={p.code}
            type="submit"
            name="plan"
            value={p.code}
            disabled={disabled || pending || p.current}
            className={p.current ? secondaryBtn : primaryBtn}
          >
            {p.current ? `${p.name} (current)` : `${p.name} · ${p.price}/30 days`}
          </button>
        ))}
      </div>
      {pending ? <p className="text-sm text-fg-muted">Opening Shopify…</p> : null}
      {state.error ? (
        <p
          role="alert"
          className="rounded-md border border-danger bg-danger-bg p-3 text-sm text-danger"
        >
          {state.error}
        </p>
      ) : null}
    </form>
  );
}

export function ShopifyCancelForm({
  action,
  until,
}: {
  action: () => Promise<FormState>;
  until: string | null;
}) {
  const [state, formAction, pending] = useActionState(async () => action(), {});
  return (
    <form
      action={formAction}
      onSubmit={(e) => {
        if (
          !window.confirm(
            `Stop paying through Shopify? Your plan keeps working${until ? ` until ${until}` : ''}, then sending pauses unless you pay another way.`,
          )
        )
          e.preventDefault();
      }}
    >
      <button type="submit" disabled={pending} className={`${secondaryBtn} text-danger`}>
        {pending ? 'Please wait…' : 'Stop paying through Shopify'}
      </button>
      {state.error ? (
        <span role="alert" className="ml-2 text-sm text-danger">
          {state.error}
        </span>
      ) : null}
      {state.ok ? (
        <span role="status" className="ml-2 text-sm">
          Cancelled in Shopify.
        </span>
      ) : null}
    </form>
  );
}

'use client';

import { useActionState, useState, useTransition } from 'react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 font-mono text-sm shadow-xs';

/** Key id + key secret. The secret field is never filled back in. */
export function ConnectRazorpayForm({ action, replacing }: { action: Action; replacing: boolean }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-4" autoComplete="off">
      {state.error ? (
        <p role="alert" className="rounded-md border border-danger bg-danger-bg p-3 text-sm">
          {state.error}
        </p>
      ) : null}
      {state.ok ? (
        <p role="status" className="rounded-md border border-success bg-success-bg p-3 text-sm">
          Razorpay is connected. New payment links go through your Razorpay account.
        </p>
      ) : null}
      <label className="block text-sm font-medium">
        Key id
        <input
          name="key_id"
          required
          placeholder="rzp_live_…"
          defaultValue={state.values?.key_id ?? ''}
          className={inputCls}
          spellCheck={false}
        />
      </label>
      <label className="block text-sm font-medium">
        Key secret
        <input
          name="key_secret"
          type="password"
          required
          className={inputCls}
          spellCheck={false}
          autoComplete="new-password"
        />
        <span className="mt-1 block font-normal text-fg-muted">
          Stored encrypted. Nobody, including you, can see it here again.
        </span>
      </label>
      <button
        type="submit"
        disabled={pending}
        className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-60"
      >
        {pending ? 'Checking with Razorpay…' : replacing ? 'Replace keys' : 'Connect Razorpay'}
      </button>
    </form>
  );
}

export function DisconnectGatewayButton({ action }: { action: () => Promise<FormState> }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <div>
      <button
        type="button"
        disabled={pending}
        onClick={() => {
          if (
            !window.confirm(
              'Disconnect Razorpay? New payment links become test links. Links already sent keep working until they expire.',
            )
          )
            return;
          start(async () => {
            const r = await action();
            setError(r.error ?? null);
          });
        }}
        className="inline-flex min-h-9 items-center rounded-md border border-border px-3 text-sm hover:bg-surface-2 disabled:opacity-60"
      >
        {pending ? 'Disconnecting…' : 'Disconnect'}
      </button>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

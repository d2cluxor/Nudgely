'use client';

import { useActionState } from 'react';
import type { FormState } from '@/app/actions';

/** "Work out again" button for Audience → Predictions, with a status line for the result. */
export function PredictionsRecalcButton({
  action,
  label,
}: {
  action: (prev: FormState) => Promise<FormState>;
  label: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="flex flex-col items-end gap-1">
      <button
        type="submit"
        disabled={pending}
        data-testid="predictions-recalc"
        className="min-h-11 rounded-md bg-primary px-4 text-sm font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-60"
      >
        {pending ? 'Working it out…' : label}
      </button>
      <p
        data-testid="predictions-status"
        role={state.error ? 'alert' : 'status'}
        className={`text-sm ${state.error ? 'text-danger' : 'text-success'}`}
      >
        {state.error ?? (state.ok ? 'Predictions updated.' : '')}
      </p>
    </form>
  );
}

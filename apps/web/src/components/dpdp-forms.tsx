'use client';

import { useActionState } from 'react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

/**
 * One form for the DPDP pages (F5): the fields are passed in from the server page; this shows
 * the pending state, the error and the result. `once` hides the form after success (for example
 * a secret shown only once).
 */
export function DpdpForm({
  action,
  label,
  submit,
  children,
  once = false,
  danger = false,
  className = 'space-y-3',
}: {
  action: Action;
  label: string;
  submit: string;
  children?: React.ReactNode;
  once?: boolean;
  danger?: boolean;
  className?: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const result = state.ok && state.values?.result;
  const secret = state.ok && state.values?.secret;
  if (once && state.ok)
    return (
      <div role="status" className="space-y-2 rounded-md bg-success-bg p-3 text-sm">
        <p>{result || 'Done.'}</p>
        {secret ? (
          <p>
            Shared secret (shown once; give it to the Consent Manager):{' '}
            <code className="break-all font-mono">{secret}</code>
          </p>
        ) : null}
      </div>
    );
  return (
    <form action={formAction} aria-label={label} className={className}>
      {children}
      {state.error ? (
        <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
          {state.error}
        </p>
      ) : null}
      {result ? (
        <p role="status" className="text-sm text-success">
          {result}
        </p>
      ) : null}
      <button
        type="submit"
        disabled={pending}
        className={`rounded-md px-4 py-2 text-sm font-medium text-white disabled:opacity-60 ${danger ? 'bg-danger' : 'bg-primary'}`}
      >
        {pending ? 'Working…' : submit}
      </button>
    </form>
  );
}

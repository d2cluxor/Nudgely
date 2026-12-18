'use client';

import { useActionState } from 'react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

function Result({ state }: { state: FormState }) {
  if (state.error)
    return (
      <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
        {state.error}
      </p>
    );
  if (state.ok && state.values?.result)
    return (
      <p role="status" className="text-sm text-success">
        {state.values.result}
      </p>
    );
  return null;
}

export function RequestErasureForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, {});
  if (state.ok) return <Result state={state} />;
  return (
    <form action={formAction} className="space-y-3" aria-label="Request erasure">
      <fieldset>
        <legend className="text-sm font-medium">Who asked?</legend>
        <div className="mt-1 flex flex-wrap gap-4 text-sm">
          <label className="flex items-center gap-2">
            <input type="radio" name="who" value="customer" defaultChecked /> The customer
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" name="who" value="team" /> Our team decided
          </label>
        </div>
      </fieldset>
      <div>
        <label htmlFor="er-verification" className="block text-sm font-medium">
          How did you confirm it is them?
        </label>
        <textarea
          id="er-verification"
          name="verification"
          rows={2}
          maxLength={500}
          required
          defaultValue={state.values?.verification}
          aria-describedby="er-verification-help"
          className="mt-1 block w-full rounded-md border border-border-input bg-bg px-3 py-2"
        />
        <p id="er-verification-help" className="mt-1 text-xs text-fg-muted">
          For example “Wrote from the email on file” or “Replied from the WhatsApp number”. Don’t
          type their phone number or email here: this note is kept after erasure.
        </p>
      </div>
      <Result state={state} />
      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-md border border-danger px-4 font-medium text-danger hover:bg-danger-bg disabled:opacity-60"
      >
        {pending ? 'Recording…' : 'Request erasure'}
      </button>
    </form>
  );
}

export function DecideErasureForm({ action, label }: { action: Action; label: string }) {
  const [state, formAction, pending] = useActionState(action, {});
  if (state.ok) return <Result state={state} />;
  return (
    <div className="space-y-2">
      <form
        action={formAction}
        onSubmit={(e) => {
          if (
            !window.confirm(
              `Erase ${label} now? Their name, phone, email and message details are removed for good. This cannot be undone.`,
            )
          )
            e.preventDefault();
        }}
      >
        <input type="hidden" name="decision" value="approve" />
        <button
          type="submit"
          disabled={pending}
          className="min-h-11 rounded-md bg-danger px-4 font-semibold text-white hover:opacity-90 disabled:opacity-60"
        >
          Approve and erase
        </button>
      </form>
      <form action={formAction} className="flex flex-wrap items-end gap-2">
        <input type="hidden" name="decision" value="reject" />
        <div className="grow">
          <label className="block text-xs text-fg-muted">
            Reason for rejecting
            <input
              name="reason"
              maxLength={500}
              defaultValue={state.values?.reason}
              className="mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 text-sm text-fg"
            />
          </label>
        </div>
        <button
          type="submit"
          disabled={pending}
          className="min-h-11 rounded-md border border-border-input px-4 font-medium hover:bg-surface-2 disabled:opacity-60"
        >
          Reject
        </button>
      </form>
      <Result state={state} />
    </div>
  );
}

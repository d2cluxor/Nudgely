'use client';

import { useActionState } from 'react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 text-sm shadow-xs';

function Alerts({ state, ok }: { state: FormState; ok?: string }) {
  return (
    <>
      {state.error ? (
        <p role="alert" className="rounded-md border border-danger bg-danger-bg p-3 text-sm">
          {state.error}
        </p>
      ) : null}
      {state.ok && ok ? (
        <p role="status" className="rounded-md border border-success bg-success-bg p-3 text-sm">
          {ok}
        </p>
      ) : null}
    </>
  );
}

/** An action that needs a written reason (open a brand, suspend, reactivate). Logged with it. */
export function ReasonForm({
  action,
  label,
  placeholder,
  hint,
  tone = 'primary',
  done,
  testId,
}: {
  action: Action;
  label: string;
  placeholder: string;
  hint: string;
  tone?: 'primary' | 'danger';
  done?: string;
  testId?: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-3" data-testid={testId}>
      <Alerts state={state} ok={done} />
      <label className="block text-sm font-medium">
        Reason
        <input
          name="reason"
          required
          minLength={8}
          maxLength={300}
          placeholder={placeholder}
          defaultValue={state.values?.reason ?? ''}
          className={inputCls}
        />
        <span className="mt-1 block font-normal text-fg-muted">{hint}</span>
      </label>
      <button
        type="submit"
        disabled={pending}
        className={
          tone === 'danger'
            ? 'inline-flex min-h-11 items-center rounded-md border border-danger px-4 font-medium text-danger hover:bg-danger-bg disabled:opacity-60'
            : 'inline-flex min-h-11 items-center rounded-md bg-primary px-4 font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-60'
        }
      >
        {pending ? '…' : label}
      </button>
    </form>
  );
}

export function AddStaffForm({
  action,
  levels,
}: {
  action: Action;
  levels: Array<{ value: string; label: string; description: string }>;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-4" data-testid="add-staff">
      <Alerts
        state={state}
        ok="Saved. They see the console at /admin the next time they sign in."
      />
      <div className="grid gap-4 sm:grid-cols-[1fr_12rem]">
        <label className="block text-sm font-medium">
          Email
          <input
            name="email"
            type="email"
            required
            placeholder="name@yourcompany.com"
            defaultValue={state.values?.email ?? ''}
            className={inputCls}
          />
        </label>
        <label className="block text-sm font-medium">
          Role
          <select name="level" defaultValue="sales" className={inputCls}>
            {levels.map((l) => (
              <option key={l.value} value={l.value}>
                {l.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <ul className="space-y-1 text-sm text-fg-muted">
        {levels.map((l) => (
          <li key={l.value}>
            <span className="font-medium text-fg">{l.label}:</span> {l.description}
          </li>
        ))}
      </ul>
      <button
        type="submit"
        disabled={pending}
        className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-60"
      >
        {pending ? 'Saving…' : 'Add or change'}
      </button>
    </form>
  );
}

export function AssignForm({
  action,
  options,
}: {
  action: Action;
  options: Array<{ id: string; label: string }>;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  if (options.length === 0)
    return (
      <p className="text-sm text-fg-muted">No sales people to assign. Add one on the Team page.</p>
    );
  return (
    <form action={formAction} className="flex flex-wrap items-end gap-2" data-testid="assign-form">
      <label className="block min-w-48 flex-1 text-sm font-medium">
        Assign a sales person
        <select name="staff_id" className={inputCls}>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <button
        type="submit"
        disabled={pending}
        className="inline-flex min-h-11 items-center rounded-md border border-border-input px-4 font-medium hover:bg-surface-2 disabled:opacity-60"
      >
        {pending ? '…' : 'Assign'}
      </button>
      {state.error ? (
        <p role="alert" className="w-full text-sm text-danger">
          {state.error}
        </p>
      ) : null}
    </form>
  );
}

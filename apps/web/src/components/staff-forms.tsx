'use client';

import { useActionState, useEffect } from 'react';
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

/** "View as brand" (migration 103): reason, optional ticket, read only or make changes, how long. */
export function ViewAsForm({
  action,
  canWrite,
  writeNote,
}: {
  action: Action;
  /** Owner/developer staff and the brand allows changes. */
  canWrite: boolean;
  /** Why "make changes" is off, shown under the choice. */
  writeNote: string | null;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const open = state.ok ? state.values?.open : undefined;
  useEffect(() => {
    if (open?.startsWith('/w/')) window.location.assign(open);
  }, [open]);
  return (
    <form action={formAction} className="space-y-3" data-testid="view-as-form">
      <Alerts state={state} />
      <label className="block text-sm font-medium">
        Reason
        <input
          name="reason"
          required
          minLength={8}
          maxLength={300}
          placeholder="e.g. Brand says COD confirmations stopped yesterday"
          defaultValue={state.values?.reason ?? ''}
          className={inputCls}
        />
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-sm font-medium">
          Support ticket (optional)
          <input
            name="ticket"
            inputMode="numeric"
            placeholder="#1042"
            maxLength={13}
            defaultValue={state.values?.ticket ?? ''}
            className={inputCls}
          />
        </label>
        <label className="block text-sm font-medium">
          For
          <select name="minutes" defaultValue="30" className={inputCls}>
            <option value="15">15 minutes</option>
            <option value="30">30 minutes</option>
            <option value="60">60 minutes</option>
          </select>
        </label>
      </div>
      <fieldset className="space-y-1 text-sm">
        <legend className="font-medium">Access</legend>
        <label className="flex items-center gap-2">
          <input type="radio" name="mode" value="read" defaultChecked /> Read only
        </label>
        <label className={`flex items-center gap-2 ${canWrite ? '' : 'text-fg-subtle'}`}>
          <input type="radio" name="mode" value="write" disabled={!canWrite} /> Make changes
        </label>
        {writeNote ? <p className="text-fg-muted">{writeNote}</p> : null}
      </fieldset>
      <p className="text-sm text-fg-muted">
        You stay yourself: no brand user is used. The brand&apos;s owners and admins are notified,
        and every page you open is in their audit log with your name and reason. Billing, payment
        and API credentials, team, exports, erasure and sending are never available.
      </p>
      <button
        type="submit"
        disabled={pending}
        className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-60"
      >
        {pending ? '…' : 'View as brand'}
      </button>
    </form>
  );
}

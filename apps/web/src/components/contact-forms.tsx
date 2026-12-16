'use client';

import { useActionState, useState } from 'react';
import type { FormState } from '@/app/actions';
import { Field } from './field';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const inputClass = 'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3';

export function AddContactForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          id="firstName"
          defaultValue={state.values?.firstName}
          label="First name"
          required={false}
          autoComplete="off"
        />
        <Field
          id="lastName"
          defaultValue={state.values?.lastName}
          label="Last name"
          required={false}
          autoComplete="off"
        />
        <Field
          id="phone"
          defaultValue={state.values?.phone}
          label="Mobile"
          type="tel"
          required={false}
          autoComplete="off"
          hint="Indian numbers can skip +91."
        />
        <Field
          id="email"
          defaultValue={state.values?.email}
          label="Email"
          type="email"
          required={false}
          autoComplete="off"
        />
      </div>
      <Field
        id="tags"
        defaultValue={state.values?.tags}
        label="Tags"
        required={false}
        autoComplete="off"
        hint="Comma separated, for example: vip, wholesale"
      />
      <p className="text-sm text-fg-muted">
        Adding a contact does not opt them in. Record consent on their profile, with how they gave
        it.
      </p>
      {state.error ? (
        <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
          {state.error}
        </p>
      ) : null}
      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
      >
        {pending ? 'Saving…' : 'Add contact'}
      </button>
    </form>
  );
}

/** Opt in / opt out for one channel × purpose. Opt-in asks for evidence; the change is permanent history. */
export function ConsentChangeForm({
  action,
  channel,
  purpose,
  label,
  canGrant,
  canWithdraw,
  current,
}: {
  action: Action;
  channel: string;
  purpose: string;
  label: string;
  canGrant: boolean;
  canWithdraw: boolean;
  current: 'granted' | 'withdrawn' | 'unknown';
}) {
  const [open, setOpen] = useState<null | 'grant' | 'withdraw'>(null);
  const [state, formAction, pending] = useActionState(async (prev: FormState, fd: FormData) => {
    const next = await action(prev, fd);
    if (next.ok) setOpen(null);
    return next;
  }, {});
  const showGrant = canGrant && current !== 'granted';
  const showWithdraw = canWithdraw && current !== 'withdrawn';
  if (!showGrant && !showWithdraw) return null;

  if (!open) {
    return (
      <div className="flex flex-wrap gap-2">
        {showGrant ? (
          <button
            type="button"
            onClick={() => setOpen('grant')}
            className="min-h-9 rounded-md px-2 text-sm font-medium text-primary hover:bg-surface-2"
          >
            Record opt-in<span className="sr-only"> for {label}</span>
          </button>
        ) : null}
        {showWithdraw ? (
          <button
            type="button"
            onClick={() => setOpen('withdraw')}
            className="min-h-9 rounded-md px-2 text-sm font-medium text-danger hover:bg-surface-2"
          >
            Opt out<span className="sr-only"> of {label}</span>
          </button>
        ) : null}
        {state.ok ? (
          <span role="status" className="sr-only">
            Saved
          </span>
        ) : null}
      </div>
    );
  }

  const grant = open === 'grant';
  return (
    <form action={formAction} className="mt-2 space-y-2 rounded-md border border-border bg-bg p-3">
      <input type="hidden" name="channel" value={channel} />
      <input type="hidden" name="purpose" value={purpose} />
      <input type="hidden" name="action" value={open} />
      <label htmlFor={`note-${channel}-${purpose}`} className="block text-sm font-medium">
        {grant
          ? `How did they agree to ${label}?`
          : `Why are they opting out of ${label}? (optional)`}
      </label>
      <textarea
        id={`note-${channel}-${purpose}`}
        name="note"
        rows={2}
        required={grant}
        minLength={grant ? 10 : undefined}
        maxLength={500}
        placeholder={
          grant
            ? 'e.g. Signed the paper form at the Pune store on 12 Dec'
            : 'e.g. Asked us to stop on a support call'
        }
        className={inputClass + ' py-2'}
      />
      {grant ? (
        <p className="text-xs text-fg-muted">
          Only record an opt-in you can prove. This note is kept with the consent record and shown
          in exports.
        </p>
      ) : null}
      {state.error ? (
        <p role="alert" className="text-sm text-danger">
          {state.error}
        </p>
      ) : null}
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={pending}
          className={`min-h-9 rounded-md px-3 text-sm font-semibold disabled:opacity-60 ${grant ? 'bg-primary text-primary-fg hover:bg-primary-hover' : 'bg-danger text-white'}`}
        >
          {pending ? 'Saving…' : grant ? 'Save opt-in' : 'Save opt-out'}
        </button>
        <button
          type="button"
          onClick={() => setOpen(null)}
          className="min-h-9 rounded-md px-3 text-sm hover:bg-surface-2"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

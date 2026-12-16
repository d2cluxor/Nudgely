'use client';

import { useActionState, useState } from 'react';
import type { FormState } from '@/app/actions';
import { Field } from './field';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

function ErrorText({ state }: { state: FormState }) {
  return state.error ? (
    <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
      {state.error}
    </p>
  ) : null;
}

function Submit({ pending, children }: { pending: boolean; children: React.ReactNode }) {
  return (
    <button
      type="submit"
      disabled={pending}
      className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
    >
      {pending ? 'Please wait…' : children}
    </button>
  );
}

export function CreateWorkspaceForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, {});
  const [name, setName] = useState('');
  const suggested = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
  return (
    <form action={formAction} className="space-y-4">
      <div>
        <label htmlFor="name" className="block text-sm font-medium">
          Brand name
        </label>
        <input
          id="name"
          name="name"
          required
          maxLength={120}
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs"
        />
      </div>
      <Field
        id="slug"
        label="Workspace address"
        required={false}
        pattern="[a-z0-9][a-z0-9\-]{1,62}"
        hint={`nudgely.app/w/${suggested || 'your-brand'} — leave empty to use this.`}
      />
      <ErrorText state={state} />
      <Submit pending={pending}>Create workspace</Submit>
    </form>
  );
}

export function InviteForm({
  action,
  roles,
}: {
  action: Action;
  roles: { value: string; label: string }[];
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-[1fr_22rem]">
        <Field id="email" label="Email" type="email" autoComplete="off" />
        <div>
          <label htmlFor="role" className="block text-sm font-medium">
            Role
          </label>
          <select
            id="role"
            name="role"
            defaultValue="marketer"
            className="mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3"
          >
            {roles.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </select>
        </div>
      </div>
      <ErrorText state={state} />
      {state.inviteUrl ? (
        <div role="status" className="rounded-md bg-success-bg p-3 text-sm text-success">
          <p className="font-medium">
            {state.emailed
              ? 'Invitation emailed. You can also share this link'
              : 'Invitation created. Send this link'}{' '}
            (valid 7 days, shown only once):
          </p>
          <input
            readOnly
            value={state.inviteUrl}
            onFocus={(e) => e.currentTarget.select()}
            className="mt-2 w-full rounded-md border border-border-input bg-bg p-2 font-mono text-xs text-fg"
            aria-label="Invitation link"
          />
        </div>
      ) : null}
      <Submit pending={pending}>Create invitation</Submit>
    </form>
  );
}

export function AcceptInviteForm({ action }: { action: (prev: FormState) => Promise<FormState> }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="mt-6 space-y-4">
      <ErrorText state={state} />
      <Submit pending={pending}>Accept invitation</Submit>
    </form>
  );
}

/** Small inline button form (revoke, remove, leave) with an optional confirm prompt. */
export function ActionButton({
  action,
  label,
  confirmText,
  tone = 'neutral',
}: {
  action: (prev: FormState) => Promise<FormState>;
  label: string;
  confirmText?: string;
  tone?: 'neutral' | 'danger';
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form
      action={formAction}
      onSubmit={(e) => {
        if (confirmText && !window.confirm(confirmText)) e.preventDefault();
      }}
      className="inline"
    >
      <button
        type="submit"
        disabled={pending}
        className={`min-h-9 rounded-md px-3 text-sm font-medium hover:bg-surface-2 disabled:opacity-60 ${tone === 'danger' ? 'text-danger' : 'text-primary'}`}
      >
        {pending ? '…' : label}
      </button>
      {state.error ? (
        <span role="alert" className="ml-2 text-sm text-danger">
          {state.error}
        </span>
      ) : null}
    </form>
  );
}

/** Role picker that saves on change (owner/admin only). */
export function RoleSelect({
  action,
  current,
  roles,
  label,
}: {
  action: (prev: FormState, form: FormData) => Promise<FormState>;
  current: string;
  roles: { value: string; label: string }[];
  label: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="inline">
      <select
        name="role"
        aria-label={label}
        defaultValue={current}
        disabled={pending}
        onChange={(e) => e.currentTarget.form?.requestSubmit()}
        className="min-h-9 rounded-md border border-border-input bg-bg px-2 text-sm"
      >
        {roles.map((r) => (
          <option key={r.value} value={r.value}>
            {r.value[0]!.toUpperCase() + r.value.slice(1)}
          </option>
        ))}
      </select>
      {state.error ? (
        <span role="alert" className="ml-2 text-sm text-danger">
          {state.error}
        </span>
      ) : null}
    </form>
  );
}

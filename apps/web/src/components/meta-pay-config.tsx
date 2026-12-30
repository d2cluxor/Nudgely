'use client';

import { useActionState, useState, useTransition } from 'react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const fieldCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs disabled:opacity-70';

/**
 * G12: one WhatsApp number's own payment configuration. Leave the name empty to use the brand
 * default. Only gateways Meta lists for in-chat payments can be picked.
 */
export function PayConfigForm({
  action,
  label,
  current,
  options,
  canEdit,
}: {
  action: Action;
  label: string;
  current: { provider: string | null; configurationName: string | null };
  options: Array<{ value: string; label: string }>;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const id = label.replace(/\W+/g, '-').toLowerCase();
  return (
    <form
      action={formAction}
      aria-label={`Payment configuration for ${label}`}
      className="grid gap-3 sm:grid-cols-[12rem_1fr_auto] sm:items-end"
    >
      <div>
        <label htmlFor={`${id}-provider`} className="block text-sm font-medium">
          Paid through
        </label>
        <select
          id={`${id}-provider`}
          name="provider"
          defaultValue={state.values?.provider ?? current.provider ?? options[0]?.value}
          disabled={!canEdit}
          className={fieldCls}
        >
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label htmlFor={`${id}-name`} className="block text-sm font-medium">
          Configuration name
        </label>
        <input
          id={`${id}-name`}
          name="configurationName"
          maxLength={60}
          defaultValue={state.values?.configurationName ?? current.configurationName ?? ''}
          placeholder="Empty: use the default above"
          disabled={!canEdit}
          className={fieldCls}
        />
      </div>
      {canEdit ? (
        <button
          type="submit"
          disabled={pending}
          className="inline-flex min-h-11 items-center justify-center rounded-md bg-primary px-4 font-medium text-primary-fg disabled:opacity-70"
        >
          {pending ? 'Saving…' : 'Save'}
        </button>
      ) : null}
      {state.error ? (
        <p role="alert" className="text-sm text-danger sm:col-span-3">
          {state.error}
        </p>
      ) : state.ok ? (
        <p role="status" className="text-sm text-success sm:col-span-3">
          Saved. New payment requests from this number use it.
        </p>
      ) : null}
    </form>
  );
}

/** "Check now" on a waiting in-chat payment. */
export function CheckPaymentNowButton({
  action,
}: {
  action: () => Promise<{ ok?: boolean; error?: string }>;
}) {
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  return (
    <span className="flex flex-col items-end gap-1">
      <button
        type="button"
        disabled={pending}
        onClick={() =>
          start(async () => {
            const r = await action();
            setMsg(
              r.ok
                ? { ok: true, text: 'Checking with WhatsApp within a minute.' }
                : { ok: false, text: r.error ?? 'Could not check.' },
            );
          })
        }
        className="inline-flex min-h-9 items-center rounded-md border border-border px-3 text-sm hover:bg-surface-2 disabled:opacity-70"
      >
        {pending ? 'Checking…' : 'Check now'}
      </button>
      {msg ? (
        <span
          role={msg.ok ? 'status' : 'alert'}
          className={`text-xs ${msg.ok ? 'text-success' : 'text-danger'}`}
        >
          {msg.text}
        </span>
      ) : null}
    </span>
  );
}

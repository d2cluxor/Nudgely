'use client';

import { useState, useTransition } from 'react';
import { ClipboardList, X } from 'lucide-react';
import type { FormField } from '@nudgely/core';

export interface FormPickerActions {
  forms: Array<{ id: string; name: string; cta: string; body: string }>;
  send: (formId: string, body?: string) => Promise<{ ok?: boolean; error?: string }>;
  /** Link to the Forms page (shown when there are none). */
  href: string;
}

/** Inbox: pick a published form and send it in the open chat. */
export function FormPicker({
  actions,
  onClose,
}: {
  actions: FormPickerActions;
  onClose: () => void;
}) {
  const [chosen, setChosen] = useState(actions.forms[0]?.id ?? '');
  const form = actions.forms.find((f) => f.id === chosen);
  const [body, setBody] = useState(form?.body ?? '');
  const [msg, setMsg] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [pending, start] = useTransition();

  return (
    <section
      aria-label="Send a form"
      data-testid="form-picker"
      className="mb-2 space-y-2 rounded-lg bg-bg p-3 text-sm shadow-sm"
    >
      <div className="flex items-center justify-between">
        <p className="flex items-center gap-2 font-semibold">
          <ClipboardList aria-hidden className="size-4 text-primary" /> Send a form
        </p>
        <button
          type="button"
          aria-label="Close"
          onClick={onClose}
          className="grid size-8 place-items-center rounded-full hover:bg-black/5"
        >
          <X aria-hidden className="size-4" />
        </button>
      </div>
      {actions.forms.length ? (
        <>
          <label className="block">
            <span className="text-xs text-fg-muted">Form</span>
            <select
              aria-label="Form to send"
              value={chosen}
              onChange={(e) => {
                const next = actions.forms.find((f) => f.id === e.currentTarget.value);
                setChosen(e.currentTarget.value);
                setBody(next?.body ?? '');
              }}
              className="mt-1 block min-h-10 w-full rounded-md border border-border-input bg-surface px-2"
            >
              {actions.forms.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="text-xs text-fg-muted">Message</span>
            <textarea
              aria-label="Form message"
              value={body}
              rows={2}
              maxLength={1024}
              onChange={(e) => setBody(e.currentTarget.value)}
              className="mt-1 block w-full rounded-md border border-border-input bg-surface px-2 py-1"
            />
          </label>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={pending || !form}
              onClick={() =>
                start(async () => {
                  setMsg(null);
                  const r = await actions.send(chosen, body);
                  if (r.error) setMsg({ tone: 'error', text: r.error });
                  else {
                    setMsg({ tone: 'ok', text: 'Form sent.' });
                    setTimeout(onClose, 800);
                  }
                })
              }
              className="min-h-10 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
            >
              {pending ? 'Sending…' : `Send “${form?.cta ?? 'form'}”`}
            </button>
            {msg ? (
              <span
                role={msg.tone === 'error' ? 'alert' : 'status'}
                className={msg.tone === 'error' ? 'text-danger' : 'text-success'}
              >
                {msg.text}
              </span>
            ) : null}
          </div>
        </>
      ) : (
        <p className="text-fg-muted">
          No published forms yet.{' '}
          <a href={actions.href} className="text-primary underline">
            Create one
          </a>
          .
        </p>
      )}
    </section>
  );
}

/** Test number only: answer the latest form sent to this chat as the customer would. */
export function SimulateFormPanel({
  formName,
  fields,
  submit,
}: {
  formName: string;
  fields: FormField[];
  submit: (
    values: Record<string, string | string[] | boolean>,
  ) => Promise<{ ok?: boolean; error?: string }>;
}) {
  const [values, setValues] = useState<Record<string, string | string[] | boolean>>({});
  const [msg, setMsg] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [pending, start] = useTransition();
  const set = (k: string, v: string | string[] | boolean) => setValues((x) => ({ ...x, [k]: v }));
  const box = 'mt-1 block min-h-9 w-full rounded-md border border-border-input bg-bg px-2 text-sm';
  return (
    <form
      data-testid="simulate-form"
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          setMsg(null);
          const r = await submit(values);
          setMsg(
            r.error
              ? { tone: 'error', text: r.error }
              : { tone: 'ok', text: 'Submitted as the customer.' },
          );
        });
      }}
    >
      <p className="text-sm font-medium">Fill in “{formName}” as the customer</p>
      {fields.map((f) => {
        const id = `simf-${f.id}`;
        const opts = (f.options ?? []).filter((o) => o.trim());
        if (f.kind === 'opt_in')
          return (
            <label key={f.id} className="flex items-start gap-2 text-sm">
              <input
                id={id}
                type="checkbox"
                checked={values[f.id] === true}
                onChange={(e) => set(f.id, e.currentTarget.checked)}
              />
              {f.label}
            </label>
          );
        if (f.kind === 'checkboxes')
          return (
            <fieldset key={f.id} className="text-sm">
              <legend className="text-xs text-fg-muted">{f.label}</legend>
              {opts.map((o) => {
                const cur = Array.isArray(values[f.id]) ? (values[f.id] as string[]) : [];
                return (
                  <label key={o} className="mr-3 inline-flex items-center gap-1">
                    <input
                      type="checkbox"
                      checked={cur.includes(o)}
                      onChange={(e) =>
                        set(
                          f.id,
                          e.currentTarget.checked ? [...cur, o] : cur.filter((x) => x !== o),
                        )
                      }
                    />
                    {o}
                  </label>
                );
              })}
            </fieldset>
          );
        if (f.kind === 'dropdown' || f.kind === 'choice')
          return (
            <label key={f.id} className="block text-sm">
              <span className="text-xs text-fg-muted">{f.label}</span>
              <select
                id={id}
                value={(values[f.id] as string) ?? ''}
                onChange={(e) => set(f.id, e.currentTarget.value)}
                className={box}
              >
                <option value="">—</option>
                {opts.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
            </label>
          );
        return (
          <label key={f.id} className="block text-sm">
            <span className="text-xs text-fg-muted">{f.label}</span>
            <input
              id={id}
              type={
                f.kind === 'date'
                  ? 'date'
                  : f.kind === 'email'
                    ? 'email'
                    : f.kind === 'number'
                      ? 'number'
                      : 'text'
              }
              value={(values[f.id] as string) ?? ''}
              onChange={(e) => set(f.id, e.currentTarget.value)}
              className={box}
            />
          </label>
        );
      })}
      <div className="flex items-center gap-2">
        <button
          type="submit"
          disabled={pending}
          className="min-h-9 rounded-md border border-border px-3 text-sm font-medium hover:bg-surface-2 disabled:opacity-60"
        >
          {pending ? 'Submitting…' : 'Submit as customer'}
        </button>
        {msg ? (
          <span
            role={msg.tone === 'error' ? 'alert' : 'status'}
            className={`text-sm ${msg.tone === 'error' ? 'text-danger' : 'text-success'}`}
          >
            {msg.text}
          </span>
        ) : null}
      </div>
    </form>
  );
}

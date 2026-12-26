'use client';

import { useActionState, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 text-sm shadow-xs';

export type PartnerField =
  | {
      kind?: 'text' | 'email' | 'url' | 'number';
      name: string;
      label: string;
      placeholder?: string;
      hint?: string;
      required?: boolean;
      defaultValue?: string;
      maxLength?: number;
      pattern?: string;
      step?: string;
      wide?: boolean;
    }
  | {
      kind: 'select';
      name: string;
      label: string;
      options: Array<{ value: string; label: string; description?: string }>;
      defaultValue?: string;
      hint?: string;
      wide?: boolean;
    }
  | { kind: 'checkbox'; name: string; label: string; hint?: string; defaultChecked?: boolean }
  | { kind: 'color'; name: string; label: string; defaultValue?: string; hint?: string };

/** A small form whose typed values survive an error (React resets forms after an action). */
export function PartnerForm({
  action,
  fields,
  submit,
  ok,
  testId,
  tone = 'primary',
  confirmText,
}: {
  action: Action;
  fields: PartnerField[];
  submit: string;
  ok?: string;
  testId?: string;
  tone?: 'primary' | 'danger';
  confirmText?: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const value = (name: string, fallback?: string) => state.values?.[name] ?? fallback ?? '';
  return (
    <form
      action={formAction}
      data-testid={testId}
      className="space-y-3"
      onSubmit={(e) => {
        if (confirmText && !window.confirm(confirmText)) e.preventDefault();
      }}
    >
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
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.map((f) => {
          if (f.kind === 'checkbox')
            return (
              <label key={f.name} className="flex items-start gap-3 text-sm sm:col-span-2">
                <input
                  type="checkbox"
                  name={f.name}
                  defaultChecked={f.defaultChecked}
                  className="mt-0.5 size-5 rounded border-border-input"
                />
                <span>
                  <span className="font-medium">{f.label}</span>
                  {f.hint ? <span className="block text-fg-subtle">{f.hint}</span> : null}
                </span>
              </label>
            );
          if (f.kind === 'select')
            return (
              <label
                key={f.name}
                className={`block text-sm font-medium ${f.wide ? 'sm:col-span-2' : ''}`}
              >
                {f.label}
                <select
                  name={f.name}
                  defaultValue={value(f.name, f.defaultValue)}
                  className={inputCls}
                >
                  {f.options.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.description ? `${o.label} — ${o.description}` : o.label}
                    </option>
                  ))}
                </select>
                {f.hint ? (
                  <span className="mt-1 block font-normal text-fg-subtle">{f.hint}</span>
                ) : null}
              </label>
            );
          if (f.kind === 'color')
            return <ColorField key={f.name} field={f} initial={value(f.name, f.defaultValue)} />;
          return (
            <label
              key={f.name}
              className={`block text-sm font-medium ${f.wide ? 'sm:col-span-2' : ''}`}
            >
              {f.label}
              <input
                name={f.name}
                type={f.kind ?? 'text'}
                required={f.required}
                placeholder={f.placeholder}
                maxLength={f.maxLength}
                pattern={f.pattern}
                step={f.step}
                defaultValue={value(f.name, f.defaultValue)}
                className={inputCls}
              />
              {f.hint ? (
                <span className="mt-1 block font-normal text-fg-subtle">{f.hint}</span>
              ) : null}
            </label>
          );
        })}
      </div>
      <button
        type="submit"
        disabled={pending}
        className={`min-h-11 rounded-md px-4 text-sm font-medium text-white disabled:opacity-60 ${
          tone === 'danger' ? 'bg-danger hover:opacity-90' : 'bg-primary hover:bg-primary-hover'
        }`}
      >
        {pending ? 'Saving…' : submit}
      </button>
    </form>
  );
}

function ColorField({
  field,
  initial,
}: {
  field: { name: string; label: string; hint?: string };
  initial: string;
}) {
  const [color, setColor] = useState(initial || '#4f46e5');
  return (
    <label className="block text-sm font-medium">
      {field.label}
      <span className="mt-1 flex items-center gap-2">
        <input
          type="color"
          aria-label={`${field.label} picker`}
          value={color}
          onChange={(e) => setColor(e.target.value)}
          className="h-11 w-14 cursor-pointer rounded-md border border-border-input bg-bg"
        />
        <input
          name={field.name}
          value={color}
          onChange={(e) => setColor(e.target.value)}
          maxLength={7}
          className={`${inputCls} mt-0 font-mono`}
        />
      </span>
      {field.hint ? (
        <span className="mt-1 block font-normal text-fg-subtle">{field.hint}</span>
      ) : null}
    </label>
  );
}

/** A button that opens a client brand (or leaves it); shows the refusal inline. */
export function BrandButton({
  action,
  label,
  tone = 'primary',
  testId,
}: {
  action: (prev: FormState) => Promise<FormState>;
  label: string;
  tone?: 'primary' | 'quiet';
  testId?: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="inline-flex flex-col items-end gap-1">
      <button
        type="submit"
        disabled={pending}
        data-testid={testId}
        className={
          tone === 'primary'
            ? 'min-h-9 rounded-md bg-primary px-3 text-sm font-medium text-white hover:bg-primary-hover disabled:opacity-60'
            : 'min-h-9 rounded-md px-3 text-sm font-medium text-fg-muted hover:bg-surface-2 disabled:opacity-60'
        }
      >
        {pending ? '…' : label}
      </button>
      {state.error ? (
        <span role="alert" className="text-xs text-danger">
          {state.error}
        </span>
      ) : null}
    </form>
  );
}

/** Read-only value with a copy button (invite link, code). */
export function CopyValue({
  value,
  label,
  testId,
}: {
  value: string;
  label: string;
  testId?: string;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-2">
      <input
        readOnly
        aria-label={label}
        value={value}
        data-testid={testId}
        onFocus={(e) => e.currentTarget.select()}
        className="block min-h-11 w-full rounded-md border border-border-input bg-surface px-3 font-mono text-sm"
      />
      <button
        type="button"
        onClick={() => {
          void navigator.clipboard?.writeText(value).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          });
        }}
        className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2"
      >
        {copied ? (
          <Check aria-hidden className="size-4" />
        ) : (
          <Copy aria-hidden className="size-4" />
        )}
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

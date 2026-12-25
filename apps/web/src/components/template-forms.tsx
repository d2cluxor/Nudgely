'use client';

import { useActionState, useState } from 'react';
import { TEMPLATE_CATEGORIES, TEMPLATE_LANGUAGES, slugTemplateName } from '@nudgely/core/templates';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;
const input = 'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3';

function FormError({ state }: { state: FormState }) {
  return state.error ? (
    <p role="alert" className="text-sm text-danger">
      {state.error}
    </p>
  ) : null;
}

export function NewTemplateForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, {});
  const [name, setName] = useState('');
  return (
    <form action={formAction} className="mt-4 space-y-4">
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="sm:col-span-3">
          <label htmlFor="new-name" className="block text-sm font-medium">
            Name
          </label>
          <input
            id="new-name"
            name="name"
            required
            maxLength={200}
            value={name}
            onChange={(e) => setName(e.currentTarget.value)}
            className={input}
            aria-describedby="new-name-hint"
          />
          <p id="new-name-hint" className="mt-1 font-mono text-xs text-fg-subtle">
            {slugTemplateName(name) || 'saved_like_this'}
          </p>
        </div>
        <div>
          <label htmlFor="new-category" className="block text-sm font-medium">
            Category
          </label>
          <select id="new-category" name="category" defaultValue="marketing" className={input}>
            {TEMPLATE_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c[0]!.toUpperCase() + c.slice(1)}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="new-language" className="block text-sm font-medium">
            Language
          </label>
          <select id="new-language" name="language" defaultValue="en" className={input}>
            {TEMPLATE_LANGUAGES.map((l) => (
              <option key={l.code} value={l.code}>
                {l.label}
              </option>
            ))}
          </select>
        </div>
      </div>
      <FormError state={state} />
      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
      >
        {pending ? 'Creating…' : 'Create template'}
      </button>
    </form>
  );
}

export function StarterButton({
  action,
  starter,
  label,
}: {
  action: Action;
  starter: string;
  label: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction}>
      <input type="hidden" name="starter" value={starter} />
      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2 disabled:opacity-60"
      >
        {pending ? 'Adding…' : label}
      </button>
      <FormError state={state} />
    </form>
  );
}

export function AddLanguageForm({
  action,
  name,
  category,
  languages,
}: {
  action: Action;
  name: string;
  category: string;
  languages: Array<{ code: string; label: string }>;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-2">
      <input type="hidden" name="name" value={name} />
      <input type="hidden" name="category" value={category} />
      <label htmlFor="add-language" className="block text-sm font-medium">
        Add a language
      </label>
      <div className="flex gap-2">
        <select
          id="add-language"
          name="language"
          className="min-h-11 flex-1 rounded-md border border-border-input bg-bg px-3"
        >
          {languages.map((l) => (
            <option key={l.code} value={l.code}>
              {l.label}
            </option>
          ))}
        </select>
        <button
          type="submit"
          disabled={pending}
          className="min-h-11 rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2 disabled:opacity-60"
        >
          {pending ? 'Copying…' : 'Copy to translate'}
        </button>
      </div>
      <p className="text-xs text-fg-subtle">
        Creates a copy with the same name. Translate the text before submitting.
      </p>
      <FormError state={state} />
    </form>
  );
}

/** "Stop delivering after" for a marketing template; saves when changed. */
export function TemplateTtlSelect({
  action,
  current,
  options,
  disabled,
}: {
  action: Action;
  current: number | null;
  options: ReadonlyArray<{ seconds: number | null; label: string }>;
  disabled?: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="flex flex-wrap items-center gap-2" data-testid="ttl-form">
      <label htmlFor="tpl-ttl" className="text-sm font-medium">
        Stop delivering after
      </label>
      <select
        id="tpl-ttl"
        name="ttl"
        defaultValue={current === null ? '' : String(current)}
        disabled={disabled || pending}
        onChange={(e) => e.currentTarget.form?.requestSubmit()}
        className="min-h-9 rounded-md border border-border-input bg-bg px-2 text-sm"
      >
        {options.map((o) => (
          <option key={o.label} value={o.seconds === null ? '' : String(o.seconds)}>
            {o.label}
          </option>
        ))}
      </select>
      {pending ? <span className="text-xs text-fg-muted">Saving…</span> : null}
      {state.ok && !pending ? <span className="text-xs text-success">Saved</span> : null}
      <FormError state={state} />
    </form>
  );
}

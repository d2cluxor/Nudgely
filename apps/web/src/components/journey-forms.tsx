'use client';

import { useActionState } from 'react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs';

function ErrorText({ state }: { state: FormState }) {
  return state.error ? (
    <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
      {state.error}
    </p>
  ) : null;
}

export function PrepareTemplatesForm({
  action,
}: {
  action: (prev: FormState) => Promise<FormState>;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-2">
      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-md border border-border-input px-4 font-medium text-primary hover:bg-surface-2 disabled:opacity-60"
      >
        {pending ? 'Please wait…' : 'Create starter templates and submit them'}
      </button>
      <ErrorText state={state} />
      {state.ok && state.values?.result ? (
        <p role="status" className="text-sm text-success">
          {state.values.result}
        </p>
      ) : null}
    </form>
  );
}

export interface SlotView {
  key: string;
  kind: 'template' | 'session';
  stepLabel: string;
  buttons: string[];
  suggestedTemplateId: string | null;
  defaultText: string;
}
export interface TemplateView {
  id: string;
  name: string;
  language: string;
  status: string;
  category: string;
  quickReplies: string[];
}

const STATUS_WORD: Record<string, string> = {
  approved: 'approved',
  submitted: 'in review',
  draft: 'draft',
  rejected: 'rejected',
  paused: 'paused',
};

export function PlaybookSetupForm({
  action,
  defaultName,
  slots,
  templates,
  asksAboutImports = false,
}: {
  action: Action;
  defaultName: string;
  slots: SlotView[];
  templates: TemplateView[];
  asksAboutImports?: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.values ?? {};
  return (
    <form action={formAction} className="space-y-5">
      <div>
        <label htmlFor="j-name" className="block text-sm font-medium">
          Journey name
        </label>
        <input
          id="j-name"
          name="name"
          required
          maxLength={120}
          defaultValue={v.name ?? defaultName}
          className={inputCls}
        />
      </div>
      <fieldset className="space-y-4">
        <legend className="mb-1 text-sm font-semibold">Messages</legend>
        {slots.map((s) =>
          s.kind === 'template' ? (
            <div key={s.key}>
              <label htmlFor={`tpl-${s.key}`} className="block text-sm font-medium">
                {s.stepLabel}
              </label>
              <p id={`tpl-${s.key}-hint`} className="text-xs text-fg-muted">
                WhatsApp template
                {s.buttons.length
                  ? `, with quick-reply buttons in this order: ${s.buttons.join(', ')}`
                  : ''}
                .
              </p>
              <select
                id={`tpl-${s.key}`}
                name={`tpl:${s.key}`}
                aria-describedby={`tpl-${s.key}-hint`}
                defaultValue={v[`tpl:${s.key}`] ?? s.suggestedTemplateId ?? ''}
                className={inputCls}
              >
                <option value="">Choose a template…</option>
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({t.language}, {STATUS_WORD[t.status] ?? t.status}
                    {t.quickReplies.filter(Boolean).length
                      ? `, buttons: ${t.quickReplies.filter(Boolean).join(' / ')}`
                      : ''}
                    )
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <div key={s.key}>
              <label htmlFor={`text-${s.key}`} className="block text-sm font-medium">
                {s.stepLabel}
              </label>
              <p id={`text-${s.key}-hint`} className="text-xs text-fg-muted">
                Sent as a normal chat message right after the customer answers (allowed within 24
                hours of their reply). {'{{context.order.name}}'} becomes the order number.
              </p>
              <textarea
                id={`text-${s.key}`}
                name={`text:${s.key}`}
                aria-describedby={`text-${s.key}-hint`}
                rows={2}
                maxLength={1000}
                required
                defaultValue={v[`text:${s.key}`] ?? s.defaultText}
                className={`${inputCls} py-2`}
              />
            </div>
          ),
        )}
      </fieldset>
      {asksAboutImports ? (
        <div>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              name="includeImported"
              className="mt-1"
              aria-describedby="j-imported-hint"
              defaultChecked={v.includeImported === 'on'}
            />
            <span>Also welcome contacts I import from a file</span>
          </label>
          <p id="j-imported-hint" className="ml-6 text-xs text-fg-muted">
            Off by default, so importing an old list does not send everyone a welcome at once.
            People who subscribe in your store or reply START are always welcomed.
          </p>
        </div>
      ) : null}
      <ErrorText state={state} />
      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
      >
        {pending ? 'Please wait…' : 'Save journey'}
      </button>
    </form>
  );
}

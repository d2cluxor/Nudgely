'use client';

import { startTransition, useActionState, useState } from 'react';
import { List, Plus, Trash2 } from 'lucide-react';
import {
  INTERACTIVE_LIMITS,
  MENU_ACTION_LABELS,
  MENU_ACTIONS,
  type ChatMenuSettings,
  type MenuAction,
  type MenuItem,
} from '@nudgely/core';
import type { MenuFormState } from '@/app/chat-menu-actions';

const input = 'mt-1 block min-h-10 w-full rounded-md border border-border-input bg-bg px-3 text-sm';
const label = 'block text-sm font-medium';

function Counter({ value, max }: { value: string; max: number }) {
  return (
    <span className={`text-xs ${value.length > max ? 'text-danger' : 'text-fg-subtle'}`}>
      {value.length}/{max}
    </span>
  );
}

export function ChatMenuForm({
  action,
  initial,
  brand,
  canEdit,
}: {
  action: (prev: MenuFormState, form: FormData) => Promise<MenuFormState>;
  initial: ChatMenuSettings;
  brand: string;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [greeting, setGreeting] = useState(initial.greeting);
  const [buttonLabel, setButtonLabel] = useState(initial.buttonLabel);
  const [items, setItems] = useState<MenuItem[]>(initial.items);
  const [open, setOpen] = useState(true);
  const set = (i: number, patch: Partial<MenuItem>) =>
    setItems((xs) => xs.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_320px]">
      <form
        // Submitted by hand: React resets a form after an action, which would show the
        // first option in each controlled select while the saved value is different.
        onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          startTransition(() => formAction(data));
        }}
        className="space-y-5"
        data-testid="chat-menu-form"
      >
        <fieldset disabled={!canEdit} className="space-y-5">
          <label className="flex items-start gap-3 rounded-lg border border-border bg-surface p-4">
            <input
              type="checkbox"
              name="enabled"
              defaultChecked={initial.enabled}
              className="mt-1 size-4"
            />
            <span>
              <span className="font-semibold">Turn the chat menu on</span>
              <span className="block text-sm text-fg-muted">
                When a customer sends one of the words below, WhatsApp shows them this menu. It
                answers before the AI assistant, and never replaces STOP or START.
              </span>
            </span>
          </label>
          <div>
            <label htmlFor="triggers" className={label}>
              Words that open the menu
            </label>
            <input
              id="triggers"
              name="triggers"
              defaultValue={initial.triggers.join(', ')}
              className={input}
            />
            <p className="mt-1 text-xs text-fg-muted">
              Separate with commas. The whole message must match (“hi” opens it, “hi is this in
              stock?” goes to the AI or your team).
            </p>
          </div>
          <div>
            <div className="flex items-baseline justify-between">
              <label htmlFor="greeting" className={label}>
                Menu message
              </label>
              <Counter value={greeting} max={INTERACTIVE_LIMITS.body} />
            </div>
            <textarea
              id="greeting"
              name="greeting"
              rows={3}
              value={greeting}
              onChange={(e) => setGreeting(e.target.value)}
              className={`${input} py-2`}
            />
          </div>
          <div>
            <div className="flex items-baseline justify-between">
              <label htmlFor="buttonLabel" className={label}>
                Button that opens the list
              </label>
              <Counter value={buttonLabel} max={INTERACTIVE_LIMITS.listButton} />
            </div>
            <input
              id="buttonLabel"
              name="buttonLabel"
              value={buttonLabel}
              onChange={(e) => setButtonLabel(e.target.value)}
              className={input}
            />
          </div>

          <section className="space-y-3">
            <h2 className="font-semibold">Options (up to {INTERACTIVE_LIMITS.maxRows})</h2>
            {items.map((it, i) => (
              <div
                key={i}
                className="space-y-2 rounded-lg border border-border p-3"
                data-testid="menu-item"
              >
                <input type="hidden" name={`item_${i}_id`} value={it.id} />
                <div className="flex gap-2">
                  <div className="flex-1">
                    <div className="flex items-baseline justify-between">
                      <label htmlFor={`item_${i}_title`} className="text-xs font-medium">
                        Title
                      </label>
                      <Counter value={it.title} max={INTERACTIVE_LIMITS.rowTitle} />
                    </div>
                    <input
                      id={`item_${i}_title`}
                      name={`item_${i}_title`}
                      value={it.title}
                      onChange={(e) => set(i, { title: e.target.value })}
                      className={input}
                    />
                  </div>
                  <button
                    type="button"
                    aria-label={`Remove ${it.title || 'option'}`}
                    onClick={() => setItems((xs) => xs.filter((_, j) => j !== i))}
                    className="mt-5 grid size-10 place-items-center rounded-md text-fg-muted hover:bg-surface-2 hover:text-danger"
                  >
                    <Trash2 aria-hidden className="size-4" />
                  </button>
                </div>
                <div>
                  <label htmlFor={`item_${i}_description`} className="text-xs font-medium">
                    Small text under it (optional)
                  </label>
                  <input
                    id={`item_${i}_description`}
                    name={`item_${i}_description`}
                    value={it.description ?? ''}
                    maxLength={INTERACTIVE_LIMITS.rowDescription}
                    onChange={(e) => set(i, { description: e.target.value })}
                    className={input}
                  />
                </div>
                <div>
                  <label htmlFor={`item_${i}_action`} className="text-xs font-medium">
                    When chosen
                  </label>
                  <select
                    id={`item_${i}_action`}
                    name={`item_${i}_action`}
                    value={it.action}
                    onChange={(e) => set(i, { action: e.target.value as MenuAction })}
                    className={input}
                  >
                    {MENU_ACTIONS.map((a) => (
                      <option key={a} value={a}>
                        {MENU_ACTION_LABELS[a]}
                      </option>
                    ))}
                  </select>
                </div>
                {it.action === 'reply' ? (
                  <div>
                    <label htmlFor={`item_${i}_reply`} className="text-xs font-medium">
                      Reply text
                    </label>
                    <textarea
                      id={`item_${i}_reply`}
                      name={`item_${i}_reply`}
                      rows={2}
                      value={it.reply ?? ''}
                      onChange={(e) => set(i, { reply: e.target.value })}
                      className={`${input} py-2`}
                    />
                  </div>
                ) : null}
              </div>
            ))}
            {items.length < INTERACTIVE_LIMITS.maxRows ? (
              <button
                type="button"
                onClick={() =>
                  setItems((xs) => [
                    ...xs,
                    {
                      id: `item${Date.now().toString(36).slice(-5)}`,
                      title: '',
                      action: 'reply',
                    },
                  ])
                }
                className="inline-flex min-h-10 items-center gap-1.5 rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2"
              >
                <Plus aria-hidden className="size-4" /> Add an option
              </button>
            ) : null}
          </section>

          <section className="space-y-3">
            <h2 className="font-semibold">Answers</h2>
            {(
              [
                ['returnsText', 'Returns text', initial.returnsText],
                ['humanText', 'When they ask for a person', initial.humanText],
                ['noOrderText', 'When no order is found', initial.noOrderText],
              ] as const
            ).map(([name, text, value]) => (
              <div key={name}>
                <label htmlFor={name} className={label}>
                  {text}
                </label>
                <textarea
                  id={name}
                  name={name}
                  rows={2}
                  defaultValue={value}
                  className={`${input} py-2`}
                />
              </div>
            ))}
            <p className="text-xs text-fg-muted">
              “Track my order” answers with their latest order’s status and tracking link from your
              store. “Talk to a person” pauses the AI in that chat and marks it for your team.
            </p>
          </section>

          {state.error ? (
            <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
              {state.error}
            </p>
          ) : state.ok ? (
            <p role="status" className="rounded-md bg-success-bg p-3 text-sm text-success">
              Saved.
            </p>
          ) : null}
          {canEdit ? (
            <button
              type="submit"
              disabled={pending}
              className="min-h-11 rounded-md bg-primary px-5 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
            >
              {pending ? 'Saving…' : 'Save menu'}
            </button>
          ) : null}
        </fieldset>
      </form>

      <aside aria-label="Preview" className="lg:sticky lg:top-4 lg:self-start">
        <p className="mb-2 text-sm font-medium text-fg-muted">What the customer sees</p>
        <div className="wa-wall rounded-xl p-3">
          <div className="max-w-[85%] rounded-lg rounded-tl-none bg-wa-in text-wa-text shadow-sm">
            <div className="px-2.5 pt-2 pb-1.5 text-[0.9375rem]">
              <p className="font-semibold">{brand}</p>
              <p className="whitespace-pre-line">{greeting}</p>
            </div>
            <button
              type="button"
              onClick={() => setOpen(!open)}
              className="flex min-h-10 w-full items-center justify-center gap-1.5 border-t border-black/5 text-sm font-medium text-wa-link"
            >
              <List aria-hidden className="size-4" /> {buttonLabel || 'See options'}
            </button>
          </div>
          {open ? (
            <ul
              className="mt-3 divide-y divide-black/5 rounded-lg bg-wa-in text-wa-text shadow-sm"
              data-testid="menu-preview"
            >
              {items
                .filter((x) => x.title.trim())
                .map((x, i) => (
                  <li key={i} className="flex items-center justify-between gap-2 px-3 py-2">
                    <span className="min-w-0">
                      <span className="block truncate text-sm">{x.title}</span>
                      {x.description ? (
                        <span className="block truncate text-xs text-wa-meta">{x.description}</span>
                      ) : null}
                    </span>
                    <span
                      aria-hidden
                      className="size-4 shrink-0 rounded-full border-2 border-wa-meta"
                    />
                  </li>
                ))}
            </ul>
          ) : null}
        </div>
      </aside>
    </div>
  );
}

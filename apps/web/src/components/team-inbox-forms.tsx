'use client';

import { useActionState, useRef, useState } from 'react';
import { UserRound } from 'lucide-react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const input =
  'mt-1 block w-full rounded-md border border-border-input bg-bg px-3 py-2 text-sm shadow-xs';
const primary =
  'inline-flex min-h-9 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-60';

/** "Assigned to" picker in the chat header: changing it saves at once. */
export function AssignSelect({
  action,
  members,
  current,
  me,
}: {
  action: Action;
  members: { userId: string; name: string; available: boolean }[];
  current: string | null;
  me: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const formRef = useRef<HTMLFormElement>(null);
  return (
    <form ref={formRef} action={formAction} className="flex items-center gap-1.5">
      <label className="inline-flex items-center gap-1.5 rounded-full bg-white/15 py-1 pl-3 pr-1 text-sm">
        <UserRound aria-hidden className="size-4" />
        <span className="sr-only">Assigned to</span>
        <select
          name="userId"
          defaultValue={current ?? ''}
          disabled={pending}
          data-testid="assign-select"
          onChange={() => formRef.current?.requestSubmit()}
          className="max-w-36 rounded-full bg-transparent py-0.5 pr-1 text-sm outline-none [&>option]:text-fg"
        >
          <option value="">Unassigned</option>
          {members.map((m) => (
            <option key={m.userId} value={m.userId}>
              {m.userId === me ? `${m.name} (me)` : m.name}
              {m.available ? '' : ' · away'}
            </option>
          ))}
        </select>
      </label>
      {state.error ? (
        <span role="alert" className="text-xs text-white">
          {state.error}
        </span>
      ) : null}
    </form>
  );
}

export function InboxSettingsForm({
  action,
  autoAssign,
  firstReplyMinutes,
  canEdit,
}: {
  action: Action;
  autoAssign: boolean;
  firstReplyMinutes: number;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const options = [5, 10, 15, 30, 60, 120, 240, 480, 1440];
  if (!options.includes(firstReplyMinutes)) options.push(firstReplyMinutes);
  return (
    <form action={formAction} className="space-y-3" aria-label="Team inbox settings">
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          name="autoAssign"
          className="mt-0.5"
          disabled={!canEdit}
          defaultChecked={autoAssign}
        />
        <span>
          <span className="font-medium">Assign new chats automatically</span>
          <span className="block text-fg-muted">
            Each new chat goes to the next teammate who is taking chats, in turn. When a customer
            writes again, the chat goes back to the same person if they are available.
          </span>
        </span>
      </label>
      <div>
        <label htmlFor="first-reply" className="block text-sm font-medium">
          Reply within
        </label>
        <select
          id="first-reply"
          name="firstReplyMinutes"
          disabled={!canEdit}
          defaultValue={String(firstReplyMinutes)}
          className={`${input} max-w-48`}
        >
          {options
            .sort((a, b) => a - b)
            .map((m) => (
              <option key={m} value={m}>
                {m < 60 ? `${m} minutes` : m === 60 ? '1 hour' : `${m / 60} hours`}
              </option>
            ))}
        </select>
        <p className="mt-1 text-xs text-fg-muted">
          Chats waiting longer turn red in the list and show under “Overdue”.
        </p>
      </div>
      {canEdit ? (
        <div className="flex items-center gap-3">
          <button type="submit" disabled={pending} className={primary}>
            {pending ? 'Saving…' : 'Save'}
          </button>
          {state.ok ? <span className="text-sm text-success">Saved.</span> : null}
          {state.error ? (
            <span role="alert" className="text-sm text-danger">
              {state.error}
            </span>
          ) : null}
        </div>
      ) : (
        <p className="text-sm text-fg-muted">Only owners and admins can change these.</p>
      )}
    </form>
  );
}

/** Add a saved reply, or edit one (`initial`). */
export function SavedReplyForm({
  action,
  initial,
  onDone,
}: {
  action: Action;
  initial?: { shortcut: string; title: string; body: string };
  onDone?: () => void;
}) {
  const [saved, setSaved] = useState(0);
  const [state, formAction, pending] = useActionState(async (prev: FormState, form: FormData) => {
    const r = await action(prev, form);
    if (r.ok) {
      setSaved((n) => n + 1);
      onDone?.();
    }
    return r;
  }, {});
  const v = state.values ?? initial;
  return (
    <form
      action={formAction}
      key={`f-${saved}`}
      className="grid gap-3 sm:grid-cols-[10rem_1fr]"
      aria-label={initial ? `Edit /${initial.shortcut}` : 'Add a saved reply'}
    >
      <div>
        <label
          className="block text-sm font-medium"
          htmlFor={`sr-short-${initial?.shortcut ?? 'new'}`}
        >
          Shortcut
        </label>
        <input
          id={`sr-short-${initial?.shortcut ?? 'new'}`}
          name="shortcut"
          required
          maxLength={31}
          placeholder="shipping"
          defaultValue={v?.shortcut ?? ''}
          className={`${input} font-mono`}
        />
      </div>
      <div>
        <label
          className="block text-sm font-medium"
          htmlFor={`sr-title-${initial?.shortcut ?? 'new'}`}
        >
          Name
        </label>
        <input
          id={`sr-title-${initial?.shortcut ?? 'new'}`}
          name="title"
          required
          maxLength={80}
          placeholder="Shipping time"
          defaultValue={v?.title ?? ''}
          className={input}
        />
      </div>
      <div className="sm:col-span-2">
        <label
          className="block text-sm font-medium"
          htmlFor={`sr-body-${initial?.shortcut ?? 'new'}`}
        >
          Message
        </label>
        <textarea
          id={`sr-body-${initial?.shortcut ?? 'new'}`}
          name="body"
          required
          rows={3}
          maxLength={1024}
          placeholder="Hi {{first_name}}, orders ship within 2 days and reach most cities in 3–5 days."
          defaultValue={v?.body ?? ''}
          className={input}
        />
        <p className="mt-1 text-xs text-fg-muted">
          {'{{first_name}}'} becomes the customer’s first name. Type / in a chat to use it.
        </p>
      </div>
      <div className="flex items-center gap-3 sm:col-span-2">
        <button type="submit" disabled={pending} className={primary}>
          {pending ? 'Saving…' : initial ? 'Save' : 'Add saved reply'}
        </button>
        {state.error ? (
          <span role="alert" className="text-sm text-danger">
            {state.error}
          </span>
        ) : null}
      </div>
    </form>
  );
}

/** One saved reply in the list, with an inline editor. */
export function SavedReplyRow({
  reply,
  action,
  remove,
  canEdit,
}: {
  reply: { shortcut: string; title: string; body: string; useCount: number };
  action: Action;
  remove: React.ReactNode;
  canEdit: boolean;
}) {
  const [editing, setEditing] = useState(false);
  return (
    <li className="py-3">
      {editing ? (
        <SavedReplyForm action={action} initial={reply} onDone={() => setEditing(false)} />
      ) : (
        <div className="flex items-start gap-3">
          <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 font-mono text-xs">
            /{reply.shortcut}
          </span>
          <span className="min-w-0 flex-1 text-sm">
            <span className="font-medium">{reply.title}</span>
            <span className="ml-2 text-xs text-fg-subtle">
              used {reply.useCount} {reply.useCount === 1 ? 'time' : 'times'}
            </span>
            <span className="mt-0.5 block whitespace-pre-wrap text-fg-muted">{reply.body}</span>
          </span>
          {canEdit ? (
            <span className="flex shrink-0 items-center">
              <button
                type="button"
                onClick={() => setEditing(true)}
                className="min-h-9 rounded-md px-3 text-sm font-medium text-primary hover:bg-surface-2"
              >
                Edit
              </button>
              {remove}
            </span>
          ) : null}
        </div>
      )}
    </li>
  );
}

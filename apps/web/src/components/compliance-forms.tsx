'use client';

import { useActionState, useState } from 'react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const MIN = 20;
const MAX = 1000;
const btn =
  'min-h-11 rounded-md px-4 font-semibold disabled:opacity-60 bg-primary text-primary-fg hover:bg-primary-hover';
const btnSecondary =
  'min-h-11 rounded-md border border-border-input px-4 font-medium hover:bg-surface-2 disabled:opacity-60';

function Result({ state }: { state: FormState }) {
  if (state.error)
    return (
      <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
        {state.error}
      </p>
    );
  if (state.ok && state.values?.result)
    return (
      <p role="status" className="text-sm text-success">
        {state.values.result}
      </p>
    );
  return null;
}

/** Edit the next version of a notice. Published versions are shown, never edited. */
export function NoticeDraftForm({
  action,
  channel,
  purpose,
  idPrefix,
  initial,
  nextVersion,
  hasDraft,
}: {
  action: Action;
  channel: string;
  purpose: string;
  idPrefix: string;
  initial: { text: string; url: string };
  nextVersion: number;
  hasDraft: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [text, setText] = useState(state.values?.text ?? initial.text);
  const n = text.trim().length;
  return (
    <form action={formAction} className="space-y-3" aria-label={`Draft version ${nextVersion}`}>
      <input type="hidden" name="channel" value={channel} />
      <input type="hidden" name="purpose" value={purpose} />
      <div>
        <label htmlFor={`${idPrefix}-text`} className="block text-sm font-medium">
          {hasDraft ? `Version ${nextVersion} (draft)` : `Write version ${nextVersion}`}
        </label>
        <textarea
          id={`${idPrefix}-text`}
          name="text"
          rows={4}
          maxLength={MAX}
          value={text}
          onChange={(e) => setText(e.currentTarget.value)}
          aria-describedby={`${idPrefix}-count`}
          className="mt-1 block w-full rounded-md border border-border-input bg-bg px-3 py-2"
        />
        <p id={`${idPrefix}-count`} className="mt-1 text-xs text-fg-muted">
          {n} of {MAX} characters{n < MIN ? ` (at least ${MIN})` : ''}. Use the words customers see
          where they agree, for example at checkout.
        </p>
      </div>
      <div>
        <label htmlFor={`${idPrefix}-url`} className="block text-sm font-medium">
          Privacy policy link (optional)
        </label>
        <input
          id={`${idPrefix}-url`}
          name="url"
          type="url"
          defaultValue={state.values?.url ?? initial.url}
          placeholder="https://yourstore.in/policies/privacy-policy"
          className="mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3"
        />
      </div>
      <Result state={state} />
      <button type="submit" disabled={pending || n < MIN} className={btnSecondary}>
        {pending ? 'Saving…' : 'Save draft'}
      </button>
    </form>
  );
}

export function PublishNoticeForm({
  action,
  id,
  version,
  replaces,
}: {
  action: Action;
  id: string;
  version: number;
  replaces: number | null;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form
      action={formAction}
      className="space-y-2"
      onSubmit={(e) => {
        const msg = replaces
          ? `Publish version ${version}? Version ${replaces} is retired. Published versions can never be edited.`
          : `Publish version ${version}? Published versions can never be edited.`;
        if (!window.confirm(msg)) e.preventDefault();
      }}
    >
      <input type="hidden" name="id" value={id} />
      <Result state={state} />
      <button type="submit" disabled={pending} className={btn}>
        {pending ? 'Publishing…' : `Publish version ${version}`}
      </button>
    </form>
  );
}

export function DeriveTransactionalForm({
  action,
  on,
  canEdit,
}: {
  action: Action;
  on: boolean;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-3">
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          name="derive"
          defaultChecked={on}
          disabled={!canEdit}
          className="mt-1"
        />
        <span>
          Treat an order placed with a phone number or email as agreement to order updates on that
          channel
        </span>
      </label>
      <Result state={state} />
      {canEdit ? (
        <button type="submit" disabled={pending} className={btnSecondary}>
          {pending ? 'Saving…' : 'Save'}
        </button>
      ) : null}
    </form>
  );
}

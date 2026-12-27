'use client';

import { useActionState } from 'react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs';

function Feedback({ state }: { state: FormState }) {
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

export function SimulateReplyForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor="sim-phone" className="block text-sm font-medium">
            From (customer phone)
          </label>
          <input
            id="sim-phone"
            name="phone"
            required
            inputMode="tel"
            placeholder="98765 43210"
            defaultValue={state.values?.phone}
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor="sim-text" className="block text-sm font-medium">
            Message
          </label>
          <input
            id="sim-text"
            name="text"
            maxLength={1024}
            placeholder="STOP"
            defaultValue={state.values?.text}
            className={inputCls}
          />
        </div>
      </div>
      <div>
        <label htmlFor="sim-file" className="block text-sm font-medium">
          Photo, video, sticker or PDF from the customer (optional)
        </label>
        <input
          id="sim-file"
          name="file"
          type="file"
          accept="image/jpeg,image/png,image/webp,video/mp4,video/3gpp,application/pdf"
          className="mt-1 block w-full text-sm file:mr-3 file:min-h-10 file:rounded-md file:border file:border-border-input file:bg-bg file:px-3 file:text-sm"
        />
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" name="button" defaultChecked={state.values?.button === 'on'} />
        It is a button tap on the last message sent to them (“Stop promotions” opts out)
      </label>
      <Feedback state={state} />
      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-md border border-border-input px-4 font-medium hover:bg-surface-2 disabled:opacity-60"
      >
        {pending ? 'Please wait…' : 'Simulate reply'}
      </button>
    </form>
  );
}

export function AddKeywordForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-3" aria-label="Add a keyword">
      <div className="grid gap-3 sm:grid-cols-3">
        <div>
          <label htmlFor="kw-pattern" className="block text-sm font-medium">
            Keyword
          </label>
          <input
            id="kw-pattern"
            name="pattern"
            required
            maxLength={64}
            placeholder="no more"
            defaultValue={state.values?.pattern}
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor="kw-match" className="block text-sm font-medium">
            Matches
          </label>
          <select
            id="kw-match"
            name="matchType"
            defaultValue={state.values?.matchType ?? 'exact'}
            className={inputCls}
          >
            <option value="exact">The whole message</option>
            <option value="prefix">The start of the message</option>
          </select>
        </div>
        <div>
          <label htmlFor="kw-action" className="block text-sm font-medium">
            Does
          </label>
          <select
            id="kw-action"
            name="action"
            defaultValue={state.values?.action ?? 'optout_marketing'}
            className={inputCls}
          >
            <option value="optout_marketing">Opt out of promotions</option>
            <option value="optout_all">Opt out of all WhatsApp messages</option>
            <option value="optin_marketing">Subscribe again</option>
          </select>
        </div>
      </div>
      <Feedback state={state} />
      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
      >
        {pending ? 'Please wait…' : 'Add keyword'}
      </button>
    </form>
  );
}

const AUTO_REPLY_LABELS: Array<{
  key: 'optout_marketing' | 'optout_all' | 'optin_marketing';
  label: string;
}> = [
  { key: 'optout_marketing', label: 'After an opt-out from promotions (STOP)' },
  { key: 'optout_all', label: 'After an opt-out from everything (STOP ALL)' },
  { key: 'optin_marketing', label: 'After subscribing again (START)' },
];

export function AutoRepliesForm({
  action,
  enabled,
  texts,
  defaults,
  canEdit,
}: {
  action: Action;
  enabled: boolean;
  texts: Record<string, string>;
  defaults: Record<string, string>;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.values;
  return (
    <form action={formAction} className="space-y-3" aria-label="Confirmation replies">
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          name="enabled"
          disabled={!canEdit}
          defaultChecked={v ? v.enabled === 'on' : enabled}
        />
        Send a confirmation reply when someone opts out or subscribes again
      </label>
      {AUTO_REPLY_LABELS.map(({ key, label }) => (
        <div key={key}>
          <label htmlFor={`ar-${key}`} className="block text-sm font-medium">
            {label}
          </label>
          <textarea
            id={`ar-${key}`}
            name={key}
            rows={3}
            maxLength={600}
            disabled={!canEdit}
            placeholder={defaults[key]}
            defaultValue={v ? v[key] : texts[key] === defaults[key] ? '' : texts[key]}
            className="mt-1 block w-full rounded-md border border-border-input bg-bg px-3 py-2 text-sm shadow-xs"
          />
        </div>
      ))}
      <p className="text-xs text-fg-muted">
        Leave a box empty to use the suggested text shown in it. {'{brand}'} becomes your workspace
        name.
      </p>
      <Feedback state={state} />
      {canEdit ? (
        <button
          type="submit"
          disabled={pending}
          className="min-h-11 rounded-md border border-border-input px-4 font-medium hover:bg-surface-2 disabled:opacity-60"
        >
          {pending ? 'Saving…' : 'Save replies'}
        </button>
      ) : null}
    </form>
  );
}

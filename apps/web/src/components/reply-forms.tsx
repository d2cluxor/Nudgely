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
            required
            maxLength={1024}
            placeholder="STOP"
            defaultValue={state.values?.text}
            className={inputCls}
          />
        </div>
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

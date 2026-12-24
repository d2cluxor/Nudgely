'use client';

import { useActionState, useState } from 'react';
import { Rocket, ShieldCheck } from 'lucide-react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

function ErrorLine({ state }: { state: FormState }) {
  return state.error ? (
    <p role="alert" className="text-sm text-danger">
      {state.error}
    </p>
  ) : null;
}

/** Step 3: the standard notice, editable, published with one click. */
export function NoticeSetupForm({ action, initial }: { action: Action; initial: string }) {
  const [state, formAction, pending] = useActionState(action, {});
  const [text, setText] = useState(state.values?.text ?? initial);
  return (
    <form action={formAction} className="space-y-3" aria-label="Consent notice">
      <label htmlFor="setup-notice" className="block text-sm font-medium">
        What customers agree to
      </label>
      <textarea
        id="setup-notice"
        name="text"
        rows={4}
        maxLength={1000}
        value={text}
        onChange={(e) => setText(e.target.value)}
        className="block w-full rounded-md border border-border-input bg-bg px-3 py-2 text-sm"
      />
      <p className="text-xs text-fg-muted">
        Every opt-in (checkout box, links, QR codes, pop-up) quotes this version as proof. Once
        published it never changes; you can publish a new version later in Settings → Compliance.
      </p>
      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={pending || text.trim().length < 20}
          className="inline-flex min-h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
        >
          <ShieldCheck aria-hidden className="size-4" />
          {pending ? 'Publishing…' : 'Publish notice'}
        </button>
        <ErrorLine state={state} />
      </div>
    </form>
  );
}

export interface StarterOption {
  key: string;
  name: string;
  pitch: string;
  needsStore: boolean;
  installed: boolean;
}

/** Step 4: pick a journey; templates are created, sent to Meta and the journey armed. */
export function QuickStartForm({
  action,
  options,
  hasStore,
}: {
  action: Action;
  options: StarterOption[];
  hasStore: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const first = options.find((o) => hasStore || !o.needsStore)?.key ?? '';
  const [choice, setChoice] = useState(first);
  return (
    <form action={formAction} className="space-y-4" aria-label="Choose your first journey">
      <fieldset className="grid gap-3 sm:grid-cols-2">
        <legend className="sr-only">First journey</legend>
        {options.map((o) => {
          const blocked = o.needsStore && !hasStore;
          return (
            <label
              key={o.key}
              data-testid="starter"
              className={`flex cursor-pointer gap-3 rounded-lg border p-4 ${
                choice === o.key
                  ? 'border-primary bg-primary/5 ring-2 ring-primary/30'
                  : 'border-border bg-surface'
              } ${blocked ? 'cursor-not-allowed opacity-50' : 'hover:border-border-input'}`}
            >
              <input
                type="radio"
                name="playbook"
                value={o.key}
                checked={choice === o.key}
                disabled={blocked}
                onChange={() => setChoice(o.key)}
                className="mt-1 size-4"
              />
              <span>
                <span className="block font-semibold">
                  {o.name}
                  {o.installed ? (
                    <span className="ml-2 text-xs font-normal text-fg-subtle">
                      (set up already)
                    </span>
                  ) : null}
                </span>
                <span className="mt-1 block text-sm text-fg-muted">{o.pitch}</span>
                {blocked ? (
                  <span className="mt-1 block text-xs text-warning">
                    Needs your store (step 1).
                  </span>
                ) : null}
              </span>
            </label>
          );
        })}
      </fieldset>
      <p className="text-sm text-fg-muted">
        We write the WhatsApp messages for you (you can edit them later), send them to Meta for
        approval, and set up the journey. It switches on by itself the moment Meta approves, usually
        within minutes, sometimes up to a day.
      </p>
      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={pending || !choice}
          className="inline-flex min-h-11 items-center gap-2 rounded-md bg-primary px-5 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
        >
          <Rocket aria-hidden className="size-4" />
          {pending ? 'Setting up… (about 10 seconds)' : 'Set it up and send to Meta'}
        </button>
        <ErrorLine state={state} />
      </div>
    </form>
  );
}

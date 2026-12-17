'use client';

import { useActionState, useState } from 'react';
import Link from 'next/link';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs';

export interface EventChoice {
  type: string;
  label: string;
  group: string;
}

/** The signing secret, shown once with a copy button. */
export function SecretReveal({ secret, note }: { secret: string; note: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div role="status" className="space-y-2 rounded-md border border-success bg-success-bg p-3">
      <p className="text-sm font-medium">{note}</p>
      <div className="flex flex-wrap items-center gap-2">
        <code
          data-testid="webhook-secret"
          className="break-all rounded bg-bg px-2 py-1 font-mono text-sm"
        >
          {secret}
        </code>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(secret).then(() => setCopied(true));
          }}
          className="min-h-9 rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2"
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  );
}

export function AddWebhookForm({
  action,
  events,
  slug,
}: {
  action: Action;
  events: EventChoice[];
  slug: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  if (state.ok && state.values?.secret)
    return (
      <div className="space-y-3">
        <SecretReveal
          secret={state.values.secret}
          note="Endpoint added. Copy its signing secret now: it is not shown again. Your server uses it to check the Nudgely-Signature header."
        />
        <Link
          href={`/w/${slug}/settings/webhooks/${state.values.id}`}
          className="inline-block font-medium text-primary hover:underline"
        >
          Open the endpoint and send a test event
        </Link>
      </div>
    );
  const chosen = new Set((state.values?.events ?? '').split(',').filter(Boolean));
  const groups = [...new Set(events.map((e) => e.group))];
  return (
    <form action={formAction} className="space-y-4" aria-label="Add an endpoint">
      <div>
        <label htmlFor="wh-url" className="block text-sm font-medium">
          Endpoint address
        </label>
        <input
          id="wh-url"
          name="url"
          type="url"
          required
          placeholder="https://example.com/nudgely-webhooks"
          defaultValue={state.values?.url}
          aria-describedby="wh-url-hint"
          className={inputCls}
        />
        <p id="wh-url-hint" className="mt-1 text-sm text-fg-subtle">
          HTTPS on port 443 or 8443, reachable from the internet.
        </p>
      </div>
      <div>
        <label htmlFor="wh-desc" className="block text-sm font-medium">
          Description (optional)
        </label>
        <input
          id="wh-desc"
          name="description"
          maxLength={200}
          placeholder="CRM sync"
          defaultValue={state.values?.description}
          className={inputCls}
        />
      </div>
      <fieldset>
        <legend className="text-sm font-medium">Events to send</legend>
        <div className="mt-2 grid gap-4 sm:grid-cols-2">
          {groups.map((g) => (
            <div key={g}>
              <p className="text-xs font-semibold uppercase tracking-wide text-fg-muted">{g}</p>
              {events
                .filter((e) => e.group === g)
                .map((e) => (
                  <label key={e.type} className="mt-1 flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      name="events"
                      value={e.type}
                      defaultChecked={chosen.has(e.type)}
                      className="mt-1"
                    />
                    <span>
                      {e.label} <code className="text-xs text-fg-subtle">{e.type}</code>
                    </span>
                  </label>
                ))}
            </div>
          ))}
        </div>
      </fieldset>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          name="include_pii"
          defaultChecked={state.values?.include_pii === 'on'}
          className="mt-1"
        />
        <span>
          Include customer phone numbers, emails and message text. Leave off unless the receiving
          system needs them: events carry contact ids either way.
        </span>
      </label>
      {state.error ? (
        <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
          {state.error}
        </p>
      ) : null}
      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
      >
        {pending ? 'Please wait…' : 'Add endpoint'}
      </button>
    </form>
  );
}

/** Rotating shows the new secret once; the old one keeps working for 24 hours. */
export function RotateSecretForm({ action }: { action: (prev: FormState) => Promise<FormState> }) {
  const [state, formAction, pending] = useActionState(action, {});
  if (state.ok && state.values?.secret)
    return (
      <SecretReveal
        secret={state.values.secret}
        note="New signing secret. Copy it now. Events are signed with both secrets for 24 hours, so you can switch your server over without missing any."
      />
    );
  return (
    <form
      action={formAction}
      onSubmit={(e) => {
        if (
          !window.confirm(
            'Create a new signing secret? The current one keeps working for 24 hours.',
          )
        )
          e.preventDefault();
      }}
      className="inline"
    >
      <button
        type="submit"
        disabled={pending}
        className="min-h-9 rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2 disabled:opacity-60"
      >
        {pending ? '…' : 'Rotate signing secret'}
      </button>
      {state.error ? (
        <span role="alert" className="ml-2 text-sm text-danger">
          {state.error}
        </span>
      ) : null}
    </form>
  );
}

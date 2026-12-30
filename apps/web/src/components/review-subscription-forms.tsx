'use client';

import { useActionState, type ReactNode } from 'react';
import type { FormState } from '@/app/actions';
import type { WebhookSecretState } from '@/app/review-subscription-actions';
import { CopyValue } from './partner-forms';

/** A settings form whose fields come from the server page; shows errors and "Saved". */
export function StateForm({
  action,
  children,
  submitLabel,
  testId,
}: {
  action: (prev: FormState, form: FormData) => Promise<FormState>;
  children: ReactNode;
  submitLabel: string;
  testId?: string;
}) {
  const [state, run, pending] = useActionState(action, {});
  return (
    <form action={run} className="space-y-3" data-testid={testId}>
      {state.error ? (
        <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
          {state.error}
        </p>
      ) : null}
      {children}
      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={pending}
          className="min-h-11 rounded-md bg-primary px-4 text-sm font-semibold text-primary-fg disabled:opacity-60"
        >
          {pending ? 'Saving…' : submitLabel}
        </button>
        {state.ok && !pending ? (
          <span role="status" className="text-sm text-success">
            Saved.
          </span>
        ) : null}
      </div>
    </form>
  );
}

/** Make a webhook secret for the gateway dashboard; shown once. */
export function WebhookSecretButton({
  action,
  webhookUrl,
  hasSecret,
}: {
  action: (prev: WebhookSecretState) => Promise<WebhookSecretState>;
  webhookUrl: string | null;
  hasSecret: boolean;
}) {
  const [state, run, pending] = useActionState(action, {});
  if (state.secret)
    return (
      <div
        className="space-y-3 rounded-md border border-success bg-success-bg p-4"
        role="status"
        data-testid="subs-secret"
      >
        <p className="text-sm font-semibold">
          Copy the secret into your Razorpay dashboard now: it is shown only once.
        </p>
        {webhookUrl ? (
          <CopyValue value={webhookUrl} label="Webhook URL" testId="subs-webhook-url" />
        ) : null}
        <CopyValue value={state.secret} label="Webhook secret" testId="subs-secret-value" />
      </div>
    );
  return (
    <form action={run} className="space-y-2">
      {state.error ? (
        <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
          {state.error}
        </p>
      ) : null}
      <button
        type="submit"
        disabled={pending}
        onClick={(e) => {
          if (hasSecret && !window.confirm('Make a new secret? The old one stops working at once.'))
            e.preventDefault();
        }}
        className="min-h-11 rounded-md border border-border px-4 text-sm font-semibold hover:bg-surface-2 disabled:opacity-60"
      >
        {pending ? 'Making…' : hasSecret ? 'Make a new webhook secret' : 'Make the webhook secret'}
      </button>
    </form>
  );
}

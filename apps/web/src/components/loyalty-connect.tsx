'use client';

import { useActionState } from 'react';
import type { ConnectState } from '@/app/loyalty-actions';
import { CopyValue } from './partner-forms';

/**
 * Connect (or reconnect) Nector. The secret is shown only here, right after connecting: we keep
 * a hash of it, so a lost secret means reconnecting (which also changes the address).
 */
export function LoyaltyConnect({
  action,
  ingressBase,
  reconnect,
}: {
  action: (prev: ConnectState) => Promise<ConnectState>;
  ingressBase: string | null;
  reconnect: boolean;
}) {
  const [state, run, pending] = useActionState(action, {});
  if (state.secret && state.webhookKey) {
    const url = ingressBase ? `${ingressBase}/webhooks/loyalty/nector/${state.webhookKey}` : null;
    return (
      <div
        className="space-y-3 rounded-md border border-success bg-success-bg p-4"
        data-testid="loyalty-secret"
        role="status"
      >
        <p className="text-sm font-semibold">
          Connected. Copy both values into Nector now: the secret is shown only once.
        </p>
        {url ? <CopyValue value={url} label="Webhook address" testId="loyalty-url" /> : null}
        <p className="text-xs text-fg-muted">
          Header name: <span className="font-mono">x-nudgely-secret</span>
        </p>
        <CopyValue
          value={state.secret}
          label="Header value (secret)"
          testId="loyalty-secret-value"
        />
      </div>
    );
  }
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
          if (
            reconnect &&
            !window.confirm('Make a new address and secret? The old ones stop working at once.')
          )
            e.preventDefault();
        }}
        className={
          reconnect
            ? 'min-h-11 rounded-md border border-border px-4 text-sm font-medium hover:bg-surface-2 disabled:opacity-60'
            : 'min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60'
        }
        data-testid="loyalty-connect"
      >
        {pending ? 'Please wait…' : reconnect ? 'Make a new address and secret' : 'Connect Nector'}
      </button>
    </form>
  );
}

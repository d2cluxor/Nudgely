'use client';

import { useActionState } from 'react';
import type { IntegrationConnectState } from '@/app/integration-actions';
import { CopyValue } from './partner-forms';

/**
 * Connect (or reconnect) one app. The address is shown in full only here, with Shiprocket's
 * token (kept as a hash, so a lost token means reconnecting, which also changes the address).
 */
export function IntegrationConnect({
  app,
  appName,
  action,
  ingressBase,
  reconnect,
}: {
  app: string;
  appName: string;
  action: (prev: IntegrationConnectState) => Promise<IntegrationConnectState>;
  ingressBase: string | null;
  reconnect: boolean;
}) {
  const [state, run, pending] = useActionState(action, {});
  if (state.webhookKey) {
    const url = ingressBase ? `${ingressBase}/webhooks/apps/${state.webhookKey}` : null;
    return (
      <div
        className="space-y-3 rounded-md border border-success bg-success-bg p-4"
        data-testid={`integration-new-${app}`}
        role="status"
      >
        <p className="text-sm font-semibold">
          {state.token
            ? `Connected. Copy both values into ${appName} now: the token is shown only once.`
            : `Connected. Copy this address into ${appName} now.`}
        </p>
        {url ? (
          <CopyValue value={url} label="Webhook address" testId={`integration-url-${app}`} />
        ) : null}
        {state.token ? (
          <CopyValue
            value={state.token}
            label="Security token (auth type x-api-key)"
            testId={`integration-token-${app}`}
          />
        ) : null}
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
            !window.confirm('Make a new address? The old one stops working at once.')
          )
            e.preventDefault();
        }}
        className={
          reconnect
            ? 'min-h-11 rounded-md border border-border px-4 text-sm font-medium hover:bg-surface-2 disabled:opacity-60'
            : 'min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60'
        }
        data-testid={`integration-connect-${app}`}
      >
        {pending ? 'Please wait…' : reconnect ? 'Make a new address' : `Connect ${appName}`}
      </button>
    </form>
  );
}

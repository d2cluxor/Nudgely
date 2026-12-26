'use client';

import { useActionState, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { FormState } from '@/app/actions';
import type { HelpdeskConnectState } from '@/app/helpdesk-actions';
import { CopyValue } from './partner-forms';

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 font-mono text-sm shadow-xs';

const HELPDESK_SECRET_HEADER = 'X-Nudgely-Secret';

/** A multi-line value (a JSON body to paste) with a copy button. */
function CopyBlock({ label, value, testId }: { label: string; value: string; testId?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-medium">{label}</p>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(value).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
          className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2"
        >
          {copied ? (
            <Check aria-hidden className="size-4" />
          ) : (
            <Copy aria-hidden className="size-4" />
          )}
          {copied ? 'Copied' : 'Copy'}
          <span className="sr-only"> {label}</span>
        </button>
      </div>
      <pre
        className="mt-1 overflow-x-auto rounded-md border border-border-input bg-surface p-3 font-mono text-xs"
        data-testid={testId}
      >
        {value}
      </pre>
    </div>
  );
}

/**
 * Connect (or reconnect) Gorgias or Freshdesk with its subdomain, API user email (Gorgias) and
 * API key. After connecting, the webhook address, token and the two JSON bodies are shown once.
 */
export function HelpdeskConnect({
  app,
  appName,
  needsEmail,
  keyLabel,
  connectAction,
  disconnectAction,
  ingressBase,
  connected,
  bodies,
}: {
  app: string;
  appName: string;
  needsEmail: boolean;
  keyLabel: string;
  connectAction: (prev: HelpdeskConnectState, form: FormData) => Promise<HelpdeskConnectState>;
  disconnectAction: (prev: FormState) => Promise<FormState>;
  ingressBase: string | null;
  connected: { subdomain: string | null; email: string | null } | null;
  bodies: { created: string; resolved: string };
}) {
  const [state, run, pending] = useActionState(connectAction, {});
  const [dState, disconnect, disconnecting] = useActionState(disconnectAction, {});
  const [reconnecting, setReconnecting] = useState(false);

  if (state.webhookKey) {
    const url = ingressBase ? `${ingressBase}/webhooks/apps/${state.webhookKey}` : null;
    return (
      <div
        className="space-y-4 rounded-md border border-success bg-success-bg p-4"
        data-testid={`helpdesk-new-${app}`}
        role="status"
      >
        <p className="text-sm font-semibold">
          Connected. Copy these into {appName} now: the token is shown only once.
        </p>
        {url ? (
          <CopyValue value={url} label="Webhook address (POST)" testId={`helpdesk-url-${app}`} />
        ) : (
          <p className="text-sm text-danger">
            The public webhook address is not set up on this server (INGRESS_PUBLIC_URL).
          </p>
        )}
        {state.token ? (
          <div className="space-y-1">
            <p className="text-sm">
              Add a header named <span className="font-mono">{HELPDESK_SECRET_HEADER}</span> with
              this token as its value:
            </p>
            <CopyValue
              value={state.token}
              label={`${HELPDESK_SECRET_HEADER} header value`}
              testId={`helpdesk-token-${app}`}
            />
          </div>
        ) : null}
        <CopyBlock
          label="Body for “ticket created”"
          value={bodies.created}
          testId={`helpdesk-body-created-${app}`}
        />
        <CopyBlock
          label="Body for “ticket resolved”"
          value={bodies.resolved}
          testId={`helpdesk-body-resolved-${app}`}
        />
        <p className="text-xs text-fg-muted">
          Content type: application/json. Steps are under “How to set it up” below.
        </p>
      </div>
    );
  }

  if (connected && !reconnecting) {
    return (
      <div className="space-y-2">
        <p className="text-sm" data-testid={`helpdesk-connected-${app}`}>
          Connected to{' '}
          <span className="font-mono">
            {connected.subdomain ? `${connected.subdomain}.${app}.com` : appName}
          </span>
          {connected.email ? (
            <>
              {' '}
              as <span className="font-mono">{connected.email}</span>
            </>
          ) : null}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setReconnecting(true)}
            className="min-h-11 rounded-md border border-border px-4 text-sm font-medium hover:bg-surface-2"
            data-testid={`helpdesk-reconnect-${app}`}
          >
            Reconnect
          </button>
          <form
            action={disconnect}
            onSubmit={(e) => {
              if (
                !window.confirm(
                  `Disconnect ${appName}? Its API key is deleted and ticket updates it sends after this are dropped.`,
                )
              )
                e.preventDefault();
            }}
          >
            <button
              type="submit"
              disabled={disconnecting}
              className="min-h-11 rounded-md px-4 text-sm font-medium text-danger hover:bg-surface-2 disabled:opacity-60"
              data-testid={`helpdesk-disconnect-${app}`}
            >
              {disconnecting ? 'Please wait…' : 'Disconnect'}
            </button>
          </form>
        </div>
        {dState.error ? (
          <p role="alert" className="text-sm text-danger">
            {dState.error}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <form action={run} className="max-w-md space-y-4" autoComplete="off">
      {state.error ? (
        <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
          {state.error}
        </p>
      ) : null}
      {reconnecting ? (
        <p className="text-sm text-fg-muted">
          Reconnecting replaces the API key and makes a new webhook address and token. The old ones
          stop working at once.
        </p>
      ) : null}
      <label className="block text-sm font-medium">
        {appName} subdomain
        <input
          name="subdomain"
          required
          placeholder="chaico"
          defaultValue={state.values?.subdomain ?? connected?.subdomain ?? ''}
          className={inputCls}
          spellCheck={false}
          data-testid={`helpdesk-subdomain-${app}`}
        />
        <span className="mt-1 block font-normal text-fg-muted">
          The first part of your {appName} address, for example “chaico” from chaico.{app}.com.
        </span>
      </label>
      {needsEmail ? (
        <label className="block text-sm font-medium">
          API user email
          <input
            name="email"
            type="email"
            required
            placeholder="support@yourbrand.com"
            defaultValue={state.values?.email ?? connected?.email ?? ''}
            className={inputCls}
            spellCheck={false}
            data-testid={`helpdesk-email-${app}`}
          />
          <span className="mt-1 block font-normal text-fg-muted">
            The username shown next to the API key in {appName}.
          </span>
        </label>
      ) : null}
      <label className="block text-sm font-medium">
        {keyLabel}
        <input
          name="apiKey"
          type="password"
          required
          className={inputCls}
          spellCheck={false}
          autoComplete="new-password"
          data-testid={`helpdesk-key-${app}`}
        />
        <span className="mt-1 block font-normal text-fg-muted">
          Stored encrypted. Nobody, including you, can see it here again.
        </span>
      </label>
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={pending}
          className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
          data-testid={`helpdesk-connect-${app}`}
        >
          {pending ? `Checking with ${appName}…` : `Connect ${appName}`}
        </button>
        {reconnecting ? (
          <button
            type="button"
            onClick={() => setReconnecting(false)}
            className="min-h-11 rounded-md border border-border px-4 text-sm font-medium hover:bg-surface-2"
          >
            Cancel
          </button>
        ) : null}
      </div>
    </form>
  );
}

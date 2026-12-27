'use client';

import { useActionState, useState, useTransition } from 'react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;
type Gateway = 'razorpay' | 'cashfree' | 'payu';

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 font-mono text-sm shadow-xs';

const COPY: Record<
  Gateway,
  { name: string; id: string; idHint: string; secret: string; placeholder: string }
> = {
  razorpay: {
    name: 'Razorpay',
    id: 'Key id',
    idHint: 'Starts with rzp_test_ (test mode) or rzp_live_.',
    secret: 'Key secret',
    placeholder: 'rzp_live_…',
  },
  cashfree: {
    name: 'Cashfree',
    id: 'App ID',
    idHint: 'Sandbox (test) app ids start with TEST.',
    secret: 'Secret key',
    placeholder: 'TEST… or your live app id',
  },
  payu: {
    name: 'PayU',
    id: 'Merchant key',
    idHint: 'PayU keys do not say test or live, so choose below.',
    secret: 'Salt',
    placeholder: 'e.g. gtKFFx',
  },
};

/** Gateway choice, then its key id + secret. The secret field is never filled back in. */
export function ConnectGatewayForm({
  action,
  current,
}: {
  action: Action;
  current: Gateway | null;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [gateway, setGateway] = useState<Gateway>(
    (state.values?.provider as Gateway | undefined) ?? current ?? 'razorpay',
  );
  const c = COPY[gateway];
  const done = state.ok ? COPY[(state.values?.provider as Gateway | undefined) ?? gateway] : null;
  return (
    <form action={formAction} className="space-y-4" autoComplete="off">
      {state.error ? (
        <p role="alert" className="rounded-md border border-danger bg-danger-bg p-3 text-sm">
          {state.error}
        </p>
      ) : null}
      {done ? (
        <p role="status" className="rounded-md border border-success bg-success-bg p-3 text-sm">
          {done.name} is connected. New payment links go through your {done.name} account.
        </p>
      ) : null}
      <fieldset>
        <legend className="text-sm font-medium">Gateway</legend>
        <div className="mt-1 flex flex-wrap gap-2" role="radiogroup">
          {(Object.keys(COPY) as Gateway[]).map((g) => (
            <label
              key={g}
              className={`inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-md border px-3 text-sm ${
                gateway === g ? 'border-primary bg-primary/5' : 'border-border'
              }`}
            >
              <input
                type="radio"
                name="provider"
                value={g}
                checked={gateway === g}
                onChange={() => setGateway(g)}
              />
              {COPY[g].name}
            </label>
          ))}
        </div>
      </fieldset>
      <label className="block text-sm font-medium">
        {c.id}
        <input
          key={`id-${gateway}`}
          name="key_id"
          required
          placeholder={c.placeholder}
          defaultValue={state.values?.provider === gateway ? (state.values?.key_id ?? '') : ''}
          className={inputCls}
          spellCheck={false}
        />
        <span className="mt-1 block font-normal text-fg-muted">{c.idHint}</span>
      </label>
      <label className="block text-sm font-medium">
        {c.secret}
        <input
          key={`secret-${gateway}`}
          name="key_secret"
          type="password"
          required
          className={inputCls}
          spellCheck={false}
          autoComplete="new-password"
        />
        <span className="mt-1 block font-normal text-fg-muted">
          Stored encrypted. Nobody, including you, can see it here again.
        </span>
      </label>
      {gateway === 'payu' ? (
        <fieldset>
          <legend className="text-sm font-medium">These are</legend>
          <div className="mt-1 flex flex-wrap gap-4 text-sm">
            <label className="inline-flex min-h-11 items-center gap-2">
              <input
                type="radio"
                name="mode"
                value="test"
                required
                defaultChecked={state.values?.mode !== 'live'}
              />
              Test keys (no money moves)
            </label>
            <label className="inline-flex min-h-11 items-center gap-2">
              <input
                type="radio"
                name="mode"
                value="live"
                defaultChecked={state.values?.mode === 'live'}
              />
              Live keys
            </label>
          </div>
        </fieldset>
      ) : null}
      <button
        type="submit"
        disabled={pending}
        className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-60"
      >
        {pending
          ? `Checking with ${c.name}…`
          : current === gateway
            ? 'Replace keys'
            : current
              ? `Switch to ${c.name}`
              : `Connect ${c.name}`}
      </button>
    </form>
  );
}

export function DisconnectGatewayButton({
  action,
  name,
}: {
  action: () => Promise<FormState>;
  name: string;
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <div>
      <button
        type="button"
        disabled={pending}
        onClick={() => {
          if (
            !window.confirm(
              `Disconnect ${name}? New payment links become test links. Links already sent keep working until they expire.`,
            )
          )
            return;
          start(async () => {
            const r = await action();
            setError(r.error ?? null);
          });
        }}
        className="inline-flex min-h-9 items-center rounded-md border border-border px-3 text-sm hover:bg-surface-2 disabled:opacity-60"
      >
        {pending ? 'Disconnecting…' : 'Disconnect'}
      </button>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** Refund all or part of a paid link. Opens from the link's row in the Payments list. */
export function RefundForm({
  action,
  maxRupees,
  gatewayName,
}: {
  action: Action;
  maxRupees: string;
  gatewayName: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <span className="flex flex-col items-end gap-1">
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="inline-flex min-h-9 items-center rounded-md border border-border px-3 text-sm hover:bg-surface-2"
        >
          Refund
        </button>
        {state.error ? (
          <span role="alert" className="text-sm text-danger">
            {state.error}
          </span>
        ) : state.ok ? (
          <span role="status" className="text-sm text-success">
            Refund sent to {gatewayName}.
          </span>
        ) : null}
      </span>
    );
  return (
    <form
      action={(fd) => {
        if (
          !window.confirm(
            `Refund ₹${String(fd.get('amount'))} through ${gatewayName}? This cannot be undone.`,
          )
        )
          return;
        setOpen(false);
        formAction(fd);
      }}
      className="mt-2 grid w-full gap-3 rounded-md border border-border bg-surface-2 p-3 sm:grid-cols-[10rem_1fr_auto] sm:items-end"
    >
      <label className="block text-sm font-medium">
        Amount (₹)
        <input
          name="amount"
          inputMode="decimal"
          required
          defaultValue={state.values?.amount ?? maxRupees}
          className={inputCls}
        />
        <span className="mt-1 block font-normal text-fg-muted">Up to ₹{maxRupees}</span>
      </label>
      <label className="block text-sm font-medium">
        Reason (optional)
        <input
          name="reason"
          maxLength={200}
          defaultValue={state.values?.reason ?? ''}
          className="mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 text-sm shadow-xs"
        />
        <span className="mt-1 block font-normal text-fg-muted">Shown to {gatewayName}.</span>
      </label>
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={pending}
          className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-60"
        >
          {pending ? 'Refunding…' : 'Refund'}
        </button>
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="inline-flex min-h-11 items-center rounded-md border border-border px-3 text-sm hover:bg-bg"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

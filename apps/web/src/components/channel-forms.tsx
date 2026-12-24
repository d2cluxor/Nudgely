'use client';

import { useActionState, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  KeyRound,
  Loader2,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import type { FormState } from '@/app/actions';

type FormAction = (prev: FormState, form: FormData) => Promise<FormState>;
type PlainAction = (prev: FormState) => Promise<FormState>;

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 font-mono text-sm shadow-xs focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30';

export function CopyField({
  label,
  value,
  testId,
}: {
  label: string;
  value: string;
  testId?: string;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div>
      <span className="block text-xs font-medium uppercase tracking-wide text-fg-muted">
        {label}
      </span>
      <div className="mt-1 flex items-center gap-2">
        <code
          data-testid={testId}
          className="min-w-0 flex-1 truncate rounded-md border border-border bg-bg px-3 py-2 font-mono text-sm"
        >
          {value}
        </code>
        <button
          type="button"
          aria-label={`Copy ${label.toLowerCase()}`}
          onClick={() => {
            void navigator.clipboard?.writeText(value).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
          className="inline-flex min-h-9 items-center gap-1 rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2"
        >
          {copied ? (
            <Check aria-hidden className="size-4 text-success" />
          ) : (
            <Copy aria-hidden className="size-4" />
          )}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  );
}

const STEPS = [
  {
    icon: Smartphone,
    title: 'Get your number ready in Meta',
    body: (
      <>
        In{' '}
        <a
          href="https://business.facebook.com/"
          target="_blank"
          rel="noreferrer"
          className="font-medium text-primary hover:underline"
        >
          Meta Business Suite <ExternalLink aria-hidden className="inline size-3" />
        </a>
        , add your WhatsApp Business number to a Meta app with the WhatsApp product. The number
        can’t be in use on the WhatsApp phone app.
      </>
    ),
  },
  {
    icon: KeyRound,
    title: 'Copy two IDs and a token',
    body: (
      <>
        Under <strong>WhatsApp → API setup</strong> you’ll find the <strong>phone number ID</strong>{' '}
        and the <strong>WhatsApp Business Account ID</strong>. In Business settings → System users,
        create a permanent token with <code className="text-xs">whatsapp_business_messaging</code>{' '}
        and <code className="text-xs">whatsapp_business_management</code>.
      </>
    ),
  },
  {
    icon: ShieldCheck,
    title: 'Paste them here',
    body: <>We check them with Meta before saving. The token is encrypted and never shown again.</>,
  },
];

export function ConnectWhatsAppForm({ action, from }: { action: FormAction; from?: 'setup' }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_1.1fr]">
      <ol className="space-y-4" aria-label="How to connect">
        {STEPS.map((s, i) => (
          <li key={s.title} className="flex gap-3">
            <span className="relative grid size-9 shrink-0 place-items-center rounded-full bg-primary/10 text-primary">
              <s.icon aria-hidden className="size-4" />
              <span className="absolute -right-1 -top-1 grid size-4 place-items-center rounded-full bg-primary text-[10px] font-bold text-primary-fg">
                {i + 1}
              </span>
            </span>
            <div>
              <p className="font-medium">{s.title}</p>
              <p className="mt-0.5 text-sm text-fg-muted">{s.body}</p>
            </div>
          </li>
        ))}
      </ol>
      <form
        action={formAction}
        aria-label="Connect a WhatsApp number"
        className="space-y-4 rounded-lg border border-border bg-bg p-4"
      >
        {from ? <input type="hidden" name="from" value={from} /> : null}
        <div>
          <label htmlFor="wa-phone-id" className="block text-sm font-medium">
            Phone number ID
          </label>
          <input
            id="wa-phone-id"
            name="phoneNumberId"
            required
            inputMode="numeric"
            autoComplete="off"
            defaultValue={state.values?.phoneNumberId}
            placeholder="e.g. 106540352242922"
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor="wa-waba-id" className="block text-sm font-medium">
            WhatsApp Business Account ID
          </label>
          <input
            id="wa-waba-id"
            name="wabaId"
            required
            inputMode="numeric"
            autoComplete="off"
            defaultValue={state.values?.wabaId}
            placeholder="e.g. 102290129340398"
            className={inputCls}
          />
        </div>
        <div>
          <label htmlFor="wa-token" className="block text-sm font-medium">
            Permanent access token
          </label>
          <input
            id="wa-token"
            name="accessToken"
            type="password"
            required
            autoComplete="off"
            placeholder="EAAG…"
            className={inputCls}
          />
        </div>
        {state.error ? (
          <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
            {state.error}
          </p>
        ) : null}
        <button
          type="submit"
          disabled={pending}
          className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
        >
          {pending ? <Loader2 aria-hidden className="size-4 animate-spin" /> : null}
          {pending ? 'Checking with Meta…' : 'Connect number'}
        </button>
      </form>
    </div>
  );
}

/** "Check now" with its result shown inline. */
export function CheckChannelButton({ action }: { action: PlainAction }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="inline-flex flex-wrap items-center gap-2">
      <button
        type="submit"
        disabled={pending}
        className="inline-flex min-h-9 items-center gap-1 rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2 disabled:opacity-60"
      >
        {pending ? <Loader2 aria-hidden className="size-4 animate-spin" /> : null}
        {pending ? 'Checking…' : 'Check now'}
      </button>
      {state.error ? (
        <span role="alert" className="text-sm text-danger">
          {state.error}
        </span>
      ) : state.values?.note ? (
        <span role="status" className="text-sm text-success">
          {state.values.note}
        </span>
      ) : null}
    </form>
  );
}

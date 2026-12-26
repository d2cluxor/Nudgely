'use client';

import { useActionState, useMemo, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import {
  SMS_LIMITS,
  SMS_TOKENS,
  dltText,
  sampleSms,
  smsSegments,
  type SmsPurpose,
} from '@nudgely/core/sms';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;
const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs disabled:opacity-60';

function Feedback({ state, okText }: { state: FormState; okText?: string }) {
  if (state.error)
    return (
      <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
        {state.error}
      </p>
    );
  return state.ok && okText ? (
    <p role="status" className="text-sm text-success">
      {okText}
    </p>
  ) : null;
}

function Submit({
  pending,
  children,
  testId,
}: {
  pending: boolean;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <button
      type="submit"
      disabled={pending}
      data-testid={testId}
      className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
    >
      {pending ? 'Please wait…' : children}
    </button>
  );
}

/** MSG91 key (when connecting) plus the DLT entity id and headers. */
export function SmsSenderForm({
  action,
  initial,
  withKey,
  submitLabel,
}: {
  action: Action;
  initial?: { dltEntityId: string; header: string; promoHeader: string };
  withKey?: boolean;
  submitLabel: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const id = withKey ? 'sms-new' : 'sms-edit';
  return (
    <form action={formAction} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        {withKey ? (
          <div className="sm:col-span-2">
            <label htmlFor={`${id}-key`} className="block text-sm font-medium">
              MSG91 auth key
            </label>
            <input
              id={`${id}-key`}
              name="key"
              type="password"
              autoComplete="off"
              required
              className={inputCls}
            />
            <p className="mt-1 text-xs text-fg-muted">
              MSG91 → Settings → Authkey. Stored encrypted; we check it first.
            </p>
          </div>
        ) : null}
        <div className="sm:col-span-2">
          <label htmlFor={`${id}-pe`} className="block text-sm font-medium">
            DLT Principal Entity ID
          </label>
          <input
            id={`${id}-pe`}
            name="dltEntityId"
            inputMode="numeric"
            required
            defaultValue={initial?.dltEntityId}
            placeholder="1201160000000001234"
            className={inputCls}
          />
          <p className="mt-1 text-xs text-fg-muted">
            From your DLT portal (Jio, Vodafone Idea, Airtel…), 12–25 digits.
          </p>
        </div>
        <div>
          <label htmlFor={`${id}-h`} className="block text-sm font-medium">
            Header for order updates
          </label>
          <input
            id={`${id}-h`}
            name="header"
            required
            maxLength={6}
            defaultValue={initial?.header}
            placeholder="ROSECO"
            className={`${inputCls} uppercase`}
          />
          <p className="mt-1 text-xs text-fg-muted">
            6 letters, as registered. Customers see it as e.g. JD-ROSECO-S.
          </p>
        </div>
        <div>
          <label htmlFor={`${id}-p`} className="block text-sm font-medium">
            Header for promotions (optional)
          </label>
          <input
            id={`${id}-p`}
            name="promoHeader"
            inputMode="numeric"
            maxLength={6}
            defaultValue={initial?.promoHeader}
            placeholder="600123"
            className={inputCls}
          />
          <p className="mt-1 text-xs text-fg-muted">6 digits. Needed only for marketing SMS.</p>
        </div>
      </div>
      <Feedback state={state} okText={withKey ? undefined : 'Saved.'} />
      <Submit pending={pending} testId={withKey ? 'sms-connect' : 'sms-sender-save'}>
        {submitLabel}
      </Submit>
    </form>
  );
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        });
      }}
      className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-border bg-bg px-3 text-sm hover:bg-surface-2"
    >
      {done ? (
        <Check aria-hidden className="size-4 text-success" />
      ) : (
        <Copy aria-hidden className="size-4" />
      )}
      {done ? 'Copied' : 'Copy DLT text'}
    </button>
  );
}

/** Name, purpose, text with tokens; shows the text to register on DLT and how it reads. */
export function SmsTemplateForm({
  action,
  initial,
  brand,
}: {
  action: Action;
  initial?: { name: string; purpose: SmsPurpose; body: string; dltTemplateId: string };
  brand: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [body, setBody] = useState(initial?.body ?? '');
  const [purpose, setPurpose] = useState<SmsPurpose>(initial?.purpose ?? 'transactional');
  const area = useRef<HTMLTextAreaElement>(null);
  const preview = useMemo(() => sampleSms(body, brand), [body, brand]);
  const dlt = useMemo(() => dltText(body), [body]);
  const seg = useMemo(() => smsSegments(preview), [preview]);
  const insert = (token: string) => {
    const el = area.current;
    const at = el?.selectionStart ?? body.length;
    const next = `${body.slice(0, at)}{{${token}}}${body.slice(el?.selectionEnd ?? at)}`;
    setBody(next);
    requestAnimationFrame(() => {
      el?.focus();
      const pos = at + token.length + 4;
      el?.setSelectionRange(pos, pos);
    });
  };
  const key = initial ? 'edit' : 'new';
  return (
    <form action={formAction} className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor={`sms-${key}-name`} className="block text-sm font-medium">
            Name
          </label>
          <input
            id={`sms-${key}-name`}
            name="name"
            required
            maxLength={SMS_LIMITS.name}
            defaultValue={initial?.name}
            placeholder="Order shipped"
            className={inputCls}
          />
        </div>
        <fieldset>
          <legend className="block text-sm font-medium">Type</legend>
          <div className="mt-1 flex gap-2">
            {(
              [
                ['transactional', 'Order update'],
                ['marketing', 'Promotion'],
              ] as const
            ).map(([v, label]) => (
              <label
                key={v}
                className={`flex min-h-11 flex-1 cursor-pointer items-center justify-center rounded-md border px-3 text-sm ${purpose === v ? 'border-primary bg-primary/10 font-medium' : 'border-border-input'}`}
              >
                <input
                  type="radio"
                  name="purpose"
                  value={v}
                  checked={purpose === v}
                  onChange={() => setPurpose(v)}
                  className="sr-only"
                />
                {label}
              </label>
            ))}
          </div>
        </fieldset>
      </div>
      <div>
        <label htmlFor={`sms-${key}-body`} className="block text-sm font-medium">
          Message
        </label>
        <div className="mt-1 flex flex-wrap gap-1.5" aria-label="Insert a field">
          {Object.entries(SMS_TOKENS).map(([k, t]) => (
            <button
              key={k}
              type="button"
              onClick={() => insert(k)}
              className="min-h-8 rounded-full border border-border bg-bg px-2.5 text-xs hover:border-primary"
            >
              + {t.label}
            </button>
          ))}
        </div>
        <textarea
          ref={area}
          id={`sms-${key}-body`}
          name="body"
          required
          rows={4}
          maxLength={SMS_LIMITS.text}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder="Hi {{first_name}}, your order {{order_name}} from {{brand_name}} is on its way: {{tracking_url}}"
          className={`${inputCls} py-2`}
        />
        <p className="mt-1 text-xs text-fg-muted" data-testid="sms-segments">
          {seg.units} characters · {seg.segments} SMS{seg.segments === 1 ? '' : ' parts'}
          {seg.encoding === 'ucs2' ? ' · Hindi/emoji text: 70 characters per part' : ''}
          {purpose === 'marketing'
            ? ' · promotions must say how to opt out (e.g. "Reply STOP to opt out")'
            : ''}
        </p>
      </div>
      <div className="grid gap-3 lg:grid-cols-2">
        <div className="rounded-lg border border-border bg-surface-2 p-3">
          <div className="mb-2 flex items-center gap-2">
            <p className="flex-1 text-sm font-semibold">Register this on DLT</p>
            <CopyButton text={dlt} />
          </div>
          <p
            className="whitespace-pre-wrap break-words font-mono text-xs"
            data-testid="sms-dlt-text"
          >
            {dlt || '—'}
          </p>
          <p className="mt-2 text-xs text-fg-muted">
            Category: {purpose === 'marketing' ? 'Promotional' : 'Service Implicit'}. Each field is
            one <code>{'{#var#}'}</code> (up to 30 characters); links are <code>{'{#url#}'}</code> —
            whitelist your tracking and store domains on DLT too.
          </p>
        </div>
        <div className="rounded-lg border border-border p-3">
          <p className="mb-2 text-sm font-semibold">How it reads</p>
          <div
            className="max-w-sm rounded-2xl rounded-bl-sm bg-surface-2 px-3 py-2 text-sm"
            data-testid="sms-preview"
          >
            {preview || <span className="text-fg-muted">Your message</span>}
          </div>
        </div>
      </div>
      <div className="max-w-sm">
        <label htmlFor={`sms-${key}-dlt`} className="block text-sm font-medium">
          DLT template ID
        </label>
        <input
          id={`sms-${key}-dlt`}
          name="dltTemplateId"
          inputMode="numeric"
          defaultValue={initial?.dltTemplateId}
          placeholder="Add after DLT approves it"
          className={inputCls}
        />
        <p className="mt-1 text-xs text-fg-muted">Nothing is sent until this is filled in.</p>
      </div>
      <Feedback state={state} okText="Saved." />
      <Submit pending={pending} testId="sms-template-save">
        {initial ? 'Save changes' : 'Save SMS'}
      </Submit>
    </form>
  );
}

export function SmsTestForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="flex flex-wrap items-end gap-2">
      <div className="min-w-48 flex-1">
        <label className="block text-sm font-medium">
          Send a test to
          <input
            name="phone"
            inputMode="tel"
            required
            placeholder="98765 43210"
            className={inputCls}
          />
        </label>
      </div>
      <Submit pending={pending} testId="sms-test-send">
        Send test
      </Submit>
      <div className="basis-full">
        <Feedback state={state} okText="Queued. The result shows here in a minute." />
      </div>
    </form>
  );
}

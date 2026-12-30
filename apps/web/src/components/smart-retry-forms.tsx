'use client';

import { useActionState } from 'react';
import { RotateCcw } from 'lucide-react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const selectCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs disabled:opacity-70';
const HOURS: Array<{ value: number; label: string }> = [
  { value: 0, label: 'Off' },
  { value: 24, label: 'After 24 hours' },
  { value: 48, label: 'After 48 hours (recommended)' },
  { value: 72, label: 'After 72 hours' },
];

function Result({ state }: { state: FormState }) {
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

/** Settings → Sending rules: the brand's default for the automatic resend. */
export function RetrySettingsForm({
  action,
  current,
  canEdit,
}: {
  action: Action;
  current: number;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-3" aria-label="Automatic resend">
      <div className="max-w-sm">
        <label htmlFor="retry-hours" className="block text-sm font-medium">
          Resend once after WhatsApp’s marketing limit
        </label>
        <select
          id="retry-hours"
          name="autoRetryHours"
          defaultValue={state.values?.autoRetryHours ?? String(current)}
          disabled={!canEdit}
          className={selectCls}
        >
          {HOURS.map((h) => (
            <option key={h.value} value={h.value}>
              {h.label}
            </option>
          ))}
        </select>
      </div>
      <Result state={state} />
      {canEdit ? (
        <button
          type="submit"
          disabled={pending}
          className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
        >
          {pending ? 'Saving…' : 'Save'}
        </button>
      ) : null}
    </form>
  );
}

interface Option {
  id: string;
  name: string;
  usable: boolean;
  why: string | null;
}

/** Campaign page: automatic resend, offer end and the SMS / email backup. */
export function CampaignRetryForm({
  action,
  initial,
  editable,
  sms,
  email,
}: {
  action: Action;
  initial: {
    autoRetryHours: number;
    offerEndsAt: string;
    fallbackSmsTemplateId: string;
    fallbackEmailTemplateId: string;
  };
  editable: { autoRetry: boolean; fallback: boolean };
  sms: { ready: boolean; why: string | null; templates: Option[] };
  email: { ready: boolean; why: string | null; templates: Option[] };
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.values ?? {};
  const picker = (
    id: string,
    name: string,
    label: string,
    ch: { ready: boolean; why: string | null; templates: Option[] },
    value: string,
    help: string,
  ) => (
    <div>
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
      </label>
      <select
        id={id}
        name={name}
        defaultValue={value}
        disabled={!editable.fallback || (!ch.ready && !value)}
        className={selectCls}
        aria-describedby={`${id}-help`}
      >
        <option value="">No backup</option>
        {ch.templates.map((t) => (
          <option key={t.id} value={t.id} disabled={!t.usable && t.id !== value}>
            {t.name}
            {t.usable ? '' : ` (${t.why})`}
          </option>
        ))}
      </select>
      <p id={`${id}-help`} className="mt-1 text-xs text-fg-muted">
        {ch.ready ? help : ch.why}
      </p>
    </div>
  );
  return (
    <form action={formAction} className="space-y-4" aria-label="Resend and backup">
      {editable.fallback ? <input type="hidden" name="withFallback" value="1" /> : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="cr-hours" className="block text-sm font-medium">
            Resend after WhatsApp’s marketing limit
          </label>
          <select
            id="cr-hours"
            name="autoRetryHours"
            defaultValue={v.autoRetryHours ?? String(initial.autoRetryHours)}
            disabled={!editable.autoRetry}
            className={selectCls}
            aria-describedby="cr-hours-help"
          >
            {HOURS.map((h) => (
              <option key={h.value} value={h.value}>
                {h.label}
              </option>
            ))}
          </select>
          <p id="cr-hours-help" className="mt-1 text-xs text-fg-muted">
            Once per person, only if they still allow marketing, inside your sending hours.
          </p>
        </div>
        <div>
          <label htmlFor="cr-offer" className="block text-sm font-medium">
            Offer ends (optional, India time)
          </label>
          <input
            id="cr-offer"
            type="datetime-local"
            name="offerEndsAt"
            defaultValue={v.offerEndsAt ?? initial.offerEndsAt}
            disabled={!editable.autoRetry}
            className={selectCls}
            aria-describedby="cr-offer-help"
          />
          <p id="cr-offer-help" className="mt-1 text-xs text-fg-muted">
            No resends after this. A template’s own validity and countdown also count.
          </p>
        </div>
        {picker(
          'cr-sms',
          'fallbackSmsTemplateId',
          'If WhatsApp fails, send SMS',
          sms,
          v.fallbackSmsTemplateId ?? initial.fallbackSmsTemplateId,
          'Promotional DLT template; only to customers who allow marketing SMS, 10 am–9 pm.',
        )}
        {picker(
          'cr-email',
          'fallbackEmailTemplateId',
          'If WhatsApp fails, send email',
          email,
          v.fallbackEmailTemplateId ?? initial.fallbackEmailTemplateId,
          'Only to customers who allow marketing email. Sent if the SMS cannot go.',
        )}
      </div>
      {!editable.fallback ? (
        <p className="text-xs text-fg-muted">
          Backup channels can only be changed while the campaign is a draft.
        </p>
      ) : null}
      <Result state={state} />
      {editable.autoRetry ? (
        <button
          type="submit"
          disabled={pending}
          className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
        >
          {pending ? 'Saving…' : 'Save'}
        </button>
      ) : null}
    </form>
  );
}

/** Inbox: "Retry" under a failed message. */
export function RetryMessageButton({
  action,
}: {
  action: (prev: FormState) => Promise<FormState>;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="inline">
      <button
        type="submit"
        disabled={pending || state.ok}
        className="inline-flex min-h-8 items-center gap-1 rounded-md px-2 text-xs font-medium text-primary hover:bg-surface-2 disabled:opacity-60"
      >
        <RotateCcw aria-hidden className="size-3.5" />
        {pending ? 'Retrying…' : state.ok ? 'Retry queued' : 'Retry'}
      </button>
      {state.error ? (
        <span role="alert" className="ml-1 text-xs text-danger">
          {state.error}
        </span>
      ) : null}
    </form>
  );
}

'use client';

import { useActionState, useState } from 'react';
import type { FormState } from '@/app/actions';
import { Alerts, areaCls, btnPrimary, inputCls, stateKey } from './security-forms';

// Forms for F4: support tickets (Help and console), status page incidents and wallet refunds.

type Action = (prev: FormState, form: FormData) => Promise<FormState>;
type Option = { value: string; label: string };

const btnSecondary =
  'inline-flex min-h-10 items-center rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2 disabled:opacity-60';

function Screenshot() {
  return (
    <label className="block text-sm font-medium">
      Screenshot{' '}
      <span className="font-normal text-fg-muted">(optional: JPG, PNG or WebP, up to 5 MB)</span>
      <input
        type="file"
        name="screenshot"
        accept="image/jpeg,image/png,image/webp"
        className="mt-1 block text-sm"
      />
    </label>
  );
}

export function NewTicketForm({
  action,
  categories,
  target,
}: {
  action: Action;
  categories: Option[];
  target: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.values ?? {};
  return (
    <form action={formAction} key={stateKey(state)} className="space-y-3" data-testid="new-ticket">
      <label className="block text-sm font-medium">
        Subject
        <input
          name="subject"
          required
          minLength={3}
          maxLength={200}
          defaultValue={v.subject}
          className={inputCls}
        />
      </label>
      <label className="block text-sm font-medium">
        What is it about?
        <select name="category" required defaultValue={v.category ?? ''} className={inputCls}>
          <option value="" disabled>
            Choose…
          </option>
          {categories.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </select>
      </label>
      <label className="block text-sm font-medium">
        What happened?
        <textarea
          name="description"
          required
          minLength={10}
          maxLength={10000}
          rows={6}
          defaultValue={v.description}
          className={areaCls}
          placeholder="What you did, what you expected, and what you saw instead."
        />
      </label>
      <Screenshot />
      <Alerts state={state} />
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={pending} className={btnPrimary}>
          {pending ? 'Sending…' : 'Send to Nudgely support'}
        </button>
        <span className="text-sm text-fg-muted">We aim to reply within {target}.</span>
      </div>
    </form>
  );
}

export function TicketReplyForm({
  action,
  label = 'Send reply',
}: {
  action: Action;
  label?: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form
      action={formAction}
      key={stateKey(state)}
      className="space-y-3"
      data-testid="ticket-reply"
    >
      <label className="block text-sm font-medium">
        Your reply
        <textarea
          name="body"
          required
          maxLength={10000}
          rows={4}
          defaultValue={state.error ? state.values?.body : ''}
          className={areaCls}
        />
      </label>
      <Screenshot />
      <Alerts state={state} ok="Sent." />
      <button type="submit" disabled={pending} className={btnPrimary}>
        {pending ? 'Sending…' : label}
      </button>
    </form>
  );
}

/** A button that runs an action with no fields (resolve, withdraw). */
export function PlainActionButton({
  action,
  label,
  confirmText,
}: {
  action: () => Promise<FormState>;
  label: string;
  confirmText?: string;
}) {
  const [state, formAction, pending] = useActionState(async () => action(), {});
  return (
    <form
      action={formAction}
      onSubmit={(e) => {
        if (confirmText && !window.confirm(confirmText)) e.preventDefault();
      }}
    >
      <Alerts state={state} />
      <button type="submit" disabled={pending} className={btnSecondary}>
        {pending ? 'Please wait…' : label}
      </button>
    </form>
  );
}

export function StaffReplyForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, {});
  const [internal, setInternal] = useState(false);
  return (
    <form action={formAction} key={stateKey(state)} className="space-y-3" data-testid="staff-reply">
      <label className="block text-sm font-medium">
        {internal
          ? 'Internal note (only Nudgely staff see it)'
          : 'Reply to the brand (they get an email)'}
        <textarea
          name="body"
          required
          maxLength={10000}
          rows={5}
          defaultValue={state.error ? state.values?.body : ''}
          className={`${areaCls} ${internal ? 'bg-warning-bg' : ''}`}
        />
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          name="internal"
          checked={internal}
          onChange={(e) => setInternal(e.target.checked)}
        />
        Internal note
      </label>
      <Alerts state={state} ok={internal ? 'Note added.' : 'Reply sent.'} />
      <button type="submit" disabled={pending} className={btnPrimary}>
        {pending ? 'Saving…' : internal ? 'Add note' : 'Send reply'}
      </button>
    </form>
  );
}

/** One select and a button (ticket status, assignee). */
export function SelectForm({
  action,
  name,
  label,
  options,
  value,
  button,
}: {
  action: Action;
  name: string;
  label: string;
  options: Option[];
  value: string;
  button: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} key={stateKey(state)} className="space-y-2">
      <label className="block text-sm font-medium">
        {label}
        <select name={name} defaultValue={value} className={inputCls}>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <Alerts state={state} ok="Saved." />
      <button type="submit" disabled={pending} className={btnSecondary}>
        {pending ? 'Saving…' : button}
      </button>
    </form>
  );
}

export function IncidentForm({
  action,
  statuses,
  components,
  update,
  defaults,
}: {
  action: Action;
  statuses: Option[];
  components: Option[];
  /** An update to an incident (no title; components optional). */
  update?: boolean;
  defaults?: { status?: string; impact?: string; components?: string[] };
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.error ? (state.values ?? {}) : {};
  return (
    <form action={formAction} key={stateKey(state)} className="space-y-3">
      {update ? null : (
        <label className="block text-sm font-medium">
          Title brands see
          <input
            name="title"
            required
            minLength={3}
            maxLength={200}
            defaultValue={v.title}
            className={inputCls}
          />
        </label>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-sm font-medium">
          Status
          <select
            name="status"
            defaultValue={v.status ?? defaults?.status ?? 'investigating'}
            className={inputCls}
          >
            {statuses.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-sm font-medium">
          Impact
          <select
            name="impact"
            defaultValue={v.impact ?? defaults?.impact ?? 'degraded'}
            className={inputCls}
          >
            <option value="degraded">Slower or partly failing</option>
            <option value="outage">Not working</option>
          </select>
        </label>
      </div>
      <fieldset className="text-sm">
        <legend className="font-medium">
          Affected{update ? ' (leave all unticked to keep as is)' : ''}
        </legend>
        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
          {components.map((c) => (
            <label key={c.value} className="flex items-center gap-1.5">
              <input
                type="checkbox"
                name="components"
                value={c.value}
                defaultChecked={!update && defaults?.components?.includes(c.value)}
              />
              {c.label}
            </label>
          ))}
        </div>
      </fieldset>
      <label className="block text-sm font-medium">
        Update for brands (plain words: what is affected, what we are doing)
        <textarea
          name="body"
          required
          minLength={3}
          maxLength={2000}
          rows={3}
          defaultValue={v.body}
          className={areaCls}
        />
      </label>
      <Alerts
        state={state}
        ok={update ? 'Update posted.' : 'Incident posted on the status page.'}
      />
      <button type="submit" disabled={pending} className={btnPrimary}>
        {pending ? 'Posting…' : update ? 'Post update' : 'Post incident'}
      </button>
    </form>
  );
}

export function RefundRequestForm({ action, balance }: { action: Action; balance: string }) {
  const [open, setOpen] = useState(false);
  const [state, formAction, pending] = useActionState(action, {});
  if (!open && !state.error)
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={btnSecondary}
        data-testid="refund-open"
      >
        Ask for a refund of unused balance
      </button>
    );
  return (
    <form
      action={formAction}
      className="space-y-3 rounded-md border border-border p-3"
      data-testid="refund-form"
    >
      <p className="text-sm">
        Your unused balance is {balance}. We pay it back, with the GST you paid on it, to the card,
        UPI or bank account you topped up with. A Nudgely owner approves it, usually within 2
        working days.
      </p>
      <label className="block text-sm font-medium">
        Amount in ₹{' '}
        <span className="font-normal text-fg-muted">(leave empty for the whole balance)</span>
        <input
          name="amount"
          type="number"
          min={1}
          step="0.01"
          defaultValue={state.values?.amount}
          className={inputCls}
        />
      </label>
      <label className="block text-sm font-medium">
        Anything we should know? <span className="font-normal text-fg-muted">(optional)</span>
        <input
          name="reason"
          maxLength={1000}
          defaultValue={state.values?.reason}
          className={inputCls}
        />
      </label>
      <Alerts state={state} ok="Request sent. We will email you when it is approved." />
      <div className="flex gap-2">
        <button type="submit" disabled={pending} className={btnPrimary}>
          {pending ? 'Sending…' : 'Ask for refund'}
        </button>
        <button type="button" onClick={() => setOpen(false)} className={btnSecondary}>
          Not now
        </button>
      </div>
    </form>
  );
}

export function RefundDecisionForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} key={stateKey(state)} className="space-y-2">
      <label className="block text-sm font-medium">
        Note for the brand <span className="font-normal text-fg-muted">(needed to reject)</span>
        <input
          name="note"
          maxLength={1000}
          defaultValue={state.values?.note}
          className={inputCls}
        />
      </label>
      <Alerts state={state} ok="Done." />
      <div className="flex gap-2">
        <button
          type="submit"
          name="decision"
          value="approve"
          disabled={pending}
          className={btnPrimary}
        >
          Approve and refund
        </button>
        <button
          type="submit"
          name="decision"
          value="reject"
          disabled={pending}
          className={btnSecondary}
        >
          Reject
        </button>
      </div>
    </form>
  );
}

export function RefundLinePaidForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} key={stateKey(state)} className="flex flex-wrap items-end gap-2">
      <label className="block text-sm font-medium">
        Bank transfer reference (UTR)
        <input name="reference" required maxLength={200} className={inputCls} />
      </label>
      <button type="submit" disabled={pending} className={btnSecondary}>
        Mark paid
      </button>
      <Alerts state={state} />
    </form>
  );
}

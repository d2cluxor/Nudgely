'use client';

import { useActionState, useState } from 'react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs disabled:opacity-60';
const primaryBtn =
  'min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60';

function ErrorText({ state }: { state: FormState }) {
  return state.error ? (
    <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
      {state.error}
    </p>
  ) : null;
}

/** Approve (with the count typed back for large sends) or reject with a note. */
export function ApprovalDecision({
  approve,
  reject,
  sendable,
  largeSend,
  noteMax,
}: {
  approve: Action;
  reject: Action;
  sendable: number;
  largeSend: boolean;
  noteMax: number;
}) {
  const [aState, approveAction, approving] = useActionState(approve, {});
  const [rState, rejectAction, rejecting] = useActionState(reject, {});
  const [rejectOpen, setRejectOpen] = useState(false);
  const count = sendable.toLocaleString('en-IN');
  return (
    <div className="space-y-4" data-testid="approval-decision">
      <form
        action={approveAction}
        className="space-y-3"
        onSubmit={(e) => {
          if (!largeSend && !window.confirm(`Approve and send to about ${count} people?`))
            e.preventDefault();
        }}
      >
        {largeSend ? (
          <div>
            <label htmlFor="approve-confirm" className="block text-sm font-medium">
              This goes to {count} people. Type {sendable} to approve.
            </label>
            <input
              id="approve-confirm"
              name="confirm"
              inputMode="numeric"
              autoComplete="off"
              required
              className={inputCls}
            />
          </div>
        ) : null}
        <ErrorText state={aState} />
        <button type="submit" disabled={approving} className={primaryBtn}>
          {approving ? 'Please wait…' : 'Approve'}
        </button>
      </form>
      {rejectOpen ? (
        <form action={rejectAction} className="space-y-3">
          <div>
            <label htmlFor="reject-note" className="block text-sm font-medium">
              What should they change?
            </label>
            <textarea
              id="reject-note"
              name="note"
              required
              maxLength={noteMax}
              rows={3}
              defaultValue={rState.values?.note}
              className={`${inputCls} py-2`}
            />
          </div>
          <ErrorText state={rState} />
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={rejecting}
              className="min-h-11 rounded-md border border-danger px-4 font-semibold text-danger hover:bg-danger-bg disabled:opacity-60"
            >
              {rejecting ? 'Please wait…' : 'Reject'}
            </button>
            <button
              type="button"
              onClick={() => setRejectOpen(false)}
              className="min-h-11 rounded-md px-4 text-sm font-medium text-primary hover:bg-surface-2"
            >
              Back
            </button>
          </div>
        </form>
      ) : (
        <button
          type="button"
          onClick={() => setRejectOpen(true)}
          className="min-h-11 rounded-md px-4 text-sm font-medium text-danger hover:bg-danger-bg"
        >
          Reject with a note
        </button>
      )}
    </div>
  );
}

/** Settings → Sending rules: whether campaigns need an owner or admin to approve them. */
export function ApprovalSettingsForm({
  action,
  current,
  canEdit,
}: {
  action: Action;
  current: { required: boolean; minRecipients: number | null };
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [required, setRequired] = useState(current.required);
  const [useMin, setUseMin] = useState(current.minRecipients !== null);
  return (
    <form action={formAction} className="space-y-4" aria-label="Campaign approval">
      <label className="flex min-h-11 items-center gap-3">
        <input
          type="checkbox"
          name="required"
          className="size-5"
          checked={required}
          disabled={!canEdit}
          onChange={(e) => setRequired(e.currentTarget.checked)}
        />
        <span>Campaigns need approval</span>
      </label>
      {required ? (
        <div className="space-y-2 pl-8">
          <label className="flex min-h-11 items-center gap-3 text-sm">
            <input
              type="checkbox"
              name="useMin"
              className="size-4"
              checked={useMin}
              disabled={!canEdit}
              onChange={(e) => setUseMin(e.currentTarget.checked)}
            />
            <span>Only campaigns to more than</span>
            <input
              name="minRecipients"
              type="number"
              min={1}
              max={10000000}
              aria-label="Number of people"
              defaultValue={current.minRecipients ?? 1000}
              disabled={!canEdit || !useMin}
              className="min-h-10 w-28 rounded-md border border-border-input bg-bg px-2"
            />
            <span>people</span>
          </label>
          <p className="text-sm text-fg-muted">
            Marketers’ campaigns wait for an owner or admin. Owners and admins send their own
            without approval.
          </p>
        </div>
      ) : null}
      <ErrorText state={state} />
      {state.ok ? (
        <p role="status" className="text-sm text-success">
          Saved.
        </p>
      ) : null}
      {canEdit ? (
        <button type="submit" disabled={pending} className={primaryBtn}>
          {pending ? 'Saving…' : 'Save'}
        </button>
      ) : (
        <p className="text-sm text-fg-muted">Only an owner or admin can change this.</p>
      )}
    </form>
  );
}

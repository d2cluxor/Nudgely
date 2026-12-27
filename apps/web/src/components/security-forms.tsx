'use client';

import { useActionState } from 'react';
import type { FormState } from '@/app/actions';

// Forms for the security programme (C11): console compliance pages and the brand team review.

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

export const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 text-sm shadow-xs';
export const areaCls =
  'mt-1 block w-full rounded-md border border-border-input bg-bg px-3 py-2 text-sm shadow-xs';
export const btnPrimary =
  'inline-flex min-h-11 items-center rounded-md bg-primary px-4 font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-60';
const btnSecondary =
  'inline-flex min-h-10 items-center rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2 disabled:opacity-60';
const btnDanger =
  'inline-flex min-h-10 items-center rounded-md border border-danger px-3 text-sm font-medium text-danger hover:bg-danger-bg disabled:opacity-60';

let saves = 0;
const keys = new WeakMap<FormState, number>();
/**
 * A key that changes with each action result. React resets a form after its action runs, and a
 * <select> does not pick up a new defaultValue, so forms with selects remount on each result.
 */
export function stateKey(state: FormState): number {
  if (!keys.has(state)) keys.set(state, ++saves);
  return keys.get(state)!;
}

export function Alerts({ state, ok }: { state: FormState; ok?: string }) {
  return (
    <>
      {state.error ? (
        <p role="alert" className="rounded-md border border-danger bg-danger-bg p-3 text-sm">
          {state.error}
        </p>
      ) : null}
      {state.ok && ok ? (
        <p role="status" className="rounded-md border border-success bg-success-bg p-3 text-sm">
          {ok}
        </p>
      ) : null}
    </>
  );
}

/** One button that runs an action (start a review). */
export function RunButton({
  action,
  label,
  testId,
  confirmText,
}: {
  action: (prev: FormState) => Promise<FormState>;
  label: string;
  testId?: string;
  confirmText?: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form
      action={formAction}
      className="space-y-2"
      onSubmit={(e) => {
        if (confirmText && !window.confirm(confirmText)) e.preventDefault();
      }}
    >
      <Alerts state={state} />
      <button type="submit" disabled={pending} className={btnPrimary} data-testid={testId}>
        {pending ? 'Please wait…' : label}
      </button>
    </form>
  );
}

/** Mark a recurring compliance task done, with notes and an optional evidence link. */
export function TaskDoneForm({
  action,
  taskKey,
  today,
}: {
  action: Action;
  taskKey: string;
  today: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.ok ? {} : (state.values ?? {});
  return (
    <form action={formAction} className="space-y-3" data-testid={`task-done-${taskKey}`}>
      <Alerts state={state} ok="Saved. The next due date has moved on." />
      <div className="grid gap-3 sm:grid-cols-[10rem_1fr]">
        <label className="block text-sm font-medium">
          Done on
          <input
            type="date"
            name="doneOn"
            required
            max={today}
            defaultValue={v.doneOn || today}
            className={inputCls}
          />
        </label>
        <label className="block text-sm font-medium">
          Evidence link (optional)
          <input
            type="url"
            name="evidenceUrl"
            pattern="https://.*"
            placeholder="https://drive.google.com/…"
            defaultValue={v.evidenceUrl ?? ''}
            className={inputCls}
          />
        </label>
      </div>
      <label className="block text-sm font-medium">
        What was done and what you found
        <textarea
          name="notes"
          required
          minLength={3}
          maxLength={4000}
          rows={3}
          defaultValue={v.notes ?? ''}
          className={areaCls}
        />
      </label>
      <button type="submit" disabled={pending} className={btnPrimary}>
        {pending ? 'Saving…' : 'Mark done'}
      </button>
    </form>
  );
}

/**
 * Keep / Remove / Change for one person in an access review. Remove and change apply at once,
 * so they need a note and a confirmation.
 */
export function AccessDecisionForm({
  action,
  email,
  current,
  options,
  self,
  lockedReason,
  testPrefix,
  changeLabel,
}: {
  action: Action;
  email: string;
  current: string;
  options: Array<{ value: string; label: string }>;
  /** Keep only (own row, or the brand owner). */
  self: boolean;
  lockedReason?: string;
  testPrefix: string;
  /** "level" or "role". */
  changeLabel: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.ok ? {} : (state.values ?? {});
  const others = options.filter((o) => o.value !== current);
  return (
    <form
      action={formAction}
      className="space-y-2"
      onSubmit={(e) => {
        const submitter = (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
        const d = submitter?.value;
        const msg =
          d === 'remove'
            ? `Remove ${email} now? They lose access straight away.`
            : d === 'change'
              ? `Change the ${changeLabel} of ${email} now? It applies straight away.`
              : null;
        if (msg && !window.confirm(msg)) e.preventDefault();
      }}
    >
      {state.error ? (
        <p role="alert" className="text-sm text-danger">
          {state.error}
        </p>
      ) : null}
      {self ? (
        <p className="text-xs text-fg-subtle">{lockedReason}</p>
      ) : (
        <div className="grid gap-2 sm:grid-cols-[1fr_10rem]">
          <label className="block text-xs font-medium text-fg-muted">
            Note (needed to remove or change)
            <input
              name="note"
              required
              minLength={3}
              maxLength={1000}
              placeholder="For example: left the company"
              defaultValue={v.note ?? ''}
              className={inputCls}
            />
          </label>
          <label className="block text-xs font-medium text-fg-muted">
            New {changeLabel}
            <select
              name={changeLabel === 'level' ? 'newLevel' : 'newRole'}
              defaultValue={v.newLevel || v.newRole || others[0]?.value}
              className={inputCls}
            >
              {others.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          name="decision"
          value="keep"
          formNoValidate
          disabled={pending}
          className={btnSecondary}
          data-testid={`${testPrefix}-keep-${email}`}
        >
          Keep
        </button>
        <button
          type="submit"
          name="decision"
          value="remove"
          disabled={pending || self}
          className={btnDanger}
          data-testid={`${testPrefix}-remove-${email}`}
        >
          Remove
        </button>
        <button
          type="submit"
          name="decision"
          value="change"
          disabled={pending || self || others.length === 0}
          className={btnSecondary}
          data-testid={`${testPrefix}-change-${email}`}
        >
          Change {changeLabel}
        </button>
      </div>
    </form>
  );
}

/** Close a review once everyone is decided. */
export function CompleteReviewForm({
  action,
  undecided,
  testId,
}: {
  action: Action;
  undecided: number;
  testId: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-3">
      <Alerts state={state} ok="Review completed." />
      <label className="block text-sm font-medium">
        Notes for the record (optional)
        <textarea
          name="notes"
          rows={2}
          maxLength={4000}
          placeholder="Anything worth noting, for example follow-ups"
          defaultValue={state.values?.notes ?? ''}
          className={areaCls}
        />
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={pending || undecided > 0}
          className={btnPrimary}
          data-testid={testId}
        >
          {pending ? 'Saving…' : 'Complete review'}
        </button>
        {undecided > 0 ? (
          <span className="text-sm text-fg-muted">
            {undecided} {undecided === 1 ? 'person' : 'people'} still to decide.
          </span>
        ) : null}
      </div>
    </form>
  );
}

export interface IncidentDefaults {
  title: string;
  severity: string;
  status: string;
  detectedAt: string; // datetime-local, India time
  summary: string;
  personalData: boolean;
  certInReportable: boolean;
  certInReportedAt: string;
  dpdpNotifiedAt: string;
  brandsAffected: string;
  rootCause: string;
  actions: string;
}

/** Record or edit an incident. Times are India time. */
export function IncidentForm({
  action,
  defaults,
  severities,
  statuses,
  isNew,
  testId,
}: {
  action: Action;
  defaults: IncidentDefaults;
  severities: Array<{ value: string; label: string }>;
  statuses: Array<{ value: string; label: string }>;
  isNew: boolean;
  testId: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const e = state.error ? state.values : undefined;
  const val = (k: Exclude<keyof IncidentDefaults, 'personalData' | 'certInReportable'>) =>
    e ? (e[k] ?? '') : defaults[k];
  const checked = (k: 'personalData' | 'certInReportable') => (e ? e[k] === 'on' : defaults[k]);
  return (
    <form key={stateKey(state)} action={formAction} className="space-y-4" data-testid={testId}>
      <Alerts state={state} ok="Saved." />
      <label className="block text-sm font-medium">
        Title
        <input
          name="title"
          required
          minLength={3}
          maxLength={200}
          placeholder="For example: API key posted in a public repo"
          defaultValue={val('title')}
          className={inputCls}
        />
      </label>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="block text-sm font-medium">
          Severity
          <select name="severity" required defaultValue={val('severity')} className={inputCls}>
            <option value="" disabled>
              Choose…
            </option>
            {severities.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-sm font-medium">
          Status
          <select name="status" defaultValue={val('status') || 'open'} className={inputCls}>
            {statuses.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-sm font-medium">
          Detected at (IST)
          <input
            type="datetime-local"
            name="detectedAt"
            required
            defaultValue={val('detectedAt')}
            className={inputCls}
          />
        </label>
      </div>
      <label className="block text-sm font-medium">
        What happened
        <textarea
          name="summary"
          required
          minLength={3}
          maxLength={4000}
          rows={4}
          defaultValue={val('summary')}
          className={areaCls}
        />
      </label>
      <fieldset className="grid gap-3 rounded-md border border-border p-3 sm:grid-cols-2">
        <legend className="px-1 text-sm font-medium">Reporting</legend>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            name="certInReportable"
            defaultChecked={checked('certInReportable')}
            className="mt-1 size-4"
          />
          <span>Must be reported to CERT-In (within 6 hours of detection)</span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            name="personalData"
            defaultChecked={checked('personalData')}
            className="mt-1 size-4"
          />
          <span>Personal data affected (DPDP notice to the Board and the people affected)</span>
        </label>
        <label className="block text-sm font-medium">
          Reported to CERT-In at (IST)
          <input
            type="datetime-local"
            name="certInReportedAt"
            defaultValue={val('certInReportedAt')}
            className={inputCls}
          />
        </label>
        <label className="block text-sm font-medium">
          DPDP notice sent at (IST)
          <input
            type="datetime-local"
            name="dpdpNotifiedAt"
            defaultValue={val('dpdpNotifiedAt')}
            className={inputCls}
          />
        </label>
        <label className="block text-sm font-medium">
          Brands affected
          <input
            type="number"
            name="brandsAffected"
            min={0}
            step={1}
            placeholder="Leave empty if not known"
            defaultValue={val('brandsAffected')}
            className={inputCls}
          />
        </label>
      </fieldset>
      <label className="block text-sm font-medium">
        Root cause {isNew ? '(when known)' : '(needed to close)'}
        <textarea
          name="rootCause"
          maxLength={4000}
          rows={3}
          defaultValue={val('rootCause')}
          className={areaCls}
        />
      </label>
      <label className="block text-sm font-medium">
        Actions taken and follow-ups
        <textarea
          name="actions"
          maxLength={4000}
          rows={3}
          defaultValue={val('actions')}
          className={areaCls}
        />
      </label>
      <button type="submit" disabled={pending} className={btnPrimary}>
        {pending ? 'Saving…' : isNew ? 'Record incident' : 'Save changes'}
      </button>
    </form>
  );
}

/** Add a timeline update to an incident. */
export function IncidentNoteForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-3" data-testid="incident-note">
      <Alerts state={state} />
      <label className="block text-sm font-medium">
        Add an update
        <textarea
          name="note"
          required
          maxLength={4000}
          rows={3}
          placeholder="What changed, who was told, what is next"
          defaultValue={state.ok ? '' : (state.values?.note ?? '')}
          className={areaCls}
        />
      </label>
      <button type="submit" disabled={pending} className={btnPrimary}>
        {pending ? 'Saving…' : 'Add update'}
      </button>
    </form>
  );
}

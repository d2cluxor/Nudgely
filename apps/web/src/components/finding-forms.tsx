'use client';

import { useActionState } from 'react';
import type { FormState } from '@/app/actions';
import { Alerts, areaCls, btnPrimary, inputCls, stateKey } from './security-forms';

// Forms for the audit findings list (E10) in the console Compliance area.

type Action = (prev: FormState, form: FormData) => Promise<FormState>;
type Option = { value: string; label: string };

export interface FindingDefaults {
  title: string;
  source: string;
  sourceRef: string;
  control: string;
  severity: string;
  status: string;
  description: string;
  remediation: string;
  riskAcceptance: string;
  evidenceUrl: string;
  ownerStaff: string;
  dueOn: string;
}

export function FindingForm({
  action,
  defaults,
  sources,
  severities,
  statuses,
  owners,
  isNew,
}: {
  action: Action;
  defaults: FindingDefaults;
  sources: Option[];
  severities: Option[];
  statuses: Option[];
  owners: Option[];
  isNew: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const e = state.error ? state.values : undefined;
  const val = (k: keyof FindingDefaults) => (e ? (e[k] ?? '') : defaults[k]);
  const select = (
    name: keyof FindingDefaults,
    label: string,
    options: Option[],
    placeholder?: string,
  ) => (
    <label className="block text-sm font-medium">
      {label}
      <select name={name} defaultValue={val(name)} required={!placeholder} className={inputCls}>
        <option value="" disabled={!placeholder}>
          {placeholder ?? 'Choose…'}
        </option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <form
      // Redraw after each save so dropdowns show what was sent (React resets the form after an action).
      key={stateKey(state)}
      action={formAction}
      className="space-y-4"
      data-testid="finding-form"
    >
      <Alerts state={state} ok="Saved." />
      <label className="block text-sm font-medium">
        Title
        <input
          name="title"
          required
          minLength={3}
          maxLength={200}
          placeholder="For example: Old TLS version on the status page"
          defaultValue={val('title')}
          className={inputCls}
        />
      </label>
      <div className="grid gap-3 sm:grid-cols-3">
        {select('source', 'Found by', sources)}
        {select('severity', 'Severity', severities)}
        {select('status', 'Status', statuses)}
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="block text-sm font-medium">
          Report or ticket ref <span className="font-normal text-fg-muted">(optional)</span>
          <input
            name="sourceRef"
            maxLength={100}
            placeholder="PT-2027-Q1"
            defaultValue={val('sourceRef')}
            className={inputCls}
          />
        </label>
        <label className="block text-sm font-medium">
          Control <span className="font-normal text-fg-muted">(optional)</span>
          <input
            name="control"
            maxLength={100}
            placeholder="ISO A.8.8 / SOC 2 CC7.1"
            defaultValue={val('control')}
            className={inputCls}
          />
        </label>
        <label className="block text-sm font-medium">
          Fix by
          <input name="dueOn" type="date" defaultValue={val('dueOn')} className={inputCls} />
          {isNew ? (
            <span className="mt-1 block text-xs font-normal text-fg-muted">
              Empty: 7 days critical, 30 high, 90 medium, 180 low.
            </span>
          ) : null}
        </label>
      </div>
      {select('ownerStaff', 'Owner', owners, 'No owner yet')}
      <label className="block text-sm font-medium">
        What was found
        <textarea
          name="description"
          required
          maxLength={4000}
          rows={4}
          defaultValue={val('description')}
          className={areaCls}
        />
      </label>
      <label className="block text-sm font-medium">
        Fix <span className="font-normal text-fg-muted">(needed to mark it fixed)</span>
        <textarea
          name="remediation"
          maxLength={4000}
          rows={3}
          defaultValue={val('remediation')}
          className={areaCls}
        />
      </label>
      <label className="block text-sm font-medium">
        Why the risk is accepted{' '}
        <span className="font-normal text-fg-muted">
          (needed for “Risk accepted”: reason and who agreed)
        </span>
        <textarea
          name="riskAcceptance"
          maxLength={2000}
          rows={2}
          defaultValue={val('riskAcceptance')}
          className={areaCls}
        />
      </label>
      <label className="block text-sm font-medium">
        Evidence link <span className="font-normal text-fg-muted">(optional, https)</span>
        <input
          name="evidenceUrl"
          type="url"
          maxLength={500}
          placeholder="https://…"
          defaultValue={val('evidenceUrl')}
          className={inputCls}
        />
      </label>
      <button type="submit" disabled={pending} className={btnPrimary}>
        {pending ? 'Saving…' : isNew ? 'Record finding' : 'Save changes'}
      </button>
    </form>
  );
}

export function FindingNoteForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-3" data-testid="finding-note">
      <Alerts state={state} />
      <label className="block text-sm font-medium">
        Add an update
        <textarea
          name="note"
          required
          maxLength={4000}
          rows={3}
          placeholder="Progress, who was told, what is next"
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

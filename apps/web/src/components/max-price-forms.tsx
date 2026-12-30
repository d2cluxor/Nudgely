'use client';

import { useActionState, useState } from 'react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const fieldCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs disabled:opacity-70';
const rupees = (paise: number | null) => (paise ? (paise / 100).toFixed(2) : '');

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

function CapFields({
  idPrefix,
  cap,
  buyerCap,
  disabled,
}: {
  idPrefix: string;
  cap: string;
  buyerCap: string;
  disabled: boolean;
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div>
        <label htmlFor={`${idPrefix}-cap`} className="block text-sm font-medium">
          Most you pay per delivered message (₹)
        </label>
        <input
          id={`${idPrefix}-cap`}
          name="cap"
          inputMode="decimal"
          placeholder="0.75"
          defaultValue={cap}
          disabled={disabled}
          className={fieldCls}
        />
      </div>
      <div>
        <label htmlFor={`${idPrefix}-buyer`} className="block text-sm font-medium">
          For likely buyers (₹, optional)
        </label>
        <input
          id={`${idPrefix}-buyer`}
          name="buyerCap"
          inputMode="decimal"
          placeholder="1.00"
          defaultValue={buyerCap}
          disabled={disabled}
          className={fieldCls}
        />
      </div>
    </div>
  );
}

/** Settings → Sending rules: the brand's default max price for marketing messages. */
export function MaxPriceSettingsForm({
  action,
  current,
  options,
  canEdit,
}: {
  action: Action;
  current: {
    enabled: boolean;
    defaultCapPaise: number | null;
    buyerCapPaise: number | null;
    unavailableAction: string;
  };
  options: ReadonlyArray<{ value: string; label: string; hint: string }>;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.values;
  return (
    <form action={formAction} className="space-y-4" aria-label="Max price">
      <label className="flex items-center gap-2 text-sm font-medium">
        <input
          type="checkbox"
          name="enabled"
          defaultChecked={v ? v.enabled === 'on' : current.enabled}
          disabled={!canEdit}
          className="size-4"
        />
        Cap what WhatsApp charges for marketing messages
      </label>
      <CapFields
        idPrefix="mp"
        cap={v?.cap ?? rupees(current.defaultCapPaise)}
        buyerCap={v?.buyerCap ?? rupees(current.buyerCapPaise)}
        disabled={!canEdit}
      />
      <fieldset>
        <legend className="text-sm font-medium">Where WhatsApp does not offer max price</legend>
        <div className="mt-1 space-y-2">
          {options.map((o) => (
            <label key={o.value} className="flex gap-2 text-sm">
              <input
                type="radio"
                name="unavailableAction"
                value={o.value}
                defaultChecked={(v?.unavailableAction ?? current.unavailableAction) === o.value}
                disabled={!canEdit}
                className="mt-1"
              />
              <span>
                <span className="font-medium">{o.label}</span>
                <span className="block text-fg-muted">{o.hint}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <Result state={state} />
      {canEdit ? (
        <button
          type="submit"
          disabled={pending}
          className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 font-medium text-primary-fg disabled:opacity-70"
        >
          {pending ? 'Saving…' : 'Save max price'}
        </button>
      ) : null}
    </form>
  );
}

/** Campaign page: use the brand default, no cap, or this campaign's own caps. */
export function CampaignMaxPriceForm({
  action,
  current,
  brandLabel,
  canEdit,
}: {
  action: Action;
  current: { mode: string; capPaise: number | null; buyerCapPaise: number | null };
  brandLabel: string;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [mode, setMode] = useState(state.values?.mode ?? current.mode);
  const modes = [
    { value: 'default', label: `Brand default (${brandLabel})` },
    { value: 'custom', label: 'Set for this campaign' },
    { value: 'off', label: 'No cap: Meta’s normal rate' },
  ];
  return (
    <form action={formAction} className="space-y-3" aria-label="Campaign max price">
      <fieldset>
        <legend className="sr-only">Max price</legend>
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          {modes.map((m) => (
            <label key={m.value} className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="mode"
                value={m.value}
                checked={mode === m.value}
                onChange={() => setMode(m.value)}
                disabled={!canEdit}
              />
              {m.label}
            </label>
          ))}
        </div>
      </fieldset>
      {mode === 'custom' ? (
        <CapFields
          idPrefix="cmp"
          cap={state.values?.cap ?? rupees(current.capPaise)}
          buyerCap={state.values?.buyerCap ?? rupees(current.buyerCapPaise)}
          disabled={!canEdit}
        />
      ) : null}
      <Result state={state} />
      {canEdit ? (
        <button
          type="submit"
          disabled={pending}
          className="inline-flex min-h-10 items-center rounded-md border border-border px-4 text-sm font-medium hover:bg-surface-2 disabled:opacity-70"
        >
          {pending ? 'Saving…' : 'Save'}
        </button>
      ) : null}
    </form>
  );
}

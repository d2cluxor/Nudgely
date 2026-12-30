'use client';

import { startTransition, useActionState, useState, useTransition } from 'react';
import { Check } from 'lucide-react';
import { GST_STATES, WALLET_MIN_TOPUP_INR, formatPaise, gstSplit } from '@nudgely/core';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs';
const primaryBtn =
  'inline-flex min-h-11 items-center justify-center rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60';
const secondaryBtn =
  'inline-flex min-h-11 items-center justify-center rounded-md border border-border-input bg-surface px-4 font-medium hover:bg-surface-2 disabled:opacity-60';

function Alert({ state, ok }: { state: FormState; ok?: string }) {
  if (state.error)
    return (
      <p
        role="alert"
        className="rounded-md border border-danger bg-danger-bg p-3 text-sm text-danger"
      >
        {state.error}
      </p>
    );
  if (state.ok && (ok || state.values?.note))
    return (
      <p role="status" className="rounded-md border border-success bg-success-bg p-3 text-sm">
        {state.values?.note ?? ok}
      </p>
    );
  return null;
}

export interface ProfileValues {
  legal_name: string;
  gstin: string;
  address_line1: string;
  address_line2: string;
  city: string;
  state_code: string;
  pincode: string;
  emails: string;
}

export function BillingProfileForm({
  action,
  initial,
  canEdit,
}: {
  action: Action;
  initial: ProfileValues | null;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = { ...(initial ?? {}), ...(state.values ?? {}) } as Partial<ProfileValues>;
  // Controlled, so a failed save does not reset it; a GSTIN's first two digits pick it.
  const [stateCode, setStateCode] = useState(initial?.state_code ?? '');
  const field = (
    name: keyof ProfileValues,
    label: string,
    opts: {
      required?: boolean;
      hint?: string;
      placeholder?: string;
      mono?: boolean;
      onChange?: (v: string) => void;
    } = {},
  ) => (
    <label className="block text-sm font-medium">
      {label}
      {opts.required === false ? (
        <span className="font-normal text-fg-muted"> (optional)</span>
      ) : null}
      <input
        name={name}
        required={opts.required !== false}
        defaultValue={v[name] ?? ''}
        placeholder={opts.placeholder}
        disabled={!canEdit}
        onChange={opts.onChange ? (e) => opts.onChange?.(e.target.value) : undefined}
        className={`${inputCls} ${opts.mono ? 'font-mono uppercase' : ''}`}
        spellCheck={false}
      />
      {opts.hint ? <span className="mt-1 block font-normal text-fg-muted">{opts.hint}</span> : null}
    </label>
  );
  return (
    <form
      // Submitted by hand so React does not reset the fields after saving.
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        startTransition(() => formAction(data));
      }}
      className="space-y-4"
      data-testid="billing-profile-form"
    >
      <Alert state={state} ok="Saved. These details go on your next invoice." />
      <div className="grid gap-4 sm:grid-cols-2">
        {field('legal_name', 'Legal business name')}
        {field('gstin', 'GSTIN', {
          onChange: (g) => {
            const code = g.trim().slice(0, 2);
            if (/^[0-9]{2}$/.test(code) && GST_STATES[code]) setStateCode(code);
          },
          required: false,
          placeholder: '27AAPFU0939F1ZV',
          mono: true,
          hint: 'Add it to claim input tax credit. Its state sets the place of supply.',
        })}
        {field('address_line1', 'Address')}
        {field('address_line2', 'Address line 2', { required: false })}
        {field('city', 'City')}
        <label className="block text-sm font-medium">
          State
          <select
            name="state_code"
            required
            value={stateCode}
            onChange={(e) => setStateCode(e.target.value)}
            disabled={!canEdit}
            className={inputCls}
          >
            <option value="" disabled>
              Choose…
            </option>
            {Object.entries(GST_STATES)
              .sort((a, b) => a[1].localeCompare(b[1]))
              .map(([code, name]) => (
                <option key={code} value={code}>
                  {name}
                </option>
              ))}
          </select>
        </label>
        {field('pincode', 'PIN code', { placeholder: '411001' })}
        {field('emails', 'Send invoices to', {
          required: false,
          placeholder: 'accounts@yourbrand.in',
          hint: 'Up to 5 addresses, separated by commas.',
        })}
      </div>
      {canEdit ? (
        <button type="submit" disabled={pending} className={primaryBtn}>
          {pending ? 'Saving…' : 'Save billing details'}
        </button>
      ) : (
        <p className="text-sm text-fg-muted">
          Only the workspace owner can change billing details.
        </p>
      )}
    </form>
  );
}

export interface QuoteView {
  kind: 'new' | 'renewal' | 'upgrade' | 'downgrade';
  lines: Array<{ description: string; taxableMinor: number }>;
  taxableMinor: number;
  cgstMinor: number;
  sgstMinor: number;
  igstMinor: number;
  totalMinor: number;
  note: string;
}
export interface PlanCard {
  code: string;
  name: string;
  monthlyMinor: number;
  annualMinor: number;
  features: string[];
  current: boolean;
  scheduled: boolean;
  quotes: Record<'month' | 'year', QuoteView>;
}

const KIND_LABEL: Record<QuoteView['kind'], string> = {
  new: 'Choose',
  renewal: 'Renew',
  upgrade: 'Upgrade',
  downgrade: 'Switch at renewal',
};

function TaxLines({ q }: { q: QuoteView }) {
  return (
    <dl className="space-y-1 text-sm">
      {q.lines.map((l) => (
        <div key={l.description} className="flex justify-between gap-3">
          <dt className="text-fg-muted">{l.description}</dt>
          <dd className="shrink-0 tabular-nums">{formatPaise(l.taxableMinor)}</dd>
        </div>
      ))}
      {q.igstMinor ? (
        <div className="flex justify-between gap-3">
          <dt className="text-fg-muted">IGST 18%</dt>
          <dd className="tabular-nums">{formatPaise(q.igstMinor)}</dd>
        </div>
      ) : (
        <>
          <div className="flex justify-between gap-3">
            <dt className="text-fg-muted">CGST 9%</dt>
            <dd className="tabular-nums">{formatPaise(q.cgstMinor)}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-fg-muted">SGST 9%</dt>
            <dd className="tabular-nums">{formatPaise(q.sgstMinor)}</dd>
          </div>
        </>
      )}
      <div className="flex justify-between gap-3 border-t border-border pt-1 font-semibold">
        <dt>Total today</dt>
        <dd className="tabular-nums">{formatPaise(q.totalMinor)}</dd>
      </div>
    </dl>
  );
}

export function PlanPicker({
  action,
  plans,
  initialInterval,
  canPay,
  ready,
}: {
  action: Action;
  plans: PlanCard[];
  initialInterval: 'month' | 'year';
  canPay: boolean;
  ready: boolean;
}) {
  const [interval, setInterval] = useState<'month' | 'year'>(initialInterval);
  const [picked, setPicked] = useState<string | null>(null);
  const [state, formAction, pending] = useActionState(action, {});
  const pick = plans.find((p) => p.code === picked);
  const q = pick?.quotes[interval];
  return (
    <div className="space-y-4" data-testid="plan-picker">
      <div
        role="radiogroup"
        aria-label="Billing period"
        className="inline-flex rounded-md border border-border bg-surface-2 p-1"
      >
        {(['month', 'year'] as const).map((i) => (
          <button
            key={i}
            type="button"
            role="radio"
            aria-checked={interval === i}
            onClick={() => setInterval(i)}
            className={`min-h-9 rounded px-3 text-sm font-medium ${interval === i ? 'bg-surface shadow-xs' : 'text-fg-muted'}`}
          >
            {i === 'month' ? 'Monthly' : 'Yearly · 2 months free'}
          </button>
        ))}
      </div>
      <div className="grid gap-4 md:grid-cols-3">
        {plans.map((p) => {
          const price = interval === 'year' ? p.annualMinor : p.monthlyMinor;
          const quote = p.quotes[interval];
          const isCurrent = p.current && quote.kind === 'renewal';
          return (
            <div
              key={p.code}
              data-testid={`plan-${p.code}`}
              className={`flex flex-col rounded-lg border p-4 ${picked === p.code ? 'border-primary ring-2 ring-primary/30' : 'border-border'} bg-surface`}
            >
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-h3 font-semibold">{p.name}</h3>
                {p.current ? (
                  <span className="rounded-full bg-success-bg px-2 py-0.5 text-xs font-medium text-success">
                    Current
                  </span>
                ) : null}
                {p.scheduled ? (
                  <span className="rounded-full bg-info-bg px-2 py-0.5 text-xs font-medium text-info">
                    From renewal
                  </span>
                ) : null}
              </div>
              <p className="mt-2">
                <span className="text-2xl font-bold tabular-nums">{formatPaise(price)}</span>
                <span className="text-sm text-fg-muted">
                  {' '}
                  /{interval === 'year' ? 'year' : 'month'} + GST
                </span>
              </p>
              {interval === 'year' ? (
                <p className="text-sm text-fg-muted">
                  {formatPaise(Math.round(p.annualMinor / 12))} a month
                </p>
              ) : null}
              <ul className="mt-3 flex-1 space-y-1.5 text-sm">
                {p.features.map((f) => (
                  <li key={f} className="flex gap-2">
                    <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-success" />
                    {f}
                  </li>
                ))}
              </ul>
              {canPay ? (
                <button
                  type="button"
                  onClick={() => setPicked(p.code)}
                  className={`mt-4 ${picked === p.code ? primaryBtn : secondaryBtn}`}
                >
                  {isCurrent ? 'Renew' : KIND_LABEL[quote.kind]}
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
      {pick && q ? (
        <form
          action={formAction}
          className="rounded-lg border border-border bg-surface p-4"
          data-testid="plan-checkout"
        >
          <input type="hidden" name="kind" value="plan" />
          <input type="hidden" name="plan" value={pick.code} />
          <input type="hidden" name="interval" value={interval} />
          <h3 className="mb-2 font-semibold">
            {pick.name}, {interval === 'year' ? 'yearly' : 'monthly'}
          </h3>
          <p className="mb-3 text-sm text-fg-muted">{q.note}</p>
          {q.kind === 'downgrade' ? null : <TaxLines q={q} />}
          <div className="mt-4 space-y-3">
            <Alert state={state} />
            {!ready ? (
              <p className="text-sm text-warning">
                Add your billing details below first: they go on the GST invoice.
              </p>
            ) : null}
            <button type="submit" disabled={pending || !ready} className={primaryBtn}>
              {pending
                ? 'Opening payment…'
                : q.kind === 'downgrade'
                  ? `Switch to ${pick.name} at renewal`
                  : `Pay ${formatPaise(q.totalMinor)}`}
            </button>
          </div>
        </form>
      ) : (
        <Alert state={state} />
      )}
    </div>
  );
}

export function TopupForm({
  action,
  supplierState,
  buyerState,
  canPay,
  ready,
}: {
  action: Action;
  supplierState: string;
  buyerState: string | null;
  canPay: boolean;
  ready: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [amount, setAmount] = useState(Number(state.values?.amount) || 5000);
  const ok = amount >= WALLET_MIN_TOPUP_INR;
  const tax = gstSplit(
    Math.max(0, Math.round(amount)) * 100,
    supplierState,
    buyerState ?? undefined,
  );
  if (!canPay)
    return <p className="text-sm text-fg-muted">Only the workspace owner can top up the wallet.</p>;
  return (
    <form action={formAction} className="space-y-3" data-testid="topup-form">
      <input type="hidden" name="kind" value="topup" />
      <div className="flex flex-wrap gap-2">
        {[2000, 5000, 10000, 25000].map((a) => (
          <button
            key={a}
            type="button"
            onClick={() => setAmount(a)}
            className={`min-h-9 rounded-full border px-3 text-sm ${amount === a ? 'border-primary bg-primary/10 font-medium' : 'border-border'}`}
          >
            {formatPaise(a * 100)}
          </button>
        ))}
      </div>
      <label className="block max-w-xs text-sm font-medium">
        Amount (₹, before GST)
        <input
          name="amount"
          type="number"
          min={WALLET_MIN_TOPUP_INR}
          max={200000}
          step={100}
          value={amount || ''}
          onChange={(e) => setAmount(Number(e.target.value))}
          className={inputCls}
        />
      </label>
      {ok ? (
        <p className="text-sm text-fg-muted">
          {formatPaise(tax.taxableMinor)} + GST {formatPaise(tax.taxMinor)} ={' '}
          <strong className="text-fg">{formatPaise(tax.totalMinor)}</strong>
        </p>
      ) : (
        <p className="text-sm text-warning">
          The smallest top-up is {formatPaise(WALLET_MIN_TOPUP_INR * 100)}.
        </p>
      )}
      <Alert state={state} />
      <button type="submit" disabled={pending || !ok || !ready} className={primaryBtn}>
        {pending ? 'Opening payment…' : 'Top up'}
      </button>
    </form>
  );
}

export function KeepPlanButton({
  action,
  label,
}: {
  action: () => Promise<FormState>;
  label: string;
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <span>
      <button
        type="button"
        disabled={pending}
        onClick={() => start(async () => setError((await action()).error ?? null))}
        className={secondaryBtn}
      >
        {pending ? 'Please wait…' : label}
      </button>
      {error ? (
        <span role="alert" className="ml-2 text-sm text-danger">
          {error}
        </span>
      ) : null}
    </span>
  );
}

export function CancelPlanForm({ action, until }: { action: Action; until: string }) {
  const [open, setOpen] = useState(false);
  const [state, formAction, pending] = useActionState(action, {});
  if (!open)
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="text-sm text-fg-muted underline underline-offset-2 hover:text-danger"
      >
        Cancel plan
      </button>
    );
  return (
    <form action={formAction} className="space-y-3 rounded-md border border-border p-3">
      <p className="text-sm">
        Your plan keeps working until {until}. After that, sending pauses; your contacts and history
        stay for 90 days.
      </p>
      <label className="block text-sm font-medium">
        Why are you leaving? <span className="font-normal text-fg-muted">(optional)</span>
        <input name="reason" maxLength={500} className={inputCls} />
      </label>
      <Alert state={state} />
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={pending}
          className="inline-flex min-h-11 items-center rounded-md bg-danger px-4 font-semibold text-white disabled:opacity-60"
        >
          {pending ? 'Please wait…' : 'Cancel at period end'}
        </button>
        <button type="button" onClick={() => setOpen(false)} className={secondaryBtn}>
          Keep my plan
        </button>
      </div>
    </form>
  );
}

export function SandboxPayButton({
  action,
  total,
}: {
  action: () => Promise<FormState>;
  total: string;
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="space-y-2">
      <button
        type="button"
        data-testid="sandbox-pay"
        disabled={pending}
        onClick={() => start(async () => setError((await action())?.error ?? null))}
        className={`${primaryBtn} w-full`}
      >
        {pending ? 'Paying…' : `Pay ${total} (test)`}
      </button>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

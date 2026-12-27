'use client';

import Link from 'next/link';
import { useActionState, useState } from 'react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs';

function ErrorText({ state }: { state: FormState }) {
  return state.error ? (
    <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
      {state.error}
    </p>
  ) : null;
}

export function PrepareTemplatesForm({
  action,
}: {
  action: (prev: FormState) => Promise<FormState>;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-2">
      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-md border border-border-input px-4 font-medium text-primary hover:bg-surface-2 disabled:opacity-60"
      >
        {pending ? 'Please wait…' : 'Create starter templates and submit them'}
      </button>
      <ErrorText state={state} />
      {state.ok && state.values?.result ? (
        <p role="status" className="text-sm text-success">
          {state.values.result}
        </p>
      ) : null}
    </form>
  );
}

export interface SlotView {
  key: string;
  kind: 'template' | 'session';
  stepLabel: string;
  buttons: string[];
  suggestedTemplateId: string | null;
  defaultText: string;
  needs: Array<'three' | 'code' | 'no_code' | 'offer' | 'plain'>;
}
export interface TemplateView {
  id: string;
  name: string;
  language: string;
  status: string;
  category: string;
  quickReplies: string[];
}

const STATUS_WORD: Record<string, string> = {
  approved: 'approved',
  submitted: 'in review',
  draft: 'draft',
  rejected: 'rejected',
  paused: 'paused',
};

export function WelcomeCodeForm({ action, code }: { action: Action; code: string | null }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="flex flex-wrap items-end gap-3">
      <div>
        <label htmlFor="wc-code" className="block text-sm font-medium">
          Welcome code
        </label>
        <input
          id="wc-code"
          name="welcomeCode"
          required
          maxLength={30}
          spellCheck={false}
          defaultValue={state.values?.welcomeCode ?? code ?? ''}
          className={`${inputCls} max-w-xs`}
        />
      </div>
      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-md border border-border-input px-4 font-medium hover:bg-surface-2 disabled:opacity-60"
      >
        {pending ? 'Saving…' : 'Save code'}
      </button>
      <div className="basis-full">
        <ErrorText state={state} />
        {state.ok ? (
          <p role="status" className="text-sm text-success">
            Saved. Messages sent from now on quote the new code.
          </p>
        ) : null}
      </div>
    </form>
  );
}

export interface PrepaidView {
  kind: 'none' | 'flat' | 'percent';
  value: number | null;
  cap: number | null;
}

/** Discount amount fields: rupees for a flat discount, percent and an optional cap otherwise. */
function DiscountFields({
  kind,
  value,
  cap,
  idPrefix,
}: {
  kind: PrepaidView['kind'];
  value: string;
  cap: string;
  idPrefix: string;
}) {
  if (kind === 'none') return null;
  return (
    <div className="flex flex-wrap gap-4">
      <div>
        <label htmlFor={`${idPrefix}-value`} className="block text-sm font-medium">
          {kind === 'flat' ? 'Discount (₹)' : 'Discount (%)'}
        </label>
        <input
          id={`${idPrefix}-value`}
          name="prepaidValue"
          type="number"
          inputMode="numeric"
          required
          min={1}
          max={kind === 'flat' ? 100000 : 50}
          step={1}
          defaultValue={value}
          className={`${inputCls} w-36`}
        />
      </div>
      {kind === 'percent' ? (
        <div>
          <label htmlFor={`${idPrefix}-cap`} className="block text-sm font-medium">
            Up to (₹) <span className="font-normal text-fg-muted">(optional)</span>
          </label>
          <input
            id={`${idPrefix}-cap`}
            name="prepaidCap"
            type="number"
            inputMode="numeric"
            min={1}
            step={1}
            defaultValue={cap}
            className={`${inputCls} w-36`}
          />
        </div>
      ) : null}
    </div>
  );
}

export function PrepaidDiscountForm({ action, current }: { action: Action; current: PrepaidView }) {
  const [state, formAction, pending] = useActionState(action, {});
  const [kind, setKind] = useState<PrepaidView['kind']>(
    (state.values?.prepaidKind as PrepaidView['kind'] | undefined) ?? current.kind,
  );
  return (
    <form action={formAction} className="space-y-3">
      <fieldset>
        <legend className="sr-only">Kind of discount</legend>
        <div className="flex flex-wrap gap-4 text-sm">
          {(['flat', 'percent'] as const).map((k) => (
            <label key={k} className="flex items-center gap-2">
              <input
                type="radio"
                name="prepaidKind"
                value={k}
                checked={kind === k}
                onChange={() => setKind(k)}
              />
              {k === 'flat' ? 'Fixed amount' : 'Percentage'}
            </label>
          ))}
        </div>
      </fieldset>
      <DiscountFields
        key={kind}
        kind={kind}
        idPrefix="pd"
        value={
          state.values?.prepaidValue ?? (kind === current.kind ? String(current.value ?? '') : '')
        }
        cap={state.values?.prepaidCap ?? (kind === current.kind ? String(current.cap ?? '') : '')}
      />
      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-md border border-border-input px-4 font-medium hover:bg-surface-2 disabled:opacity-60"
      >
        {pending ? 'Saving…' : 'Save discount'}
      </button>
      <ErrorText state={state} />
      {state.ok ? (
        <p role="status" className="text-sm text-success">
          Saved. Payment links created from now on use the new discount.
        </p>
      ) : null}
    </form>
  );
}

export function PlaybookSetupForm({
  action,
  defaultName,
  slots,
  templates,
  asksAboutImports = false,
  asksEventName = false,
  welcome = null,
  prepaid = null,
  prepaidTiming = null,
}: {
  action: Action;
  defaultName: string;
  slots: SlotView[];
  templates: TemplateView[];
  asksAboutImports?: boolean;
  /** Custom event (API): the event name that starts the journey. */
  asksEventName?: boolean;
  /** Welcome series choices; null for other playbooks. */
  welcome?: { currentCode: string | null } | null;
  /** COD-to-prepaid choices; null for other playbooks. */
  prepaid?: PrepaidView | null;
  /** COD-to-prepaid: whether a COD confirmation journey exists to follow. */
  prepaidTiming?: { codConfirmation: boolean } | null;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.values ?? {};
  const [messages, setMessages] = useState(v.messages ?? '3');
  const [code, setCode] = useState(v.welcomeCode ?? welcome?.currentCode ?? '');
  const [discount, setDiscount] = useState<PrepaidView['kind']>(
    (v.prepaidKind as PrepaidView['kind'] | undefined) ?? prepaid?.kind ?? 'none',
  );
  const shown = slots.filter((s) =>
    s.needs.every((n) =>
      n === 'three'
        ? messages === '3'
        : n === 'offer'
          ? discount !== 'none'
          : n === 'plain'
            ? discount === 'none'
            : n === 'code'
              ? code.trim() !== ''
              : code.trim() === '',
    ),
  );
  return (
    <form action={formAction} className="space-y-5">
      <div>
        <label htmlFor="j-name" className="block text-sm font-medium">
          Journey name
        </label>
        <input
          id="j-name"
          name="name"
          required
          maxLength={120}
          defaultValue={v.name ?? defaultName}
          className={inputCls}
        />
      </div>
      {asksEventName ? (
        <div>
          <label htmlFor="j-event" className="block text-sm font-medium">
            Event name
          </label>
          <input
            id="j-event"
            name="eventName"
            required
            maxLength={64}
            pattern="[a-z][a-z0-9_.]{1,63}"
            placeholder="loyalty.tier_upgraded"
            defaultValue={v.eventName ?? ''}
            className={`${inputCls} font-mono`}
            aria-describedby="j-event-help"
          />
          <p id="j-event-help" className="mt-1 text-xs text-fg-muted">
            The name your system sends to POST /v1/events: lowercase letters, digits, _ and dots.
            Each event starts this journey for that contact. See the{' '}
            <Link href="/developers#post-events" className="text-primary hover:underline">
              API docs
            </Link>
            .
          </p>
        </div>
      ) : null}
      {welcome ? (
        <fieldset className="space-y-4">
          <legend className="mb-1 text-sm font-semibold">Series</legend>
          <div className="space-y-2">
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="messages"
                value="3"
                className="mt-1"
                checked={messages === '3'}
                onChange={() => setMessages('3')}
              />
              <span>Three messages: right away, after 2 days (bestsellers) and after 5 days</span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="messages"
                value="1"
                className="mt-1"
                checked={messages === '1'}
                onChange={() => setMessages('1')}
              />
              <span>One welcome message only</span>
            </label>
          </div>
          <div>
            <label htmlFor="j-code" className="block text-sm font-medium">
              Welcome code <span className="font-normal text-fg-muted">(optional)</span>
            </label>
            <input
              id="j-code"
              name="welcomeCode"
              maxLength={30}
              autoCapitalize="characters"
              spellCheck={false}
              aria-describedby="j-code-hint"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="WELCOME10"
              className={`${inputCls} max-w-xs`}
            />
            <p id="j-code-hint" className="mt-1 text-xs text-fg-muted">
              A discount code you created in Shopify. The first and last messages quote it. Leave
              empty to welcome without a code.
            </p>
          </div>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              name="continueAfterOrder"
              className="mt-1"
              defaultChecked={v.continueAfterOrder === 'on'}
            />
            <span>Keep sending after their first order (for welcoming new customers)</span>
          </label>
        </fieldset>
      ) : null}
      {prepaidTiming ? (
        <fieldset className="space-y-2 text-sm">
          <legend className="mb-1 font-semibold">When to offer</legend>
          <label className="flex items-start gap-2">
            <input
              type="radio"
              name="prepaidTiming"
              value="after_confirm"
              className="mt-1"
              disabled={!prepaidTiming.codConfirmation}
              defaultChecked={
                prepaidTiming.codConfirmation &&
                (v.prepaidTiming ?? 'after_confirm') === 'after_confirm'
              }
            />
            <span>
              Right after they confirm the order in the COD confirmation journey
              {prepaidTiming.codConfirmation ? ' (recommended)' : ''}
              {!prepaidTiming.codConfirmation ? (
                <span className="block text-xs text-fg-muted">
                  Set up the COD confirmation journey first to use this.
                </span>
              ) : null}
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="radio"
              name="prepaidTiming"
              value="standalone"
              className="mt-1"
              defaultChecked={!prepaidTiming.codConfirmation || v.prepaidTiming === 'standalone'}
            />
            <span>15 minutes after the order is placed</span>
          </label>
        </fieldset>
      ) : null}
      {prepaid ? (
        <fieldset className="space-y-3">
          <legend className="mb-1 text-sm font-semibold">Discount for paying online</legend>
          <div className="space-y-2 text-sm">
            {(
              [
                ['none', 'No discount: just offer to pay online (utility message)'],
                ['flat', 'A fixed amount off (marketing message)'],
                ['percent', 'A percentage off (marketing message)'],
              ] as const
            ).map(([k, label]) => (
              <label key={k} className="flex items-start gap-2">
                <input
                  type="radio"
                  name="prepaidKind"
                  value={k}
                  className="mt-1"
                  checked={discount === k}
                  onChange={() => setDiscount(k)}
                />
                <span>{label}</span>
              </label>
            ))}
          </div>
          <DiscountFields
            key={discount}
            kind={discount}
            idPrefix="j-pd"
            value={v.prepaidValue ?? (discount === prepaid.kind ? String(prepaid.value ?? '') : '')}
            cap={v.prepaidCap ?? (discount === prepaid.kind ? String(prepaid.cap ?? '') : '')}
          />
          <p className="text-xs text-fg-muted">
            The discount is taken off the payment link only; the order itself is not changed. A
            message with a discount counts as marketing, so it only goes to customers who opted in.
          </p>
        </fieldset>
      ) : null}
      <fieldset className="space-y-4">
        <legend className="mb-1 text-sm font-semibold">Messages</legend>
        {shown.map((s) =>
          s.kind === 'template' ? (
            <div key={s.key}>
              <label htmlFor={`tpl-${s.key}`} className="block text-sm font-medium">
                {s.stepLabel}
              </label>
              <p id={`tpl-${s.key}-hint`} className="text-xs text-fg-muted">
                WhatsApp template
                {s.buttons.length
                  ? `, with quick-reply buttons in this order: ${s.buttons.join(', ')}`
                  : ''}
                .
              </p>
              <select
                id={`tpl-${s.key}`}
                name={`tpl:${s.key}`}
                aria-describedby={`tpl-${s.key}-hint`}
                defaultValue={v[`tpl:${s.key}`] ?? s.suggestedTemplateId ?? ''}
                className={inputCls}
              >
                <option value="">Choose a template…</option>
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({t.language}, {STATUS_WORD[t.status] ?? t.status}
                    {t.quickReplies.filter(Boolean).length
                      ? `, buttons: ${t.quickReplies.filter(Boolean).join(' / ')}`
                      : ''}
                    )
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <div key={s.key}>
              <label htmlFor={`text-${s.key}`} className="block text-sm font-medium">
                {s.stepLabel}
              </label>
              <p id={`text-${s.key}-hint`} className="text-xs text-fg-muted">
                Sent as a normal chat message right after the customer answers (allowed within 24
                hours of their reply). {'{{context.order.name}}'} becomes the order number.
              </p>
              <textarea
                id={`text-${s.key}`}
                name={`text:${s.key}`}
                aria-describedby={`text-${s.key}-hint`}
                rows={2}
                maxLength={1000}
                required
                defaultValue={v[`text:${s.key}`] ?? s.defaultText}
                className={`${inputCls} py-2`}
              />
            </div>
          ),
        )}
      </fieldset>
      {asksAboutImports ? (
        <div>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              name="includeImported"
              className="mt-1"
              aria-describedby="j-imported-hint"
              defaultChecked={v.includeImported === 'on'}
            />
            <span>Also welcome contacts I import from a file</span>
          </label>
          <p id="j-imported-hint" className="ml-6 text-xs text-fg-muted">
            Off by default, so importing an old list does not send everyone a welcome at once.
            People who subscribe in your store or reply START are always welcomed.
          </p>
        </div>
      ) : null}
      <ErrorText state={state} />
      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
      >
        {pending ? 'Please wait…' : 'Save journey'}
      </button>
    </form>
  );
}

/** Apply a newer playbook version; asks for a template for each message the update adds. */
export function PlaybookUpdateForm({
  action,
  needs,
  templates,
  live,
}: {
  action: Action;
  needs: Array<{ key: string; label: string; suggestedTemplateId: string | null }>;
  templates: Array<TemplateView & { id: string }>;
  live: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.values ?? {};
  return (
    <form
      action={formAction}
      className="space-y-3"
      onSubmit={(e) => {
        if (
          live &&
          !window.confirm(
            'Apply the update now? People who start the journey from now on get the new version. People already in it finish on the version they started.',
          )
        )
          e.preventDefault();
      }}
    >
      {needs.map((s) => (
        <div key={s.key}>
          <label htmlFor={`up-${s.key}`} className="block text-sm font-medium">
            Template for the new step “{s.label}”
          </label>
          <select
            id={`up-${s.key}`}
            name={`tpl:${s.key}`}
            defaultValue={v[`tpl:${s.key}`] ?? s.suggestedTemplateId ?? ''}
            className={`${inputCls} max-w-md`}
          >
            <option value="">Choose a template…</option>
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} ({t.language}, {STATUS_WORD[t.status] ?? t.status})
              </option>
            ))}
          </select>
        </div>
      ))}
      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
      >
        {pending ? 'Updating…' : 'Apply update'}
      </button>
      <ErrorText state={state} />
    </form>
  );
}

/** "Build your own": a name and a trigger, then the canvas. */
export function BlankJourneyForm({
  action,
  triggers,
}: {
  action: Action;
  triggers: Array<{ value: string; label: string }>;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form
      action={formAction}
      className="mt-3 flex flex-wrap items-end gap-3"
      data-testid="blank-journey"
    >
      <label className="block text-sm font-medium">
        Name
        <input
          name="name"
          required
          minLength={2}
          maxLength={80}
          defaultValue={state.values?.name ?? ''}
          placeholder="Thank-you after first order"
          className="mt-1 block w-64 rounded-md border border-border bg-bg px-3 py-2"
        />
      </label>
      <label className="block text-sm font-medium">
        Starts when
        <select
          name="trigger"
          defaultValue={state.values?.trigger ?? 'order_created'}
          className="mt-1 block rounded-md border border-border bg-bg px-3 py-2"
        >
          {triggers.map((t) => (
            <option key={t.value} value={t.value}>
              {t.label}
            </option>
          ))}
        </select>
      </label>
      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
      >
        {pending ? 'Creating…' : 'Open the canvas'}
      </button>
      {state.error ? (
        <p role="alert" className="w-full text-sm text-danger">
          {state.error}
        </p>
      ) : null}
    </form>
  );
}

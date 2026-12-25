'use client';

import { useActionState, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  AB_DEFAULTS,
  AB_METRIC_LABELS,
  AB_METRICS,
  AB_TEST_PERCENTS,
  AB_WAIT_HOURS,
  DRIP_RULE_LABELS,
  DRIP_RULES,
  MAX_DRIP_STEPS,
  type AbMetric,
  type DripRule,
} from '@nudgely/core/campaign-plans';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs disabled:opacity-60';

function ErrorText({ state }: { state: FormState }) {
  return state.error ? (
    <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
      {state.error}
    </p>
  ) : null;
}

function Submit({ pending, children }: { pending: boolean; children: React.ReactNode }) {
  return (
    <button
      type="submit"
      disabled={pending}
      className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
    >
      {pending ? 'Please wait…' : children}
    </button>
  );
}

export interface SegmentOption {
  id: string;
  name: string;
  memberCount: number;
}
export interface TemplateOption {
  id: string;
  name: string;
  language: string;
  category: string;
  sendable: boolean;
}

function SegmentSelect({
  segments,
  defaultValue,
  disabled,
  value,
  onChange,
}: {
  segments: SegmentOption[];
  defaultValue?: string;
  disabled?: boolean;
  /** Controlled: keeps the choice after a save (React resets uncontrolled fields). */
  value?: string;
  onChange?: (v: string) => void;
}) {
  return (
    <div>
      <label htmlFor="segmentId" className="block text-sm font-medium">
        Send to segment
      </label>
      <select
        id="segmentId"
        name="segmentId"
        {...(value !== undefined
          ? {
              value,
              onChange: (e: React.ChangeEvent<HTMLSelectElement>) => onChange?.(e.target.value),
            }
          : { defaultValue })}
        disabled={disabled}
        className={inputCls}
      >
        <option value="">Choose a segment…</option>
        {segments.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name} ({s.memberCount.toLocaleString('en-IN')})
          </option>
        ))}
      </select>
    </div>
  );
}

export function NewCampaignForm({
  action,
  segments,
}: {
  action: Action;
  segments: SegmentOption[];
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="grid gap-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
      <fieldset className="sm:col-span-3">
        <legend className="text-sm font-medium">Channel</legend>
        <div className="mt-1 flex flex-wrap gap-2">
          {(
            [
              ['whatsapp', 'WhatsApp', 'Approved template, highest open rates'],
              ['email', 'Email', 'Your own design, no per-message fee'],
            ] as const
          ).map(([value, label, hint], i) => (
            <label
              key={value}
              className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-border bg-bg px-3 py-2 text-sm has-[:checked]:border-primary has-[:checked]:bg-surface-2"
            >
              <input
                type="radio"
                name="channel"
                value={value}
                defaultChecked={i === 0}
                data-testid={`channel-${value}`}
              />
              <span>
                <span className="font-medium">{label}</span>
                <span className="block text-xs text-fg-muted">{hint}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <div>
        <label htmlFor="name" className="block text-sm font-medium">
          Campaign name
        </label>
        <input
          id="name"
          name="name"
          required
          maxLength={100}
          placeholder="Diwali sale — VIPs"
          defaultValue={state.values?.name}
          className={inputCls}
        />
      </div>
      <SegmentSelect segments={segments} defaultValue="" />
      <Submit pending={pending}>Create draft</Submit>
      <div className="sm:col-span-3">
        <ErrorText state={state} />
      </div>
    </form>
  );
}

export interface RepeatInitial {
  freq: 'daily' | 'weekly' | 'monthly';
  time: string;
  days: number[];
  monthDay: number;
  until: string;
}

export interface EditorInitial {
  name: string;
  segmentId: string;
  templateId: string;
  sendAt: 'now' | 'later' | 'repeat';
  repeat?: RepeatInitial;
  oncePerContact?: boolean;
  ab?: { variantTemplateId: string; percent: number; metric: AbMetric; waitHours: number } | null;
  dripSteps?: Array<{ delayDays: number; templateId: string; rule: DripRule }>;
  scheduledAt: string;
  quietHoursOverride: boolean;
  linkUrl: string;
  channel?: 'whatsapp' | 'email';
  emailTemplateId?: string;
}

export interface EmailTemplateOption {
  id: string;
  name: string;
  subject: string;
  purpose: string;
}

export function CampaignEditor({
  action,
  initial,
  segments,
  templates,
  canOverride,
  editable,
  quietHours,
  emailTemplates = [],
  emailTemplatesHref,
  uploadHref,
}: {
  /** "Upload a list": the import page, which makes the file this campaign's audience. */
  uploadHref?: string;
  action: Action;
  initial: EditorInitial;
  segments: SegmentOption[];
  templates: TemplateOption[];
  emailTemplates?: EmailTemplateOption[];
  emailTemplatesHref?: string;
  canOverride: boolean;
  editable: boolean;
  quietHours: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.values;
  const [sendAt, setSendAt] = useState<'now' | 'later' | 'repeat'>(initial.sendAt);
  const [freq, setFreq] = useState<RepeatInitial['freq']>(initial.repeat?.freq ?? 'weekly');
  const [plan, setPlan] = useState<'none' | 'ab' | 'drip'>(
    initial.ab ? 'ab' : initial.dripSteps?.length ? 'drip' : 'none',
  );
  const [steps, setSteps] = useState(
    (initial.dripSteps?.length
      ? initial.dripSteps
      : [{ delayDays: 2, templateId: '', rule: 'not_read' as DripRule }]
    ).map((st, i) => ({ ...st, key: i })),
  );
  // Controlled pickers: a successful save would otherwise reset them to the old defaults.
  const [segmentId, setSegmentId] = useState(initial.segmentId);
  const [templateId, setTemplateId] = useState(initial.templateId);
  const [emailTemplateId, setEmailTemplateId] = useState(initial.emailTemplateId ?? '');
  const isEmail = initial.channel === 'email';
  const sendable = templates.filter((t) => t.sendable);
  const waiting = templates.filter((t) => !t.sendable);
  return (
    <form action={formAction} className="space-y-4" aria-label="Campaign settings">
      <div>
        <label htmlFor="name" className="block text-sm font-medium">
          Campaign name
        </label>
        <input
          id="name"
          name="name"
          required
          maxLength={100}
          disabled={!editable}
          defaultValue={v?.name ?? initial.name}
          className={inputCls}
        />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <SegmentSelect
            segments={segments}
            value={segmentId}
            onChange={setSegmentId}
            disabled={!editable}
          />
          {uploadHref && editable ? (
            <p className="mt-1 text-xs text-fg-muted">
              Or{' '}
              <a href={uploadHref} className="text-primary underline" data-testid="upload-list">
                upload a list (CSV)
              </a>{' '}
              to send to exactly the people in a file.
            </p>
          ) : null}
        </div>
        {isEmail ? (
          <div>
            <label htmlFor="emailTemplateId" className="block text-sm font-medium">
              Email
            </label>
            <select
              id="emailTemplateId"
              name="emailTemplateId"
              disabled={!editable}
              value={emailTemplateId}
              onChange={(e) => setEmailTemplateId(e.target.value)}
              aria-describedby="emailTemplateId-hint"
              className={inputCls}
            >
              <option value="">Choose an email…</option>
              {emailTemplates
                .filter((t) => t.purpose === 'marketing')
                .map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} — {t.subject}
                  </option>
                ))}
            </select>
            <p id="emailTemplateId-hint" className="mt-1 text-xs text-fg-muted">
              Marketing emails only.{' '}
              {emailTemplatesHref ? (
                <a href={emailTemplatesHref} className="text-primary underline">
                  Design an email
                </a>
              ) : null}
              . Every link is tracked and every email has an unsubscribe link.
            </p>
          </div>
        ) : (
          <div>
            <label htmlFor="templateId" className="block text-sm font-medium">
              WhatsApp template
            </label>
            <select
              id="templateId"
              name="templateId"
              disabled={!editable}
              value={templateId}
              onChange={(e) => setTemplateId(e.target.value)}
              aria-describedby="templateId-hint"
              className={inputCls}
            >
              <option value="">Choose a template…</option>
              {sendable.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name} ({t.language}, {t.category})
                </option>
              ))}
              {waiting.length ? (
                <optgroup label="Not approved yet">
                  {waiting.map((t) => (
                    <option key={t.id} value={t.id} disabled>
                      {t.name} ({t.language})
                    </option>
                  ))}
                </optgroup>
              ) : null}
            </select>
            <p id="templateId-hint" className="mt-1 text-xs text-fg-muted">
              Only templates WhatsApp has approved can be sent.
            </p>
          </div>
        )}
      </div>
      {isEmail ? null : (
        <div>
          <label htmlFor="linkUrl" className="block text-sm font-medium">
            Link opens{' '}
            <span className="font-normal text-fg-muted">(for a tracked-link button)</span>
          </label>
          <input
            id="linkUrl"
            name="linkUrl"
            type="url"
            inputMode="url"
            maxLength={2000}
            placeholder="https://yourstore.in/collections/diwali"
            disabled={!editable}
            defaultValue={v?.linkUrl ?? initial.linkUrl}
            aria-describedby="linkUrl-hint"
            className={inputCls}
          />
          <p id="linkUrl-hint" className="mt-1 text-xs text-fg-muted">
            Each person gets their own short link to this page, with UTM tags, so clicks and orders
            can be counted. Leave empty if the template has no tracked link.
          </p>
        </div>
      )}
      <fieldset>
        <legend className="text-sm font-medium">When</legend>
        <div className="mt-1 flex flex-wrap items-center gap-4">
          <label className="inline-flex min-h-11 items-center gap-2">
            <input
              type="radio"
              name="sendAt"
              value="now"
              checked={sendAt === 'now'}
              disabled={!editable}
              onChange={() => setSendAt('now')}
            />
            As soon as I schedule it
          </label>
          <label className="inline-flex min-h-11 items-center gap-2">
            <input
              type="radio"
              name="sendAt"
              value="later"
              checked={sendAt === 'later'}
              disabled={!editable}
              onChange={() => setSendAt('later')}
            />
            Later
          </label>
          <label className="inline-flex min-h-11 items-center gap-2">
            <input
              type="radio"
              name="sendAt"
              value="repeat"
              checked={sendAt === 'repeat'}
              disabled={!editable}
              onChange={() => {
                setSendAt('repeat');
                setPlan('none');
              }}
            />
            Repeat on a schedule
          </label>
          {sendAt === 'later' ? (
            <label className="inline-flex items-center gap-2 text-sm">
              <span>Date and time (India)</span>
              <input
                type="datetime-local"
                name="scheduledAt"
                required
                disabled={!editable}
                defaultValue={v?.scheduledAt ?? initial.scheduledAt}
                className="min-h-11 rounded-md border border-border-input bg-bg px-3"
              />
            </label>
          ) : null}
        </div>
        {sendAt === 'repeat' ? (
          <RepeatFields
            initial={initial.repeat}
            once={initial.oncePerContact ?? false}
            freq={freq}
            setFreq={setFreq}
            disabled={!editable}
          />
        ) : null}
      </fieldset>
      {isEmail ? null : (
        <fieldset>
          <legend className="text-sm font-medium">Extras</legend>
          <div className="mt-1 flex flex-wrap items-center gap-4">
            {(
              [
                ['none', 'None'],
                ['ab', 'A/B test two templates'],
                ['drip', 'Follow-up messages'],
              ] as const
            ).map(([value, label]) => (
              <label key={value} className="inline-flex min-h-11 items-center gap-2">
                <input
                  type="radio"
                  name="plan"
                  value={value}
                  checked={plan === value}
                  disabled={!editable || (sendAt === 'repeat' && value !== 'none')}
                  onChange={() => setPlan(value)}
                  data-testid={`plan-${value}`}
                />
                {label}
              </label>
            ))}
          </div>
          {sendAt === 'repeat' ? (
            <p className="mt-1 text-xs text-fg-muted">
              A repeating campaign cannot also run an A/B test or follow-ups.
            </p>
          ) : null}
          {plan === 'ab' ? (
            <AbFields
              initial={initial.ab ?? null}
              templates={sendable.filter((t) => t.id !== templateId)}
              disabled={!editable}
            />
          ) : null}
          {plan === 'drip' ? (
            <div className="mt-3 space-y-3 rounded-md border border-border bg-bg p-3">
              <input type="hidden" name="dripCount" value={steps.length} />
              <p className="text-xs text-fg-muted">
                Each follow-up is a new message to the people who got the first one, counted from
                when it was sent. Quiet hours, message limits and opt-outs still apply.
              </p>
              {steps.map((st, i) => (
                <div
                  key={st.key}
                  className="grid gap-2 sm:grid-cols-[7rem_1fr_1fr_auto] sm:items-end"
                >
                  <label className="text-sm">
                    <span className="block font-medium">Days after</span>
                    <input
                      id={`drip-delay-${i}`}
                      name={`dripDelay${i}`}
                      type="number"
                      min={1}
                      max={30}
                      required
                      disabled={!editable}
                      defaultValue={st.delayDays}
                      className={inputCls}
                    />
                  </label>
                  <label className="text-sm">
                    <span className="block font-medium">Template</span>
                    <select
                      id={`drip-template-${i}`}
                      name={`dripTemplate${i}`}
                      required
                      disabled={!editable}
                      defaultValue={st.templateId}
                      className={inputCls}
                    >
                      <option value="">Choose a template…</option>
                      {sendable.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name} ({t.language})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="text-sm">
                    <span className="block font-medium">Send to</span>
                    <select
                      id={`drip-rule-${i}`}
                      name={`dripRule${i}`}
                      disabled={!editable}
                      defaultValue={st.rule}
                      className={inputCls}
                    >
                      {DRIP_RULES.map((r) => (
                        <option key={r} value={r}>
                          {DRIP_RULE_LABELS[r]}
                        </option>
                      ))}
                    </select>
                  </label>
                  {steps.length > 1 && editable ? (
                    <button
                      type="button"
                      onClick={() => setSteps(steps.filter((_, j) => j !== i))}
                      className="min-h-11 rounded-md px-3 text-sm text-danger hover:bg-surface-2"
                    >
                      Remove
                    </button>
                  ) : null}
                </div>
              ))}
              {steps.length < MAX_DRIP_STEPS && editable ? (
                <button
                  type="button"
                  onClick={() =>
                    setSteps([
                      ...steps,
                      {
                        delayDays: Math.min(30, (steps.at(-1)?.delayDays ?? 0) + 2),
                        templateId: '',
                        rule: 'not_ordered',
                        key: Math.max(...steps.map((x) => x.key)) + 1,
                      },
                    ])
                  }
                  className="min-h-11 rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2"
                >
                  Add another follow-up
                </button>
              ) : null}
            </div>
          ) : null}
        </fieldset>
      )}
      {canOverride ? (
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            name="quietHoursOverride"
            disabled={!editable}
            defaultChecked={v ? v.quietHoursOverride === 'on' : initial.quietHoursOverride}
            className="mt-1"
          />
          <span>
            Send during quiet hours ({quietHours}) if the time falls inside them. Only for
            time-critical messages; customers may report late-night messages as spam.
          </span>
        </label>
      ) : (
        <p className="text-sm text-fg-muted">
          Messages that fall in quiet hours ({quietHours}) wait until they end.
        </p>
      )}
      <ErrorText state={state} />
      {state.ok ? (
        <p role="status" className="text-sm text-success">
          Saved.
        </p>
      ) : null}
      {editable ? <Submit pending={pending}>Save draft</Submit> : null}
    </form>
  );
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function RepeatFields({
  initial,
  once,
  freq,
  setFreq,
  disabled,
}: {
  initial?: RepeatInitial;
  once: boolean;
  freq: RepeatInitial['freq'];
  setFreq: (f: RepeatInitial['freq']) => void;
  disabled: boolean;
}) {
  const days = initial?.days?.length ? initial.days : [1];
  return (
    <div className="mt-3 space-y-3 rounded-md border border-border bg-bg p-3">
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="text-sm">
          <span className="block font-medium">Repeats</span>
          <select
            id="rec-freq"
            name="recFreq"
            value={freq}
            disabled={disabled}
            onChange={(e) => setFreq(e.target.value as RepeatInitial['freq'])}
            className={inputCls}
          >
            <option value="daily">Every day</option>
            <option value="weekly">Every week</option>
            <option value="monthly">Every month</option>
          </select>
        </label>
        <label className="text-sm">
          <span className="block font-medium">At (your store&apos;s time zone)</span>
          <input
            id="rec-time"
            name="recTime"
            type="time"
            required
            disabled={disabled}
            defaultValue={initial?.time ?? '10:00'}
            className={inputCls}
          />
        </label>
        <label className="text-sm">
          <span className="block font-medium">Until (optional)</span>
          <input
            id="rec-until"
            name="recUntil"
            type="date"
            disabled={disabled}
            defaultValue={initial?.until ?? ''}
            className={inputCls}
          />
        </label>
      </div>
      {freq === 'weekly' ? (
        <fieldset>
          <legend className="text-sm font-medium">On</legend>
          <div className="mt-1 flex flex-wrap gap-2">
            {DAYS.map((d, i) => (
              <label
                key={d}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-md border border-border px-2 text-sm has-[:checked]:border-primary has-[:checked]:bg-surface-2"
              >
                <input
                  type="checkbox"
                  name="recDays"
                  value={i}
                  disabled={disabled}
                  defaultChecked={days.includes(i)}
                  data-testid={`rec-day-${i}`}
                />
                {d}
              </label>
            ))}
          </div>
        </fieldset>
      ) : null}
      {freq === 'monthly' ? (
        <label className="block text-sm">
          <span className="block font-medium">Day of the month (1–28)</span>
          <input
            id="rec-monthday"
            name="recMonthDay"
            type="number"
            min={1}
            max={28}
            required
            disabled={disabled}
            defaultValue={initial?.monthDay ?? 1}
            className={`${inputCls} sm:w-32`}
          />
        </label>
      ) : null}
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          name="oncePerContact"
          disabled={disabled}
          defaultChecked={once}
          className="mt-1"
        />
        <span>
          Send each person only once. New people who join the segment get it on the next send;
          nobody gets it twice. Leave unticked for reminders everyone should get every time.
        </span>
      </label>
    </div>
  );
}

function AbFields({
  initial,
  templates,
  disabled,
}: {
  initial: {
    variantTemplateId: string;
    percent: number;
    metric: AbMetric;
    waitHours: number;
  } | null;
  templates: TemplateOption[];
  disabled: boolean;
}) {
  const [percent, setPercent] = useState(initial?.percent ?? AB_DEFAULTS.percent);
  return (
    <div className="mt-3 space-y-3 rounded-md border border-border bg-bg p-3">
      <p className="text-xs text-fg-muted">
        Version A is the template above. A share of the audience gets A or B at random; after the
        wait, the version that did better goes to everyone else.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-sm">
          <span className="block font-medium">Version B template</span>
          <select
            id="ab-template"
            name="abTemplateId"
            required
            disabled={disabled}
            defaultValue={initial?.variantTemplateId ?? ''}
            className={inputCls}
          >
            <option value="">Choose a template…</option>
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} ({t.language}, {t.category})
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          <span className="block font-medium">People in the test</span>
          <select
            id="ab-percent"
            name="abPercent"
            value={percent}
            disabled={disabled}
            onChange={(e) => setPercent(Number(e.target.value))}
            className={inputCls}
          >
            {AB_TEST_PERCENTS.map((p) => (
              <option key={p} value={p}>
                {p === 100 ? 'Everyone (split evenly, no winner step)' : `${p}% of the audience`}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          <span className="block font-medium">Winner is the version where</span>
          <select
            id="ab-metric"
            name="abMetric"
            disabled={disabled}
            defaultValue={initial?.metric ?? AB_DEFAULTS.metric}
            className={inputCls}
          >
            {AB_METRICS.map((m) => (
              <option key={m} value={m}>
                {AB_METRIC_LABELS[m]}
              </option>
            ))}
          </select>
        </label>
        {percent < 100 ? (
          <label className="text-sm">
            <span className="block font-medium">Pick the winner after</span>
            <select
              id="ab-wait"
              name="abWaitHours"
              disabled={disabled}
              defaultValue={initial?.waitHours ?? AB_DEFAULTS.waitHours}
              className={inputCls}
            >
              {AB_WAIT_HOURS.map((h) => (
                <option key={h} value={h}>
                  {h} hour{h === 1 ? '' : 's'}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <input type="hidden" name="abWaitHours" value={AB_DEFAULTS.waitHours} />
        )}
      </div>
    </div>
  );
}

/** Schedule / send button. Above the large-send limit the count must be typed back. */
export function ScheduleForm({
  action,
  sendable,
  largeSend,
  label,
}: {
  action: Action;
  sendable: number;
  largeSend: boolean;
  label: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const count = sendable.toLocaleString('en-IN');
  return (
    <form
      action={formAction}
      className="space-y-3"
      onSubmit={(e) => {
        if (!largeSend && !window.confirm(`${label} to ${count} people?`)) e.preventDefault();
      }}
    >
      {largeSend ? (
        <div>
          <label htmlFor="confirm" className="block text-sm font-medium">
            This goes to {count} people. Type {sendable} to confirm.
          </label>
          <input
            id="confirm"
            name="confirm"
            inputMode="numeric"
            autoComplete="off"
            required
            defaultValue={state.values?.confirm}
            className={inputCls}
          />
        </div>
      ) : null}
      <ErrorText state={state} />
      <Submit pending={pending}>{label}</Submit>
    </form>
  );
}

/** Re-renders the server page every few seconds while a campaign is sending. */
export function AutoRefresh({ seconds = 5 }: { seconds?: number }) {
  const router = useRouter();
  useEffect(() => {
    const t = setInterval(() => router.refresh(), seconds * 1000);
    return () => clearInterval(t);
  }, [router, seconds]);
  return null;
}

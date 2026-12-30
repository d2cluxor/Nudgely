'use client';

import { useActionState } from 'react';
import {
  BRAKE_RANGES,
  HEALTH_ALERT_KINDS,
  HEALTH_KIND_LABELS,
  THRESHOLD_RANGES,
  type AlertSettings,
} from '@nudgely/core';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs disabled:opacity-70';

function NumberField({
  id,
  label,
  value,
  range,
  step = 1,
  suffix,
  disabled,
}: {
  id: string;
  label: string;
  value: number;
  range: readonly [number, number];
  step?: number;
  suffix?: string;
  disabled: boolean;
}) {
  return (
    <div>
      <label htmlFor={`al-${id}`} className="block text-sm">
        {label}
      </label>
      <div className="flex items-center gap-2">
        <input
          id={`al-${id}`}
          name={id}
          type="number"
          inputMode="decimal"
          min={range[0]}
          max={range[1]}
          step={step}
          defaultValue={value}
          disabled={disabled}
          className={inputCls}
        />
        {suffix ? <span className="mt-1 text-sm text-fg-muted">{suffix}</span> : null}
      </div>
    </div>
  );
}

function Check({
  name,
  label,
  hint,
  checked,
  disabled,
  value,
}: {
  name: string;
  label: string;
  hint?: string;
  checked: boolean;
  disabled: boolean;
  value?: string;
}) {
  const id = `al-${name}${value ? `-${value}` : ''}`;
  return (
    <div className="flex items-start gap-2">
      <input
        id={id}
        type="checkbox"
        name={name}
        value={value ?? 'on'}
        defaultChecked={checked}
        disabled={disabled}
        className="mt-1 size-4"
      />
      <label htmlFor={id} className="text-sm">
        <span className="font-medium">{label}</span>
        {hint ? <span className="block text-fg-muted">{hint}</span> : null}
      </label>
    </div>
  );
}

/** Settings → Alerts: channels, thresholds and the safety brake. */
export function AlertSettingsForm({
  action,
  current,
  templates,
  hasNumber,
  canEdit,
}: {
  action: Action;
  current: AlertSettings;
  templates: Array<{ id: string; name: string; language: string; bodyVariable: boolean }>;
  hasNumber: boolean;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const t = current.thresholds;
  const b = current.brake;
  const off = !canEdit;
  return (
    <form action={formAction} className="space-y-8" aria-label="Alert settings">
      <fieldset className="space-y-3">
        <legend className="font-medium">Where alerts go</legend>
        <p className="text-sm text-fg-muted">
          Owners and admins always see alerts in the bell. Choose what else they get.
        </p>
        <Check name="email" label="Email" checked={current.email} disabled={off} />
        <Check
          name="push"
          label="Push to phones and computers"
          hint="Only devices where someone turned on notifications (Settings → Phone and notifications)."
          checked={current.push}
          disabled={off}
        />
        <Check
          name="whatsapp"
          label="WhatsApp message to the alert phone"
          hint={
            hasNumber
              ? 'Sent from your connected number with an approved utility template you choose below.'
              : 'Connect a WhatsApp number first.'
          }
          checked={current.whatsapp}
          disabled={off || !hasNumber}
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="al-alertPhone" className="block text-sm">
              Alert phone
            </label>
            <input
              id="al-alertPhone"
              name="alertPhone"
              type="tel"
              autoComplete="tel"
              defaultValue={current.alertPhone ?? ''}
              placeholder="98765 43210"
              disabled={off}
              className={inputCls}
            />
          </div>
          <div>
            <label htmlFor="al-alertTemplateId" className="block text-sm">
              Utility template for WhatsApp alerts
            </label>
            <select
              id="al-alertTemplateId"
              name="alertTemplateId"
              defaultValue={current.alertTemplateId ?? ''}
              disabled={off}
              className={inputCls}
            >
              <option value="">None</option>
              {templates.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name} ({x.language}){x.bodyVariable ? ' — alert text goes in {{1}}' : ''}
                </option>
              ))}
            </select>
            <p className="mt-1 text-sm text-fg-muted">
              {templates.length
                ? 'With one value in the text, we put the alert there; without one, the template text is sent as it is.'
                : 'No approved utility template fits yet (no media header, at most one value in the text). Without one, WhatsApp alerts are skipped and the history says so.'}
            </p>
          </div>
        </div>
      </fieldset>

      <fieldset className="space-y-3">
        <legend className="font-medium">When to alert</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <NumberField
            id="stoppedHours"
            label="Sending stopped: nothing sent for"
            value={t.stoppedHours}
            range={THRESHOLD_RANGES.stoppedHours}
            suffix="hours"
            disabled={off}
          />
          <NumberField
            id="stoppedBaselinePerDay"
            label="…if you usually send at least"
            value={t.stoppedBaselinePerDay}
            range={THRESHOLD_RANGES.stoppedBaselinePerDay}
            suffix="a day"
            disabled={off}
          />
          <NumberField
            id="failurePct"
            label="Failures in the last hour over"
            value={t.failurePct}
            range={THRESHOLD_RANGES.failurePct}
            step={0.5}
            suffix="%"
            disabled={off}
          />
          <NumberField
            id="failureMinAttempts"
            label="…counting only after"
            value={t.failureMinAttempts}
            range={THRESHOLD_RANGES.failureMinAttempts}
            suffix="messages"
            disabled={off}
          />
          <NumberField
            id="webhookSilenceHours"
            label="No updates from Meta for"
            value={t.webhookSilenceHours}
            range={THRESHOLD_RANGES.webhookSilenceHours}
            suffix="hours"
            disabled={off}
          />
        </div>
        <p className="text-sm text-fg-muted">
          Each problem alerts once, reminds at most once a day while it lasts, and sends “back to
          normal” when it clears.
        </p>
        <details>
          <summary className="cursor-pointer text-sm font-medium">
            Only in the app (no email, push or WhatsApp)
          </summary>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            {HEALTH_ALERT_KINDS.map((k) => (
              <Check
                key={k}
                name="muted"
                value={k}
                label={HEALTH_KIND_LABELS[k]}
                checked={current.muted.includes(k)}
                disabled={off}
              />
            ))}
          </div>
        </details>
      </fieldset>

      <fieldset className="space-y-3">
        <legend className="font-medium">Safety brake for campaigns</legend>
        <p className="text-sm text-fg-muted">
          While a campaign sends, we check the latest messages after every batch. If a warning sign
          shows up, the campaign pauses and owners and admins are told. It never restarts by itself.
        </p>
        <Check
          name="brakeEnabled"
          label="Use the safety brake (recommended)"
          checked={b.enabled}
          disabled={off}
        />
        <Check
          name="brakeOnQualityRed"
          label="Pause when the number’s quality turns red"
          checked={b.onQualityRed}
          disabled={off}
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <NumberField
            id="brakeFailurePct"
            label="Pause when failures are over"
            value={b.failurePct}
            range={BRAKE_RANGES.failurePct}
            step={0.5}
            suffix="%"
            disabled={off}
          />
          <NumberField
            id="brakeWindow"
            label="…of the latest"
            value={b.window}
            range={BRAKE_RANGES.window}
            suffix="messages"
            disabled={off}
          />
          <NumberField
            id="brakeMinSample"
            label="Count rates only after"
            value={b.minSample}
            range={BRAKE_RANGES.minSample}
            suffix="messages"
            disabled={off}
          />
          <NumberField
            id="brakeBlockPct"
            label="Pause when blocks are over"
            value={b.blockPct}
            range={BRAKE_RANGES.blockPct}
            step={0.5}
            suffix="%"
            disabled={off}
          />
          <NumberField
            id="brakeOptOutPct"
            label="Pause when STOP replies and unsubscribes are over"
            value={b.optOutPct}
            range={BRAKE_RANGES.optOutPct}
            step={0.5}
            suffix="%"
            disabled={off}
          />
          <NumberField
            id="brakeSpamLimitHits"
            label="Pause after Meta spam-limit refusals"
            value={b.spamLimitHits}
            range={BRAKE_RANGES.spamLimitHits}
            disabled={off}
          />
        </div>
      </fieldset>

      {state.error ? (
        <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
          {state.error}
        </p>
      ) : state.ok && state.values?.result ? (
        <p role="status" className="text-sm text-success">
          {state.values.result}
        </p>
      ) : null}
      {canEdit ? (
        <button
          type="submit"
          disabled={pending}
          className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
        >
          {pending ? 'Saving…' : 'Save'}
        </button>
      ) : (
        <p className="text-sm text-fg-muted">Only owners and admins can change alerts.</p>
      )}
    </form>
  );
}

/** On a campaign the brake paused: resume after confirming (owners and admins). */
export function BrakeResumeForm({
  action,
  recipientsLeft,
}: {
  action: Action;
  recipientsLeft: number;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-3" aria-label="Resume after the safety brake">
      <div className="flex items-start gap-2">
        <input id="brake-confirm" type="checkbox" name="confirm" required className="mt-1 size-4" />
        <label htmlFor="brake-confirm" className="text-sm">
          I checked the reason and want to send to the remaining{' '}
          {recipientsLeft.toLocaleString('en-IN')} people. The brake keeps watching, counting only
          new messages.
        </label>
      </div>
      {state.error ? (
        <p role="alert" className="text-sm text-danger">
          {state.error}
        </p>
      ) : null}
      <button
        type="submit"
        disabled={pending}
        className="min-h-10 rounded-md bg-primary px-4 text-sm font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
      >
        {pending ? 'Resuming…' : 'Resume campaign'}
      </button>
    </form>
  );
}

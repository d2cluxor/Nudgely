'use client';

import { useActionState, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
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

export interface EditorInitial {
  name: string;
  segmentId: string;
  templateId: string;
  sendAt: 'now' | 'later';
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
}: {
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
  const [sendAt, setSendAt] = useState<'now' | 'later'>(initial.sendAt);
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
        <SegmentSelect
          segments={segments}
          value={segmentId}
          onChange={setSegmentId}
          disabled={!editable}
        />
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
      </fieldset>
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

'use client';

import { useActionState, useState } from 'react';
import {
  DAILY_CAP_RANGE,
  WEEKLY_CAP_RANGE,
  quietMinutes,
  sendingRuleProblems,
  type SendingRules,
} from '@nudgely/core';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const selectCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs disabled:opacity-70';

// Half-hour steps, shown as 9:00 pm and so on.
const TIMES = Array.from({ length: 48 }, (_, i) => {
  const h = Math.floor(i / 2);
  const m = i % 2 ? '30' : '00';
  const value = `${String(h).padStart(2, '0')}:${m}`;
  const label = `${h % 12 === 0 ? 12 : h % 12}:${m} ${h < 12 ? 'am' : 'pm'}`;
  return {
    value,
    label:
      value === '00:00' ? '12:00 am (midnight)' : value === '12:00' ? '12:00 pm (noon)' : label,
  };
});
const labelOf = (t: string) => TIMES.find((x) => x.value === t)?.label ?? t;
const range = ([lo, hi]: readonly [number, number]) =>
  Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);

export function SendingRulesForm({
  action,
  current,
  canEdit,
}: {
  action: Action;
  current: SendingRules;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.values ?? {};
  const [start, setStart] = useState(v.quietStart ?? current.quiet.start);
  const [end, setEnd] = useState(v.quietEnd ?? current.quiet.end);
  const [daily, setDaily] = useState(Number(v.dailyCap ?? current.dailyCap));
  const [weekly, setWeekly] = useState(Number(v.weeklyCap ?? current.weeklyCap));
  const draft = { quiet: { start, end }, dailyCap: daily, weeklyCap: weekly };
  const problems = sendingRuleProblems(draft);
  const hours = quietMinutes(draft.quiet) / 60;

  return (
    <form action={formAction} className="space-y-6" aria-label="Sending rules">
      <fieldset aria-describedby="quiet-help">
        <legend className="font-medium">Quiet hours for marketing</legend>
        <p id="quiet-help" className="mt-1 text-sm text-fg-muted">
          Offers and reminders due in these hours wait until they end. Order updates, COD
          confirmations and replies still go out. India time.
        </p>
        <div className="mt-2 grid max-w-md grid-cols-2 gap-3">
          <div>
            <label htmlFor="sr-start" className="block text-sm">
              From
            </label>
            <select
              id="sr-start"
              name="quietStart"
              value={start}
              onChange={(e) => setStart(e.target.value)}
              disabled={!canEdit}
              className={selectCls}
            >
              {TIMES.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="sr-end" className="block text-sm">
              Until
            </label>
            <select
              id="sr-end"
              name="quietEnd"
              value={end}
              onChange={(e) => setEnd(e.target.value)}
              disabled={!canEdit}
              className={selectCls}
            >
              {TIMES.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
          </div>
        </div>
        <p className="mt-2 text-sm" aria-live="polite">
          {hours > 0
            ? `Quiet for ${hours} hours, ${labelOf(start)} to ${labelOf(end)}. Between 8 and 16 hours is allowed.`
            : 'Choose different start and end times.'}
        </p>
      </fieldset>

      <fieldset aria-describedby="cap-help">
        <legend className="font-medium">Marketing messages per customer</legend>
        <p id="cap-help" className="mt-1 text-sm text-fg-muted">
          Campaigns and journey messages both count. A customer at the limit is skipped, not
          delayed, and the skip shows in Analytics. Too many messages lead to blocks, which lower
          your number’s quality rating.
        </p>
        <div className="mt-2 grid max-w-md grid-cols-2 gap-3">
          <div>
            <label htmlFor="sr-daily" className="block text-sm">
              In 24 hours
            </label>
            <select
              id="sr-daily"
              name="dailyCap"
              value={daily}
              onChange={(e) => setDaily(Number(e.target.value))}
              disabled={!canEdit}
              className={selectCls}
            >
              {range(DAILY_CAP_RANGE).map((n) => (
                <option key={n} value={n}>
                  {n} {n === 1 ? 'message' : 'messages'}
                  {n === 2 ? ' (recommended)' : ''}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="sr-weekly" className="block text-sm">
              In 7 days
            </label>
            <select
              id="sr-weekly"
              name="weeklyCap"
              value={weekly}
              onChange={(e) => setWeekly(Number(e.target.value))}
              disabled={!canEdit}
              className={selectCls}
            >
              {range(WEEKLY_CAP_RANGE).map((n) => (
                <option key={n} value={n}>
                  {n} {n === 1 ? 'message' : 'messages'}
                  {n === 5 ? ' (recommended)' : ''}
                </option>
              ))}
            </select>
          </div>
        </div>
      </fieldset>

      {problems.length ? (
        <ul role="alert" className="list-disc rounded-md bg-warning-bg p-3 pl-8 text-sm">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      ) : null}
      {state.error ? (
        <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
          {state.error}
        </p>
      ) : state.ok && v.result ? (
        <p role="status" className="text-sm text-success">
          {v.result}
        </p>
      ) : null}
      {canEdit ? (
        <button
          type="submit"
          disabled={pending || problems.length > 0}
          className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
        >
          {pending ? 'Saving…' : 'Save'}
        </button>
      ) : (
        <p className="text-sm text-fg-muted">Only owners and admins can change these rules.</p>
      )}
    </form>
  );
}

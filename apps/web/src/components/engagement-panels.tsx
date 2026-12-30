'use client';

import { useActionState } from 'react';
import { hourLabel } from '@nudgely/core';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const num = (n: number) => n.toLocaleString('en-IN');

/**
 * G5: how the audience's best hours (IST) spread over the day. One series, so no legend; each bar
 * has a hover title and the numbers are also in a table for screen readers and "Show numbers".
 */
export function BestHourChart({
  distribution,
  brandBestHour,
  ownData,
}: {
  distribution: number[];
  brandBestHour: number;
  ownData: number;
}) {
  const max = Math.max(1, ...distribution);
  const total = distribution.reduce((a, b) => a + b, 0);
  const peak = distribution.indexOf(Math.max(...distribution));
  return (
    <figure className="space-y-2" aria-labelledby="best-hour-title" data-testid="best-hour-chart">
      <figcaption id="best-hour-title" className="text-sm font-medium">
        When people will get it (India time)
      </figcaption>
      <p className="text-xs text-fg-muted">
        Most at {hourLabel(peak)}. {num(ownData)} of {num(total)} people have enough history for a
        best hour of their own; the rest get your store&rsquo;s best hour,{' '}
        {hourLabel(brandBestHour)}.
      </p>
      <div aria-hidden className="flex h-28 items-end gap-0.5 border-b border-border">
        {distribution.map((n, h) => (
          <div
            key={h}
            title={`${hourLabel(h)}: ${num(n)} ${n === 1 ? 'person' : 'people'}`}
            className="flex h-full flex-1 items-end hover:bg-surface-2"
          >
            <div
              className="w-full rounded-t bg-primary"
              style={{ height: n ? `${Math.max(2, (n / max) * 100)}%` : 0 }}
            />
          </div>
        ))}
      </div>
      <div aria-hidden className="flex justify-between text-xs text-fg-subtle tabular-nums">
        <span>12 am</span>
        <span>6 am</span>
        <span>12 pm</span>
        <span>6 pm</span>
        <span>11 pm</span>
      </div>
      <details className="text-xs">
        <summary className="cursor-pointer text-primary">Show numbers</summary>
        <table className="mt-2 w-full max-w-xs text-left">
          <thead>
            <tr>
              <th scope="col" className="font-medium">
                Hour
              </th>
              <th scope="col" className="text-right font-medium">
                People
              </th>
            </tr>
          </thead>
          <tbody>
            {distribution.map((n, h) =>
              n ? (
                <tr key={h}>
                  <td>{hourLabel(h)}</td>
                  <td className="text-right tabular-nums">{num(n)}</td>
                </tr>
              ) : null,
            )}
          </tbody>
        </table>
      </details>
    </figure>
  );
}

export interface AudienceOptionsView {
  sendTimeMode: 'fixed' | 'best_time';
  skipBlockRisk: boolean;
  blockRiskRecommended: boolean;
  spread: { distribution: number[]; brandBestHour: number; ownData: number } | null;
  highRisk: { n: number; reasons: Array<{ label: string; n: number }> } | null;
}

/** Campaign page (drafts): send at each person's best time, leave out people likely to block. */
export function CampaignAudienceOptionsPanel({
  options,
  action,
}: {
  options: AudienceOptionsView;
  action: Action;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <section
      aria-labelledby="audience-options-title"
      className="space-y-4 rounded-lg border border-border bg-surface p-5"
      data-testid="campaign-audience-options"
    >
      <h2 id="audience-options-title" className="font-semibold">
        Timing and quality
      </h2>
      <form action={formAction} className="space-y-4">
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">When each person gets it</legend>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="radio"
              name="sendTimeMode"
              value="fixed"
              defaultChecked={options.sendTimeMode === 'fixed'}
              className="mt-1"
            />
            <span>Everyone at the send time</span>
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="radio"
              name="sendTimeMode"
              value="best_time"
              defaultChecked={options.sendTimeMode === 'best_time'}
              className="mt-1"
            />
            <span>
              At each person&rsquo;s best time within the next 24 hours
              <span className="block text-xs text-fg-muted">
                Learned from when they read, tap and reply. Quiet hours, message limits and any
                offer end still apply. Not with A/B tests.
              </span>
            </span>
          </label>
        </fieldset>
        {options.spread ? (
          <BestHourChart
            distribution={options.spread.distribution}
            brandBestHour={options.spread.brandBestHour}
            ownData={options.spread.ownData}
          />
        ) : null}
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            name="skipBlockRisk"
            value="1"
            defaultChecked={options.skipBlockRisk}
            className="mt-1"
          />
          <span>
            Leave out people likely to block
            <span className="block text-xs text-fg-muted">
              {options.highRisk && options.highRisk.n
                ? `${num(options.highRisk.n)} in this segment: ${options.highRisk.reasons
                    .slice(0, 3)
                    .map((r) => `${r.label.toLowerCase()} (${num(r.n)})`)
                    .join(', ')}.`
                : 'Nobody in this segment looks likely to block right now.'}{' '}
              {options.blockRiskRecommended
                ? 'Recommended: your WhatsApp quality rating is not green.'
                : 'Protects your quality rating.'}
            </span>
          </span>
        </label>
        {state.error ? (
          <p role="alert" className="rounded-md bg-danger-bg p-3 text-sm text-danger">
            {state.error}
          </p>
        ) : state.ok ? (
          <p role="status" className="text-sm text-success">
            Saved.
          </p>
        ) : null}
        <button
          type="submit"
          disabled={pending}
          className="min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60"
        >
          {pending ? 'Saving…' : 'Save'}
        </button>
      </form>
    </section>
  );
}

/** Holdout settings form (account or one journey). */
export function HoldoutForm({
  action,
  enabled,
  percent,
  locked,
  canEdit,
  label,
}: {
  action: Action;
  enabled: boolean;
  percent: number;
  locked: boolean;
  canEdit: boolean;
  label: string;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="flex flex-wrap items-end gap-3" aria-label={label}>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          name="enabled"
          value="1"
          defaultChecked={enabled}
          disabled={!canEdit}
        />
        Hold out
      </label>
      <label className="text-sm">
        <span className="sr-only">Share held out (percent)</span>
        <input
          type="number"
          name="percent"
          min={0}
          max={20}
          step={0.5}
          defaultValue={percent || 10}
          disabled={!canEdit}
          className="min-h-11 w-20 rounded-md border border-border-input bg-bg px-2 tabular-nums"
        />{' '}
        %
      </label>
      {canEdit ? (
        <button
          type="submit"
          disabled={pending}
          className="min-h-11 rounded-md border border-border px-3 text-sm font-medium hover:bg-surface-2 disabled:opacity-60"
        >
          {pending ? 'Saving…' : 'Save'}
        </button>
      ) : null}
      {locked ? (
        <span className="text-xs text-fg-muted">
          Groups are locked: a new percentage only applies to people not yet assigned.
        </span>
      ) : null}
      {state.error ? (
        <p role="alert" className="w-full text-sm text-danger">
          {state.error}
        </p>
      ) : state.ok ? (
        <p role="status" className="w-full text-sm text-success">
          Saved.
        </p>
      ) : null}
    </form>
  );
}

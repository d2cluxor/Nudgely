'use client';

import { useActionState } from 'react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const selectCls =
  'mt-1 block min-h-11 w-full max-w-sm rounded-md border border-border-input bg-bg px-3 shadow-xs disabled:opacity-70';

export interface AttributionFormValues {
  clickWindowDays: number;
  maxMessageAgeDays: number;
  countMultipleOrders: boolean;
  revenueMeasure: string;
}

export function AttributionSettingsForm({
  action,
  current,
  canEdit,
}: {
  action: Action;
  current: AttributionFormValues;
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const v = state.values ?? {};
  return (
    <form action={formAction} className="space-y-5" aria-label="Attribution rules">
      <div>
        <label htmlFor="at-window" className="block text-sm font-medium">
          Click window
        </label>
        <select
          id="at-window"
          name="clickWindowDays"
          disabled={!canEdit}
          aria-describedby="at-window-help"
          defaultValue={v.clickWindowDays ?? String(current.clickWindowDays)}
          className={selectCls}
        >
          <option value="1">1 day (recommended)</option>
          <option value="3">3 days</option>
          <option value="7">7 days</option>
        </select>
        <p id="at-window-help" className="mt-1 text-sm text-fg-muted">
          An order counts for a message when it is placed within this time after the customer last
          clicked a link in it. Longer windows credit more orders that would have happened anyway.
        </p>
      </div>
      <div>
        <label htmlFor="at-age" className="block text-sm font-medium">
          Ignore clicks on messages older than
        </label>
        <select
          id="at-age"
          name="maxMessageAgeDays"
          disabled={!canEdit}
          aria-describedby="at-age-help"
          defaultValue={v.maxMessageAgeDays ?? String(current.maxMessageAgeDays)}
          className={selectCls}
        >
          {Array.from({ length: 14 }, (_, i) => i + 1).map((d) => (
            <option key={d} value={d}>
              {d} {d === 1 ? 'day' : 'days'}
              {d === 7 ? ' (recommended)' : ''}
            </option>
          ))}
        </select>
        <p id="at-age-help" className="mt-1 text-sm text-fg-muted">
          A click on an old message (someone scrolling back through the chat) does not count.
        </p>
      </div>
      <fieldset>
        <legend className="text-sm font-medium">Several orders after one click</legend>
        <div className="mt-1 space-y-1">
          <label className="flex items-start gap-2 text-sm">
            <input
              type="radio"
              name="countMultipleOrders"
              value="all"
              className="mt-1"
              disabled={!canEdit}
              defaultChecked={
                (v.countMultipleOrders ?? (current.countMultipleOrders ? 'all' : 'first')) === 'all'
              }
            />
            <span>Count every order in the window (recommended: split orders are common)</span>
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="radio"
              name="countMultipleOrders"
              value="first"
              className="mt-1"
              disabled={!canEdit}
              defaultChecked={
                (v.countMultipleOrders ?? (current.countMultipleOrders ? 'all' : 'first')) ===
                'first'
              }
            />
            <span>Count only the first order</span>
          </label>
        </div>
      </fieldset>
      <div>
        <label htmlFor="at-revenue" className="block text-sm font-medium">
          Revenue counted
        </label>
        <select
          id="at-revenue"
          name="revenueMeasure"
          disabled={!canEdit}
          defaultValue={v.revenueMeasure ?? current.revenueMeasure}
          className={selectCls}
        >
          <option value="order_total">Order total (with tax and shipping)</option>
          <option value="subtotal">Products after discounts (without tax and shipping)</option>
        </select>
      </div>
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
          disabled={pending}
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

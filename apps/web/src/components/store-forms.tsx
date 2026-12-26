'use client';

import { useActionState, useState } from 'react';
import type { FormState } from '@/app/actions';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs';

function Feedback({ state }: { state: FormState }) {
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

const KINDS = [
  { value: 'order', label: 'Customer places a paid order' },
  { value: 'cod_order', label: 'Customer places a cash-on-delivery order' },
  { value: 'checkout', label: 'Customer starts a checkout' },
  { value: 'shipment', label: 'Their latest order ships or is delivered' },
  { value: 'cancel', label: 'Their latest order is cancelled' },
  { value: 'customer', label: 'Customer creates an account' },
  { value: 'product_view', label: 'Logged-in customer views a product' },
  { value: 'add_to_cart', label: 'They add it to their cart' },
  { value: 'uninstall', label: 'Merchant uninstalls the app' },
];

export function TestEventForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, {});
  const [kind, setKind] = useState(state.values?.kind ?? 'order');
  const isOrder = kind === 'order' || kind === 'cod_order';
  const needsPerson = kind !== 'uninstall';
  return (
    <form action={formAction} className="space-y-3" aria-label="Send a test event">
      <div>
        <label htmlFor="ev-kind" className="block text-sm font-medium">
          What happens
        </label>
        <select
          id="ev-kind"
          name="kind"
          value={kind}
          onChange={(e) => setKind(e.target.value)}
          className={inputCls}
        >
          {KINDS.map((k) => (
            <option key={k.value} value={k.value}>
              {k.label}
            </option>
          ))}
        </select>
      </div>
      {needsPerson ? (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <label htmlFor="ev-name" className="block text-sm font-medium">
                First name <span className="font-normal text-fg-muted">(optional)</span>
              </label>
              <input
                id="ev-name"
                name="firstName"
                maxLength={100}
                defaultValue={state.values?.firstName}
                className={inputCls}
              />
            </div>
            <div>
              <label htmlFor="ev-phone" className="block text-sm font-medium">
                Phone
              </label>
              <input
                id="ev-phone"
                name="phone"
                inputMode="tel"
                placeholder="98765 43210"
                defaultValue={state.values?.phone}
                className={inputCls}
              />
            </div>
            <div>
              <label htmlFor="ev-email" className="block text-sm font-medium">
                Email
              </label>
              <input
                id="ev-email"
                name="email"
                type="email"
                defaultValue={state.values?.email}
                className={inputCls}
              />
            </div>
          </div>
          <p className="text-sm text-fg-muted">Add a phone number, an email, or both.</p>
        </>
      ) : null}
      {kind === 'order' || kind === 'cod_order' || kind === 'checkout' ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="ev-amount" className="block text-sm font-medium">
              Amount (₹)
            </label>
            <input
              id="ev-amount"
              name="amount"
              inputMode="decimal"
              placeholder="999"
              defaultValue={state.values?.amount}
              className={inputCls}
            />
          </div>
          {isOrder ? (
            <div>
              <label htmlFor="ev-link" className="block text-sm font-medium">
                Came from a campaign link{' '}
                <span className="font-normal text-fg-muted">(optional)</span>
              </label>
              <input
                id="ev-link"
                name="linkCode"
                placeholder="https://go.example/l/Ab3kZ9qW2x"
                aria-describedby="ev-link-help"
                defaultValue={state.values?.linkCode}
                className={inputCls}
              />
              <p id="ev-link-help" className="mt-1 text-xs text-fg-muted">
                Paste a tracked link from a sent message to test matching by link.
              </p>
            </div>
          ) : null}
        </div>
      ) : null}
      {needsPerson ? (
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            name="emailMarketing"
            defaultChecked={state.values?.emailMarketing === 'on'}
          />
          They ticked “Email me with news and offers”
        </label>
      ) : null}
      {isOrder ? (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="twoItems" defaultChecked={state.values?.twoItems === 'on'} />
          Two items (so it can ship in two parcels)
        </label>
      ) : null}
      {isOrder ? (
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            name="badAddress"
            data-testid="test-bad-address"
            defaultChecked={state.values?.badAddress === 'on'}
          />
          Incomplete address (no house number or pincode), to try the COD address check
        </label>
      ) : null}
      {kind === 'shipment' ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="ev-shipment" className="block text-sm font-medium">
              What happened to the parcel
            </label>
            <select
              id="ev-shipment"
              name="shipmentStatus"
              defaultValue={state.values?.shipmentStatus ?? 'shipped'}
              className={inputCls}
            >
              <option value="shipped">Shipped</option>
              <option value="out_for_delivery">Out for delivery</option>
              <option value="delivered">Delivered</option>
            </select>
          </div>
          <label className="flex items-center gap-2 self-end pb-3 text-sm">
            <input
              type="checkbox"
              name="noTracking"
              defaultChecked={state.values?.noTracking === 'on'}
            />
            No tracking link
          </label>
          <label className="flex items-center gap-2 text-sm sm:col-span-2">
            <input type="checkbox" name="partial" defaultChecked={state.values?.partial === 'on'} />
            First parcel of a split order (only the first item; leave unticked for the rest)
          </label>
        </div>
      ) : null}
      {kind === 'checkout' ? (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="quiet" defaultChecked={state.values?.quiet !== ''} />
          They left 45 minutes ago (counts as abandoned right away)
        </label>
      ) : null}
      <Feedback state={state} />
      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-md border border-border-input px-4 font-medium hover:bg-surface-2 disabled:opacity-60"
      >
        {pending ? 'Please wait…' : 'Send test event'}
      </button>
    </form>
  );
}

export function CodGatewaysForm({
  action,
  names,
  canEdit,
}: {
  action: Action;
  names: string[];
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-3" aria-label="Cash-on-delivery payment methods">
      <div>
        <label htmlFor="cod-names" className="block text-sm font-medium">
          Payment method names that mean cash on delivery
        </label>
        <textarea
          id="cod-names"
          name="names"
          rows={4}
          disabled={!canEdit}
          aria-describedby="cod-help"
          defaultValue={state.values?.names ?? names.join('\n')}
          className="mt-1 block w-full rounded-md border border-border-input bg-bg px-3 py-2 shadow-xs disabled:opacity-70"
        />
        <p id="cod-help" className="mt-1 text-sm text-fg-muted">
          One per line, exactly as Shopify shows it on the order. Capitals and spaces don’t matter,
          and any method containing “cash on delivery” always counts.
        </p>
      </div>
      <Feedback state={state} />
      {canEdit ? (
        <button
          type="submit"
          disabled={pending}
          className="min-h-11 rounded-md border border-border-input px-4 font-medium hover:bg-surface-2 disabled:opacity-60"
        >
          {pending ? 'Saving…' : 'Save'}
        </button>
      ) : null}
    </form>
  );
}

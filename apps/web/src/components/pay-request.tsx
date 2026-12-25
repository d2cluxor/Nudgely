'use client';

import { useActionState, useState, useTransition } from 'react';
import { IndianRupee, Plus, Trash2 } from 'lucide-react';
import {
  ORDER_STATUSES,
  PAY_PROVIDERS,
  canMoveOrder,
  formatPaise,
  payTotals,
  rupeesToPaise,
  validatePayRequest,
  type OrderStatus,
  type PayItem,
} from '@nudgely/core';
import type { FormState } from '@/app/actions';
import type { PayRequestPayload } from '@/app/pay-actions';

const box = 'mt-1 block min-h-10 w-full rounded-md border border-border-input bg-bg px-2 text-sm';

// ---------------------------------------------------------------------------
// Settings → Payments
// ---------------------------------------------------------------------------

export function PaySettingsForm({
  action,
  initial,
  canEdit,
}: {
  action: (prev: FormState, form: FormData) => Promise<FormState>;
  initial: {
    enabled: boolean;
    provider: string;
    configurationName: string;
    goodsType: string;
    expiryMinutes: number;
    autoProcessing: boolean;
  };
  canEdit: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-4" data-testid="pay-settings">
      {state.error ? (
        <p role="alert" className="rounded-md border border-danger bg-danger-bg p-3 text-sm">
          {state.error}
        </p>
      ) : null}
      {state.ok ? (
        <p role="status" className="rounded-md border border-success bg-success-bg p-3 text-sm">
          Saved.
        </p>
      ) : null}
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          name="enabled"
          defaultChecked={initial.enabled}
          disabled={!canEdit}
          className="mt-1 size-4"
        />
        <span>
          <span className="font-medium">Let agents request payment in chats</span>
          <span className="block text-fg-muted">
            Customers see the items and pay by UPI, card or netbanking without leaving WhatsApp.
          </span>
        </span>
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block text-sm font-medium">
          You are paid through
          <select
            name="provider"
            defaultValue={initial.provider}
            disabled={!canEdit}
            className={box}
          >
            {PAY_PROVIDERS.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-sm font-medium">
          Payment configuration name
          <input
            name="configurationName"
            defaultValue={initial.configurationName}
            maxLength={60}
            disabled={!canEdit}
            placeholder="e.g. razorpay-live"
            className={box + ' font-mono'}
            spellCheck={false}
          />
          <span className="mt-1 block font-normal text-fg-muted">
            Exactly as WhatsApp Manager shows it under Payment configurations.
          </span>
        </label>
        <label className="block text-sm font-medium">
          You sell
          <select
            name="goodsType"
            defaultValue={initial.goodsType}
            disabled={!canEdit}
            className={box}
          >
            <option value="physical-goods">Physical products (shipped)</option>
            <option value="digital-goods">Digital products or services</option>
          </select>
        </label>
        <label className="block text-sm font-medium">
          A request stays open for
          <select
            name="expiryHours"
            defaultValue={String(Math.round(initial.expiryMinutes / 60) || 24)}
            disabled={!canEdit}
            className={box}
          >
            {[1, 6, 12, 24, 48, 72, 168].map((h) => (
              <option key={h} value={h}>
                {h < 24 ? `${h} hour${h === 1 ? '' : 's'}` : `${h / 24} day${h === 24 ? '' : 's'}`}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          name="autoProcessing"
          defaultChecked={initial.autoProcessing}
          disabled={!canEdit}
          className="mt-1 size-4"
        />
        <span>
          When a payment is confirmed, show “Payment received, preparing your order” on the
          customer’s order card
        </span>
      </label>
      {canEdit ? (
        <button
          type="submit"
          disabled={pending}
          className="inline-flex min-h-11 items-center rounded-md bg-primary px-4 font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-60"
        >
          {pending ? 'Saving…' : 'Save'}
        </button>
      ) : (
        <p className="text-sm text-fg-muted">Only owners and admins can change this.</p>
      )}
    </form>
  );
}

// ---------------------------------------------------------------------------
// Inbox: request a payment
// ---------------------------------------------------------------------------

interface ItemRow {
  name: string;
  price: string;
  quantity: string;
}
const rupees = (paise: number) => (paise ? String(paise / 100) : '');

export interface PayRequestActions {
  send: (p: PayRequestPayload) => Promise<{
    ok?: boolean;
    error?: string;
    referenceId?: string;
    sentAs?: 'interactive' | 'template';
  }>;
  orders: Array<{
    id: string;
    label: string;
    items: PayItem[];
    shippingPaise: number;
    discountPaise: number;
  }>;
  windowOpen: boolean;
  hasTemplate: boolean;
}

export function PayRequestPanel({ actions }: { actions: PayRequestActions }) {
  const [rows, setRows] = useState<ItemRow[]>([{ name: '', price: '', quantity: '1' }]);
  const [shipping, setShipping] = useState('');
  const [discount, setDiscount] = useState('');
  const [note, setNote] = useState('');
  const [orderId, setOrderId] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [pending, start] = useTransition();

  const items: PayItem[] = rows
    .filter((r) => r.name.trim() || r.price.trim())
    .map((r) => ({
      name: r.name,
      amountPaise: rupeesToPaise(r.price) ?? 0,
      quantity: Number(r.quantity) || 0,
    }));
  const draft = {
    items,
    shippingPaise: rupeesToPaise(shipping || '0') ?? -1,
    discountPaise: rupeesToPaise(discount || '0') ?? -1,
    taxPaise: 0,
    ...(note.trim() ? { note: note.trim() } : {}),
  };
  const total = payTotals(draft).totalPaise;
  const problems = validatePayRequest(draft);
  const blocked = !actions.windowOpen && !actions.hasTemplate;
  const set = (i: number, patch: Partial<ItemRow>) =>
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <form
      data-testid="pay-request"
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (problems.length) {
          setMsg({ tone: 'error', text: problems[0]! });
          return;
        }
        start(async () => {
          setMsg(null);
          const r = await actions.send({ ...draft, orderId });
          if (r.error) setMsg({ tone: 'error', text: r.error });
          else {
            setMsg({
              tone: 'ok',
              text: `Sent ${r.sentAs === 'template' ? 'with your “Review and Pay” template' : 'in the chat'} (ref ${r.referenceId}). We confirm the payment with WhatsApp before marking it paid.`,
            });
            setRows([{ name: '', price: '', quantity: '1' }]);
            setShipping('');
            setDiscount('');
            setNote('');
            setOrderId(null);
          }
        });
      }}
    >
      {!actions.windowOpen ? (
        <p className="rounded-md bg-warning-bg px-3 py-2 text-sm text-warning">
          {actions.hasTemplate
            ? 'The 24-hour window has closed: this goes out with your approved “Review and Pay” template.'
            : 'The 24-hour window has closed. Create a Utility template with a “Review and Pay” button (Templates → Library → Review and pay) to request payment now.'}
        </p>
      ) : null}
      {actions.orders.length ? (
        <label className="block text-sm">
          <span className="text-xs text-fg-muted">Fill in from an order</span>
          <select
            aria-label="Fill in from an order"
            value={orderId ?? ''}
            onChange={(e) => {
              const o = actions.orders.find((x) => x.id === e.currentTarget.value);
              setOrderId(o?.id ?? null);
              if (!o) return;
              setRows(
                o.items.map((i) => ({
                  name: i.name,
                  price: rupees(i.amountPaise),
                  quantity: String(i.quantity),
                })),
              );
              setShipping(rupees(o.shippingPaise));
              setDiscount(rupees(o.discountPaise));
            }}
            className={box}
          >
            <option value="">Type the items yourself</option>
            {actions.orders.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <fieldset className="space-y-2">
        <legend className="text-xs text-fg-muted">Items</legend>
        {rows.map((r, i) => (
          <div key={i} className="grid grid-cols-[1fr_6rem_4rem_auto] items-end gap-2">
            <input
              aria-label={`Item ${i + 1} name`}
              value={r.name}
              maxLength={60}
              placeholder="Item"
              onChange={(e) => set(i, { name: e.currentTarget.value })}
              className={box}
            />
            <input
              aria-label={`Item ${i + 1} price in rupees`}
              value={r.price}
              inputMode="decimal"
              placeholder="₹ price"
              onChange={(e) => set(i, { price: e.currentTarget.value })}
              className={box}
            />
            <input
              aria-label={`Item ${i + 1} quantity`}
              value={r.quantity}
              inputMode="numeric"
              onChange={(e) => set(i, { quantity: e.currentTarget.value })}
              className={box}
            />
            <button
              type="button"
              aria-label={`Remove item ${i + 1}`}
              disabled={rows.length === 1}
              onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}
              className="grid size-10 place-items-center rounded-md text-danger hover:bg-black/5 disabled:opacity-30"
            >
              <Trash2 aria-hidden className="size-4" />
            </button>
          </div>
        ))}
        <button
          type="button"
          disabled={rows.length >= 20}
          onClick={() => setRows((rs) => [...rs, { name: '', price: '', quantity: '1' }])}
          className="inline-flex items-center gap-1 text-sm text-primary hover:underline disabled:opacity-40"
        >
          <Plus aria-hidden className="size-4" /> Add an item
        </button>
      </fieldset>
      <div className="grid grid-cols-3 gap-2">
        <label className="block text-sm">
          <span className="text-xs text-fg-muted">Shipping ₹</span>
          <input
            aria-label="Shipping in rupees"
            value={shipping}
            inputMode="decimal"
            onChange={(e) => setShipping(e.currentTarget.value)}
            className={box}
          />
        </label>
        <label className="block text-sm">
          <span className="text-xs text-fg-muted">Discount ₹</span>
          <input
            aria-label="Discount in rupees"
            value={discount}
            inputMode="decimal"
            onChange={(e) => setDiscount(e.currentTarget.value)}
            className={box}
          />
        </label>
        <label className="block text-sm">
          <span className="text-xs text-fg-muted">Note</span>
          <input
            aria-label="Note"
            value={note}
            maxLength={120}
            placeholder="Order #1042"
            onChange={(e) => setNote(e.currentTarget.value)}
            className={box}
          />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={pending || blocked}
          className="inline-flex min-h-10 items-center gap-1.5 rounded-md bg-primary px-4 text-sm font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-60"
        >
          <IndianRupee aria-hidden className="size-4" />
          {pending ? 'Sending…' : `Request ${total > 0 ? formatPaise(total) : 'payment'}`}
        </button>
        {msg ? (
          <p
            role={msg.tone === 'error' ? 'alert' : 'status'}
            className={`text-sm ${msg.tone === 'error' ? 'text-danger' : 'text-success'}`}
          >
            {msg.text}
          </p>
        ) : null}
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Requests with their payment and order status
// ---------------------------------------------------------------------------

export interface PayRequestView {
  id: string;
  referenceId: string;
  contactName: string | null;
  contactHref: string | null;
  itemsText: string;
  totalPaise: number;
  status: 'pending' | 'paid' | 'expired' | 'canceled';
  orderStatus: OrderStatus;
  method: string | null;
  lastError: string | null;
  checkError: string | null;
  sandbox: boolean;
  when: string;
}

const PAY_BADGE: Record<PayRequestView['status'], { label: string; tone: string }> = {
  pending: { label: 'Waiting for payment', tone: 'bg-warning-bg text-warning' },
  paid: { label: 'Paid', tone: 'bg-success-bg text-success' },
  expired: { label: 'Expired', tone: 'bg-surface-2 text-fg-muted' },
  canceled: { label: 'Cancelled', tone: 'bg-surface-2 text-fg-muted' },
};

export function PayRequestList({
  requests,
  move,
  simulate,
}: {
  requests: PayRequestView[];
  move?: (
    id: string,
    to: OrderStatus,
    description?: string,
  ) => Promise<{ ok?: boolean; error?: string }>;
  simulate?: (
    id: string,
    outcome: 'captured' | 'failed',
  ) => Promise<{ ok?: boolean; error?: string }>;
}) {
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const run = (f: () => Promise<{ error?: string }>) =>
    start(async () => {
      setError(null);
      const r = await f();
      if (r.error) setError(r.error);
    });
  if (!requests.length) return <p className="text-sm text-fg-muted">No payment requests yet.</p>;
  return (
    <div className="space-y-2">
      {error ? (
        <p role="alert" className="rounded-md bg-danger-bg px-3 py-2 text-sm text-danger">
          {error}
        </p>
      ) : null}
      <ul
        className="divide-y divide-border rounded-md border border-border bg-bg"
        data-testid="pay-requests"
      >
        {requests.map((r) => {
          const badge = PAY_BADGE[r.status];
          const paid = r.status === 'paid';
          const next = ORDER_STATUSES.filter((s) => !canMoveOrder(r.orderStatus, s.value, paid));
          return (
            <li key={r.id} className="space-y-1.5 px-3 py-2.5 text-sm" data-ref={r.referenceId}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">{formatPaise(r.totalPaise)}</span>
                <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${badge.tone}`}>
                  {badge.label}
                </span>
                {r.orderStatus !== 'pending' && r.orderStatus !== 'canceled' ? (
                  <span className="rounded-full bg-info-bg px-2 py-0.5 text-xs font-medium text-info">
                    Order: {ORDER_STATUSES.find((s) => s.value === r.orderStatus)?.label}
                  </span>
                ) : null}
                {r.sandbox ? (
                  <span className="rounded-full bg-surface-2 px-2 py-0.5 text-xs">Test number</span>
                ) : null}
                <span className="ml-auto text-xs text-fg-subtle">{r.when}</span>
              </div>
              <p className="text-fg-muted">
                {r.contactName ? (
                  r.contactHref ? (
                    <a href={r.contactHref} className="text-primary hover:underline">
                      {r.contactName}
                    </a>
                  ) : (
                    r.contactName
                  )
                ) : null}
                {r.contactName ? ' · ' : ''}
                {r.itemsText} · <span className="font-mono text-xs">{r.referenceId}</span>
                {r.method ? ` · ${r.method.toUpperCase()}` : ''}
              </p>
              {r.status === 'pending' && r.lastError ? (
                <p className="text-xs text-danger">
                  Last attempt failed: {r.lastError}. They can try again.
                </p>
              ) : null}
              {r.checkError ? <p className="text-xs text-danger">{r.checkError}</p> : null}
              {(move && next.length) || (simulate && r.sandbox && r.status === 'pending') ? (
                <div className="flex flex-wrap gap-1.5">
                  {move
                    ? next.map((s) => (
                        <button
                          key={s.value}
                          type="button"
                          disabled={pending}
                          onClick={() => {
                            if (
                              s.value === 'canceled' &&
                              !window.confirm(
                                'Cancel this payment request? The customer can no longer pay it.',
                              )
                            )
                              return;
                            const d =
                              s.value === 'shipped'
                                ? (window.prompt('Tracking or courier note (optional)') ??
                                  undefined)
                                : undefined;
                            run(() => move(r.id, s.value, d || undefined));
                          }}
                          className="rounded-full border border-border px-2.5 py-1 text-xs hover:bg-surface-2 disabled:opacity-50"
                        >
                          {s.value === 'canceled'
                            ? 'Cancel request'
                            : `Mark ${s.label.toLowerCase()}`}
                        </button>
                      ))
                    : null}
                  {simulate && r.sandbox && r.status === 'pending' ? (
                    <>
                      <button
                        type="button"
                        disabled={pending}
                        onClick={() => run(() => simulate(r.id, 'captured'))}
                        className="rounded-full bg-success-bg px-2.5 py-1 text-xs font-medium text-success disabled:opacity-50"
                      >
                        Simulate: customer pays
                      </button>
                      <button
                        type="button"
                        disabled={pending}
                        onClick={() => run(() => simulate(r.id, 'failed'))}
                        className="rounded-full bg-danger-bg px-2.5 py-1 text-xs font-medium text-danger disabled:opacity-50"
                      >
                        Simulate: payment fails
                      </button>
                    </>
                  ) : null}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

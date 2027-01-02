/**
 * Pay inside WhatsApp (Meta Payments API — India): the customer sees an order card with a
 * "Review and pay" button and pays by UPI, card or netbanking without leaving the chat.
 *
 * Pure rules shared by the database layer, the worker and the UI: the payment request model,
 * totals in paise, the `order_details` / `order_status` interactive payloads, the
 * "Review and Pay" template button parameter, order-status transitions, and how a payment
 * lookup is read. Amounts are integers in paise (Meta's `value` with `offset` 100).
 * Field names and Meta's limits checked 2 Jan 2027: developers.facebook.com/documentation/business-messaging/whatsapp/payments/payments-in/pg
 * (reference_id 35, item name 60, body 1024, footer 60, configuration name 60, expiry at least
 * 5 minutes, UPI up to ₹5,00,000). At most 20 items and 7 days' expiry are our own limits.
 */
import { formatPaise } from './billing';

export const PAY_PROVIDERS = [
  { value: 'razorpay', label: 'Razorpay' },
  { value: 'payu', label: 'PayU' },
  { value: 'billdesk', label: 'BillDesk' },
  { value: 'zaakpay', label: 'Zaakpay' },
  { value: 'upi', label: 'UPI (your own UPI ID)' },
] as const;
export type PayProvider = (typeof PAY_PROVIDERS)[number]['value'];
export const PAY_PROVIDER_SET: ReadonlySet<string> = new Set(PAY_PROVIDERS.map((p) => p.value));

export type GoodsType = 'physical-goods' | 'digital-goods';

export const PAY_LIMITS = {
  items: 20,
  itemName: 60,
  body: 1024,
  footer: 60,
  note: 120,
  configName: 60,
  referenceId: 35,
  /** UPI caps one payment at ₹5,00,000; above it only cards and netbanking ("web"). */
  upiMaxPaise: 50_000_000,
  /** Our own ceiling for a chat payment request (₹10,00,000). */
  maxTotalPaise: 100_000_000,
  minExpiryMinutes: 5,
  maxExpiryMinutes: 7 * 24 * 60,
} as const;

export interface PayItem {
  name: string;
  /** Price of one, in paise. */
  amountPaise: number;
  quantity: number;
  /** Catalog product id, when the item came from the connected catalog. */
  retailerId?: string;
}

export interface PayRequestDraft {
  items: PayItem[];
  shippingPaise: number;
  discountPaise: number;
  taxPaise: number;
  /** Shown on the order card under the items (e.g. "Order #1042"). */
  note?: string;
}

export interface PayTotals {
  subtotalPaise: number;
  taxPaise: number;
  shippingPaise: number;
  discountPaise: number;
  totalPaise: number;
}

/** Rupees as typed ("1,249.50", "₹ 99") → paise; null when it is not a sensible amount. */
export function rupeesToPaise(input: string | number): number | null {
  const s = String(input)
    .replace(/[₹,\s]/g, '')
    .replace(/^rs\.?/i, '');
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(s)) return null;
  const [r, p = ''] = s.split('.');
  return Number(r) * 100 + Number((p + '00').slice(0, 2));
}

export function payTotals(d: PayRequestDraft): PayTotals {
  const subtotalPaise = d.items.reduce((s, i) => s + i.amountPaise * i.quantity, 0);
  return {
    subtotalPaise,
    taxPaise: d.taxPaise,
    shippingPaise: d.shippingPaise,
    discountPaise: d.discountPaise,
    totalPaise: subtotalPaise + d.taxPaise + d.shippingPaise - d.discountPaise,
  };
}

/** Problems a person can fix, in plain words; empty when the request can be sent. */
export function validatePayRequest(d: PayRequestDraft): string[] {
  const errs: string[] = [];
  const L = PAY_LIMITS;
  if (!d.items.length) errs.push('Add at least one item.');
  if (d.items.length > L.items) errs.push(`Use at most ${L.items} items.`);
  for (const [i, it] of d.items.entries()) {
    const n = i + 1;
    if (!it.name.trim()) errs.push(`Item ${n} needs a name.`);
    if (it.name.trim().length > L.itemName)
      errs.push(`Item ${n}: keep the name under ${L.itemName} characters.`);
    if (!Number.isInteger(it.amountPaise) || it.amountPaise <= 0)
      errs.push(`Item ${n} needs a price above ₹0.`);
    if (!Number.isInteger(it.quantity) || it.quantity < 1 || it.quantity > 999)
      errs.push(`Item ${n}: quantity must be 1 to 999.`);
  }
  for (const [k, label] of [
    ['shippingPaise', 'Shipping'],
    ['discountPaise', 'Discount'],
    ['taxPaise', 'Tax'],
  ] as const)
    if (!Number.isInteger(d[k]) || d[k] < 0) errs.push(`${label} cannot be negative.`);
  const t = payTotals(d);
  if (d.items.length && t.totalPaise <= 0)
    errs.push('The total must be more than ₹0. Lower the discount.');
  if (t.totalPaise > L.maxTotalPaise)
    errs.push(`Chat payments are limited to ${formatPaise(L.maxTotalPaise)}.`);
  if ((d.note ?? '').trim().length > L.note) errs.push(`Keep the note under ${L.note} characters.`);
  return [...new Set(errs)];
}

/**
 * A reference Meta shows the customer and we look the payment up by: at most 35 characters of
 * letters, digits, `_`, `-` and `.`, unique per request.
 */
export function payReferenceId(prefix: string, random: string): string {
  const p =
    prefix
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 12) || 'PAY';
  const r = random.replace(/[^A-Za-z0-9]/g, '').slice(0, 16);
  return `${p}-${r}`.slice(0, PAY_LIMITS.referenceId);
}
export const isPayReferenceId = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9_.-]{1,35}$/.test(v);

export interface PaySettings {
  provider: PayProvider;
  /** The payment configuration's name in WhatsApp Manager (India → Payment configurations). */
  configurationName: string;
  goodsType: GoodsType;
}

const money = (paise: number) => ({ value: paise, offset: 100 });

/**
 * The `order_details` parameters (the same object goes in an interactive message and in the
 * "Review and Pay" template button). Payment-gateway providers use `payment_settings`; a UPI ID
 * uses `payment_type: "upi"` with the configuration name.
 */
export function orderDetailsParameters(
  s: PaySettings,
  d: PayRequestDraft,
  opts: { referenceId: string; expiresAt?: Date; catalogId?: string; receipt?: string },
): Record<string, unknown> {
  const t = payTotals(d);
  const useCatalog = !!opts.catalogId && d.items.every((i) => !!i.retailerId);
  const order: Record<string, unknown> = {
    status: 'pending',
    ...(useCatalog ? { catalog_id: opts.catalogId } : {}),
    ...(opts.expiresAt
      ? {
          expiration: {
            timestamp: String(Math.floor(opts.expiresAt.getTime() / 1000)),
            description: 'This payment request expires',
          },
        }
      : {}),
    items: d.items.map((i) => ({
      ...(useCatalog && i.retailerId ? { retailer_id: i.retailerId } : {}),
      name: i.name.trim().slice(0, PAY_LIMITS.itemName),
      amount: money(i.amountPaise),
      quantity: i.quantity,
      // Required by Meta when the items are not from a catalog (checked 2 Jan 2027: payments-in/pg).
      ...(useCatalog
        ? {}
        : {
            country_of_origin: 'India',
            importer_name: 'Not applicable',
            importer_address: {
              address_line1: 'Not applicable',
              city: 'Not applicable',
              zone_code: 'NA',
              postal_code: '000000',
              country_code: 'IN',
            },
          }),
    })),
    subtotal: money(t.subtotalPaise),
    tax: money(t.taxPaise),
    ...(t.shippingPaise ? { shipping: money(t.shippingPaise) } : {}),
    ...(t.discountPaise ? { discount: money(t.discountPaise) } : {}),
  };
  const payment =
    s.provider === 'upi'
      ? { payment_type: 'upi', payment_configuration: s.configurationName }
      : {
          payment_settings: [
            {
              type: 'payment_gateway',
              payment_gateway: {
                type: s.provider,
                configuration_name: s.configurationName,
                ...(t.totalPaise > PAY_LIMITS.upiMaxPaise
                  ? { enabled_payment_options: ['web'] }
                  : {}),
                ...(s.provider === 'razorpay' && opts.receipt
                  ? {
                      razorpay: {
                        receipt: opts.receipt.slice(0, 40),
                        notes: { reference_id: opts.referenceId },
                      },
                    }
                  : {}),
              },
            },
          ],
        };
  return {
    reference_id: opts.referenceId,
    type: s.goodsType,
    ...payment,
    currency: 'INR',
    total_amount: money(t.totalPaise),
    order,
  };
}

/** The `interactive` object of an `order_details` message ("Review and pay"). */
export function orderDetailsInteractive(
  body: string,
  parameters: Record<string, unknown>,
  footer?: string,
): Record<string, unknown> {
  return {
    type: 'order_details',
    body: { text: body.trim().slice(0, PAY_LIMITS.body) },
    ...(footer?.trim() ? { footer: { text: footer.trim().slice(0, PAY_LIMITS.footer) } } : {}),
    action: { name: 'review_and_pay', parameters },
  };
}

// ---------------------------------------------------------------------------
// Order status (what the customer's order card shows after payment)
// ---------------------------------------------------------------------------

export const ORDER_STATUSES = [
  { value: 'pending', label: 'Waiting for payment' },
  { value: 'processing', label: 'Processing' },
  { value: 'partially_shipped', label: 'Partly shipped' },
  { value: 'shipped', label: 'Shipped' },
  { value: 'completed', label: 'Completed' },
  { value: 'canceled', label: 'Cancelled' },
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number]['value'];
export const orderStatusLabel = (s: string) =>
  ORDER_STATUSES.find((o) => o.value === s)?.label ?? s;

/**
 * Meta's rules: completed and canceled are final; pending can go anywhere; processing,
 * shipped and partly shipped move among themselves or to a final state. A paid order cannot be
 * cancelled from WhatsApp (refund it at the gateway first).
 */
export function canMoveOrder(from: OrderStatus, to: OrderStatus, paid: boolean): string | null {
  if (from === to) return 'The order already has that status.';
  if (from === 'completed' || from === 'canceled') return 'This order is closed.';
  if (to === 'pending') return 'An order cannot go back to waiting for payment.';
  if (to === 'canceled' && paid)
    return 'The customer has paid. Refund them at your payment gateway instead of cancelling here.';
  if (!paid && to !== 'canceled') return 'Wait for the payment first.';
  return null;
}

export const ORDER_STATUS_TEXT: Record<Exclude<OrderStatus, 'pending'>, string> = {
  processing: 'Payment received, thank you! We are preparing your order.',
  partially_shipped: 'Part of your order is on its way.',
  shipped: 'Your order is on its way.',
  completed: 'Your order is complete. Thank you for shopping with us!',
  canceled: 'This order has been cancelled.',
};

/** The `interactive` object of an `order_status` message. */
export function orderStatusInteractive(
  referenceId: string,
  status: Exclude<OrderStatus, 'pending'>,
  body?: string,
  description?: string,
): Record<string, unknown> {
  return {
    type: 'order_status',
    body: { text: (body?.trim() || ORDER_STATUS_TEXT[status]).slice(0, PAY_LIMITS.body) },
    action: {
      name: 'review_order',
      parameters: {
        reference_id: referenceId,
        order: {
          status,
          ...(description?.trim() ? { description: description.trim().slice(0, 120) } : {}),
        },
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Payment status (webhook and lookup)
// ---------------------------------------------------------------------------

export interface PaymentTransaction {
  id: string;
  pgTransactionId?: string;
  status: 'pending' | 'success' | 'failed';
  method?: string;
  errorCode?: string;
  errorReason?: string;
  updatedAt?: Date;
}

export interface PaymentLookup {
  referenceId: string;
  /** Meta: pending until one transaction succeeds, then captured. */
  status: 'pending' | 'captured';
  amountPaise: number;
  currency: string;
  transactions: PaymentTransaction[];
}

const o = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const s = (v: unknown): string | undefined =>
  typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : undefined;

/** Meta's `{value, offset}` → paise (offset 100), or null. */
export function amountToPaise(v: unknown): number | null {
  const a = o(v);
  const value = Number(a?.value);
  const offset = Number(a?.offset ?? 100);
  if (!Number.isFinite(value) || !Number.isFinite(offset) || offset <= 0) return null;
  return Math.round((value * 100) / offset);
}

export function parseTransaction(v: unknown): PaymentTransaction | null {
  const t = o(v);
  const id = s(t?.id);
  const status = s(t?.status);
  if (!id || !status || !['pending', 'success', 'failed'].includes(status)) return null;
  const err = o(t?.error);
  const upd = Number(t?.updated_timestamp);
  const pg = s(t?.pg_transaction_id);
  const method = s(o(t?.method)?.type);
  const code = s(err?.code);
  const reason = s(err?.reason);
  return {
    id: id.slice(0, 100),
    status: status as PaymentTransaction['status'],
    ...(pg ? { pgTransactionId: pg.slice(0, 100) } : {}),
    ...(method ? { method: method.slice(0, 30) } : {}),
    ...(code ? { errorCode: code.slice(0, 60) } : {}),
    ...(reason ? { errorReason: reason.slice(0, 200) } : {}),
    ...(Number.isFinite(upd) && upd > 0 ? { updatedAt: new Date(upd * 1000) } : {}),
  };
}

/** The lookup response (`GET /{phone-number-id}/payments/{config}/{reference}`), or null. */
export function parsePaymentLookup(raw: unknown): PaymentLookup | null {
  const p = o(Array.isArray(o(raw)?.payments) ? (o(raw)!.payments as unknown[])[0] : null);
  const ref = s(p?.reference_id);
  const status = s(p?.status);
  const amount = amountToPaise(p?.amount);
  if (!ref || (status !== 'pending' && status !== 'captured') || amount === null) return null;
  return {
    referenceId: ref,
    status,
    amountPaise: amount,
    currency: s(p?.currency) ?? 'INR',
    transactions: (Array.isArray(p?.transactions) ? p.transactions : [])
      .map(parseTransaction)
      .filter((t): t is PaymentTransaction => !!t)
      .slice(0, 50),
  };
}

export type PaymentVerdict =
  | { kind: 'paid'; transaction: PaymentTransaction }
  | { kind: 'failed'; transaction: PaymentTransaction }
  | { kind: 'mismatch'; reason: string }
  | { kind: 'waiting' };

/**
 * What a lookup means for our request: paid only when Meta says captured, one transaction
 * succeeded, and the amount and currency are exactly what we asked for.
 */
export function paymentVerdict(
  l: PaymentLookup,
  expected: { referenceId: string; totalPaise: number },
): PaymentVerdict {
  if (l.referenceId !== expected.referenceId) return { kind: 'mismatch', reason: 'reference' };
  const ok = l.transactions.find((t) => t.status === 'success');
  if (l.status === 'captured' && ok) {
    if (l.currency !== 'INR' || l.amountPaise !== expected.totalPaise)
      return { kind: 'mismatch', reason: 'amount' };
    return { kind: 'paid', transaction: ok };
  }
  const failed = [...l.transactions].reverse().find((t) => t.status === 'failed');
  if (failed && !l.transactions.some((t) => t.status === 'pending'))
    return { kind: 'failed', transaction: failed };
  return { kind: 'waiting' };
}

/** When to look the payment up again: often while the customer is likely paying. */
export function nextPaymentCheckMs(createdAt: Date, now = Date.now()): number {
  const age = now - createdAt.getTime();
  if (age < 15 * 60_000) return 60_000;
  if (age < 2 * 3_600_000) return 5 * 60_000;
  if (age < 24 * 3_600_000) return 30 * 60_000;
  return 3 * 3_600_000;
}

/** A failed attempt in plain words (the customer can try again until the request expires). */
export function friendlyPaymentError(
  t: Pick<PaymentTransaction, 'errorCode' | 'errorReason'>,
): string {
  const r = (t.errorReason ?? '').toLowerCase();
  if (r.includes('pin')) return 'Wrong UPI PIN';
  if (r.includes('insufficient') || r.includes('balance')) return 'Not enough balance';
  if (r.includes('cancel')) return 'Cancelled by the customer';
  if (r.includes('timeout') || r.includes('expired')) return 'Timed out';
  if (r.includes('declin')) return 'Declined by the bank';
  return t.errorReason ? t.errorReason.replace(/_/g, ' ') : 'Payment failed';
}

/** Test numbers (provider "sandbox") cannot reach Meta: their payments are simulated. */
export const isSandboxProvider = (provider: string): boolean => provider === 'sandbox';

// ---------------------------------------------------------------------------
// G12: gateways Meta supports, configurations per WhatsApp number, refunds, reconciliation
// ---------------------------------------------------------------------------

/**
 * How each gateway can take a WhatsApp payment (Meta "Payments API India" overview and payment
 * gateway pages, read 30 Dec 2026):
 * - 'in_chat': Payment Gateway deep integration ("Currently supported for Razorpay, PayU,
 *   Billdesk, and Zaakpay only"): the order card's "Review and pay" opens the gateway inside
 *   WhatsApp. Linked once per WhatsApp Business Account as a payment configuration.
 * - 'upi': the brand's own UPI ID as a payment configuration.
 * - 'payment_link': not on Meta's in-chat list. Cashfree is listed only for Enhanced Payment Links
 *   (a link in a template; Meta allowlisting needed), so we send our own payment link (E1) instead.
 */
export type WaPayMode = 'in_chat' | 'upi' | 'payment_link';
export interface WaPayGateway {
  value: string;
  label: string;
  mode: WaPayMode;
  /** Refunds through the brand's connected gateway keys (E1) are possible. */
  refundViaGateway: boolean;
  note: string;
}
export const WA_PAY_GATEWAYS: readonly WaPayGateway[] = [
  {
    value: 'razorpay',
    label: 'Razorpay',
    mode: 'in_chat',
    refundViaGateway: true,
    note: 'Pays inside WhatsApp. Refunds from Nudgely when Razorpay is connected below.',
  },
  {
    value: 'payu',
    label: 'PayU',
    mode: 'in_chat',
    refundViaGateway: true,
    note: 'Pays inside WhatsApp. Refunds from Nudgely when PayU is connected below.',
  },
  {
    value: 'billdesk',
    label: 'BillDesk',
    mode: 'in_chat',
    refundViaGateway: false,
    note: 'Pays inside WhatsApp. Refund from your BillDesk dashboard.',
  },
  {
    value: 'zaakpay',
    label: 'Zaakpay',
    mode: 'in_chat',
    refundViaGateway: false,
    note: 'Pays inside WhatsApp. Refund from your Zaakpay dashboard.',
  },
  {
    value: 'upi',
    label: 'UPI (your own UPI ID)',
    mode: 'upi',
    refundViaGateway: false,
    note: 'Pays by UPI inside WhatsApp. Refund from your bank or UPI app.',
  },
  {
    value: 'cashfree',
    label: 'Cashfree',
    mode: 'payment_link',
    refundViaGateway: true,
    note: 'Not on Meta’s list for in-chat payments: customers get a Cashfree payment link instead (connect Cashfree below).',
  },
];
export const waPayGateway = (provider: string): WaPayGateway | undefined =>
  WA_PAY_GATEWAYS.find((g) => g.value === provider);

/**
 * Where a brand makes the payment configuration: WhatsApp Manager in Meta Business Suite, then
 * Payment configurations [EXT-VERIFY the menu path — not in public docs as of 2 Jan 2027; Meta's
 * doc says only "Meta Business Suite". A look at WhatsApp Manager in a live account settles it].
 */
export const META_PAYMENT_CONFIG_URL = 'https://business.facebook.com/wa/manage/home/';
/** Meta's setup guide for the payment gateway integration. */
export const META_PAYMENTS_DOC_URL =
  'https://developers.facebook.com/documentation/business-messaging/whatsapp/payments/payments-in/pg';

/** Problems with a payment configuration (brand default or per number); empty when fine. */
export function validatePayConfig(c: { provider: string; configurationName: string }): string[] {
  const errs: string[] = [];
  const g = waPayGateway(c.provider);
  const name = c.configurationName.trim();
  if (!g) errs.push('Choose how you are paid.');
  else if (g.mode === 'payment_link')
    errs.push(
      `${g.label} is not on Meta’s list for payments inside WhatsApp. Pick Razorpay, PayU, BillDesk, Zaakpay or UPI, or send ${g.label} payment links instead.`,
    );
  if (!name) errs.push('Add the payment configuration name from WhatsApp Manager.');
  else if (name.length > PAY_LIMITS.configName)
    errs.push(`The configuration name is at most ${PAY_LIMITS.configName} characters.`);
  else if (!/^[A-Za-z0-9 _.-]+$/.test(name))
    errs.push(
      'Copy the configuration name exactly as WhatsApp Manager shows it (letters, digits, spaces, - _ .).',
    );
  return errs;
}

/** The configuration a payment request uses: the number's own, else the brand default. */
export function payConfigFor(
  brand: { provider: PayProvider; configurationName: string },
  perNumber: { provider: string; configurationName: string } | null | undefined,
): { provider: PayProvider; configurationName: string; source: 'number' | 'brand' } {
  if (perNumber && PAY_PROVIDER_SET.has(perNumber.provider) && perNumber.configurationName.trim())
    return {
      provider: perNumber.provider as PayProvider,
      configurationName: perNumber.configurationName.trim(),
      source: 'number',
    };
  return { ...brand, source: 'brand' };
}

/**
 * Can this paid in-chat request be refunded from Nudgely? Only through the brand's connected
 * gateway (E1) when it is the same gateway that took the payment and Meta told us the gateway's
 * payment id. Null when it can; otherwise why not, in plain words.
 */
export function chatRefundBlock(input: {
  provider: string;
  status: string;
  pgTransactionId: string | null;
  connectedGateway: string | null;
  sandbox: boolean;
}): string | null {
  const g = waPayGateway(input.provider);
  if (input.sandbox) return 'This was a test payment on the test number: no money was taken.';
  if (input.status !== 'paid') return 'Only paid requests can be refunded.';
  if (!g?.refundViaGateway)
    return `Refund this payment from your ${g?.label ?? 'payment'} dashboard.`;
  if (input.connectedGateway !== input.provider)
    return `Connect ${g.label} below (the same account that took the payment) to refund from here.`;
  if (!input.pgTransactionId || !/^[A-Za-z0-9_-]{1,64}$/.test(input.pgTransactionId))
    return `WhatsApp did not tell us ${g.label}’s payment id for this payment. Refund it from your ${g.label} dashboard.`;
  return null;
}

export type ReconcileResult = 'ok' | 'paid_late' | 'not_paid' | 'mismatch' | 'error';

/**
 * The daily reconciliation of one request against Meta's lookup: a paid request must still be
 * captured for the same amount; an expired one may have been paid at the last minute.
 */
export function reconcileResult(
  ours: {
    status: 'paid' | 'expired' | 'pending' | 'canceled';
    referenceId: string;
    totalPaise: number;
  },
  lookup: PaymentLookup | null,
): ReconcileResult {
  if (!lookup) return ours.status === 'paid' ? 'mismatch' : 'not_paid';
  const v = paymentVerdict(lookup, { referenceId: ours.referenceId, totalPaise: ours.totalPaise });
  if (v.kind === 'mismatch') return 'mismatch';
  if (ours.status === 'paid') return v.kind === 'paid' ? 'ok' : 'mismatch';
  return v.kind === 'paid' ? 'paid_late' : 'not_paid';
}

/**
 * Subscriptions on WhatsApp with UPI Autopay (BUILD-PLAN G10). Pure rules; the database side is in
 * packages/db/src/subscriptions.ts and the gateway adapters in packages/adapters.
 *
 * Design (option (b) of the research note): the mandate lives at the brand's own Razorpay or
 * Cashfree account, and each successful charge becomes a Shopify order made by us. Shopify's own
 * subscription contracts cannot bill UPI Autopay for most Indian stores.
 *
 * - Razorpay Subscriptions (`schedule: gateway`): Razorpay charges on the plan's schedule. Skip and
 *   pause use its pause/resume API (we resume after the skipped cycles). Facts to respect:
 *   a subscription the customer paused in their UPI app can only be resumed by the customer, and
 *   the plan/amount of a UPI subscription cannot be changed, so a pricier swap needs a new mandate.
 * - Cashfree Subscriptions (`schedule: merchant`): an ON_DEMAND plan with a maximum amount; we
 *   raise each charge ourselves (`/pg/subscriptions/pay`) a little over 24 hours ahead, so skip,
 *   pause and swaps up to the mandate maximum are just what we raise or not.
 * - NPCI: a pre-debit notice at least 24 hours before each UPI Autopay debit. The gateway sends
 *   its own; ours goes on WhatsApp 48 hours ahead with Skip, Swap, Pause and Cancel. Changes close
 *   24 hours before the charge (later ones apply from the next cycle).
 */

export type SubscriptionIntervalUnit = 'day' | 'week' | 'month';
export const SUBSCRIPTION_UNITS: readonly SubscriptionIntervalUnit[] = ['day', 'week', 'month'];
export const SUBSCRIPTION_UNIT_LABEL: Record<SubscriptionIntervalUnit, [string, string]> = {
  day: ['day', 'days'],
  week: ['week', 'weeks'],
  month: ['month', 'months'],
};

export type SubscriptionGateway = 'razorpay' | 'cashfree' | 'sandbox';
export type SubscriptionStatus =
  'pending_mandate' | 'active' | 'paused' | 'halted' | 'cancelled' | 'completed' | 'failed';
export const SUBSCRIPTION_STATUS_LABEL: Record<SubscriptionStatus, string> = {
  pending_mandate: 'Waiting for UPI approval',
  active: 'Active',
  paused: 'Paused',
  halted: 'Payments failing',
  cancelled: 'Cancelled',
  completed: 'Completed',
  failed: 'Not set up',
};
export const LIVE_SUBSCRIPTION_STATUSES: readonly SubscriptionStatus[] = [
  'active',
  'paused',
  'halted',
];

/** Hours before a charge: our WhatsApp reminder, the NPCI minimum, and when changes close. */
export const REMINDER_LEAD_HOURS = 48;
export const PRE_DEBIT_MIN_HOURS = 24;
export const CHANGE_CUTOFF_HOURS = 24;
/** Cashfree: raise the charge this long before it is due (Cashfree sends its notice 24h ahead). */
export const CASHFREE_RAISE_LEAD_HOURS = 26;
export const MAX_PAUSE_CYCLES = 3;
/** NPCI cap for UPI Autopay without a second factor (most categories). */
export const UPI_AUTOPAY_NO_AFA_LIMIT = 15_000;

const H = 3_600_000;

export interface PlanInput {
  name: string;
  code: string;
  intervalUnit: SubscriptionIntervalUnit;
  intervalCount: number;
  price: number;
  discountPercent: number;
  mandateMaxAmount: number;
}

export const PLAN_CODE_RE = /^[A-Z0-9]{3,20}$/;

/** Problems a person can fix, in plain words. `gateway` adds that gateway's limits. */
export function planProblems(p: PlanInput, gateway?: SubscriptionGateway | null): string[] {
  const out: string[] = [];
  if (!p.name.trim() || p.name.trim().length > 60)
    out.push('Give the plan a name (up to 60 characters).');
  if (!PLAN_CODE_RE.test(p.code))
    out.push('The code is 3–20 capital letters or digits, e.g. COFFEE30.');
  if (!SUBSCRIPTION_UNITS.includes(p.intervalUnit)) out.push('Choose days, weeks or months.');
  if (!Number.isInteger(p.intervalCount) || p.intervalCount < 1 || p.intervalCount > 12)
    out.push('Deliver every 1 to 12 days, weeks or months.');
  else if (p.intervalUnit === 'day' && p.intervalCount < 7)
    out.push('Daily plans need at least 7 days between orders (Razorpay’s minimum).');
  if (!(p.price >= 1 && p.price <= 100_000)) out.push('Price is between ₹1 and ₹1,00,000.');
  if (!(p.discountPercent >= 0 && p.discountPercent <= 90)) out.push('Discount is 0–90%.');
  const charge = chargeAmount(p.price, p.discountPercent, 1);
  if (!(p.mandateMaxAmount >= charge))
    out.push('The UPI mandate maximum must be at least the price after discount.');
  if (p.mandateMaxAmount > UPI_AUTOPAY_NO_AFA_LIMIT)
    out.push(
      `Keep the UPI mandate maximum at or under ₹${UPI_AUTOPAY_NO_AFA_LIMIT.toLocaleString('en-IN')}: above it NPCI asks the customer to approve each debit.`,
    );
  void gateway; // Razorpay mandates are for the plan price; the maximum is used by Cashfree.
  return out;
}

/** Rupees per charge, rounded to the paisa. */
export function chargeAmount(price: number, discountPercent: number, quantity: number): number {
  const v = price * Math.max(quantity, 1) * (1 - Math.min(Math.max(discountPercent, 0), 90) / 100);
  return Math.round(v * 100) / 100;
}

export function describeInterval(unit: SubscriptionIntervalUnit, count: number): string {
  const [one, many] = SUBSCRIPTION_UNIT_LABEL[unit];
  return count === 1 ? `every ${one}` : `every ${count} ${many}`;
}

/**
 * The date `count` units after `from`. Months keep the subscription's day of the month (the
 * anchor), clamped to the month's last day: 31 Jan → 28/29 Feb → 31 Mar.
 */
export function addSubscriptionInterval(
  from: Date,
  unit: SubscriptionIntervalUnit,
  count: number,
  anchorDay?: number,
): Date {
  if (unit === 'day') return new Date(from.getTime() + count * 24 * H);
  if (unit === 'week') return new Date(from.getTime() + count * 7 * 24 * H);
  // Months in IST, so 00:30 IST on the 1st stays on the 1st.
  const ist = new Date(from.getTime() + 330 * 60_000);
  const day = anchorDay ?? ist.getUTCDate();
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth() + count;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const d = Date.UTC(
    y,
    m,
    Math.min(day, last),
    ist.getUTCHours(),
    ist.getUTCMinutes(),
    ist.getUTCSeconds(),
  );
  return new Date(d - 330 * 60_000);
}

export interface Schedule {
  unit: SubscriptionIntervalUnit;
  count: number;
  /** Day of month the subscription started on (months only). */
  anchorDay?: number;
}

/** The next `n` charge dates from `next` (inclusive), e.g. for "upcoming charges". */
export function upcomingCharges(next: Date, s: Schedule, n: number): Date[] {
  const out: Date[] = [];
  let at = next;
  for (let i = 0; i < n; i++) {
    out.push(at);
    at = addSubscriptionInterval(at, s.unit, s.count, s.anchorDay);
  }
  return out;
}

/** When to send the reminder for a charge, and whether it can still count as the pre-debit notice. */
export function preDebitPlan(
  chargeAt: Date,
  now: Date,
): { reminderAt: Date; latestAt: Date; due: boolean; late: boolean; changesOpen: boolean } {
  const reminderAt = new Date(chargeAt.getTime() - REMINDER_LEAD_HOURS * H);
  const latestAt = new Date(chargeAt.getTime() - PRE_DEBIT_MIN_HOURS * H);
  return {
    reminderAt,
    latestAt,
    due: now >= reminderAt,
    late: now > latestAt,
    changesOpen: changesOpen(chargeAt, now),
  };
}

export const changesOpen = (chargeAt: Date, now: Date) =>
  now.getTime() < chargeAt.getTime() - CHANGE_CUTOFF_HOURS * H;

/**
 * Cashfree (we raise each charge): when to raise it, and the charge date to use. A charge whose
 * reminder could not go out 24 hours ahead moves later, so the customer always has the notice.
 */
export function cashfreeRaisePlan(
  chargeAt: Date,
  reminderSentAt: Date | null,
  now: Date,
): { raiseAt: Date; chargeAt: Date } {
  let at = chargeAt;
  const minAt = new Date((reminderSentAt ?? now).getTime() + PRE_DEBIT_MIN_HOURS * H);
  if (at < minAt) at = new Date(minAt.getTime() + H);
  return { raiseAt: new Date(at.getTime() - CASHFREE_RAISE_LEAD_HOURS * H), chargeAt: at };
}

// ---------------------------------------------------------------------------
// Customer actions
// ---------------------------------------------------------------------------
export interface SubState {
  status: SubscriptionStatus;
  nextChargeAt: Date;
  schedule: Schedule;
  pauseSource?: 'merchant' | 'customer' | null;
  resumeAt?: Date | null;
}

export type ActionResult =
  | {
      ok: true;
      nextChargeAt: Date;
      resumeAt: Date | null;
      status: SubscriptionStatus;
      appliesFrom: 'this' | 'next';
    }
  | { ok: false; reason: string };

function notLive(s: SubState): string | null {
  if (s.status === 'cancelled' || s.status === 'completed' || s.status === 'failed')
    return 'This subscription has ended.';
  if (s.status === 'pending_mandate') return 'The UPI mandate is not approved yet.';
  return null;
}

/** Skip the next delivery: the charge moves one interval on (the one after, inside the cutoff). */
export function applySkip(s: SubState, now: Date): ActionResult {
  const bad = notLive(s);
  if (bad) return { ok: false, reason: bad };
  if (s.status === 'paused') return { ok: false, reason: 'The subscription is paused already.' };
  const open = changesOpen(s.nextChargeAt, now);
  // Inside the cutoff the coming charge stays; the one after it is skipped.
  const base = open
    ? s.nextChargeAt
    : addSubscriptionInterval(
        s.nextChargeAt,
        s.schedule.unit,
        s.schedule.count,
        s.schedule.anchorDay,
      );
  const next = addSubscriptionInterval(
    base,
    s.schedule.unit,
    s.schedule.count,
    s.schedule.anchorDay,
  );
  return {
    ok: true,
    nextChargeAt: open ? next : s.nextChargeAt,
    resumeAt: null,
    status: s.status,
    appliesFrom: open ? 'this' : 'next',
  };
}

/** Pause 1–3 cycles; the subscription resumes on its own with the charge after the pause. */
export function applyPause(s: SubState, cycles: number, now: Date): ActionResult {
  const bad = notLive(s);
  if (bad) return { ok: false, reason: bad };
  if (!Number.isInteger(cycles) || cycles < 1 || cycles > MAX_PAUSE_CYCLES)
    return { ok: false, reason: `Pause for 1 to ${MAX_PAUSE_CYCLES} deliveries.` };
  if (s.status === 'paused') return { ok: false, reason: 'The subscription is paused already.' };
  const open = changesOpen(s.nextChargeAt, now);
  let first = s.nextChargeAt;
  if (!open)
    first = addSubscriptionInterval(first, s.schedule.unit, s.schedule.count, s.schedule.anchorDay);
  let resume = first;
  for (let i = 0; i < cycles; i++)
    resume = addSubscriptionInterval(
      resume,
      s.schedule.unit,
      s.schedule.count,
      s.schedule.anchorDay,
    );
  return {
    ok: true,
    nextChargeAt: resume,
    // We resume a little before the first charge after the pause (Razorpay needs it active).
    resumeAt: new Date(resume.getTime() - REMINDER_LEAD_HOURS * H - H),
    status: open ? 'paused' : s.status,
    appliesFrom: open ? 'this' : 'next',
  };
}

/** Resume a merchant/our pause. A pause the customer made in their UPI app cannot be resumed by us. */
export function canResume(s: SubState): string | null {
  if (s.status !== 'paused') return 'The subscription is not paused.';
  if (s.pauseSource === 'customer')
    return 'The customer paused this in their UPI app, so only they can resume it there.';
  return null;
}

/**
 * Swap to another allowed variant. Up to the mandate maximum the new price simply applies from
 * the next charge (Cashfree; Razorpay only at the same price). Above it a new mandate is needed.
 */
export function swapCheck(input: {
  gateway: SubscriptionGateway;
  currentAmount: number;
  newAmount: number;
  mandateMaxAmount: number;
}): 'same_mandate' | 'new_mandate' {
  if (input.gateway === 'razorpay')
    return Math.abs(input.newAmount - input.currentAmount) < 0.005 ? 'same_mandate' : 'new_mandate';
  return input.newAmount <= input.mandateMaxAmount + 1e-9 ? 'same_mandate' : 'new_mandate';
}

// ---------------------------------------------------------------------------
// Gateway states → ours (two-way: the mandate can change in the customer's UPI app)
// ---------------------------------------------------------------------------
export function razorpayStatus(s: string): SubscriptionStatus | null {
  switch (s) {
    case 'created':
    case 'authenticated':
      return s === 'created' ? 'pending_mandate' : 'active';
    case 'active':
    case 'resumed':
      return 'active';
    case 'pending':
      return 'halted';
    case 'halted':
      return 'halted';
    case 'paused':
      return 'paused';
    case 'cancelled':
      return 'cancelled';
    case 'completed':
      return 'completed';
    case 'expired':
      return 'failed';
    default:
      return null;
  }
}

export function cashfreeStatus(s: string): SubscriptionStatus | null {
  switch (s.toUpperCase()) {
    case 'INITIALIZED':
    case 'BANK_APPROVAL_PENDING':
      return 'pending_mandate';
    case 'ACTIVE':
      return 'active';
    case 'ON_HOLD':
      return 'halted';
    case 'PAUSED':
    case 'CUSTOMER_PAUSED':
      return 'paused';
    case 'CANCELLED':
    case 'CUSTOMER_CANCELLED':
      return 'cancelled';
    case 'COMPLETED':
      return 'completed';
    case 'EXPIRED':
    case 'LINK_EXPIRED':
    case 'CARD_EXPIRED':
      return 'failed';
    default:
      return null;
  }
}

/**
 * A pause we did not ask for came from the customer (their UPI app). `ourPauseAt` is when we last
 * asked the gateway to pause; a webhook within 30 minutes of it is ours.
 */
export function pauseSourceFor(ourPauseAt: Date | null, eventAt: Date): 'merchant' | 'customer' {
  if (ourPauseAt && Math.abs(eventAt.getTime() - ourPauseAt.getTime()) < 30 * 60_000)
    return 'merchant';
  return 'customer';
}

// ---------------------------------------------------------------------------
// WhatsApp buttons: `sb1.<short id>.<action>.<mac>`
// ---------------------------------------------------------------------------
export const SUB_ACTIONS = [
  'skip',
  'swap',
  'pause',
  'cancel',
  'pause1',
  'pause2',
  'pause3',
  'cancelyes',
  'keep',
  'resume',
  'v0',
  'v1',
  'v2',
  'v3',
  'v4',
  'v5',
  'v6',
  'v7',
  'v8',
] as const;
export type SubAction = (typeof SUB_ACTIONS)[number];

export function subActionPayload(shortId: string, action: SubAction, mac: string): string {
  return `sb1.${shortId}.${action}.${mac}`;
}

export function parseSubActionPayload(
  payload: string | null | undefined,
): { shortId: string; action: SubAction; mac: string } | null {
  const m = /^sb1\.([0-9a-f]{10})\.([a-z0-9]{2,10})\.([0-9a-f]{6})$/.exec(payload ?? '');
  if (!m || !(SUB_ACTIONS as readonly string[]).includes(m[2]!)) return null;
  return { shortId: m[1]!, action: m[2] as SubAction, mac: m[3]! };
}

/** A template quick reply (no payload of ours): its words. */
export function subActionFromText(text: string | null | undefined): SubAction | null {
  const t = (text ?? '').trim().toLowerCase();
  if (/^skip( next)?( delivery| order)?$/.test(t)) return 'skip';
  if (/^(swap|change)( product| item| flavour| variant)?$/.test(t)) return 'swap';
  if (/^pause( subscription)?$/.test(t)) return 'pause';
  if (/^cancel( subscription)?$/.test(t)) return 'cancel';
  if (/^(manage|options|change plan)$/.test(t)) return 'keep';
  return null;
}

const money = (n: number) =>
  `₹${n.toLocaleString('en-IN', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;

export function formatChargeDate(d: Date): string {
  return new Intl.DateTimeFormat('en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'Asia/Kolkata',
  }).format(d);
}

export function reminderText(input: {
  shopName: string;
  productTitle: string;
  amount: number;
  chargeAt: Date;
  gateway: SubscriptionGateway;
}): string {
  return (
    `Your next ${input.productTitle} order from ${input.shopName} is due on ${formatChargeDate(input.chargeAt)}. ` +
    `${money(input.amount)} will be debited by UPI Autopay on that day.\n\n` +
    `Want to change it? Skip, swap, pause or cancel below before ${formatChargeDate(new Date(input.chargeAt.getTime() - CHANGE_CUTOFF_HOURS * H))}.`
  );
}

export function dunningText(attempt: number, amount: number, shopName: string): string {
  if (attempt <= 1)
    return `We couldn't collect ${money(amount)} for your ${shopName} subscription by UPI Autopay. We'll try again soon. Please keep enough balance in the linked account.`;
  if (attempt === 2)
    return `Second try: the UPI Autopay debit of ${money(amount)} for your ${shopName} subscription failed again. We'll try once more. Reply here if you need help.`;
  return `We couldn't collect ${money(amount)} for your ${shopName} subscription after a few tries, so this delivery is on hold. Reply here and our team will help.`;
}

/** Cashfree retries we raise ourselves after a failed debit (Razorpay retries on its own). */
export const CASHFREE_RETRY_DAYS = [1, 3] as const;

// ---------------------------------------------------------------------------
// Shopify order for a paid charge
// ---------------------------------------------------------------------------
export const SUBSCRIPTION_ORDER_TAG = 'nudgely-subscription';

export interface SubscriptionOrderInput {
  variantExternalId: string | null;
  title: string;
  quantity: number;
  unitPrice: number;
  amount: number;
  currency: string;
  email: string | null;
  phone: string | null;
  firstName: string | null;
  lastName: string | null;
  shortId: string;
  cycle: number;
  gateway: SubscriptionGateway;
  paymentRef: string;
}

/** `orderCreate` input: paid through the brand's gateway (marked as an external transaction). */
export function subscriptionOrderInput(i: SubscriptionOrderInput): Record<string, unknown> {
  const discount = Math.max(Math.round((i.unitPrice * i.quantity - i.amount) * 100) / 100, 0);
  const lineItem: Record<string, unknown> = {
    quantity: i.quantity,
    priceSet: { shopMoney: { amount: i.unitPrice.toFixed(2), currencyCode: i.currency } },
  };
  if (i.variantExternalId)
    lineItem.variantId = `gid://shopify/ProductVariant/${i.variantExternalId}`;
  else lineItem.title = i.title.slice(0, 255);
  return {
    currency: i.currency,
    lineItems: [lineItem],
    ...(i.email ? { email: i.email } : {}),
    ...(i.phone ? { phone: i.phone } : {}),
    ...(i.firstName || i.lastName
      ? {
          customer: {
            toUpsert: {
              ...(i.email ? { email: i.email } : {}),
              ...(i.phone ? { phone: i.phone } : {}),
              firstName: i.firstName ?? undefined,
              lastName: i.lastName ?? undefined,
            },
          },
        }
      : {}),
    tags: [SUBSCRIPTION_ORDER_TAG, `subscription-${i.shortId}`],
    note: `Subscription ${i.shortId}, delivery ${i.cycle}. Paid by UPI Autopay (${i.gateway} ${i.paymentRef}).`,
    financialStatus: 'PAID',
    ...(discount > 0
      ? {
          discountCode: {
            itemFixedDiscountCode: {
              code: 'SUBSCRIPTION',
              amountSet: { shopMoney: { amount: discount.toFixed(2), currencyCode: i.currency } },
            },
          },
        }
      : {}),
    transactions: [
      {
        kind: 'SALE',
        status: 'SUCCESS',
        gateway:
          i.gateway === 'sandbox'
            ? 'Test gateway'
            : i.gateway === 'razorpay'
              ? 'Razorpay'
              : 'Cashfree',
        amountSet: { shopMoney: { amount: i.amount.toFixed(2), currencyCode: i.currency } },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
export function subscriptionRevenue(
  charges: Array<{ status: string; amount: number; paidAt: Date | null }>,
  now: Date,
): { last30: number; allTime: number; paidCount: number; failedCount: number } {
  let last30 = 0;
  let allTime = 0;
  let paidCount = 0;
  let failedCount = 0;
  for (const c of charges) {
    if (c.status === 'paid') {
      allTime += c.amount;
      paidCount++;
      if (c.paidAt && now.getTime() - c.paidAt.getTime() <= 30 * 24 * H) last30 += c.amount;
    }
    if (c.status === 'failed') failedCount++;
  }
  return {
    last30: Math.round(last30 * 100) / 100,
    allTime: Math.round(allTime * 100) / 100,
    paidCount,
    failedCount,
  };
}

/** wa.me link a brand shares (or a journey sends) for a customer to start a plan. */
export function subscribeLink(phoneE164: string | null, code: string): string | null {
  const d = (phoneE164 ?? '').replace(/\D/g, '');
  if (!d) return null;
  return `https://wa.me/${d}?text=${encodeURIComponent(`SUBSCRIBE ${code}`)}`;
}

/** "SUBSCRIBE COFFEE30" (any case) → the plan code. */
export function parseSubscribeText(text: string | null | undefined): string | null {
  const m = /^\s*subscribe\s+([a-z0-9]{3,20})\s*$/i.exec(text ?? '');
  return m ? m[1]!.toUpperCase() : null;
}

/** Shopify Admin GraphQL `orderCreate` (needs the write_orders scope). */
export const ORDER_CREATE_MUTATION = `mutation SubscriptionOrder($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
  orderCreate(order: $order, options: $options) { order { id name } userErrors { field message } }
}`;
export const ORDER_CREATE_OPTIONS = {
  inventoryBehaviour: 'DECREMENT_OBEYING_POLICY',
  sendReceipt: false,
} as const;

/** The created order's numeric id from its gid, or null. */
export function orderIdFromGid(gid: unknown): string | null {
  const m = /^gid:\/\/shopify\/Order\/(\d+)$/.exec(typeof gid === 'string' ? gid : '');
  return m ? m[1]! : null;
}

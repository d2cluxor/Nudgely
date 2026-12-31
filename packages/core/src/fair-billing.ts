/**
 * Fair billing and visible support (F4, migration 092). Rules that need no database:
 *
 * - Price lock: a brand keeps the plan price it paid for at least 12 months. A higher Nudgely
 *   price reaches it only after the lock ends AND 30 days after we told it (email + in-app).
 *   A lower price applies at once.
 * - Reminders: trials 3 days and 1 day before they end; paid plans 7 days and 1 day before
 *   every renewal (also Shopify, which renews by itself).
 * - Wallet refunds: the unused balance goes back through the gateway that took it, newest
 *   top-up first, with the GST that was paid on it.
 * - Support: first-reply targets in business hours (IST 10:00–19:00, Monday to Saturday).
 * - Status page: one status per part of the service from the health numbers and incidents.
 */

import { addInterval, gstSplit, type BillingInterval } from './billing';
import { escapeHtmlText } from './release-notes';

const DAY = 86_400_000;
const IST_MS = 330 * 60_000;

// ---------------------------------------------------------------------------------------------
// Price lock
// ---------------------------------------------------------------------------------------------

export const PRICE_LOCK_MONTHS = 12;
export const PRICE_NOTICE_DAYS = 30;

export interface PriceLock {
  /** Nudgely's price (before any agency markup and GST) for the locked plan and interval. */
  lockedMinor: number;
  planCode: string;
  interval: BillingInterval;
  until: Date;
  /** When we told the brand about a higher price (null: not told yet). */
  noticeAt: Date | null;
}

/** The lock's end for a plan paid from `from`: 12 months later. */
export function priceLockUntil(from: Date): Date {
  return addInterval(from, 'year');
}

/** When a higher price can first be charged: after the lock, and 30 days after the notice. */
export function priceChangeAppliesAt(until: Date, noticeAt: Date): Date {
  const afterNotice = new Date(noticeAt.getTime() + PRICE_NOTICE_DAYS * DAY);
  return afterNotice > until ? afterNotice : until;
}

export type PriceReason = 'no_lock' | 'not_higher' | 'locked' | 'awaiting_notice' | 'new_price';

/**
 * The price to charge for a period starting `at`, given today's list price. Only a higher list
 * price is held back; the lock never makes a brand pay more than the list price.
 */
export function effectivePlanPrice(
  listMinor: number,
  lock: Pick<PriceLock, 'lockedMinor' | 'until' | 'noticeAt'> | null,
  at: Date,
): { priceMinor: number; locked: boolean; reason: PriceReason } {
  if (!lock) return { priceMinor: listMinor, locked: false, reason: 'no_lock' };
  if (listMinor <= lock.lockedMinor)
    return { priceMinor: listMinor, locked: false, reason: 'not_higher' };
  if (!lock.noticeAt)
    return { priceMinor: lock.lockedMinor, locked: true, reason: 'awaiting_notice' };
  if (at < priceChangeAppliesAt(lock.until, lock.noticeAt))
    return { priceMinor: lock.lockedMinor, locked: true, reason: 'locked' };
  return { priceMinor: listMinor, locked: false, reason: 'new_price' };
}

/** A higher list price that the brand has not been told about yet. */
export function needsPriceNotice(
  listMinor: number,
  lock: Pick<PriceLock, 'lockedMinor' | 'noticeAt'> | null,
): boolean {
  return Boolean(lock && !lock.noticeAt && listMinor > lock.lockedMinor);
}

// ---------------------------------------------------------------------------------------------
// Reminders
// ---------------------------------------------------------------------------------------------

export const TRIAL_REMINDER_DAYS = [3, 1] as const;
export const RENEWAL_REMINDER_DAYS = [7, 1] as const;

/**
 * Which reminder is due now (days before the end), or null. Each stage is sent once:
 * `remindedAt` is when the last reminder went, so a reminder sent at "3 days" is not repeated,
 * and the "1 day" one still goes.
 */
export function reminderDue(
  kind: 'trial' | 'paid',
  end: Date,
  now: Date,
  remindedAt: Date | null,
): number | null {
  const daysLeft = (end.getTime() - now.getTime()) / DAY;
  if (daysLeft <= 0) return null;
  const stages = kind === 'trial' ? TRIAL_REMINDER_DAYS : RENEWAL_REMINDER_DAYS;
  const reached = stages.filter((s) => daysLeft <= s);
  if (!reached.length) return null;
  const stage = Math.min(...reached);
  const last = remindedAt ? (end.getTime() - remindedAt.getTime()) / DAY : Infinity;
  return last > stage + 0.01 ? stage : null;
}

// ---------------------------------------------------------------------------------------------
// Wallet refunds
// ---------------------------------------------------------------------------------------------

/** Gateways refund card and UPI payments for about six months; older top-ups go by bank transfer. */
export const GATEWAY_REFUND_WINDOW_DAYS = 180;

export interface RefundableTopup {
  paymentId: string;
  provider: string;
  capturedAt: Date;
  /** Balance the top-up added (before GST). */
  taxableMinor: number;
  /** What the brand paid, GST included. */
  totalMinor: number;
  /** Taxable amount already refunded from this top-up. */
  refundedTaxableMinor: number;
}

export interface RefundAllocation {
  paymentId: string;
  provider: string;
  taxableMinor: number;
  gstMinor: number;
  grossMinor: number;
  method: 'gateway' | 'manual';
}

/**
 * Splits a refund of `amountMinor` wallet balance over the top-ups that paid for it, newest
 * first. Each part also returns the GST paid on it (in the same proportion as on the top-up).
 * Top-ups past the gateway's refund window, or paid on the test page, are paid back by hand.
 */
export function allocateWalletRefund(
  amountMinor: number,
  topups: RefundableTopup[],
  now: Date,
): { lines: RefundAllocation[]; unallocatedMinor: number } {
  let left = Math.max(0, Math.floor(amountMinor));
  const lines: RefundAllocation[] = [];
  const sorted = [...topups].sort((a, b) => b.capturedAt.getTime() - a.capturedAt.getTime());
  for (const t of sorted) {
    if (left <= 0) break;
    const room = t.taxableMinor - t.refundedTaxableMinor;
    if (room <= 0) continue;
    const taxable = Math.min(room, left);
    const gross =
      taxable === t.taxableMinor
        ? t.totalMinor
        : Math.round((t.totalMinor * taxable) / t.taxableMinor);
    const inWindow = now.getTime() - t.capturedAt.getTime() <= GATEWAY_REFUND_WINDOW_DAYS * DAY;
    lines.push({
      paymentId: t.paymentId,
      provider: t.provider,
      taxableMinor: taxable,
      gstMinor: gross - taxable,
      grossMinor: gross,
      method:
        inWindow && (t.provider === 'razorpay' || t.provider === 'cashfree') ? 'gateway' : 'manual',
    });
    left -= taxable;
  }
  return { lines, unallocatedMinor: left };
}

/** GST shown on a refund estimate (the real split comes from each top-up). */
export function refundEstimate(
  amountMinor: number,
  supplierState: string,
  buyerState: string | null,
) {
  return gstSplit(amountMinor, supplierState, buyerState);
}

// ---------------------------------------------------------------------------------------------
// Support tickets
// ---------------------------------------------------------------------------------------------

export const TICKET_CATEGORIES = [
  'billing',
  'whatsapp',
  'sending',
  'integrations',
  'bug',
  'other',
] as const;
export type TicketCategory = (typeof TICKET_CATEGORIES)[number];
export const TICKET_CATEGORY_LABELS: Record<TicketCategory, string> = {
  billing: 'Billing',
  whatsapp: 'WhatsApp',
  sending: 'Sending',
  integrations: 'Integrations',
  bug: 'Something is broken',
  other: 'Other',
};

export const TICKET_STATUSES = [
  'open',
  'waiting_on_brand',
  'waiting_on_nudgely',
  'resolved',
] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];
/** Words for the brand (staff see the same, with "brand" for "you"). */
export const TICKET_STATUS_LABELS: Record<TicketStatus, string> = {
  open: 'Open',
  waiting_on_brand: 'Waiting on you',
  waiting_on_nudgely: 'Waiting on Nudgely',
  resolved: 'Resolved',
};
export const TICKET_STATUS_STAFF_LABELS: Record<TicketStatus, string> = {
  open: 'Open',
  waiting_on_brand: 'Waiting on brand',
  waiting_on_nudgely: 'Waiting on us',
  resolved: 'Resolved',
};

export class SupportError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'forbidden',
    message: string,
  ) {
    super(message);
    this.name = 'SupportError';
  }
}

export interface TicketInput {
  subject: string;
  category: string;
  description: string;
}

export function cleanTicket(input: TicketInput): {
  subject: string;
  category: TicketCategory;
  description: string;
} {
  const subject = String(input.subject ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const description = String(input.description ?? '')
    .replace(/\r\n/g, '\n')
    .trim();
  const category = String(input.category ?? '') as TicketCategory;
  if (subject.length < 3 || subject.length > 200)
    throw new SupportError('invalid', 'Write a short subject (3 to 200 characters).');
  if (!TICKET_CATEGORIES.includes(category))
    throw new SupportError('invalid', 'Choose what this is about.');
  if (description.length < 10 || description.length > 10_000)
    throw new SupportError('invalid', 'Tell us what happened (at least 10 characters).');
  return { subject, category, description };
}

export function cleanReply(body: string): string {
  const b = String(body ?? '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (b.length < 1 || b.length > 10_000)
    throw new SupportError('invalid', 'Write a reply (up to 10,000 characters).');
  return b;
}

/** Screenshots: JPG, PNG or WebP photos up to 5 MB, checked by their bytes. */
export const SCREENSHOT_MAX_BYTES = 5 * 1024 * 1024;

/** Business hours for support: India time, Monday to Saturday, 10:00 to 19:00. */
export const SUPPORT_HOURS = { startHour: 10, endHour: 19, days: [1, 2, 3, 4, 5, 6] } as const;
/** National holidays every year (MM-DD); add others with the `extra` list (YYYY-MM-DD). */
export const SUPPORT_FIXED_HOLIDAYS = ['01-26', '08-15', '10-02'] as const;

/** First-reply targets in business minutes: 4 business hours on paid plans, 1 business day on the trial. */
export const FIRST_REPLY_TARGET_MIN: Record<'paid' | 'trial', number> = {
  paid: 4 * 60,
  trial: (SUPPORT_HOURS.endHour - SUPPORT_HOURS.startHour) * 60,
};

export function firstReplyTargetMinutes(planCode: string | null | undefined): number {
  return !planCode || planCode === 'trial'
    ? FIRST_REPLY_TARGET_MIN.trial
    : FIRST_REPLY_TARGET_MIN.paid;
}

export function firstReplyTargetLabel(planCode: string | null | undefined): string {
  return !planCode || planCode === 'trial' ? '1 business day' : '4 business hours';
}

const istDate = (wall: Date) => wall.toISOString().slice(0, 10);

function isWorkday(wall: Date, extra: readonly string[]): boolean {
  if (!(SUPPORT_HOURS.days as readonly number[]).includes(wall.getUTCDay())) return false;
  const d = istDate(wall);
  return !(SUPPORT_FIXED_HOLIDAYS as readonly string[]).includes(d.slice(5)) && !extra.includes(d);
}

/** `wall` is India wall-clock time held in a Date's UTC fields. */
function dayAt(wall: Date, hour: number, addDays = 0): Date {
  return new Date(
    Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate() + addDays, hour),
  );
}

/** Adds business minutes to a time (the clock only runs during support hours). */
export function addBusinessMinutes(
  start: Date,
  minutes: number,
  extraHolidays: readonly string[] = [],
): Date {
  let wall = new Date(start.getTime() + IST_MS);
  let left = Math.max(0, minutes);
  for (let guard = 0; guard < 4000; guard++) {
    if (!isWorkday(wall, extraHolidays)) {
      wall = dayAt(wall, SUPPORT_HOURS.startHour, 1);
      continue;
    }
    const open = dayAt(wall, SUPPORT_HOURS.startHour);
    const close = dayAt(wall, SUPPORT_HOURS.endHour);
    if (wall < open) wall = open;
    if (wall >= close) {
      wall = dayAt(wall, SUPPORT_HOURS.startHour, 1);
      continue;
    }
    const room = (close.getTime() - wall.getTime()) / 60_000;
    if (left <= room) return new Date(wall.getTime() + left * 60_000 - IST_MS);
    left -= room;
    wall = dayAt(wall, SUPPORT_HOURS.startHour, 1);
  }
  throw new Error('business-hours calendar has no working days');
}

/** Business minutes between two times (0 when `to` is before `from`). */
export function businessMinutesBetween(
  from: Date,
  to: Date,
  extraHolidays: readonly string[] = [],
): number {
  if (to <= from) return 0;
  let wall = new Date(from.getTime() + IST_MS);
  const end = new Date(to.getTime() + IST_MS);
  let total = 0;
  for (let guard = 0; guard < 4000 && wall < end; guard++) {
    const open = dayAt(wall, SUPPORT_HOURS.startHour);
    const close = dayAt(wall, SUPPORT_HOURS.endHour);
    if (isWorkday(wall, extraHolidays)) {
      const a = Math.max(wall.getTime(), open.getTime());
      const b = Math.min(end.getTime(), close.getTime());
      if (b > a) total += (b - a) / 60_000;
    }
    wall = dayAt(wall, 0, 1);
  }
  return Math.round(total);
}

export type SlaState = 'met' | 'missed' | 'on_track' | 'overdue';

/** Whether the first reply came (or is still due) within the target. */
export function firstReplySla(dueAt: Date, firstRepliedAt: Date | null, now: Date): SlaState {
  if (firstRepliedAt) return firstRepliedAt <= dueAt ? 'met' : 'missed';
  return now > dueAt ? 'overdue' : 'on_track';
}

/** Holidays from config (SUPPORT_HOLIDAYS="2026-11-08,2027-03-22"); bad entries are ignored. */
export function parseHolidayList(raw: string | undefined | null): string[] {
  return String(raw ?? '')
    .split(/[\s,]+/)
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)));
}

/** wa.me link for the support WhatsApp number (digits only, with country code), or null. */
export function supportWhatsappLink(raw: string | undefined | null, text?: string): string | null {
  const digits = String(raw ?? '').replace(/[^\d]/g, '');
  if (digits.length < 10 || digits.length > 15) return null;
  return `https://wa.me/${digits}${text ? `?text=${encodeURIComponent(text)}` : ''}`;
}

// ---------------------------------------------------------------------------------------------
// Status page
// ---------------------------------------------------------------------------------------------

export const STATUS_COMPONENTS = ['web', 'whatsapp', 'webhooks', 'email', 'sms'] as const;
export type StatusComponent = (typeof STATUS_COMPONENTS)[number];
export const STATUS_COMPONENT_LABELS: Record<StatusComponent, string> = {
  web: 'Dashboard and API',
  whatsapp: 'WhatsApp sending',
  webhooks: 'Webhooks (Shopify, Meta and yours)',
  email: 'Email sending',
  sms: 'SMS sending',
};
export type ComponentStatus = 'operational' | 'degraded' | 'outage';
export const COMPONENT_STATUS_LABELS: Record<ComponentStatus, string> = {
  operational: 'Working',
  degraded: 'Slower than usual or partly failing',
  outage: 'Not working',
};

export const INCIDENT_STATUSES = ['investigating', 'identified', 'monitoring', 'resolved'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];
export const INCIDENT_STATUS_LABELS: Record<IncidentStatus, string> = {
  investigating: 'Investigating',
  identified: 'Cause found',
  monitoring: 'Fixed, watching',
  resolved: 'Resolved',
};

/** Counts from app.status_signals() (no brand data). */
export interface ChannelSignal {
  /** Messages queued or sending for over 30 minutes. */
  stuck: number;
  /** Sends attempted in the last hour, and how many failed. */
  attempted1h: number;
  failed1h: number;
}
export interface StatusSignals {
  /** Seconds since the worker last ran a schedule (null: never). */
  workerTickS: number | null;
  whatsapp: ChannelSignal;
  email: ChannelSignal;
  sms: ChannelSignal;
  webhooksWaiting: number;
  webhooksFailed1h: number;
  outboundWebhooksFailed1h: number;
}

export interface StatusIncidentLite {
  status: IncidentStatus;
  impact: 'degraded' | 'outage';
  components: StatusComponent[];
}

const RANK: Record<ComponentStatus, number> = { operational: 0, degraded: 1, outage: 2 };
const worst = (a: ComponentStatus, b: ComponentStatus) => (RANK[b] > RANK[a] ? b : a);

function channelStatus(s: ChannelSignal): ComponentStatus {
  const ratio = s.attempted1h ? s.failed1h / s.attempted1h : 0;
  if (s.stuck > 1000 || (s.attempted1h >= 50 && ratio >= 0.6)) return 'outage';
  if (s.stuck > 200 || (s.failed1h >= 20 && ratio >= 0.25)) return 'degraded';
  return 'operational';
}

/**
 * One status per part of the service: the worse of what the health numbers say and what an open
 * incident says. A worker that stopped means nothing is being sent (outage after 15 minutes).
 */
export function statusComponents(
  signals: StatusSignals | null,
  incidents: StatusIncidentLite[],
): Record<StatusComponent, ComponentStatus> {
  const out: Record<StatusComponent, ComponentStatus> = {
    web: 'operational',
    whatsapp: 'operational',
    webhooks: 'operational',
    email: 'operational',
    sms: 'operational',
  };
  if (signals) {
    const tick = signals.workerTickS;
    const worker: ComponentStatus =
      tick === null || tick > 900 ? 'outage' : tick > 300 ? 'degraded' : 'operational';
    for (const c of ['whatsapp', 'email', 'sms'] as const)
      out[c] = worst(channelStatus(signals[c]), worker);
    let hooks: ComponentStatus = 'operational';
    if (signals.webhooksWaiting > 500) hooks = 'outage';
    else if (
      signals.webhooksWaiting > 50 ||
      signals.webhooksFailed1h > 20 ||
      signals.outboundWebhooksFailed1h > 100
    )
      hooks = 'degraded';
    out.webhooks = worst(hooks, worker === 'outage' ? 'degraded' : 'operational');
  } else {
    // The database did not answer: the dashboard cannot work either.
    for (const c of STATUS_COMPONENTS) out[c] = 'outage';
  }
  for (const i of incidents) {
    if (i.status === 'resolved') continue;
    for (const c of i.components) if (out[c]) out[c] = worst(out[c], i.impact);
  }
  return out;
}

export function overallStatus(
  components: Record<StatusComponent, ComponentStatus>,
): ComponentStatus {
  return Object.values(components).reduce<ComponentStatus>((a, b) => worst(a, b), 'operational');
}

export interface IncidentInput {
  title: string;
  status: string;
  impact: string;
  components: string[];
  body: string;
}

export function cleanIncident(input: IncidentInput): {
  title: string;
  status: IncidentStatus;
  impact: 'degraded' | 'outage';
  components: StatusComponent[];
  body: string;
} {
  const title = String(input.title ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const body = String(input.body ?? '').trim();
  const status = String(input.status ?? '') as IncidentStatus;
  const impact = input.impact === 'outage' ? 'outage' : 'degraded';
  const components = [...new Set(input.components ?? [])].filter((c): c is StatusComponent =>
    (STATUS_COMPONENTS as readonly string[]).includes(c),
  );
  if (title.length < 3 || title.length > 200)
    throw new SupportError('invalid', 'Write a short title (3 to 200 characters).');
  if (!INCIDENT_STATUSES.includes(status)) throw new SupportError('invalid', 'Choose a status.');
  if (!components.length)
    throw new SupportError('invalid', 'Choose at least one affected part of the service.');
  if (body.length < 3 || body.length > 2000)
    throw new SupportError('invalid', 'Write an update for brands (3 to 2,000 characters).');
  return { title, status, impact, components, body };
}

// ---------------------------------------------------------------------------------------------
// Billing notice emails (the in-app notification goes too)
// ---------------------------------------------------------------------------------------------

export type BillingNoticeType =
  | 'billing_trial_ending'
  | 'billing_renewal_due'
  | 'billing_auto_renewal'
  | 'billing_price_change'
  | 'billing_trial_hold'
  | 'billing_refund_update'
  | 'billing_outcome_statement'
  | 'billing_outcome_dispute'
  | 'billing_outcome_fallback';

const inr = (minor: number) =>
  `₹${(minor / 100).toLocaleString('en-IN', { maximumFractionDigits: 2, minimumFractionDigits: Number.isInteger(minor / 100) ? 0 : 2 })}`;
const fmtDate = (iso: unknown) => {
  const d = typeof iso === 'string' ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime())
    ? d.toLocaleDateString('en-IN', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
        timeZone: 'Asia/Kolkata',
      })
    : 'soon';
};

/** Subject and lines for a billing notice email (plain words, no surprises). */
export function billingNoticeText(
  type: BillingNoticeType,
  p: Record<string, unknown>,
): { subject: string; lines: string[] } {
  const days = Number(p.days) || 1;
  const when = days <= 1 ? 'tomorrow' : `in ${days} days`;
  switch (type) {
    case 'billing_trial_ending':
      return {
        subject: `Your Nudgely trial ends ${when}`,
        lines: [
          `Your free trial ends on ${fmtDate(p.ends_at)}. Nothing is charged: we never asked for a card.`,
          'If you do not pick a plan, marketing messages stop on that day. Order updates keep going, and your contacts, journeys and history stay.',
          'Pick a plan from Billing whenever you are ready.',
        ],
      };
    case 'billing_renewal_due':
      return {
        subject: `Your Nudgely plan renews ${when}`,
        lines: [
          `Your ${String(p.plan ?? '')} plan is paid until ${fmtDate(p.ends_at)}.`.replace(
            '  ',
            ' ',
          ),
          typeof p.price_minor === 'number'
            ? `Renewing costs ${inr(p.price_minor)} plus GST. Nothing is taken automatically: you renew from Billing.`
            : 'Nothing is taken automatically: you renew from Billing.',
          'Not renewing? You can cancel from Billing in one click. No calls or emails needed.',
        ],
      };
    case 'billing_auto_renewal':
      return {
        subject: `Shopify will charge your Nudgely plan ${when}`,
        lines: [
          `Your plan is paid through Shopify, and Shopify charges it again on ${fmtDate(p.ends_at)}.`,
          'To stop it, cancel from Billing in Nudgely in one click before then. You keep the plan until the paid period ends.',
        ],
      };
    case 'billing_price_change':
      return {
        subject: 'A price change for your Nudgely plan, with notice',
        lines: [
          `The ${String(p.plan ?? '')} plan price is going from ${inr(Number(p.old_minor) || 0)} to ${inr(Number(p.new_minor) || 0)} per ${p.interval === 'year' ? 'year' : 'month'} (before GST).`.replace(
            'The  plan',
            'Your plan',
          ),
          `You keep your current price until ${fmtDate(p.applies_at)}. That is at least 12 months from when you signed up, and at least 30 days from today.`,
          'Nothing changes until then. You can switch plans or cancel any time from Billing.',
        ],
      };
    case 'billing_trial_hold':
      return {
        subject: 'Your Nudgely trial has ended',
        lines: [
          'Marketing messages have stopped because no plan was picked. Order updates still go, and none of your data was deleted.',
          'Pick a plan from Billing to start campaigns and journeys again.',
        ],
      };
    case 'billing_outcome_statement':
      return {
        subject: `Your Nudgely outcome statement for ${String(p.month ?? 'last month')}`,
        lines: [
          `Your statement for ${String(p.month ?? 'last month')} is final. It lists every order we counted, and why.`,
          p.shopify_ended === true
            ? 'Shopify can no longer bill it (the app was uninstalled or the charge was cancelled), so the part Shopify did not charge comes on a separate Nudgely GST invoice.'
            : p.shopify === true
              ? `The fee of ${inr(Number(p.fee_minor) || 0)} is added to your Shopify bill.`
              : Number(p.fee_minor) > 0
                ? `The fee is ${inr(Number(p.fee_minor) || 0)} plus GST${typeof p.due_minor === 'number' ? `; ${inr(p.due_minor)} to pay by ${fmtDate(p.due_at)}` : ''}. The GST invoice is in Billing.`
                : 'There is nothing to pay this month.',
          'If an order should not count, flag it on the statement within 60 days and we will check it.',
        ],
      };
    case 'billing_outcome_fallback':
      return {
        subject:
          p.state === 'awaiting_billing_details'
            ? `Add your billing details for your ${String(p.month ?? 'last')} Nudgely outcome invoice`
            : `Your Nudgely outcome invoice for ${String(p.month ?? 'last month')}`,
        lines: [
          `Shopify could not charge your outcome fee for ${String(p.month ?? 'last month')} because ${p.reason === 'cancelled' ? 'the Nudgely charge was cancelled on Shopify' : 'the Nudgely app was uninstalled'} before the month was settled. The fixed fee Shopify already billed is not charged again.`,
          p.state === 'awaiting_billing_details'
            ? 'We bill the rest on a Nudgely GST invoice. Please add your billing details (legal name, address and GSTIN if you have one) on the Billing page, and we will issue the invoice the same day.'
            : p.state === 'nothing_due'
              ? 'After credit, there is nothing left to pay.'
              : `The GST invoice${p.invoice ? ` ${String(p.invoice)}` : ''} is for ${inr(Number(p.total_minor) || 0)} including GST${p.due_at ? `, due by ${fmtDate(p.due_at)}` : ''}. Pay it from the outcome statement by UPI, card or net banking.`,
        ],
      };
    case 'billing_outcome_dispute':
      return {
        subject: 'An order you flagged on your outcome statement',
        lines: [
          `We checked order ${String(p.order_number ?? '')} and agreed it should not count.`.replace(
            '  ',
            ' ',
          ),
          Number(p.credit_minor) > 0
            ? `A credit of ${inr(Number(p.credit_minor) || 0)} plus GST is in Billing as a credit note, and comes off your next payment.`
            : 'Your fee for that month was already at its cap or minimum, so the amount does not change.',
        ],
      };
    case 'billing_refund_update': {
      const status = String(p.status ?? '');
      return {
        subject:
          status === 'rejected'
            ? 'Your wallet refund request'
            : status === 'refunded'
              ? 'Your wallet refund is on its way'
              : 'Wallet refund update',
        lines: [
          status === 'rejected'
            ? `We could not approve your wallet refund request.${p.note ? ` Note from Nudgely: ${String(p.note)}` : ''}`
            : status === 'refunded'
              ? `We refunded ${inr(Number(p.gross_minor) || 0)} (GST included) to the card, UPI or bank account you paid with. Banks usually show it within 5 to 7 working days.`
              : `Your wallet refund request was approved for ${inr(Number(p.gross_minor) || 0)} (GST included).`,
          'A credit note for the refund is in Billing, under Invoices.',
        ],
      };
    }
  }
}

/** The email for a billing notice, with a link to Billing. */
export function billingNoticeEmail(input: {
  to: string;
  brandName: string;
  type: BillingNoticeType;
  payload: Record<string, unknown>;
  url: string;
  policyUrl: string;
}): { to: string; subject: string; text: string; html: string } {
  const { subject, lines } = billingNoticeText(input.type, input.payload);
  const why = `You get this because you are an owner or admin of ${input.brandName} on Nudgely, or its billing contact.`;
  const text = [
    ...lines,
    `Open Billing: ${input.url}`,
    `Our billing policy: ${input.policyUrl}`,
    why,
  ].join('\n\n');
  const e = escapeHtmlText;
  const html = `<!doctype html><html lang="en"><body style="margin:0;background:#f8fafc;font-family:Inter,Arial,sans-serif;color:#0f172a">
<div style="max-width:520px;margin:0 auto;padding:32px 24px">
<p style="color:#4338ca;font-weight:600;font-size:18px;margin:0 0 24px">Nudgely</p>
<div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px">
<h1 style="font-size:22px;line-height:30px;margin:0 0 16px">${e(subject)}</h1>
${lines.map((t) => `<p style="margin:0 0 16px">${e(t)}</p>`).join('')}
<p style="margin:24px 0"><a href="${e(input.url)}" style="background:#4338ca;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block">Open Billing</a></p>
<p style="margin:0;font-size:14px"><a href="${e(input.policyUrl)}" style="color:#4338ca">Read our billing policy</a></p>
</div><p style="font-size:13px;color:#475569;margin:16px 0 0">${e(why)}</p></div></body></html>`;
  return { to: input.to, subject, text, html };
}

/** The email a brand gets when Nudgely support replies to its ticket. */
export function supportReplyEmail(input: {
  to: string;
  brandName: string;
  ticketNumber: number;
  subject: string;
  excerpt: string;
  url: string;
}): { to: string; subject: string; text: string; html: string } {
  const clip = input.excerpt.length > 600 ? `${input.excerpt.slice(0, 599)}…` : input.excerpt;
  const subject = `Re: [#${input.ticketNumber}] ${input.subject}`;
  const lines = [`Nudgely support replied to your ticket for ${input.brandName}:`, clip];
  const text = [...lines, `Reply or see the whole thread: ${input.url}`].join('\n\n');
  const e = escapeHtmlText;
  const html = `<!doctype html><html lang="en"><body style="margin:0;background:#f8fafc;font-family:Inter,Arial,sans-serif;color:#0f172a">
<div style="max-width:520px;margin:0 auto;padding:32px 24px">
<p style="color:#4338ca;font-weight:600;font-size:18px;margin:0 0 24px">Nudgely</p>
<div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px">
<h1 style="font-size:20px;line-height:28px;margin:0 0 16px">${e(subject)}</h1>
<p style="margin:0 0 16px">${e(lines[0]!)}</p>
<blockquote style="margin:0 0 16px;padding:0 0 0 12px;border-left:3px solid #c7d2fe;white-space:pre-wrap">${e(clip)}</blockquote>
<p style="margin:24px 0"><a href="${e(input.url)}" style="background:#4338ca;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block">Open the ticket</a></p>
</div></div></body></html>`;
  return { to: input.to, subject, text, html };
}

// ---------------------------------------------------------------------------
// Wallet statement labels (wallet_ledger.entry_type, migrations 008 and 111)
// ---------------------------------------------------------------------------
export const WALLET_ENTRY_TYPES = [
  'topup',
  'message_debit',
  'refund',
  'adjustment',
  'reversal',
  'gateway_fee',
  'promo_credit',
  'voice_minutes',
] as const;
export type WalletEntryType = (typeof WALLET_ENTRY_TYPES)[number];

export const WALLET_ENTRY_LABELS: Record<WalletEntryType, string> = {
  topup: 'Wallet top-up',
  message_debit: 'Message charges',
  refund: 'Refund',
  adjustment: 'Adjustment',
  reversal: 'Correction',
  gateway_fee: 'Payment gateway fee',
  promo_credit: 'Promotional credit',
  voice_minutes: 'AI voice agent minutes',
};

/** Plain label for a wallet statement row (unknown types fall back to the stored text). */
export function walletEntryLabel(type: string, description?: string | null): string {
  const label = (WALLET_ENTRY_LABELS as Record<string, string>)[type];
  if (!label) return description || type;
  // Voice rows: "AI voice agent minutes · 2.5 min"; others keep their own description.
  if (type === 'voice_minutes') {
    const min = /([\d.]+)\s*min/.exec(description ?? '')?.[1];
    return min ? `${label} · ${min} min` : label;
  }
  return description || label;
}

import {
  MEDIA_REF_PREFIX,
  variablesIn,
  type BindingSource,
  type TemplateDraft,
  type TemplateCategory,
} from './templates';
import { flowToken } from './flows';

/**
 * Broadcast campaign rules (FR-CMP-*, doc 03 F-09). Pure logic shared by the web app, the
 * database layer and the worker.
 */
export const CAMPAIGN_LIMITS = {
  nameMax: 100,
  /** Sends above this need the audience size typed back (FR-CMP-008, HYPOTHESIS). */
  largeSend: 10_000,
} as const;

export const CAMPAIGN_STATUSES = [
  'draft',
  'pending_approval',
  'scheduled',
  'running',
  'paused',
  'completed',
  'cancelled',
  'failed',
] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

/**
 * Meta India per-message list rates in INR (doc 00 §5, doc 13 §13), from Meta's INR rate card
 * effective 1 Jan 2027 (same India rates as 1 Oct 2026). Utility and authentication get cheaper
 * at Meta's volume tiers; we show the list rate. Shown only as an estimate, and Meta bills the
 * merchant directly in merchant_direct_meta mode.
 * (checked 2 Jan 2027: developers.facebook.com/documentation/business-messaging/whatsapp/pricing)
 */
export const META_PLANNING_RATE_INR: Record<'marketing' | 'utility' | 'authentication', number> = {
  marketing: 0.8631,
  utility: 0.115,
  authentication: 0.115,
};

export function estimateWhatsAppCost(category: TemplateCategory, messages: number): number | null {
  const rate = META_PLANNING_RATE_INR[category as keyof typeof META_PLANNING_RATE_INR];
  return rate === undefined ? null : Math.round(rate * messages * 100) / 100;
}

/**
 * People a WhatsApp number (since October 2025: the business portfolio) can start conversations
 * with in a rolling 24 hours, from Meta's tier name (TIER_250, TIER_2K, TIER_10K, TIER_100K,
 * TIER_UNLIMITED; older names like TIER_1K too). Null when unknown or unlimited.
 */
export function messagingTierLimit(tier: string | null | undefined): number | null {
  const m = /^TIER_(\d+)(K?)$/i.exec((tier ?? '').trim());
  if (!m) return null;
  return Number(m[1]) * (m[2] ? 1000 : 1);
}

// ---------------------------------------------------------------------------
// Quiet hours (FR-WS-010, SBR-1 e): marketing only, in the workspace's local time.
// ---------------------------------------------------------------------------
export interface QuietHours {
  /** "HH:MM", local time. start > end means the window crosses midnight (21:00–09:00). */
  start: string;
  end: string;
}
export const DEFAULT_QUIET_HOURS: QuietHours = { start: '21:00', end: '09:00' };
export const DEFAULT_FREQUENCY_CAP = 2; // marketing messages per contact per 24 h (HYPOTHESIS)
export const IST_OFFSET_MINUTES = 330;

const toMin = (hhmm: string) => {
  const m = /^([01]\d|2[0-3]):([0-5]\d)(?::\d\d)?$/.exec(hhmm);
  if (!m) throw new Error(`bad time ${hhmm}`);
  return Number(m[1]) * 60 + Number(m[2]);
};

function localMinute(at: Date, offset: number): number {
  return Math.floor((((at.getTime() / 60_000 + offset) % 1440) + 1440) % 1440);
}

export function inQuietHours(at: Date, q: QuietHours, offset = IST_OFFSET_MINUTES): boolean {
  const s = toMin(q.start);
  const e = toMin(q.end);
  if (s === e) return false;
  const m = localMinute(at, offset);
  return s < e ? m >= s && m < e : m >= s || m < e;
}

/** `at` itself when allowed, otherwise the end of the current quiet window. */
export function nextSendableTime(at: Date, q: QuietHours, offset = IST_OFFSET_MINUTES): Date {
  if (!inQuietHours(at, q, offset)) return at;
  const e = toMin(q.end);
  const m = localMinute(at, offset);
  const wait = (e - m + 1440) % 1440;
  const t = new Date(at.getTime() + wait * 60_000);
  t.setUTCSeconds(0, 0);
  return t;
}

// ---------------------------------------------------------------------------
// Sending rules (FR-WS-010, doc 07 §9): editable by owners and admins within guardrails.
// ---------------------------------------------------------------------------
export const DEFAULT_WEEKLY_CAP = 5; // marketing messages per contact per 7 days (doc 07 §9.2 DEFAULT)
/** Quiet hours may be narrowed, but never below 8 hours (doc 07 §9.1 guardrail). */
export const MIN_QUIET_MINUTES = 8 * 60;
/** And never so wide that fewer than 8 hours a day are left for marketing. */
export const MAX_QUIET_MINUTES = 16 * 60;
export const DAILY_CAP_RANGE = [1, 5] as const;
export const WEEKLY_CAP_RANGE = [1, 20] as const;

export interface SendingRules {
  quiet: QuietHours;
  dailyCap: number;
  weeklyCap: number;
}

/** Minutes of quiet in a day for these hours (0 when start = end). */
export function quietMinutes(q: QuietHours): number {
  return (toMin(q.end) - toMin(q.start) + 1440) % 1440;
}

/** Problems with proposed rules, as sentences for people; empty when they can be saved. */
export function sendingRuleProblems(r: SendingRules): string[] {
  const out: string[] = [];
  const time = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!time.test(r.quiet.start) || !time.test(r.quiet.end))
    out.push('Choose a start and end time for quiet hours.');
  else {
    const q = quietMinutes(r.quiet);
    if (q < MIN_QUIET_MINUTES) out.push('Quiet hours must last at least 8 hours.');
    else if (q > MAX_QUIET_MINUTES)
      out.push('Quiet hours can last at most 16 hours, so offers can go out for 8 hours a day.');
  }
  const int = (n: number, [lo, hi]: readonly [number, number]) =>
    Number.isInteger(n) && n >= lo && n <= hi;
  if (!int(r.dailyCap, DAILY_CAP_RANGE))
    out.push(
      `The daily limit must be between ${DAILY_CAP_RANGE[0]} and ${DAILY_CAP_RANGE[1]} messages.`,
    );
  if (!int(r.weeklyCap, WEEKLY_CAP_RANGE))
    out.push(
      `The weekly limit must be between ${WEEKLY_CAP_RANGE[0]} and ${WEEKLY_CAP_RANGE[1]} messages.`,
    );
  else if (int(r.dailyCap, DAILY_CAP_RANGE) && r.weeklyCap < r.dailyCap)
    out.push('The weekly limit cannot be lower than the daily limit.');
  return out;
}

// ---------------------------------------------------------------------------
// Template variables at send time
// ---------------------------------------------------------------------------
/** Sources a broadcast can fill: there is no order or cart behind a campaign message. */
export const BROADCAST_SOURCES: ReadonlySet<BindingSource> = new Set([
  'contact.first_name',
  'contact.full_name',
  'shop.name',
  'static',
  'link.tracked',
]);

/** True when a website button is filled with a tracked link (the campaign then needs a destination). */
/**
 * What a template needs from the shop at send time (G2–G4): a code from a pool (a
 * discount.code variable or a copy-code button), recommended products, a reorder link.
 */
export function templateCommerceNeeds(d: TemplateDraft): {
  discount: boolean;
  recs: number;
  reorder: boolean;
  recButtons: boolean;
} {
  const bindings = Object.entries(d.variables);
  let recs = 0;
  for (const [, v] of bindings) {
    const m = /^rec\.(\d)\./.exec(v.binding ?? '');
    if (m) recs = Math.max(recs, Number(m[1]));
  }
  return {
    discount:
      bindings.some(([, v]) => v.binding === 'discount.code') ||
      d.buttons.some((b) => b.type === 'copy_code'),
    recs,
    reorder: bindings.some(([, v]) => v.binding === 'reorder.url'),
    recButtons: bindings.some(
      ([slot, v]) => slot.startsWith('button.') && /^rec\.\d\.url$/.test(v.binding ?? ''),
    ),
  };
}

export function usesTrackedLink(d: TemplateDraft): boolean {
  return Object.entries(d.variables).some(
    ([slot, v]) => v.binding === 'link.tracked' && slot.startsWith('button.'),
  );
}

/**
 * Slots that could be empty in a broadcast. A slot is safe when it has fallback text, or is
 * bound to the store name (always known). Contact names need a fallback because many imported
 * contacts have none; order and cart fields have no data behind a broadcast at all.
 */
export function broadcastBindingProblems(
  d: TemplateDraft,
  opts: { discountPool?: boolean } = {},
): string[] {
  const slots: string[] = [];
  const check = (slot: string) => {
    const v = d.variables[slot];
    if (!(
      v?.fallback?.trim() ||
      v?.binding === 'shop.name' ||
      v?.binding === 'link.tracked' ||
      // G2: a campaign with a code pool gives everyone a code.
      (v?.binding === 'discount.code' && opts.discountPool)
    ))
      slots.push(slot);
  };
  if (d.header.type === 'text')
    for (const n of new Set(variablesIn(d.header.text))) check(`header.${n}`);
  for (const n of new Set(variablesIn(d.body))) check(`body.${n}`);
  d.buttons.forEach((b, i) => {
    if (b.type === 'url' && variablesIn(b.url).length) check(`button.${i}.1`);
  });
  return slots;
}

export interface SendValues {
  /** Send time (limited-time offers count down from it). Defaults to now. */
  now?: Date;
  /** A "Review and Pay" button's order (orderDetailsParameters), for payment requests. */
  orderDetails?: Record<string, unknown> | null;
  firstName?: string | null;
  fullName?: string | null;
  shopName?: string | null;
  /** The merchant's welcome discount code (workspace setting). */
  welcomeCode?: string | null;
  /** Short-link code for a tracked-link button (one per message). */
  linkCode?: string | null;
  // Journey sends: values from the order or cart that started the journey.
  orderName?: string | null;
  /** C7: what to ask for in the address, e.g. "your house or flat number and pincode". */
  addressAsk?: string | null;
  orderTotal?: string | null;
  paymentMethod?: string | null;
  trackingUrl?: string | null;
  courier?: string | null;
  /** The items in this parcel, e.g. "Kurta ×1, Dupatta ×2". */
  parcelItems?: string | null;
  checkoutRecoveryUrl?: string | null;
  checkoutTotal?: string | null;
  /** Browse abandonment: the product they looked at, and its page in the store. */
  productTitle?: string | null;
  productUrl?: string | null;
  /** Back in stock and price drop: the price now, and before the drop (formatted). */
  productPrice?: string | null;
  productOldPrice?: string | null;
  /** COD-to-prepaid: the payment link, the amount to pay online and the saving (formatted). */
  paymentUrl?: string | null;
  paymentAmount?: string | null;
  paymentSaving?: string | null;
  checkoutFirstItem?: string | null;
  /** Loyalty journeys (Nector): formatted points, balance, coupon, expiry date, tier, referral link. */
  loyaltyPoints?: string | null;
  loyaltyBalance?: string | null;
  loyaltyCouponCode?: string | null;
  loyaltyExpiresOn?: string | null;
  loyaltyTier?: string | null;
  loyaltyReferralLink?: string | null;
  /** App integrations: failed delivery (Shiprocket NDR) and product reviews (Judge.me). */
  deliveryReason?: string | null;
  deliveryCourier?: string | null;
  deliveryAwb?: string | null;
  reviewRating?: string | null;
  reviewProduct?: string | null;
  /** Helpdesk journeys: the ticket number and subject. */
  ticketNumber?: string | null;
  ticketSubject?: string | null;
  /** Prediction journeys: the product in their latest order. */
  lastProduct?: string | null;
  /** G2: this contact's code from the send's code pool (also fills a copy-code button). */
  discountCode?: string | null;
  /** G3: the one-tap reorder link (full short link in text; `reorderLinkCode` in a URL button). */
  reorderUrl?: string | null;
  reorderLinkCode?: string | null;
  reorderProduct?: string | null;
  /** G4: recommended products; `url` in text, `linkCode` in a URL button. */
  recs?: Array<{ title: string; url: string | null; linkCode?: string | null }>;
  /** Payload per button index for quick-reply buttons (journey replies). */
  quickReplyPayloads?: Record<number, string>;
  /** API sends: a value per slot ("body.1", "header.1", "button.0") that wins over the binding. */
  overrides?: Record<string, string>;
}

function valueFor(d: TemplateDraft, slot: string, v: SendValues): string {
  const spec = d.variables[slot];
  const fallback = spec?.fallback?.trim() ?? '';
  let value: string;
  const given = v.overrides?.[slot];
  if (typeof given === 'string' && given.trim()) value = given.trim();
  else
    switch (spec?.binding) {
      case 'contact.first_name':
        value = v.firstName?.trim() ?? '';
        break;
      case 'contact.full_name':
        value = v.fullName?.trim() ?? '';
        break;
      case 'shop.name':
        value = v.shopName?.trim() ?? '';
        break;
      case 'shop.welcome_code':
        value = v.welcomeCode?.trim() ?? '';
        break;
      case 'static':
        value = fallback;
        break;
      case 'link.tracked':
        value = v.linkCode?.trim() ?? '';
        break;
      case 'order.name':
        value = v.orderName?.trim() ?? '';
        break;
      case 'order.address_ask':
        value = v.addressAsk?.trim() ?? '';
        break;
      case 'order.total':
        value = v.orderTotal?.trim() ?? '';
        break;
      case 'order.payment_method':
        value = v.paymentMethod?.trim() ?? '';
        break;
      case 'order.tracking_url':
        // Like the cart link: a URL button carries the tracked short-link code.
        value = (slot.startsWith('button.') ? v.linkCode : v.trackingUrl)?.trim() ?? '';
        break;
      case 'order.courier':
        value = v.courier?.trim() ?? '';
        break;
      case 'fulfillment.items':
        value = v.parcelItems?.trim() ?? '';
        break;
      case 'checkout.recovery_url':
        // In a URL button the parameter is the tracked short-link code; in text, the full link.
        value = (slot.startsWith('button.') ? v.linkCode : v.checkoutRecoveryUrl)?.trim() ?? '';
        break;
      case 'product.title':
        value = v.productTitle?.trim() ?? '';
        break;
      case 'product.url':
        value = (slot.startsWith('button.') ? v.linkCode : v.productUrl)?.trim() ?? '';
        break;
      case 'product.price':
        value = v.productPrice?.trim() ?? '';
        break;
      case 'product.old_price':
        value = v.productOldPrice?.trim() ?? '';
        break;
      case 'loyalty.points':
        value = v.loyaltyPoints?.trim() ?? '';
        break;
      case 'loyalty.balance':
        value = v.loyaltyBalance?.trim() ?? '';
        break;
      case 'loyalty.coupon_code':
        value = v.loyaltyCouponCode?.trim() ?? '';
        break;
      case 'loyalty.expires_on':
        value = v.loyaltyExpiresOn?.trim() ?? '';
        break;
      case 'loyalty.tier':
        value = v.loyaltyTier?.trim() ?? '';
        break;
      case 'loyalty.referral_link':
        value = v.loyaltyReferralLink?.trim() ?? '';
        break;
      case 'delivery.reason':
        value = v.deliveryReason?.trim() ?? '';
        break;
      case 'delivery.courier':
        value = v.deliveryCourier?.trim() ?? '';
        break;
      case 'delivery.awb':
        value = v.deliveryAwb?.trim() ?? '';
        break;
      case 'review.rating':
        value = v.reviewRating?.trim() ?? '';
        break;
      case 'review.product':
        value = v.reviewProduct?.trim() ?? '';
        break;
      case 'ticket.number':
        value = v.ticketNumber?.trim() ?? '';
        break;
      case 'ticket.subject':
        value = v.ticketSubject?.trim() ?? '';
        break;
      case 'prediction.last_product':
        value = v.lastProduct?.trim() ?? '';
        break;
      case 'payment.url':
        value = (slot.startsWith('button.') ? v.linkCode : v.paymentUrl)?.trim() ?? '';
        break;
      case 'payment.amount':
        value = v.paymentAmount?.trim() ?? '';
        break;
      case 'payment.saving':
        value = v.paymentSaving?.trim() ?? '';
        break;
      case 'checkout.total':
        value = v.checkoutTotal?.trim() ?? '';
        break;
      case 'checkout.first_item':
        value = v.checkoutFirstItem?.trim() ?? '';
        break;
      case 'discount.code':
        value = v.discountCode?.trim() ?? '';
        break;
      case 'reorder.url':
        value = (slot.startsWith('button.') ? v.reorderLinkCode : v.reorderUrl)?.trim() ?? '';
        break;
      case 'reorder.product':
        value = v.reorderProduct?.trim() ?? '';
        break;
      case 'rec.1.title':
      case 'rec.2.title':
      case 'rec.3.title':
        value = v.recs?.[Number(spec.binding[4]) - 1]?.title.trim() ?? '';
        break;
      case 'rec.1.url':
      case 'rec.2.url':
      case 'rec.3.url': {
        const r = v.recs?.[Number(spec.binding[4]) - 1];
        value = (slot.startsWith('button.') ? r?.linkCode : r?.url)?.trim() ?? '';
        break;
      }
      default:
        value = '';
    }
  // Meta rejects empty parameters and newlines/tabs/4+ spaces in text params [EXT-VERIFY —
  // not in public docs as of 2 Jan 2027; only Meta's API error text says so].
  return (value || fallback)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {4,}/g, '   ')
    .slice(0, 1024);
}

/** Graph API `components` for sending this template to one contact. Empty values are reported. */
export function buildSendComponents(
  d: TemplateDraft,
  v: SendValues,
): { components: unknown[]; missing: string[] } {
  const components: unknown[] = [];
  const missing: string[] = [];
  const params = (prefix: string, text: string) =>
    [...new Set(variablesIn(text))]
      .sort((a, b) => a - b)
      .map((n) => {
        const text = valueFor(d, `${prefix}.${n}`, v);
        if (!text) missing.push(`${prefix}.${n}`);
        return { type: 'text', text };
      });
  const media = (
    kind: 'image' | 'video' | 'document',
    fileId: string | undefined,
    slot: string,
  ) => {
    if (!fileId) missing.push(slot);
    return { type: kind, [kind]: { id: `${MEDIA_REF_PREFIX}${fileId ?? ''}` } };
  };
  if (d.header.type === 'text' && variablesIn(d.header.text).length)
    components.push({ type: 'header', parameters: params('header', d.header.text) });
  if (d.header.type === 'image' || d.header.type === 'video' || d.header.type === 'document')
    components.push({
      type: 'header',
      parameters: [media(d.header.type, d.header.mediaFileId, 'header.media')],
    });
  if (d.offer?.hasExpiration) {
    const now = (v.now ?? new Date()).getTime();
    components.push({
      type: 'limited_time_offer',
      parameters: [
        {
          type: 'limited_time_offer',
          limited_time_offer: { expiration_time_ms: now + d.offer.hours * 3_600_000 },
        },
      ],
    });
  }
  const body = params('body', d.body);
  if (body.length) components.push({ type: 'body', parameters: body });
  if (d.carousel) {
    const format = d.carousel.format;
    components.push({
      type: 'carousel',
      cards: d.carousel.cards.map((k, ci) => ({
        card_index: ci,
        components: [
          { type: 'header', parameters: [media(format, k.mediaFileId, `card.${ci}.media`)] },
        ],
      })),
    });
  }
  d.buttons.forEach((b, i) => {
    if (b.type === 'order_details') {
      // Only a payment request from the inbox has an order to show.
      if (!v.orderDetails) missing.push(`button.${i}.order`);
      components.push({
        type: 'button',
        sub_type: 'order_details',
        index: String(i),
        parameters: [{ type: 'action', action: { order_details: v.orderDetails ?? {} } }],
      });
    }
    if (b.type === 'form')
      components.push({
        type: 'button',
        sub_type: 'flow',
        index: String(i),
        parameters: [{ type: 'action', action: { flow_token: flowToken(b.formId, 'tpl') } }],
      });
    if (b.type === 'copy_code')
      components.push({
        type: 'button',
        sub_type: 'copy_code',
        index: String(i),
        parameters: [
          { type: 'coupon_code', coupon_code: v.discountCode?.trim() || b.example.trim() },
        ],
      });
    if (b.type === 'url' && variablesIn(b.url).length) {
      const text = valueFor(d, `button.${i}.1`, v);
      if (!text) missing.push(`button.${i}.1`);
      components.push({
        type: 'button',
        sub_type: 'url',
        index: String(i),
        parameters: [{ type: 'text', text }],
      });
    }
    const payload = v.quickReplyPayloads?.[i];
    if (b.type === 'quick_reply' && payload)
      components.push({
        type: 'button',
        sub_type: 'quick_reply',
        index: String(i),
        parameters: [{ type: 'payload', payload }],
      });
  });
  return { components, missing };
}

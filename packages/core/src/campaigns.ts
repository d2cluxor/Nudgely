import {
  variablesIn,
  type BindingSource,
  type TemplateDraft,
  type TemplateCategory,
} from './templates';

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
  'scheduled',
  'running',
  'paused',
  'completed',
  'cancelled',
  'failed',
] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

/**
 * Meta India per-message planning rates in INR (doc 00 §5, doc 13 §13). UNVERIFIED against
 * Meta's rate card [EXT-VERIFY]; shown only as an estimate, and Meta bills the merchant directly
 * in merchant_direct_meta mode.
 */
export const META_PLANNING_RATE_INR: Record<'marketing' | 'utility' | 'authentication', number> = {
  marketing: 0.8631,
  utility: 0.145,
  authentication: 0.145,
};

export function estimateWhatsAppCost(category: TemplateCategory, messages: number): number | null {
  const rate = META_PLANNING_RATE_INR[category as keyof typeof META_PLANNING_RATE_INR];
  return rate === undefined ? null : Math.round(rate * messages * 100) / 100;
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
export function broadcastBindingProblems(d: TemplateDraft): string[] {
  const slots: string[] = [];
  const check = (slot: string) => {
    const v = d.variables[slot];
    if (!(v?.fallback?.trim() || v?.binding === 'shop.name' || v?.binding === 'link.tracked'))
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
  firstName?: string | null;
  fullName?: string | null;
  shopName?: string | null;
  /** The merchant's welcome discount code (workspace setting). */
  welcomeCode?: string | null;
  /** Short-link code for a tracked-link button (one per message). */
  linkCode?: string | null;
  // Journey sends: values from the order or cart that started the journey.
  orderName?: string | null;
  orderTotal?: string | null;
  paymentMethod?: string | null;
  trackingUrl?: string | null;
  courier?: string | null;
  /** The items in this parcel, e.g. "Kurta ×1, Dupatta ×2". */
  parcelItems?: string | null;
  checkoutRecoveryUrl?: string | null;
  checkoutTotal?: string | null;
  checkoutFirstItem?: string | null;
  /** Payload per button index for quick-reply buttons (journey replies). */
  quickReplyPayloads?: Record<number, string>;
}

function valueFor(d: TemplateDraft, slot: string, v: SendValues): string {
  const spec = d.variables[slot];
  const fallback = spec?.fallback?.trim() ?? '';
  let value: string;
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
    case 'checkout.total':
      value = v.checkoutTotal?.trim() ?? '';
      break;
    case 'checkout.first_item':
      value = v.checkoutFirstItem?.trim() ?? '';
      break;
    default:
      value = '';
  }
  // Meta rejects empty parameters and newlines/tabs/4+ spaces in text params [EXT-VERIFY].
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
  if (d.header.type === 'text' && variablesIn(d.header.text).length)
    components.push({ type: 'header', parameters: params('header', d.header.text) });
  const body = params('body', d.body);
  if (body.length) components.push({ type: 'body', parameters: body });
  d.buttons.forEach((b, i) => {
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

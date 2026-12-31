import { createHash, randomInt } from 'node:crypto';
import {
  ADDRESS_ISSUES,
  addressAskText,
  type AddressIssue,
  EVENT_GOALS,
  EVENT_TRIGGERS,
  NODE_TYPE_LABELS,
  PASS_THROUGH_NODE_TYPES,
  TRIGGER_LABELS,
  assertCan,
  can,
  WORKSPACE_ROLES,
  buildSendComponents,
  consentAllows,
  definitionChanges,
  describeDuration,
  describeRules,
  evaluateRules,
  formatButtonPayload,
  formatInr,
  interactivePreview,
  MEDIA_REF_PREFIX,
  mediaLabel,
  type InteractiveMessage,
  type StepMedia,
  formatLoyaltyDate,
  formatPoints,
  inQuietHours,
  isEventWait,
  matchTextChoice,
  maskPhone,
  newLinkCode,
  nextNodeId,
  nextSendableTime,
  nodeById,
  objectLookup,
  orderedNodes,
  parseButtonPayload,
  parseDuration,
  renderPlaceholders,
  trackedDestination,
  utmSlug,
  validateDefinition,
  type ConsentState,
  type DefinitionProblem,
  type EnrollmentStatus,
  type JourneyDefinition,
  type JourneyNode,
  type JourneyStatus,
  type RuleGroup,
  type TemplateDraft,
  type WaitChoice,
  type WorkspaceRole,
  skipInfo,
} from '@nudgely/core';
import { groupMarketingForContactSql } from './wa-group-billing';
import { approvedTemplate, messagingPolicies, sendRoute, type SendOutcome, type SendRequest } from './campaigns';
import { libraryDraft } from '@nudgely/core/template-library';
import { emailCommerceNeeds, templateCommerceNeeds, REC_STRATEGIES, type RecStrategy } from '@nudgely/core';
import { REORDER_SLOT_SKIP, REORDER_SLOT_TRIGGERS, isReorderSlotTrigger, reorderSlotNote, reorderSlotTaken } from '@nudgely/core';
import { commerceValues, emailCards, emailCommerceFields, type CommerceNeeds, type CommerceValues } from './commerce-values';
import { catalogIdsFor } from './recommendations';
import { createTemplate, saveTemplate } from './templates';
import { activeEmailSender, emailGate, emailTemplateRow, prepareEmail, senderHeaders, type EmailSendRequest } from './email';
import { activeGatewayFor } from './payments';
import { queueSms, type SmsValues } from './sms';
import { journeyHoldoutStatus, journeyStepGate } from './holdouts';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Journeys (doc 08; FR-JRN-*). A journey is installed from a playbook, mapped to the
 * workspace's own WhatsApp templates, and turned on. Domain events (the outbox the Shopify
 * sync writes) enroll contacts and end enrollments whose goal was reached; the runner then
 * walks each enrollment through its steps one node at a time.
 *
 * The runner is driven by the database, not by a workflow engine: `next_run_at` says when an
 * enrollment needs attention (now, after a delay, when a reply wait times out, after quiet
 * hours), and the worker's minute sweep advances every enrollment that is due. Each node runs
 * in its own transaction; provider calls happen between transactions, with the message row as
 * the lease, so a crash never sends a step twice.
 */
export class JourneyError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'exists' | 'blocked' | 'conflict',
    message: string,
  ) {
    super(message);
    this.name = 'JourneyError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/**
 * Playbooks this release can install (both run on WhatsApp with the test store).
 * 'replenishment' (30 days after shipping, any product) was merged into 'product_reorder' (per-product
 * intervals, one-tap reorder cart): migration 102 moves installed journeys over (they keep running
 * and are offered the update) and gives those workspaces a 30-day default interval.
 */
export const INSTALLABLE_PLAYBOOKS = [
  'abandoned_cart_3_step',
  'browse_abandonment',
  'cod_confirmation',
  'cod_to_prepaid',
  'cod_high_risk_prepaid',
  'cod_address_check',
  'missed_call_followup',
  'order_confirmation',
  'order_status_updates',
  'order_cancellation',
  'welcome_series',
  'review_request',
  'nps_feedback',
  'cross_sell',
  'win_back',
  'back_in_stock',
  'price_drop',
  'birthday',
  'api_event',
  'loyalty_points_earned',
  'loyalty_points_expiring',
  'loyalty_coupon',
  'loyalty_tier_up',
  'loyalty_referral_reward',
  'ndr_delivery_failed',
  'review_thank_you',
  'review_low_rating',
  'ticket_opened',
  'ticket_resolved_csat',
  'churn_rescue',
  'order_due_reminder',
  'product_reorder',
] as const;
/** Playbooks that can be set up more than once (one journey per event name). */
export const REPEATABLE_PLAYBOOKS = ['api_event'];
export const API_EVENT_NAME_RE = /^[a-z][a-z0-9_.]{1,63}$/;
/** A send whose outcome was never recorded for this long is marked failed, never re-sent. */
const STALE_SEND_MINUTES = 10;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Steps one advance call may run for one enrollment (guards against runaway graphs). */
const MAX_STEPS_PER_CALL = 30;
/** Short-link lifetime for journey messages. */
const LINK_DAYS = 30;

const DEFAULT_SESSION_TEXT: Record<string, string> = {
  'session:cod_confirmed_ack': 'Thank you! Your order {{context.order.name}} is confirmed. We will ship it soon.',
  'session:cod_cancel_ack':
    'Got it. We have passed your request to cancel order {{context.order.name}} to our team. They will confirm shortly.',
  'session:cod_address_ack':
    'Thanks! Please reply with your full new address and PIN code, and our team will update order {{context.order.name}}.',
};

export async function journeyAudit(db: Queryable, actor: Actor, action: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'journeys', $4, $5)`,
    [actor.workspaceId, actor.userId, action, id, after],
  );
}

// ---------------------------------------------------------------------------
// Playbooks and setup
// ---------------------------------------------------------------------------
export interface PlaybookSummary {
  key: string;
  name: string;
  description: string;
  trigger: string;
  journeyId: string | null;
  journeyStatus: JourneyStatus | null;
}

export async function listPlaybooks(pool: Pool, actor: Actor): Promise<PlaybookSummary[]> {
  assertCan(actor.role, 'journeys.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ key: string; name: string; description: string; trigger_type: string; journey_id: string | null; status: JourneyStatus | null }>(
      `select p.key, p.name, p.description, p.trigger_type, j.id as journey_id, j.status
         from playbooks p
         left join lateral (select id, status from journeys where playbook_key = p.key and status <> 'archived' order by created_at desc limit 1) j on true
        where p.is_active and p.key = any($1::text[])
        order by array_position($1::text[], p.key)`,
      [INSTALLABLE_PLAYBOOKS],
    );
    return r.rows.map((x) => ({
      key: x.key,
      name: x.name,
      description: x.description,
      trigger: TRIGGER_LABELS[x.trigger_type] ?? x.trigger_type,
      journeyId: x.journey_id,
      journeyStatus: x.status,
    }));
  });
}

export interface SetupSlot {
  /** Playbook template key, e.g. "cart_reminder_1" or "session:cod_confirmed_ack". */
  key: string;
  kind: 'template' | 'session';
  stepLabel: string;
  /** Quick-reply buttons the template needs, in order (for reply waits). */
  buttons: string[];
  /** Suggested template id (same name as the key). */
  suggestedTemplateId: string | null;
  defaultText: string;
  /**
   * Setup choices this slot depends on: "three" (the three-message series), "code" (a welcome
   * code is set) or "no_code". Empty means always needed.
   */
  needs: SlotNeed[];
}
export type SlotNeed = 'three' | 'code' | 'no_code' | 'offer' | 'plain';
export interface TemplateOption {
  id: string;
  name: string;
  language: string;
  category: string;
  status: string;
  quickReplies: string[];
  /** The header's kind when it is a file (image, video, document): a step may send its own. */
  headerType?: string;
}
export interface PlaybookSetup {
  key: string;
  name: string;
  description: string;
  trigger: string;
  slots: SetupSlot[];
  templates: TemplateOption[];
  notes: string[];
  /** Welcome-style journeys: offer to include contacts whose consent came from a CSV import. */
  asksAboutImports: boolean;
  /** Custom event (API): ask for the event name. */
  asksEventName: boolean;
  /** Welcome series choices (F-11D): message count, welcome code, keep going after an order. */
  welcome: { currentCode: string | null } | null;
  /** COD-to-prepaid choices: the discount for paying online, as currently saved. */
  prepaid: PrepaidDiscount | null;
  /** COD-to-prepaid: whether "right after they confirm" is possible (a COD confirmation journey exists). */
  prepaidTiming: { codConfirmation: boolean } | null;
}

/** A discount for paying online instead of cash on delivery (FR-PBK-003; default none). */
export interface PrepaidDiscount {
  kind: 'none' | 'flat' | 'percent';
  /** Rupees for flat, percent for percent. */
  value: number | null;
  /** Percent only: the most it can take off, in rupees. */
  cap: number | null;
}

/** Orders below this are left out of the COD-to-prepaid nudge (the playbook's trigger filter). */
export const PREPAID_MIN_ORDER = 299;

/** What a discount takes off an order total, in whole rupees; never the whole order. */
export function prepaidSaving(total: number, d: PrepaidDiscount): number {
  if (!(total > 0) || d.kind === 'none' || !d.value) return 0;
  let off = d.kind === 'flat' ? d.value : Math.floor((total * d.value) / 100);
  if (d.kind === 'percent' && d.cap) off = Math.min(off, d.cap);
  return Math.max(0, Math.min(Math.floor(off), Math.ceil(total) - 1));
}

function cleanPrepaidDiscount(raw: Partial<PrepaidDiscount> | undefined): PrepaidDiscount {
  const kind = raw?.kind ?? 'none';
  if (kind === 'none') return { kind, value: null, cap: null };
  const value = Number(raw?.value);
  const cap = raw?.cap == null || (raw.cap as unknown) === '' ? null : Number(raw.cap);
  if (kind === 'flat') {
    if (!Number.isFinite(value) || value < 1 || value > 100_000 || !Number.isInteger(value))
      throw new JourneyError('invalid', 'Enter the discount in whole rupees, ₹1 or more.');
    return { kind, value, cap: null };
  }
  if (kind === 'percent') {
    if (!Number.isFinite(value) || value < 1 || value > 50 || !Number.isInteger(value))
      throw new JourneyError('invalid', 'Enter a percentage from 1 to 50.');
    if (cap != null && (!Number.isFinite(cap) || cap < 1 || !Number.isInteger(cap)))
      throw new JourneyError('invalid', 'Enter the most it can take off in whole rupees, or leave it empty.');
    return { kind, value, cap };
  }
  throw new JourneyError('invalid', 'Choose whether to offer a discount.');
}

async function savedPrepaidDiscount(db: Queryable): Promise<PrepaidDiscount> {
  const r = await db.query<{ kind: PrepaidDiscount['kind']; value: string | null; cap: string | null }>(
    `select prepaid_discount_kind as kind, prepaid_discount_value::text as value, prepaid_discount_cap::text as cap from workspace_settings limit 1`,
  );
  const x = r.rows[0];
  return x ? { kind: x.kind, value: x.value == null ? null : Number(x.value), cap: x.cap == null ? null : Number(x.cap) } : { kind: 'none', value: null, cap: null };
}

async function savePrepaidDiscount(db: Queryable, actor: Actor, d: PrepaidDiscount) {
  await db.query(
    `insert into workspace_settings (workspace_id, prepaid_discount_kind, prepaid_discount_value, prepaid_discount_cap, updated_by) values ($1, $2, $3, $4, $5)
     on conflict (workspace_id) do update set prepaid_discount_kind = excluded.prepaid_discount_kind, prepaid_discount_value = excluded.prepaid_discount_value,
            prepaid_discount_cap = excluded.prepaid_discount_cap, updated_by = excluded.updated_by, updated_at = now()`,
    [actor.workspaceId, d.kind, d.value, d.cap, actor.userId],
  );
}

/** "₹50 off", "10% off (up to ₹100)". */
export function describePrepaidDiscount(d: PrepaidDiscount): string {
  if (d.kind === 'none' || !d.value) return 'No discount';
  if (d.kind === 'flat') return `₹${d.value.toLocaleString('en-IN')} off`;
  return `${d.value}% off${d.cap ? ` (up to ₹${d.cap.toLocaleString('en-IN')})` : ''}`;
}

/** Consent sources a welcome journey skips unless the merchant opts in (F-11D rule 5). */
const IMPORT_CONSENT_SOURCES = ['csv_import_declared'];

/** Names for steps the playbook leaves unlabelled, by template key. */
const SESSION_LABELS: Record<string, string> = {
  order_shipped: 'Tell them it shipped',
  out_for_delivery: 'Tell them it is out for delivery',
  order_delivered: 'Tell them it was delivered',
  order_confirmed: 'Confirm the order',
  order_shipped_partial: 'Tell them part of the order shipped',
  order_cancelled: 'Tell them it was cancelled',
  'session:cod_confirmed_ack': 'Reply after the customer confirms',
  'session:cod_cancel_ack': 'Reply after a cancel request',
  'session:cod_address_ack': 'Reply after an address change request',
};

/** The payment-link step (doc 08 webhook_call to the internal payment-link service). */
const isPaymentLinkStep = (n: JourneyNode) => n.type === 'webhook_call' && n.config.webhook_endpoint_id === 'internal:payment_link';

const BUTTON_LABELS: Record<string, string> = { confirm: 'Confirm', cancel: 'Cancel', change_address: 'Change address' };

export async function loadPlaybook(db: Queryable, key: string) {
  if (!(INSTALLABLE_PLAYBOOKS as readonly string[]).includes(key)) throw new JourneyError('not_found', 'Playbook not found.');
  const r = await db.query<{ key: string; name: string; description: string; trigger_type: string; default_definition: JourneyDefinition; version: number }>(
    `select key, name, description, trigger_type, default_definition, version from playbooks where key = $1 and is_active`,
    [key],
  );
  const p = r.rows[0];
  if (!p) throw new JourneyError('not_found', 'Playbook not found.');
  return p;
}

export type PrepaidTiming = 'after_confirm' | 'standalone';

/** Whether the workspace has a COD confirmation journey (set up, or turned on). */
export async function hasCodConfirmation(db: Queryable, on = false): Promise<boolean> {
  const r = await db.query(
    `select 1 from journeys where playbook_key = 'cod_confirmation' and ${on ? "status = 'active'" : "status <> 'archived'"} limit 1`,
  );
  return !!r.rowCount;
}

export function installNotes(def: JourneyDefinition): string[] {
  const notes: string[] = [];
  if (def.nodes.some((n) => n.type === 'send_whatsapp' && n.config.fallback))
    notes.push('Email fallback is not available yet: contacts who cannot get WhatsApp are skipped.');
  for (const n of def.nodes)
    if ((PASS_THROUGH_NODE_TYPES as readonly string[]).includes(n.type) && !isPaymentLinkStep(n))
      notes.push(`The "${n.label ?? NODE_TYPE_LABELS[n.type] ?? n.type}" step is skipped until ${n.type === 'webhook_call' ? 'webhooks are' : 'that channel is'} available.`);
  if (def.nodes.some((n) => n.type === 'commerce_action'))
    notes.push('Order tags are saved in Nudgely. Writing them to Shopify needs the Shopify app connection.');
  if (def.trigger?.type === 'product_viewed')
    notes.push(
      'Needs storefront tracking: your store sends product views to Nudgely. Until the Shopify app adds it, try it with the test store (Settings → Store → Send a test event).',
      'Only people we can recognise: logged-in customers we know, or someone who tapped a link in one of our messages in the last 7 days. Visitors who declined tracking in your cookie banner are left out.',
      'Sent an hour after they look at a product, at most once a week per person. Adding to cart, starting checkout or ordering stops it, so the cart journey takes over.',
    );
  if (def.nodes.some(isPaymentLinkStep)) {
    notes.push(
      def.trigger.type === 'order_cod_confirmed'
        ? `Sent right after the customer confirms a cash-on-delivery order of ₹${PREPAID_MIN_ORDER} or more (by tapping Confirm, replying, or your team confirming it on the COD orders page), unless the order is cancelled or already paid.`
        : `Sent 15 minutes after a cash-on-delivery order of ₹${PREPAID_MIN_ORDER} or more, unless the order is cancelled, already paid or the customer asked to cancel it.`,
      'Payment links are test links (a page where you can “pay” without money moving) until you connect Razorpay in Settings → Payments. Then customers pay on Razorpay and the journey moves on when Razorpay confirms it.',
      def.nodes.some((n) => n.config.template_key === 'cod_to_prepaid_paid')
        ? 'When the customer pays, the order is marked paid and tagged “converted_to_prepaid”, and they get a thank-you message saying nothing is due on delivery. Links stop working after 24 hours.'
        : 'When the customer pays, the order is marked paid and tagged “converted_to_prepaid”. Links stop working after 24 hours.',
    );
  }
  if (def.trigger?.type === 'order_created')
    notes.push('Cash-on-delivery orders are left out: the COD confirmation playbook asks those customers to confirm instead.');
  if (def.goals?.some((g) => g.event === 'order_cod_created'))
    notes.push('Stops as soon as the customer places another order (prepaid or cash on delivery).');
  if (def.trigger?.type === 'fulfillment_created')
    notes.push('Starts when you fulfil an order in Shopify, once per order. Marketing message: quiet hours, message limits and opt-outs apply.');
  if (def.trigger?.type === 'fulfillment_status_changed' && def.nodes.some((n) => n.type === 'wait_delay'))
    notes.push('Starts when the shipment is marked delivered, which needs a shipping app that updates the status in Shopify. Replies (ratings, comments) arrive in the inbox.');
  if (def.trigger?.type === 'back_in_stock' || def.trigger?.type === 'price_drop')
    notes.push(
      def.trigger.type === 'back_in_stock'
        ? 'Starts when a variant that had no stock gets stock again in Shopify (stock must be tracked there).'
        : 'Starts when a variant’s price falls by 10% or more in Shopify. The message shows the new and old price.',
      'Goes to people who asked to be told (through the API), viewed the product, or left it in a cart in the last 30 days, and have not bought it since. Up to 2,000 people per change, at most once a week per product.',
      'Checked again just before sending: nothing goes out if it sold out again, the price went back up, or the product was hidden. Marketing message: quiet hours, message limits and opt-outs apply.',
    );
  if (def.trigger?.type === 'birthday')
    notes.push(
      'Uses the “birthday” field on the contact (for example 1994-08-21, or --08-21 without the year). Add it on the contact page, in a file import, or through the API.',
      'Sent once a year on the day, in your workspace’s time zone, from the morning (quiet hours apply). People born on 29 February get it on 28 February in other years.',
    );
  if (def.trigger?.type?.startsWith('loyalty_'))
    notes.push(
      'Starts when Nector reports this for a customer who is already a contact here (matched by phone, then email). Connect Nector in Settings → Loyalty first.',
      def.trigger.type === 'loyalty_tier_changed'
        ? 'Only moves up a tier start this journey; moving down does not.'
        : 'One message per event: the same event sent twice by Nector is only used once.',
    );
  if (def.trigger?.type === 'delivery_failed')
    notes.push(
      'Starts when Shiprocket reports a failed delivery attempt (NDR) for one of your orders, matched by tracking number or order number. Connect Shiprocket in Settings → Integrations first.',
      'Replies come to your inbox: reschedule or update the address in Shiprocket (couriers usually return the parcel after 24–48 hours without action).',
    );
  if (def.trigger?.type === 'review_created')
    notes.push('Starts when Judge.me reports a new review from someone who is already a contact here (matched by email, then phone). Connect Judge.me in Settings → Integrations first.');
  if (def.trigger?.type === 'ticket_created' || def.trigger?.type === 'ticket_resolved')
    notes.push(
      'Starts when Gorgias or Freshdesk tells us about a ticket for someone who is already a contact here (matched by the linked chat, then email, then phone). Connect your helpdesk in Settings → Integrations and add the webhook shown there.',
      def.trigger.type === 'ticket_resolved' ? 'Sent once per ticket, the first time it is resolved or closed. Replies come to your inbox.' : 'Tickets you create from the inbox are already in the chat, so they do not start this journey.',
    );
  if (def.trigger?.type === 'call_missed')
    notes.push(
      'Starts when a customer calls your WhatsApp number and nobody answers within about a minute, or the team declines the call. Turn calling on in Settings → Channels first. At most one message per customer a day.',
    );
  if (def.trigger?.type === 'address_check_needed')
    notes.push(
      'Starts when a new COD order’s address is missing details (house number, pincode, city…) or looks like dummy text. The customer’s reply arrives in the inbox and shows on the COD queue so your team can fix the address before shipping.',
    );
  if (def.trigger?.filters?.rules?.some((r) => 'field' in r && r.field === 'order.rto_risk'))
    notes.push(
      'Only for COD orders your own store history marks as high RTO risk (see COD → Risk). If you also run "COD to prepaid nudge", turn that off or narrow it so high-risk customers do not get two payment links.',
    );
  if (def.trigger?.type === 'churn_risk_high')
    notes.push(
      'Starts when the nightly predictions move a customer from low or medium into high churn risk: they have gone much longer than usual without ordering. Customers already at high risk when predictions first run do not start it.',
    );
  if (def.trigger?.type === 'order_due')
    notes.push(
      'Starts on the day a customer’s predicted next order date arrives (worked out nightly from their own buying rhythm, or the store’s for one-time buyers). Not sent to customers at high churn risk. Stops if they order.',
    );
  const slot = reorderSlotNote(null, def.trigger?.type);
  if (slot) notes.push(slot);
  if (def.trigger?.type === 'api_event')
    notes.push(
      'Starts each time your system sends this event for a known contact through POST /v1/events. Put template values in properties.variables, for example {"body.3": "you are now a Gold member."}.',
    );
  if (def.trigger?.type === 'order_cancelled')
    notes.push('Sent when an order is cancelled in Shopify, including COD orders the customer asked to cancel once you cancel them there.');
  if (def.trigger?.type === 'fulfillment_status_changed' && !def.nodes.some((n) => n.type === 'wait_delay'))
    notes.push(
      '“Shipped” goes out when you fulfil an order in Shopify. “Out for delivery” and “Delivered” need a shipping app (such as your courier aggregator) that updates the shipment status in Shopify.',
    );
  if (def.nodes.some((n) => n.config.send_window)) {
    const w = def.nodes.find((n) => n.config.send_window)!.config.send_window as { start: string; end: string };
    notes.push(`“Out for delivery” is only sent between ${w.start} and ${w.end} India time. An update outside those hours waits until ${w.start}, and is dropped if the parcel is delivered first.`);
  }
  if (def.trigger?.type === 'marketing_consent_granted') {
    const sends = def.nodes.filter((n) => n.type === 'send_whatsapp').length;
    if (sends > 1) notes.push(`Sends ${sends} WhatsApp messages: right away, after 2 days and after 5 days. Quiet hours and message limits apply.`);
    if (def.nodes.some((n) => n.config.uses_welcome_code))
      notes.push('Quotes your welcome code. Nudgely does not create or check the code: keep it active in Shopify, and change it here if you replace it.');
    notes.push(
      def.goals?.length
        ? 'Stops when they place their first order (within 14 days).'
        : 'Keeps going after an order, so first-time customers get the whole series.',
    );
  }
  if (def.nodes.some((n) => n.type === 'send_whatsapp' && n.config.template_key === 'order_shipped_partial'))
    notes.push('When an order ships in more than one parcel, each parcel gets its own message naming the items in it.');
  return notes;
}

function slotsOf(def: JourneyDefinition): Array<Omit<SetupSlot, 'suggestedTemplateId'>> {
  const out = new Map<string, Omit<SetupSlot, 'suggestedTemplateId'>>();
  for (const n of orderedNodes(def)) {
    if (n.type !== 'send_whatsapp') continue;
    const key = String(n.config.template_key ?? '');
    const codeKey = typeof n.config.code_template_key === 'string' ? n.config.code_template_key : null;
    const three: SlotNeed[] = n.config.variant === 'three' ? ['three'] : n.config.prepaid_variant === 'offer' ? ['offer'] : n.config.prepaid_variant === 'plain' ? ['plain'] : [];
    const payloads = (n.config.button_payloads ?? {}) as Record<string, string>;
    const buttons = Object.keys(payloads)
      .sort((a, b) => Number(a) - Number(b))
      .map((i) => BUTTON_LABELS[payloads[i]!] ?? payloads[i]!);
    const label = SESSION_LABELS[key] ?? n.label ?? NODE_TYPE_LABELS[n.type]!;
    if (key && !out.has(key))
      out.set(key, {
        key,
        kind: key.startsWith('session:') ? 'session' : 'template',
        stepLabel: label,
        buttons,
        defaultText: DEFAULT_SESSION_TEXT[key] ?? '',
        needs: codeKey ? [...three, 'no_code'] : three,
      });
    if (codeKey && !out.has(codeKey))
      out.set(codeKey, { key: codeKey, kind: 'template', stepLabel: `${label}, with the welcome code`, buttons, defaultText: '', needs: [...three, 'code'] });
  }
  return [...out.values()];
}

/** A welcome code as the merchant created it in Shopify: letters, digits, - and _. */
export const WELCOME_CODE_PATTERN = /^[A-Za-z0-9_-]{3,30}$/;

function cleanWelcomeCode(raw: string | null | undefined): string | null {
  const code = (raw ?? '').trim();
  if (!code) return null;
  if (!WELCOME_CODE_PATTERN.test(code))
    throw new JourneyError('invalid', 'Enter the code exactly as it is in Shopify: 3 to 30 letters, digits, - or _.');
  return code;
}

async function saveWelcomeCode(db: Queryable, actor: Actor, code: string | null) {
  await db.query(
    `insert into workspace_settings (workspace_id, welcome_code, updated_by) values ($1, $2, $3)
     on conflict (workspace_id) do update set welcome_code = excluded.welcome_code, updated_by = excluded.updated_by, updated_at = now()`,
    [actor.workspaceId, code, actor.userId],
  );
}

/**
 * Remove steps from a straight run of the graph, joining each removed step's way in to its
 * way out (used for the one-message welcome).
 */
function dropSteps(def: JourneyDefinition, drop: (n: JourneyDefinition['nodes'][number]) => boolean) {
  for (const n of def.nodes.filter(drop)) {
    const ins = def.edges.filter((x) => x.to === n.id);
    const outs = def.edges.filter((x) => x.from === n.id);
    def.edges = def.edges.filter((x) => x.to !== n.id && x.from !== n.id);
    for (const i of ins) for (const o of outs) def.edges.push({ ...i, to: o.to });
    def.nodes = def.nodes.filter((x) => x.id !== n.id);
  }
}

export async function templateOptions(db: Queryable): Promise<TemplateOption[]> {
  const r = await db.query<{ id: string; name: string; language: string; category: string; status: string; components: Array<{ type: string; format?: string; buttons?: Array<{ type: string; text: string }> }> }>(
    `select t.id, t.name, t.language, t.category, t.status, v.components
       from templates t join template_versions v on v.id = t.current_version_id
      where t.channel = 'whatsapp' and t.status <> 'disabled'
      order by (t.status = 'approved') desc, t.name`,
  );
  return r.rows.map((t) => ({
    id: t.id,
    name: t.name,
    language: t.language,
    category: t.category,
    status: t.status,
    quickReplies: (t.components.find((c) => c.type === 'BUTTONS')?.buttons ?? []).map((b) => (b.type === 'QUICK_REPLY' ? b.text : '')),
    ...headerTypeOf(t.components),
  }));
}

function headerTypeOf(components: Array<{ type: string; format?: string }>): { headerType?: string } {
  const f = components.find((c) => c.type === 'HEADER')?.format?.toLowerCase();
  return f === 'image' || f === 'video' || f === 'document' ? { headerType: f } : {};
}

export async function playbookSetup(pool: Pool, actor: Actor, key: string): Promise<PlaybookSetup> {
  assertCan(actor.role, 'journeys.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const p = await loadPlaybook(db, key);
    const templates = await templateOptions(db);
    return {
      key: p.key,
      name: p.name,
      description: p.description,
      trigger: TRIGGER_LABELS[p.trigger_type] ?? p.trigger_type,
      slots: slotsOf(p.default_definition).map((s) => ({
        ...s,
        suggestedTemplateId: s.kind === 'template' ? (templates.find((t) => t.name === s.key)?.id ?? null) : null,
      })),
      templates,
      notes: installNotes(p.default_definition).map((n) =>
        // The timing is chosen on the setup form, so the note does not assume one.
        n.startsWith('Sent 15 minutes after a cash-on-delivery order')
          ? `Sent right after the customer confirms, or 15 minutes after the order (you choose below), for cash-on-delivery orders of ₹${PREPAID_MIN_ORDER} or more, unless the order is cancelled or already paid.`
          : n,
      ),
      asksAboutImports: p.trigger_type === 'marketing_consent_granted',
      asksEventName: p.trigger_type === 'api_event',
      welcome: p.default_definition.nodes.some((n) => n.config.code_template_key || n.config.variant)
        ? { currentCode: (await db.query<{ welcome_code: string | null }>(`select welcome_code from workspace_settings limit 1`)).rows[0]?.welcome_code ?? null }
        : null,
      prepaid: p.default_definition.nodes.some(isPaymentLinkStep) ? await savedPrepaidDiscount(db) : null,
      prepaidTiming: p.default_definition.nodes.some(isPaymentLinkStep) ? { codConfirmation: await hasCodConfirmation(db) } : null,
    };
  });
}

/**
 * Starter content for the playbook's WhatsApp templates, created as drafts named after the
 * template keys so setup can pick them up. The merchant reviews and submits them as usual.
 */
export function starterTemplates(linkBase: string): Record<string, TemplateDraft> {
  const cartButton = (text: string) => ({ type: 'url' as const, text, url: `${linkBase}/l/{{1}}` });
  const link = { sample: 'Ab12Cd34Ef', binding: 'checkout.recovery_url' as const };
  const name = { sample: 'Asha', binding: 'contact.first_name' as const, fallback: 'there' };
  const base = { header: { type: 'none' as const }, language: 'en', footer: '' };
  return {
    cart_reminder_1: {
      ...base,
      name: 'cart_reminder_1',
      category: 'marketing',
      body: 'Hi {{1}}, you left {{2}} in your cart. It is still saved for you. Tap below to finish your order.',
      footer: 'Reply STOP to opt out',
      buttons: [cartButton('Finish my order')],
      variables: { 'body.1': name, 'body.2': { sample: 'Masala chai', binding: 'checkout.first_item', fallback: 'your items' }, 'button.0.1': link },
    },
    cart_reminder_2_offer: {
      ...base,
      name: 'cart_reminder_2_offer',
      category: 'marketing',
      body: 'Hi {{1}}, your cart of {{2}} is waiting. Complete your order before it sells out.',
      footer: 'Reply STOP to opt out',
      buttons: [cartButton('Go to my cart')],
      variables: { 'body.1': name, 'body.2': { sample: '₹1,299', binding: 'checkout.total', fallback: 'items' }, 'button.0.1': link },
    },
    cart_reminder_3_last: {
      ...base,
      name: 'cart_reminder_3_last',
      category: 'marketing',
      body: 'Last reminder, {{1}}: we can only hold your cart a little longer.',
      footer: 'Reply STOP to opt out',
      buttons: [cartButton('Finish my order')],
      variables: { 'body.1': name, 'button.0.1': link },
    },
    browse_reminder: {
      ...base,
      name: 'browse_reminder',
      category: 'marketing',
      body: 'Hi {{1}}, still thinking about {{2}}? It is waiting for you in our store. Tap below to take another look.',
      footer: 'Reply STOP to opt out',
      buttons: [{ type: 'url', text: 'See it again', url: `${linkBase}/l/{{1}}` }],
      variables: {
        'body.1': name,
        'body.2': { sample: 'Masala chai', binding: 'product.title', fallback: 'the product you viewed' },
        'button.0.1': { sample: 'Ab12Cd34Ef', binding: 'product.url' },
      },
    },
    back_in_stock_alert: {
      ...base,
      name: 'back_in_stock_alert',
      category: 'marketing',
      body: 'Good news {{1}}! {{2}} is back in stock 🎉 It sold out fast last time, so grab yours while it lasts.',
      footer: 'Reply STOP to opt out',
      buttons: [{ type: 'url', text: 'Shop now', url: `${linkBase}/l/{{1}}` }],
      variables: {
        'body.1': name,
        'body.2': { sample: 'Masala chai (250 g)', binding: 'product.title', fallback: 'A product you wanted' },
        'button.0.1': { sample: 'Ab12Cd34Ef', binding: 'product.url' },
      },
    },
    price_drop_alert: {
      ...base,
      name: 'price_drop_alert',
      category: 'marketing',
      body: 'Hi {{1}}, {{2}} just got cheaper: now {{3}} (was {{4}}). Tap below before the price changes.',
      footer: 'Reply STOP to opt out',
      buttons: [{ type: 'url', text: 'See the new price', url: `${linkBase}/l/{{1}}` }],
      variables: {
        'body.1': name,
        'body.2': { sample: 'Masala chai (250 g)', binding: 'product.title', fallback: 'a product you liked' },
        'body.3': { sample: '₹299', binding: 'product.price', fallback: 'lower' },
        'body.4': { sample: '₹349', binding: 'product.old_price', fallback: 'more' },
        'button.0.1': { sample: 'Ab12Cd34Ef', binding: 'product.url' },
      },
    },
    birthday_wish: {
      ...base,
      name: 'birthday_wish',
      category: 'marketing',
      body: 'Happy birthday {{1}}! 🎂 Everyone at {{2}} wishes you a wonderful year. Here is a gift for you: use code {{3}} this week.',
      footer: 'Reply STOP to opt out',
      buttons: [],
      variables: {
        'body.1': name,
        'body.2': { sample: 'Chai Co', binding: 'shop.name' },
        'body.3': { sample: 'BDAY15', binding: 'static', fallback: 'BDAY15' },
      },
    },
    custom_event_message: {
      ...base,
      name: 'custom_event_message',
      category: 'utility',
      body: 'Hi {{1}}, an update on your account with {{2}}: {{3}} Reply here if you have any questions.',
      buttons: [],
      variables: {
        'body.1': name,
        'body.2': { sample: 'Chai Co', binding: 'shop.name' },
        'body.3': { sample: 'you are now a Gold member.', binding: 'static', fallback: 'please check your account.' },
      },
    },
    // Loyalty (Nector, Settings → Loyalty): values come from the webhook that started the journey.
    loyalty_points_earned: {
      ...base,
      name: 'loyalty_points_earned',
      category: 'utility',
      body: 'Hi {{1}}, you just earned {{2}} points at {{3}}. Your balance is now {{4}} points. Use them on your next order.',
      buttons: [],
      variables: {
        'body.1': name,
        'body.2': { sample: '50', binding: 'loyalty.points' },
        'body.3': { sample: 'Chai Co', binding: 'shop.name' },
        'body.4': { sample: '1,250', binding: 'loyalty.balance', fallback: 'updated' },
      },
    },
    loyalty_points_expiring: {
      ...base,
      name: 'loyalty_points_expiring',
      category: 'marketing',
      body: 'Hi {{1}}, {{2}} of your points at {{3}} expire on {{4}}. Use them on an order before then so they do not go to waste.',
      footer: 'Reply STOP to opt out',
      buttons: [],
      variables: {
        'body.1': name,
        'body.2': { sample: '200', binding: 'loyalty.points' },
        'body.3': { sample: 'Chai Co', binding: 'shop.name' },
        'body.4': { sample: '31 Dec 2026', binding: 'loyalty.expires_on', fallback: 'soon' },
      },
    },
    loyalty_coupon_issued: {
      ...base,
      name: 'loyalty_coupon_issued',
      category: 'marketing',
      body: 'Hi {{1}}, here is your reward from {{2}}: use code {{3}} at checkout. 🎁',
      footer: 'Reply STOP to opt out',
      buttons: [],
      variables: {
        'body.1': name,
        'body.2': { sample: 'Chai Co', binding: 'shop.name' },
        'body.3': { sample: 'TWOOFF', binding: 'loyalty.coupon_code' },
      },
    },
    loyalty_tier_up: {
      ...base,
      name: 'loyalty_tier_up',
      category: 'utility',
      body: 'Congratulations {{1}}! You are now a {{2}} member at {{3}}. Your new benefits apply from your next order.',
      buttons: [],
      variables: {
        'body.1': name,
        'body.2': { sample: 'Gold', binding: 'loyalty.tier' },
        'body.3': { sample: 'Chai Co', binding: 'shop.name' },
      },
    },
    loyalty_referral_reward: {
      ...base,
      name: 'loyalty_referral_reward',
      category: 'utility',
      body: 'Thank you {{1}}! A friend you referred just ordered from {{2}}. Your reward: {{3}}. Share your link again: {{4}} to earn more.',
      buttons: [],
      variables: {
        'body.1': name,
        'body.2': { sample: 'Chai Co', binding: 'shop.name' },
        'body.3': { sample: 'NECREF1', binding: 'loyalty.coupon_code', fallback: 'points in your account' },
        'body.4': { sample: 'https://chai.example/r/PRIYA10', binding: 'loyalty.referral_link', fallback: 'ask us for your link' },
      },
    },
    ndr_delivery_failed: {
      ...base,
      name: 'ndr_delivery_failed',
      category: 'utility',
      body: 'Hi {{1}}, {{2}} could not deliver your order {{3}} today ({{4}}). Reply to this message with a good time or an updated address and we will arrange another attempt.',
      buttons: [],
      variables: {
        'body.1': name,
        'body.2': { sample: 'Delhivery', binding: 'delivery.courier', fallback: 'the courier' },
        'body.3': { sample: '#1042', binding: 'order.name' },
        'body.4': { sample: 'Customer not available', binding: 'delivery.reason', fallback: 'no one was available' },
      },
    },
    review_thank_you: {
      ...base,
      name: 'review_thank_you',
      category: 'marketing',
      body: 'Thank you for reviewing {{1}}, {{2}}! It means a lot to our small team at {{3}}. We hope to see you again soon.',
      buttons: [],
      variables: {
        'body.1': { sample: 'Masala Chai', binding: 'review.product', fallback: 'your order' },
        'body.2': name,
        'body.3': { sample: 'Chai Co', binding: 'shop.name' },
      },
    },
    churn_rescue: {
      ...base,
      name: 'churn_rescue',
      category: 'marketing',
      body: 'Hi {{1}}, it has been a while! We miss you at {{2}}. Here is a little something to welcome you back: use code {{3}} on your next order.',
      footer: 'Reply STOP to opt out',
      buttons: [],
      variables: {
        'body.1': name,
        'body.2': { sample: 'Chai Co', binding: 'shop.name' },
        'body.3': { sample: 'COMEBACK10', binding: 'shop.welcome_code', fallback: 'COMEBACK10' },
      },
    },
    order_due_reminder: {
      ...base,
      name: 'order_due_reminder',
      category: 'marketing',
      body: 'Hi {{1}}, running low on {{2}}? Reply to this message or visit {{3}} to reorder in a few taps.',
      footer: 'Reply STOP to opt out',
      buttons: [],
      variables: {
        'body.1': name,
        'body.2': { sample: 'Masala Chai', binding: 'prediction.last_product', fallback: 'your favourites' },
        'body.3': { sample: 'Chai Co', binding: 'shop.name' },
      },
    },
    ticket_opened: {
      ...base,
      name: 'ticket_opened',
      category: 'utility',
      body: 'Hi {{1}}, we have opened support ticket {{2}} about "{{3}}". Our team will get back to you soon; you can reply here to add anything.',
      buttons: [],
      variables: {
        'body.1': name,
        'body.2': { sample: '#4821', binding: 'ticket.number' },
        'body.3': { sample: 'Order not delivered', binding: 'ticket.subject', fallback: 'your request' },
      },
    },
    ticket_resolved_csat: {
      ...base,
      name: 'ticket_resolved_csat',
      category: 'utility',
      body: 'Hi {{1}}, your support ticket {{2}} has been resolved. How did we do?',
      buttons: [
        { type: 'quick_reply', text: 'Great' },
        { type: 'quick_reply', text: 'Okay' },
        { type: 'quick_reply', text: 'Not happy' },
      ],
      variables: {
        'body.1': name,
        'body.2': { sample: '#4821', binding: 'ticket.number' },
      },
    },
    review_low_rating: {
      ...base,
      name: 'review_low_rating',
      category: 'utility',
      body: 'Hi {{1}}, we are sorry {{2}} did not meet your expectations. Please reply here and tell us what went wrong so we can make it right.',
      buttons: [],
      variables: {
        'body.1': name,
        'body.2': { sample: 'Masala Chai', binding: 'review.product', fallback: 'your order' },
      },
    },
    cod_confirm: {
      ...base,
      name: 'cod_confirm',
      category: 'utility',
      body: 'Hi {{1}}, thank you for your order {{2}} of {{3}}, to be paid on delivery. Please confirm so we can ship it.',
      buttons: [
        { type: 'quick_reply', text: 'Confirm order' },
        { type: 'quick_reply', text: 'Cancel order' },
        { type: 'quick_reply', text: 'Change address' },
      ],
      variables: {
        'body.1': name,
        'body.2': { sample: '#1001', binding: 'order.name' },
        'body.3': { sample: '₹999', binding: 'order.total' },
      },
    },
    cod_confirm_reminder: {
      ...base,
      name: 'cod_confirm_reminder',
      category: 'utility',
      body: 'Reminder: your cash-on-delivery order {{1}} is waiting for your confirmation before we can ship it.',
      buttons: [
        { type: 'quick_reply', text: 'Confirm order' },
        { type: 'quick_reply', text: 'Cancel order' },
        { type: 'quick_reply', text: 'Change address' },
      ],
      variables: { 'body.1': { sample: '#1001', binding: 'order.name' } },
    },
    welcome_offer: {
      ...base,
      name: 'welcome_offer',
      category: 'marketing',
      body: 'Hi {{1}}, welcome to {{2}}! Thank you for subscribing. Tap below to see what is new in the store.',
      footer: 'Reply STOP to opt out',
      buttons: [{ type: 'url', text: 'Shop now', url: `${linkBase}/l/{{1}}` }],
      variables: {
        'body.1': name,
        'body.2': { sample: 'Chai Co', binding: 'shop.name' },
        'button.0.1': { sample: 'Ab12Cd34Ef', binding: 'link.tracked' },
      },
    },
    welcome_code_offer: {
      ...base,
      name: 'welcome_code_offer',
      category: 'marketing',
      body: 'Hi {{1}}, welcome to {{2}}! Thank you for subscribing. As a welcome gift, use code {{3}} on your first order. Tap below to start shopping.',
      footer: 'Reply STOP to opt out',
      buttons: [{ type: 'url', text: 'Shop now', url: `${linkBase}/l/{{1}}` }],
      variables: {
        'body.1': name,
        'body.2': { sample: 'Chai Co', binding: 'shop.name' },
        'body.3': { sample: 'WELCOME10', binding: 'shop.welcome_code' },
        'button.0.1': { sample: 'Ab12Cd34Ef', binding: 'link.tracked' },
      },
    },
    welcome_bestsellers: {
      ...base,
      name: 'welcome_bestsellers',
      category: 'marketing',
      body: 'Hi {{1}}, here is what customers at {{2}} keep coming back for. Tap below to see our bestsellers.',
      footer: 'Reply STOP to opt out',
      buttons: [{ type: 'url', text: 'See bestsellers', url: `${linkBase}/l/{{1}}` }],
      variables: {
        'body.1': name,
        'body.2': { sample: 'Chai Co', binding: 'shop.name' },
        'button.0.1': { sample: 'Ab12Cd34Ef', binding: 'link.tracked' },
      },
    },
    welcome_reminder: {
      ...base,
      name: 'welcome_reminder',
      category: 'marketing',
      body: 'Hi {{1}}, still deciding? New arrivals at {{2}} are waiting for you. Tap below to have a look.',
      footer: 'Reply STOP to opt out',
      buttons: [{ type: 'url', text: 'Shop now', url: `${linkBase}/l/{{1}}` }],
      variables: {
        'body.1': name,
        'body.2': { sample: 'Chai Co', binding: 'shop.name' },
        'button.0.1': { sample: 'Ab12Cd34Ef', binding: 'link.tracked' },
      },
    },
    welcome_reminder_code: {
      ...base,
      name: 'welcome_reminder_code',
      category: 'marketing',
      body: 'Hi {{1}}, a reminder from {{2}}: your welcome code {{3}} still works on your first order. Tap below to use it.',
      footer: 'Reply STOP to opt out',
      buttons: [{ type: 'url', text: 'Shop now', url: `${linkBase}/l/{{1}}` }],
      variables: {
        'body.1': name,
        'body.2': { sample: 'Chai Co', binding: 'shop.name' },
        'body.3': { sample: 'WELCOME10', binding: 'shop.welcome_code' },
        'button.0.1': { sample: 'Ab12Cd34Ef', binding: 'link.tracked' },
      },
    },
    order_shipped: {
      ...base,
      name: 'order_shipped',
      category: 'utility',
      body: 'Hi {{1}}, your order {{2}} has shipped with {{3}}. Tap below to track it.',
      buttons: [{ type: 'url', text: 'Track my order', url: `${linkBase}/l/{{1}}` }],
      variables: {
        'body.1': name,
        'body.2': { sample: '#1001', binding: 'order.name' },
        'body.3': { sample: 'Delhivery', binding: 'order.courier', fallback: 'our courier' },
        'button.0.1': { sample: 'Ab12Cd34Ef', binding: 'order.tracking_url' },
      },
    },
    order_shipped_partial: {
      ...base,
      name: 'order_shipped_partial',
      category: 'utility',
      body: 'Hi {{1}}, a parcel from your order {{2}} has shipped with {{3}}. It has {{4}}. Tap below to track this parcel.',
      buttons: [{ type: 'url', text: 'Track this parcel', url: `${linkBase}/l/{{1}}` }],
      variables: {
        'body.1': name,
        'body.2': { sample: '#1001', binding: 'order.name' },
        'body.3': { sample: 'Delhivery', binding: 'order.courier', fallback: 'our courier' },
        'body.4': { sample: 'Cotton kurta ×1', binding: 'fulfillment.items', fallback: 'some of your items' },
        'button.0.1': { sample: 'Ab12Cd34Ef', binding: 'order.tracking_url' },
      },
    },
    out_for_delivery: {
      ...base,
      name: 'out_for_delivery',
      category: 'utility',
      body: 'Hi {{1}}, your order {{2}} is out for delivery today. Please keep your phone with you.',
      buttons: [],
      variables: { 'body.1': name, 'body.2': { sample: '#1001', binding: 'order.name' } },
    },
    order_delivered: {
      ...base,
      name: 'order_delivered',
      category: 'utility',
      body: 'Hi {{1}}, your order {{2}} has been delivered. If anything is wrong, reply to this message.',
      buttons: [],
      variables: { 'body.1': name, 'body.2': { sample: '#1001', binding: 'order.name' } },
    },
    order_confirmed: {
      ...base,
      name: 'order_confirmed',
      category: 'utility',
      body: 'Hi {{1}}, thank you for your order {{2}} of {{3}}. We are getting it ready and will message you when it ships.',
      buttons: [{ type: 'url', text: 'View order', url: `${linkBase}/l/{{1}}` }],
      variables: {
        'body.1': name,
        'body.2': { sample: '#1001', binding: 'order.name' },
        'body.3': { sample: '₹999', binding: 'order.total' },
        'button.0.1': { sample: 'Ab12Cd34Ef', binding: 'link.tracked' },
      },
    },
    missed_call_followup: {
      ...base,
      name: 'missed_call_followup',
      category: 'utility',
      body: 'Hi {{1}}, sorry we missed your call. Reply here with how we can help and our team will get back to you, or call us again in a while. Thank you!',
      buttons: [],
      variables: { 'body.1': name },
    },
    cod_address_check: {
      ...base,
      name: 'cod_address_check',
      category: 'utility',
      body: 'Hi {{1}}, thanks for your order {{2}}! So that the courier can find you without delay, please reply to this message with {{3}}. Thank you!',
      buttons: [],
      variables: {
        'body.1': name,
        'body.2': { sample: '#1001', binding: 'order.name' },
        'body.3': { sample: 'your house or flat number and pincode', binding: 'order.address_ask', fallback: 'your full address with a landmark' },
      },
    },
    cod_to_prepaid_link: {
      ...base,
      name: 'cod_to_prepaid_link',
      category: 'utility',
      body: 'Hi {{1}}, your order {{2}} is set for cash on delivery. If you would rather pay {{3}} online now, tap below. Your order ships the same way either way.',
      buttons: [{ type: 'url', text: 'Pay online', url: `${linkBase}/l/{{1}}` }],
      variables: {
        'body.1': name,
        'body.2': { sample: '#1001', binding: 'order.name' },
        'body.3': { sample: '₹999', binding: 'payment.amount' },
        'button.0.1': { sample: 'Ab12Cd34Ef', binding: 'payment.url' },
      },
    },
    cod_to_prepaid_link_offer: {
      ...base,
      name: 'cod_to_prepaid_link_offer',
      category: 'marketing',
      body: 'Hi {{1}}, pay for your order {{2}} online now and save {{3}}: you pay {{4}} instead of cash on delivery. Tap below to pay.',
      footer: 'Reply STOP to opt out',
      buttons: [{ type: 'url', text: 'Pay online and save', url: `${linkBase}/l/{{1}}` }],
      variables: {
        'body.1': name,
        'body.2': { sample: '#1001', binding: 'order.name' },
        'body.3': { sample: '₹50', binding: 'payment.saving' },
        'body.4': { sample: '₹949', binding: 'payment.amount' },
        'button.0.1': { sample: 'Ab12Cd34Ef', binding: 'payment.url' },
      },
    },
    cod_to_prepaid_paid: {
      ...base,
      name: 'cod_to_prepaid_paid',
      category: 'utility',
      body: 'Hi {{1}}, thank you! We have received your payment of {{2}} for order {{3}}. Nothing to pay on delivery: your order ships as usual.',
      buttons: [],
      variables: {
        'body.1': name,
        'body.2': { sample: '₹949', binding: 'payment.amount' },
        'body.3': { sample: '#1001', binding: 'order.name' },
      },
    },
    order_cancelled: {
      ...base,
      name: 'order_cancelled',
      category: 'utility',
      body: 'Hi {{1}}, your order {{2}} has been cancelled. If you paid online, the refund goes back to your original payment method. Questions? Reply to this message.',
      buttons: [],
      variables: { 'body.1': name, 'body.2': { sample: '#1001', binding: 'order.name' } },
    },
  };
}

/**
 * Create the playbook's missing WhatsApp templates from the starter content, as drafts.
 * Returns the ids of every playbook template that is still a draft (new or existing), so the
 * caller can submit them for approval.
 */
export async function createStarterTemplates(pool: Pool, actor: Actor, key: string, linkBase: string): Promise<{ created: number; drafts: string[] }> {
  assertCan(actor.role, 'templates.write');
  const keys = await withWorkspace(pool, ctx(actor), async (db) => slotsOf((await loadPlaybook(db, key)).default_definition).filter((s) => s.kind === 'template').map((s) => s.key));
  const starters = starterTemplates(linkBase);
  let created = 0;
  for (const k of keys) {
    // Playbook-specific content first, then the template library (review, win-back and so on).
    const draft = starters[k] ?? libraryDraft(k, linkBase);
    if (!draft) continue;
    const exists = await withWorkspace(pool, ctx(actor), async (db) =>
      (await db.query(`select 1 from templates where channel = 'whatsapp' and name = $1 and language = $2`, [k, draft.language])).rowCount,
    );
    if (exists) continue;
    const { id } = await createTemplate(pool, actor, { name: k, category: draft.category, language: draft.language });
    await saveTemplate(pool, actor, id, draft);
    created++;
  }
  const drafts = await withWorkspace(pool, ctx(actor), async (db) =>
    (
      await db.query<{ id: string }>(`select id from templates where channel = 'whatsapp' and name = any($1::text[]) and status = 'draft'`, [keys])
    ).rows.map((r) => r.id),
  );
  return { created, drafts };
}

// ---------------------------------------------------------------------------
// Install, list, detail, status
// ---------------------------------------------------------------------------
export interface InstallInput {
  name?: string;
  /** Playbook template key → workspace template id. */
  templates: Record<string, string>;
  /** Session message key → text. Missing keys use the default text. */
  sessionTexts?: Record<string, string>;
  /** Welcome journeys: also welcome contacts imported from a file (off by default). */
  includeImported?: boolean;
  /** Welcome journeys: three messages (day 0, 2, 5; the default) or one. */
  messages?: 1 | 3;
  /** Welcome journeys: the merchant's Shopify discount code; empty for none. */
  welcomeCode?: string | null;
  /** Welcome journeys: keep sending after their first order (the default stops the series). */
  continueAfterOrder?: boolean;
  /**
   * COD-to-prepaid: offer right after the customer confirms in the COD confirmation journey
   * (`after_confirm`), or 15 minutes after the order (`standalone`, the default here).
   */
  prepaidTiming?: PrepaidTiming;
  /** COD-to-prepaid: the discount for paying online (default none). */
  prepaid?: Partial<PrepaidDiscount>;
  /** Custom event (API): the event name that starts the journey, e.g. "loyalty.tier_upgraded". */
  eventName?: string;
}

/**
 * Keep one branch of the COD-to-prepaid journey: the offer (a discount, marketing template) or
 * the plain link (utility template). The other branch and the check that chose between them go.
 */
function keepPrepaidVariant(def: JourneyDefinition, keep: 'offer' | 'plain') {
  const gone = new Set(def.nodes.filter((n) => n.config.prepaid_variant && n.config.prepaid_variant !== keep).map((n) => n.id));
  def.nodes = def.nodes.filter((n) => !gone.has(n.id));
  def.edges = def.edges.filter((e) => !gone.has(e.from) && !gone.has(e.to));
  const chooser = (n: JourneyNode) => n.type === 'condition' && JSON.stringify(n.config.if ?? {}).includes('prepaid_discount_kind');
  const ids = new Set(def.nodes.filter(chooser).map((n) => n.id));
  for (const e of def.edges) if (ids.has(e.from)) delete e.port;
  dropSteps(def, chooser);
  for (const n of def.nodes) delete n.config.prepaid_variant;
}

/**
 * The journey a playbook gives for these setup choices. Shared by setup and by playbook updates,
 * so an update is built exactly as a fresh setup with the same answers would be.
 */
export async function buildFromPlaybook(
  db: Queryable,
  p: { trigger_type: string; default_definition: JourneyDefinition },
  input: InstallInput,
  allowMissing = false,
): Promise<{ def: JourneyDefinition; welcomeCode: string | null; prepaid: PrepaidDiscount | null }> {
  const def = structuredClone(p.default_definition);
  const options = await templateOptions(db);
  let welcomeCode: string | null = null;
  let prepaid: PrepaidDiscount | null = null;
  if (def.nodes.some((n) => n.config.code_template_key || n.config.variant)) {
    if (input.messages === 1) dropSteps(def, (n) => n.config.variant === 'three');
    const code = cleanWelcomeCode(input.welcomeCode);
    for (const n of def.nodes) {
      if (code && typeof n.config.code_template_key === 'string') {
        n.config.template_key = n.config.code_template_key;
        n.config.uses_welcome_code = true;
      }
      delete n.config.code_template_key;
      delete n.config.variant;
    }
    welcomeCode = code;
    if (input.continueAfterOrder) def.goals = [];
  }
  if (def.nodes.some(isPaymentLinkStep)) {
    const discount = cleanPrepaidDiscount(input.prepaid);
    keepPrepaidVariant(def, discount.kind === 'none' ? 'plain' : 'offer');
    if (input.prepaidTiming === 'after_confirm') {
      // Straight after the confirmation, in the same conversation (doc 03 F-11C, AC-11C-01).
      def.trigger.type = 'order_cod_confirmed';
      dropSteps(def, (n) => n.config.prepaid_timing === 'standalone');
    }
    for (const n of def.nodes) delete n.config.prepaid_timing;
    prepaid = discount;
  }
  if (def.trigger.type === 'api_event') {
    const name = String(input.eventName ?? '').trim();
    if (!API_EVENT_NAME_RE.test(name))
      throw new JourneyError('invalid', 'Type the event name your system sends: lowercase letters, digits, _ or . (for example loyalty.tier_upgraded).');
    const taken = await db.query(
      `select 1 from journeys where trigger_type = 'api_event' and status <> 'archived'
          and trigger_filter @> jsonb_build_object('rules', jsonb_build_array(jsonb_build_object('field', 'event.name', 'value', $1::text)))`,
      [name],
    );
    if (taken.rowCount) throw new JourneyError('exists', `A journey already starts on "${name}". Open it from the journeys list.`);
    def.trigger.filters = { op: 'and', rules: [{ field: 'event.name', operator: 'eq', value: name }] };
  }
  for (const n of def.nodes) {
    if (n.type !== 'send_whatsapp') continue;
    const tk = String(n.config.template_key ?? '');
    if (tk.startsWith('session:')) {
      const text = (input.sessionTexts?.[tk] ?? DEFAULT_SESSION_TEXT[tk] ?? '').trim();
      if (!text || text.length > 1000) throw new JourneyError('invalid', `Write the message for "${n.label ?? n.id}" (up to 1,000 characters).`);
      n.config.session_text = text;
    } else {
      const id = input.templates[tk];
      if (allowMissing && id === undefined) continue;
      if (!isUuid(id) || !options.some((o) => o.id === id))
        throw new JourneyError('invalid', `Choose a WhatsApp template for "${n.label ?? SESSION_LABELS[tk] ?? n.id}".`);
      n.config.template_id = id;
    }
  }
  if (p.trigger_type === 'marketing_consent_granted' && !input.includeImported) {
    // Importing an old list must not set off a welcome blast (AC-11D-03).
    const skip = { field: 'event.source', operator: 'not_in' as const, value: IMPORT_CONSENT_SOURCES };
    def.trigger.filters = def.trigger.filters?.rules?.length ? { op: 'and', rules: [def.trigger.filters, skip] } : { op: 'and', rules: [skip] };
  }
  return { def, welcomeCode, prepaid };
}

export async function installPlaybook(pool: Pool, actor: Actor, key: string, input: InstallInput): Promise<string> {
  assertCan(actor.role, 'playbooks.install');
  assertCan(actor.role, 'journeys.write');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const p = await loadPlaybook(db, key);
    if (!REPEATABLE_PLAYBOOKS.includes(key)) {
      const existing = await db.query(`select 1 from journeys where playbook_key = $1 and status <> 'archived'`, [key]);
      if (existing.rowCount) throw new JourneyError('exists', 'This playbook is already set up. Open it from the journeys list.');
    }
    const { def, welcomeCode, prepaid } = await buildFromPlaybook(db, p, input);
    if (def.trigger.type === 'order_cod_confirmed' && !(await hasCodConfirmation(db)))
      throw new JourneyError('invalid', 'Set up the COD confirmation journey first, or send the offer 15 minutes after the order.');
    if (welcomeCode) await saveWelcomeCode(db, actor, welcomeCode);
    if (prepaid) await savePrepaidDiscount(db, actor, prepaid);
    const fallbackName = def.trigger.type === 'api_event' ? `Custom event: ${String(input.eventName).trim()}` : p.name;
    // The setup form fills in the playbook name: for a custom event, the event name says more.
    const given = input.name?.trim() === p.name && def.trigger.type === 'api_event' ? '' : input.name;
    const name = (given || fallbackName).trim().replace(/\s+/g, ' ').slice(0, 120) || fallbackName;
    const j = await db.query<{ id: string }>(
      `insert into journeys (workspace_id, name, status, trigger_type, trigger_filter, playbook_key, playbook_version, reentry_policy, created_by, install_notes)
       values ($1, $2, 'draft', $3, $4, $5, $6, $7, $8, $9) returning id`,
      [actor.workspaceId, name, def.trigger.type, def.trigger.filters ?? {}, key, p.version, def.reentry ?? {}, actor.userId, installNotes(def)],
    );
    const id = j.rows[0]!.id;
    const body = JSON.stringify(def);
    await db.query(
      `insert into journey_versions (workspace_id, journey_id, version, definition, checksum) values ($1, $2, 1, $3::jsonb, $4)`,
      [actor.workspaceId, id, body, createHash('sha256').update(body).digest('hex')],
    );
    await journeyAudit(db, actor, 'journey.installed', id, { name, playbook: key });
    return id;
  });
}

/**
 * Change the welcome code the welcome messages quote (the merchant replaced it in Shopify). It
 * cannot be removed while a journey quotes it: those messages would have nothing to say.
 */
export async function setWelcomeCode(pool: Pool, actor: Actor, raw: string): Promise<string> {
  assertCan(actor.role, 'journeys.write');
  const code = cleanWelcomeCode(raw);
  if (!code) throw new JourneyError('invalid', 'Enter the welcome code. To stop using one, set up the welcome journey again without a code.');
  // workspace_settings changes are audited by its trigger.
  return withWorkspace(pool, ctx(actor), async (db) => {
    await saveWelcomeCode(db, actor, code);
    return code;
  });
}

/**
 * Change the discount for paying online. Switching between "no discount" and a discount needs
 * the journey set up again: the two use different WhatsApp templates (utility vs marketing).
 */
export async function setPrepaidDiscount(pool: Pool, actor: Actor, raw: Partial<PrepaidDiscount>): Promise<PrepaidDiscount> {
  assertCan(actor.role, 'journeys.write');
  const d = cleanPrepaidDiscount(raw);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const current = await savedPrepaidDiscount(db);
    if ((current.kind === 'none') !== (d.kind === 'none'))
      throw new JourneyError(
        'invalid',
        d.kind === 'none'
          ? 'To stop offering a discount, set up the journey again without one: it then uses the plain payment-link template.'
          : 'To start offering a discount, set up the journey again with one: it then uses the discount template.',
      );
    await savePrepaidDiscount(db, actor, d);
    return d;
  });
}

// ---------------------------------------------------------------------------
// Playbook updates (FR-PBK-008): offered on the journey page, applied only when asked
// ---------------------------------------------------------------------------
export interface PlaybookUpdate {
  fromVersion: number;
  toVersion: number;
  /** What changes for people who start after the update, in plain words. */
  changes: string[];
  /** Messages the new version adds, which need a template before the update can be applied. */
  needs: Array<{ key: string; label: string; suggestedTemplateId: string | null }>;
  templates: TemplateOption[];
}

/** The setup answers a journey was installed with, read back from its definition. */
async function choicesFrom(db: Queryable, current: JourneyDefinition, fresh: JourneyDefinition): Promise<InstallInput> {
  const templates: Record<string, string> = {};
  const sessionTexts: Record<string, string> = {};
  for (const n of current.nodes) {
    if (n.type !== 'send_whatsapp') continue;
    const tk = String(n.config.template_key ?? '');
    if (typeof n.config.session_text === 'string') sessionTexts[tk] = n.config.session_text;
    else if (isUuid(n.config.template_id)) templates[tk] = n.config.template_id;
  }
  const ids = new Set(current.nodes.map((n) => n.id));
  const three = fresh.nodes.filter((n) => n.config.variant === 'three');
  const hasRule = (g: unknown): boolean =>
    !!g && typeof g === 'object' &&
    (((g as { field?: string }).field === 'event.source' && (g as { operator?: string }).operator === 'not_in') ||
      ((g as { rules?: unknown[] }).rules ?? []).some(hasRule));
  const usesCode = current.nodes.some((n) => n.config.uses_welcome_code);
  return {
    templates,
    sessionTexts,
    messages: three.length && three.every((n) => !ids.has(n.id)) ? 1 : 3,
    welcomeCode: usesCode
      ? ((await db.query<{ welcome_code: string | null }>(`select welcome_code from workspace_settings limit 1`)).rows[0]?.welcome_code ?? null)
      : null,
    continueAfterOrder: !(current.goals ?? []).length && !!(fresh.goals ?? []).length,
    includeImported: !hasRule(current.trigger.filters),
    prepaid: fresh.nodes.some(isPaymentLinkStep) ? await savedPrepaidDiscount(db) : undefined,
    prepaidTiming: current.trigger.type === 'order_cod_confirmed' ? 'after_confirm' : 'standalone',
  };
}

interface UpdatePlan {
  journey: { id: string; name: string; status: JourneyStatus; playbook_key: string; playbook_version: number };
  playbook: Awaited<ReturnType<typeof loadPlaybook>>;
  current: { id: string; definition: JourneyDefinition; version: number };
  input: InstallInput;
  next: JourneyDefinition;
  changes: string[];
  missing: string[];
}

async function planUpdate(db: Queryable, journeyId: string, extraTemplates: Record<string, string> = {}, lock = false): Promise<UpdatePlan | null> {
  const j = await db.query<UpdatePlan['journey']>(
    `select id, name, status, playbook_key, playbook_version from journeys
      where id = $1 and status <> 'archived' and playbook_key is not null and playbook_version is not null${lock ? ' for update' : ''}`,
    [journeyId],
  );
  const journey = j.rows[0];
  if (!journey || !(INSTALLABLE_PLAYBOOKS as readonly string[]).includes(journey.playbook_key)) return null;
  const playbook = await loadPlaybook(db, journey.playbook_key).catch(() => null);
  if (!playbook || playbook.version <= journey.playbook_version) return null;
  const current = await latestVersion(db, journeyId);
  if (!current) return null;
  const chosen = await choicesFrom(db, current.definition, playbook.default_definition);
  const input = { ...chosen, templates: { ...chosen.templates, ...extraTemplates } };
  const { def: next } = await buildFromPlaybook(db, playbook, input, true);
  const missing = [
    ...new Set(
      next.nodes
        .filter((n) => n.type === 'send_whatsapp' && !n.config.session_text && !isUuid(n.config.template_id))
        .map((n) => String(n.config.template_key ?? '')),
    ),
  ];
  return { journey, playbook, current, input, next, changes: definitionChanges(current.definition, next), missing };
}

async function updateOffer(db: Queryable, journeyId: string): Promise<PlaybookUpdate | null> {
  const plan = await planUpdate(db, journeyId);
  if (!plan || !plan.changes.length) return null;
  const templates = await templateOptions(db);
  const labels = new Map(slotsOf(plan.playbook.default_definition).map((s) => [s.key, s.stepLabel]));
  return {
    fromVersion: plan.journey.playbook_version,
    toVersion: plan.playbook.version,
    changes: plan.changes,
    needs: plan.missing.map((key) => ({
      key,
      label: labels.get(key) ?? key,
      suggestedTemplateId: templates.find((t) => t.name === key)?.id ?? null,
    })),
    templates,
  };
}

/**
 * Apply the newer playbook version to a journey, keeping its setup answers. People already in
 * the journey finish on the version they started on; people who start afterwards get the new
 * one. A journey that is on goes live with the update straight away, so the update must pass the
 * same checks as turning it on.
 */
export async function applyPlaybookUpdate(pool: Pool, actor: Actor, journeyId: string, templates: Record<string, string> = {}): Promise<{ version: number }> {
  assertCan(actor.role, 'journeys.write');
  if (!isUuid(journeyId)) throw new JourneyError('not_found', 'Journey not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const plan = await planUpdate(db, journeyId, templates, true);
    if (!plan) throw new JourneyError('not_found', 'This journey is already on the latest version of its playbook.');
    if (plan.journey.status === 'active') assertCan(actor.role, 'journeys.publish');
    if (plan.missing.length) {
      const labels = new Map(slotsOf(plan.playbook.default_definition).map((s) => [s.key, s.stepLabel]));
      throw new JourneyError('invalid', `Choose a WhatsApp template for "${labels.get(plan.missing[0]!) ?? plan.missing[0]}".`);
    }
    const live = plan.journey.status === 'active';
    if (live) {
      const problems = await journeyProblems(db, plan.next);
      if (problems.length) throw new JourneyError('blocked', `The update cannot go live yet: ${problems[0]!.message} Pause the journey to apply it now and turn it on later.`);
    }
    const version = plan.current.version + 1;
    const body = JSON.stringify(plan.next);
    const v = await db.query<{ id: string }>(
      `insert into journey_versions (workspace_id, journey_id, version, definition, checksum, published_at, published_by)
       values ($1, $2, $3, $4::jsonb, $5, case when $6 then now() end, case when $6 then $7::uuid end) returning id`,
      [actor.workspaceId, journeyId, version, body, createHash('sha256').update(body).digest('hex'), live, actor.userId],
    );
    await db.query(
      `update journeys set playbook_version = $2, trigger_type = $3, trigger_filter = $4, reentry_policy = $5, install_notes = $6,
              active_version_id = case when status = 'active' then $7::uuid else active_version_id end, updated_at = now()
        where id = $1`,
      [journeyId, plan.playbook.version, plan.next.trigger.type, plan.next.trigger.filters ?? {}, plan.next.reentry ?? {}, installNotes(plan.next), v.rows[0]!.id],
    );
    await journeyAudit(db, actor, 'journey.playbook_updated', journeyId, {
      name: plan.journey.name,
      playbook: plan.journey.playbook_key,
      from_version: plan.journey.playbook_version,
      to_version: plan.playbook.version,
      changes: plan.changes,
    });
    return { version };
  });
}

export async function latestVersion(db: Queryable, journeyId: string) {
  const r = await db.query<{ id: string; definition: JourneyDefinition; version: number }>(
    `select id, definition, version from journey_versions where journey_id = $1 order by version desc limit 1`,
    [journeyId],
  );
  return r.rows[0] ?? null;
}

/** Everything that stops a journey from being turned on: structure, templates, channel. */
export async function journeyProblems(db: Queryable, def: JourneyDefinition): Promise<DefinitionProblem[]> {
  const problems = validateDefinition(def);
  const acc = await db.query(`select 1 from channel_accounts where channel = 'whatsapp' and status = 'active' limit 1`);
  if (!acc.rowCount) problems.push({ message: 'Connect a WhatsApp number first (Settings → Channels).' });
  if (def.trigger.type === 'order_cod_confirmed' && !(await hasCodConfirmation(db, true)))
    problems.push({ message: 'Turn on the COD confirmation journey first: this journey starts when customers confirm there.' });
  const smsIds = def.nodes
    .map((n) => (n.type === 'send_sms' ? n.config.sms_template_id : n.type === 'send_whatsapp' ? n.config.sms_fallback_template_id : null))
    .filter(isUuid);
  if (smsIds.length) {
    const sender = await db.query(`select 1 from channel_accounts where channel = 'sms' and status = 'active' limit 1`);
    if (!sender.rowCount) problems.push({ message: 'Connect an SMS provider first (Settings → Channels → SMS).' });
    const t = await db.query<{ id: string; name: string; dlt_template_id: string | null }>(
      `select id, name, dlt_template_id from sms_templates where id = any($1::uuid[]) and archived_at is null`,
      [smsIds],
    );
    for (const n of def.nodes) {
      const id = n.type === 'send_sms' ? n.config.sms_template_id : n.type === 'send_whatsapp' ? n.config.sms_fallback_template_id : null;
      if (!isUuid(id)) continue;
      const row = t.rows.find((x) => x.id === id);
      const label = n.label ?? n.id;
      if (!row) problems.push({ nodeId: n.id, message: `The SMS for "${label}" was deleted. Choose another.` });
      else if (!row.dlt_template_id) problems.push({ nodeId: n.id, message: `SMS ${row.name} for "${label}" has no DLT template id yet.` });
    }
  }
  // Files the steps send must still be there (and be the kind the step says).
  const fileOf = (n: JourneyNode) =>
    (n.type === 'send_media' ? n.config.media : n.type === 'send_buttons' || n.type === 'send_whatsapp' ? n.config.header_media : null) as StepMedia | null | undefined;
  const fileIds = def.nodes.map((n) => fileOf(n)?.file_id).filter(isUuid);
  if (fileIds.length) {
    const f = await db.query<{ id: string; kind: string }>(
      `select id, kind from media_files where id = any($1::uuid[]) and purpose = 'template' and status = 'stored'`,
      [fileIds],
    );
    for (const n of def.nodes) {
      const m = fileOf(n);
      if (!m || !isUuid(m.file_id)) continue;
      const row = f.rows.find((x) => x.id === m.file_id);
      if (!row || row.kind !== m.kind) problems.push({ nodeId: n.id, message: `The file for "${n.label ?? n.id}" was deleted. Choose another.` });
    }
  }
  for (const n of def.nodes) {
    if (n.type !== 'send_whatsapp' || n.config.session_text) continue;
    const label = n.label ?? SESSION_LABELS[String(n.config.template_key ?? '')] ?? n.id;
    const id = n.config.template_id;
    const t = isUuid(id) ? await approvedTemplate(db, id) : null;
    if (!t) {
      problems.push({ nodeId: n.id, message: `"${label}" has no WhatsApp template.` });
      continue;
    }
    if (!t.approved) {
      problems.push({ nodeId: n.id, message: `Template ${t.name} for "${label}" is not approved yet.` });
      continue;
    }
    const hm = n.config.header_media as { kind?: string } | undefined;
    if (hm && t.approved.draft.header.type !== hm.kind)
      problems.push({ nodeId: n.id, message: `Template ${t.name} for "${label}" has no ${hm.kind === 'document' ? 'PDF' : hm.kind} header. Remove the step's own header file or choose another template.` });
    if (Object.entries(t.approved.draft.variables).some(([slot, v]) => slot.startsWith('button.') && v.binding === 'link.tracked')) {
      const store = await db.query(`select 1 from stores where uninstalled_at is null limit 1`);
      if (!store.rowCount) problems.push({ nodeId: n.id, message: `Connect your Shopify store first: the button in "${label}" links to it.` });
    }
    const payloads = (n.config.button_payloads ?? {}) as Record<string, string>;
    for (const i of Object.keys(payloads))
      if (t.approved.draft.buttons[Number(i)]?.type !== 'quick_reply')
        problems.push({ nodeId: n.id, message: `Template ${t.name} needs a quick-reply button ${Number(i) + 1} for "${BUTTON_LABELS[payloads[i]!] ?? payloads[i]}".` });
  }
  return problems;
}

/**
 * SQL (alias e): the enrollment really started the journey. One the shared reorder slot skipped
 * (exit_reason REORDER_SLOT_SKIP, migration 110) did not, so it is left out of "Started" and every
 * rate built on it, everywhere (journey list and page, API /v1/journeys, MCP list_journeys).
 */
export const STARTED_SQL = `coalesce(e.exit_reason, '') <> '${REORDER_SLOT_SKIP}'`;

export interface JourneyListItem {
  id: string;
  name: string;
  status: JourneyStatus;
  trigger: string;
  triggerType: string;
  playbookKey: string | null;
  inProgress: number;
  /** Started: enrollments the shared reorder slot skipped are not in here (see skippedReorderSlot). */
  entered: number;
  /** Skipped because the other reorder journey already reminded the customer (migration 110). */
  skippedReorderSlot: number;
  sent: number;
  goalMet: number;
  updatedAt: Date;
  /** A newer playbook version would change this journey. */
  updateAvailable: boolean;
}

export async function listJourneys(pool: Pool, actor: Actor): Promise<JourneyListItem[]> {
  assertCan(actor.role, 'journeys.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; name: string; status: JourneyStatus; trigger_type: string; playbook_key: string | null; updated_at: Date; in_progress: number; entered: number; skipped_slot: number; sent: number; goal_met: number }>(
      `select j.id, j.name, j.status, j.trigger_type, j.playbook_key, j.updated_at,
              (select count(*) from journey_enrollments e where e.journey_id = j.id and e.status in ('active', 'waiting'))::int as in_progress,
              (select count(*) from journey_enrollments e where e.journey_id = j.id and ${STARTED_SQL})::int as entered,
              (select count(*) from journey_enrollments e where e.journey_id = j.id and not ${STARTED_SQL})::int as skipped_slot,
              (select count(*) from messages m where m.journey_id = j.id and m.status in ('sent', 'delivered', 'read'))::int as sent,
              (select count(*) from journey_enrollments e where e.journey_id = j.id and e.exit_reason like 'goal:%')::int as goal_met
         from journeys j where j.status <> 'archived' order by j.created_at`,
    );
    const updatable = new Set<string>();
    for (const x of r.rows) if (x.playbook_key && (await planUpdate(db, x.id))?.changes.length) updatable.add(x.id);
    return r.rows.map((x) => ({
      id: x.id,
      name: x.name,
      status: x.status,
      trigger: TRIGGER_LABELS[x.trigger_type] ?? x.trigger_type,
      triggerType: x.trigger_type,
      playbookKey: x.playbook_key,
      inProgress: x.in_progress,
      entered: x.entered,
      skippedReorderSlot: x.skipped_slot,
      sent: x.sent,
      goalMet: x.goal_met,
      updatedAt: x.updated_at,
      updateAvailable: updatable.has(x.id),
    }));
  });
}

export interface JourneyStep {
  id: string;
  type: string;
  typeLabel: string;
  label: string;
  summary: string;
  here: number;
  done: number;
  sent: number;
  skipped: Array<{ reason: string; count: number }>;
  failed: number;
  outcomes: Array<{ outcome: string; count: number }>;
}
export interface EnrollmentRow {
  id: string;
  contactId: string;
  contact: string;
  status: EnrollmentStatus;
  step: string | null;
  enteredAt: Date;
  exitedAt: Date | null;
  exitReason: string | null;
  /** When a delay or reply wait ends, if that is more than a minute away. */
  waitingUntil: Date | null;
}
export interface JourneyDetail {
  id: string;
  name: string;
  status: JourneyStatus;
  trigger: string;
  playbookKey: string | null;
  version: number;
  notes: string[];
  problems: DefinitionProblem[];
  steps: JourneyStep[];
  goals: string[];
  enrollments: EnrollmentRow[];
  /** entered = started; enrollments the shared reorder slot skipped are only in skippedReorderSlot. */
  totals: { entered: number; inProgress: number; completed: number; goalMet: number; exited: number; skippedReorderSlot: number };
  /** Set when the journey's messages quote the workspace's welcome code. */
  welcomeCode: { code: string | null } | null;
  /** COD-to-prepaid journeys: the discount and what the payment links did. */
  prepaid: { discount: PrepaidDiscount; links: number; paid: number; collected: number; discounts: number; report: PrepaidPeriod[] } | null;
  /** A newer version of the playbook this journey came from, with what it would change. */
  update: PlaybookUpdate | null;
}

export const skipLabel = (r: string) => skipInfo(r).label;

const EXIT_LABELS: Record<string, string> = {
  completed: 'Reached the end',
  sequence_completed: 'Reached the end',
  expired: 'Took too long',
  invalid_definition: 'Journey error',
  opted_out: 'Opted out',
  handled_manually: 'Handled by the team',
  journey_inactive: 'Journey turned off',
  converted: 'Paid online',
  stayed_cod: 'Stayed cash on delivery',
  order_closed: 'Order no longer open',
  cart_started: 'Cart journey took over',
  reorder_already_nudged: 'Skipped: the other reorder journey already reminded them',
};
/** Why an enrollment ended, for people. */
export function exitLabel(reason: string | null): string {
  if (!reason) return '';
  if (reason.startsWith('goal:')) return 'Goal reached';
  return EXIT_LABELS[reason] ?? reason.replace(/_/g, ' ');
}

function stepSummary(n: JourneyNode, templateNames: Map<string, string>): string {
  const c = n.config;
  switch (n.type) {
    case 'send_whatsapp':
      if (c.session_text) {
        const t = String(c.session_text).replace(/\{\{\s*context\.order\.name\s*\}\}/g, '#order');
        return `Reply in the chat: “${t.slice(0, 80)}${t.length > 80 ? '…' : ''}”`;
      }
      return `Template ${templateNames.get(String(c.template_id)) ?? '(not chosen)'}`;
    case 'send_email':
      return `Email ${templateNames.get(String(c.email_template_id)) ?? '(not chosen)'}`;
    case 'send_sms':
      return `SMS ${templateNames.get(String(c.sms_template_id)) ?? '(not chosen)'}`;
    case 'send_buttons': {
      const labels = (Array.isArray(c.choices) ? (c.choices as Array<{ label?: string }>) : []).map((x) => x.label ?? '').filter(Boolean);
      return `${c.style === 'list' ? 'List' : 'Buttons'} in the chat (${labels.join(', ')}), up to ${describeDuration(c.timeout)} for an answer`;
    }
    case 'send_media': {
      const kind = String((c.media as { kind?: unknown } | undefined)?.kind ?? 'file');
      return `Sends a ${kind === 'image' ? 'photo' : kind === 'document' ? 'PDF' : kind} in the chat`;
    }
    case 'wait_delay':
      return c.relative_to === 'enrollment_start' ? `Until ${describeDuration(c.duration)} after the journey started` : `For ${describeDuration(c.duration)}`;
    case 'wait_until_event': {
      if (isEventWait(n)) return `Up to ${describeDuration(c.timeout)} for the customer to pay`;
      const choices = (c.choices as WaitChoice[] | undefined)?.map((x) => BUTTON_LABELS[x.id] ?? x.id).join(', ');
      return `Up to ${describeDuration(c.timeout)} for a reply (${choices})`;
    }
    case 'update_contact':
      return Array.isArray(c.add_tags) ? `Add tag ${(c.add_tags as string[]).join(', ')}` : 'Save details on the contact';
    case 'commerce_action':
      return `Tag the order “${String(c.value ?? '')}”`;
    case 'webhook_call':
      return isPaymentLinkStep(n) ? 'Creates a payment link for the order total, less your discount' : 'Skipped: not available yet';
    case 'condition':
      return `Checks: ${describeRules(c.if as RuleGroup | undefined)}`;
    case 'exit':
      return 'The journey ends';
    default:
      return 'Skipped: not available yet';
  }
}

const GOAL_LABELS: Record<string, string> = {
  order_created: 'An order is placed',
  checkout_completed: 'The cart is checked out',
  order_paid: 'The order is paid',
  custom_event: 'The order is cancelled',
  order_cancelled: 'The order is cancelled',
  payment_link_paid: 'The customer pays online',
};

export async function getJourney(pool: Pool, actor: Actor, id: string): Promise<JourneyDetail | null> {
  assertCan(actor.role, 'journeys.read');
  if (!isUuid(id)) return null;
  const pii = actor.role !== 'analyst' && actor.role !== 'developer';
  return withWorkspace(pool, ctx(actor), async (db) => {
    const j = await db.query<{ id: string; name: string; status: JourneyStatus; trigger_type: string; playbook_key: string | null; install_notes: string[] }>(
      `select id, name, status, trigger_type, playbook_key, install_notes from journeys where id = $1 and status <> 'archived'`,
      [id],
    );
    const row = j.rows[0];
    if (!row) return null;
    const v = await latestVersion(db, id);
    if (!v) return null;
    const def = v.definition;
    // Journeys set up before the shared reorder slot get its note too.
    const slotNote = reorderSlotNote(null, row.trigger_type);
    const tids = def.nodes.map((n) => n.config.template_id).filter(isUuid);
    const names = new Map(
      (await db.query<{ id: string; name: string }>(`select id, name from templates where id = any($1::uuid[])`, [tids])).rows.map((t) => [t.id, t.name]),
    );
    const sids = def.nodes.map((n) => n.config.sms_template_id).filter(isUuid);
    if (sids.length)
      for (const t of (await db.query<{ id: string; name: string }>(`select id, name from sms_templates where id = any($1::uuid[])`, [sids])).rows) names.set(t.id, t.name);
    const runs = await db.query<{ node_id: string; status: string; outcome: string | null; n: number }>(
      `select s.node_id, s.status, s.outcome, count(*)::int as n from journey_step_runs s
         join journey_enrollments e on e.id = s.enrollment_id where e.journey_id = $1
        group by 1, 2, 3`,
      [id],
    );
    const here = await db.query<{ node: string; n: number }>(
      `select current_node_id as node, count(*)::int as n from journey_enrollments where journey_id = $1 and status in ('active', 'waiting') group by 1`,
      [id],
    );
    const steps: JourneyStep[] = orderedNodes(def).map((n) => {
      const mine = runs.rows.filter((r) => r.node_id === n.id);
      const sum = (f: (r: (typeof mine)[number]) => boolean) => mine.filter(f).reduce((a, r) => a + r.n, 0);
      const skipped = new Map<string, number>();
      for (const r of mine.filter((x) => x.status === 'skipped')) {
        const reason = (r.outcome ?? 'skipped').replace(/^skipped_/, '');
        skipped.set(reason, (skipped.get(reason) ?? 0) + r.n);
      }
      const outcomes = new Map<string, number>();
      for (const r of mine.filter((x) => x.status === 'succeeded' && x.outcome && x.outcome !== 'sent' && x.outcome !== 'done'))
        outcomes.set(r.outcome!, (outcomes.get(r.outcome!) ?? 0) + r.n);
      return {
        id: n.id,
        type: n.type,
        typeLabel: isPaymentLinkStep(n) ? 'Payment link' : isEventWait(n) ? 'Wait for payment' : (NODE_TYPE_LABELS[n.type] ?? n.type),
        label: SESSION_LABELS[String(n.config.template_key ?? '')] ?? n.label ?? NODE_TYPE_LABELS[n.type] ?? n.id,
        summary: stepSummary(n, names),
        here: here.rows.find((h) => h.node === n.id)?.n ?? 0,
        done: sum((r) => r.status === 'succeeded'),
        sent: sum((r) => r.status === 'succeeded' && r.outcome === 'sent'),
        skipped: [...skipped].map(([reason, count]) => ({ reason, count })),
        failed: sum((r) => r.status === 'failed'),
        outcomes: [...outcomes].map(([outcome, count]) => ({ outcome, count })),
      };
    });
    const e = await db.query<{ id: string; contact_id: string; first_name: string | null; phone_e164: string | null; status: EnrollmentStatus; current_node_id: string | null; entered_at: Date; exited_at: Date | null; exit_reason: string | null; waiting_until: Date | null }>(
      `select e.id, e.contact_id, c.first_name, c.phone_e164, e.status, e.current_node_id, e.entered_at, e.exited_at, e.exit_reason,
              case when e.next_run_at > now() + interval '1 minute' then e.next_run_at end as waiting_until
         from journey_enrollments e join contacts c on c.id = e.contact_id
        where e.journey_id = $1 order by e.entered_at desc limit 50`,
      [id],
    );
    const t = await db.query<{ entered: number; in_progress: number; completed: number; goal_met: number; exited: number; skipped_slot: number }>(
      `select count(*) filter (where ${STARTED_SQL})::int as entered,
              count(*) filter (where not ${STARTED_SQL})::int as skipped_slot,
              count(*) filter (where status in ('active', 'waiting'))::int as in_progress,
              count(*) filter (where status = 'completed' and exit_reason is distinct from 'converted')::int as completed,
              count(*) filter (where exit_reason like 'goal:%' or exit_reason = 'converted')::int as goal_met,
              count(*) filter (where status in ('exited', 'cancelled', 'failed') and coalesce(exit_reason, '') not like 'goal:%'
                               and ${STARTED_SQL})::int as exited
         from journey_enrollments e where e.journey_id = $1`,
      [id],
    );
    return {
      id: row.id,
      name: row.name,
      status: row.status,
      trigger: TRIGGER_LABELS[row.trigger_type] ?? row.trigger_type,
      playbookKey: row.playbook_key,
      version: v.version,
      notes: slotNote && !row.install_notes.includes(slotNote) ? [...row.install_notes, slotNote] : row.install_notes,
      problems: await journeyProblems(db, def),
      steps,
      goals: (def.goals ?? []).map((g) =>
        g.event === 'custom_event' && JSON.stringify(g.match ?? {}).includes('cart_updated')
          ? 'They add to cart or start checkout'
          : (GOAL_LABELS[g.event] ?? g.event),
      ),
      enrollments: e.rows.map((x) => ({
        id: x.id,
        contactId: x.contact_id,
        contact: [x.first_name, pii ? x.phone_e164 : x.phone_e164 ? maskPhone(x.phone_e164) : null].filter(Boolean).join(' · ') || 'Contact',
        status: x.status,
        step: x.current_node_id ? (nodeById(def, x.current_node_id)?.label ?? NODE_TYPE_LABELS[nodeById(def, x.current_node_id)?.type ?? ''] ?? x.current_node_id) : null,
        enteredAt: x.entered_at,
        exitedAt: x.exited_at,
        exitReason: x.exit_reason,
        waitingUntil: x.waiting_until,
      })),
      totals: {
        entered: t.rows[0]!.entered, inProgress: t.rows[0]!.in_progress, completed: t.rows[0]!.completed, goalMet: t.rows[0]!.goal_met,
        exited: t.rows[0]!.exited, skippedReorderSlot: t.rows[0]!.skipped_slot,
      },
      welcomeCode: def.nodes.some((n) => n.config.uses_welcome_code)
        ? { code: (await db.query<{ welcome_code: string | null }>(`select welcome_code from workspace_settings limit 1`)).rows[0]?.welcome_code ?? null }
        : null,
      prepaid: def.nodes.some(isPaymentLinkStep) ? { ...(await prepaidTotals(db, id)), report: await prepaidReport(db, id, def) } : null,
      update: can(actor.role, 'journeys.write') ? await updateOffer(db, id) : null,
    };
  });
}

/** One period of the COD-to-prepaid report (doc 03 F-11C "Report"). */
export interface PrepaidPeriod {
  label: string;
  /** Offers that reached WhatsApp (sent, delivered or read). */
  offers: number;
  /** Offers whose link a person tapped (suspected bots left out). */
  tapped: number;
  paid: number;
  /** Paid ÷ offers, 0–1; null with no offers. */
  conversion: number | null;
  collected: number;
  discounts: number;
  /** Cash-on-delivery orders placed in the period, and how many were paid online instead. */
  codOrders: number;
  converted: number;
}

const PREPAID_PERIODS: Array<{ label: string; days: number | null }> = [
  { label: 'Last 7 days', days: 7 },
  { label: 'Last 30 days', days: 30 },
  { label: 'All time', days: null },
];

async function prepaidReport(db: Queryable, journeyId: string, def: JourneyDefinition): Promise<PrepaidPeriod[]> {
  // Offer steps are the message steps that send the payment link, whatever the variant.
  const offerNodes = def.nodes
    .filter((n) => n.type === 'send_whatsapp' && def.edges.some((e) => e.from === n.id && def.nodes.find((x) => x.id === e.to && isEventWait(x))))
    .map((n) => n.id);
  const out: PrepaidPeriod[] = [];
  for (const { label, days } of PREPAID_PERIODS) {
    const since = days == null ? null : new Date(Date.now() - days * 86_400_000);
    const r = await db.query<{ offers: number; tapped: number; paid: number; collected: string; discounts: string; cod_orders: number; converted: number }>(
      `select
         (select count(*) from journey_step_runs s join journey_enrollments e on e.id = s.enrollment_id
            join messages m on m.id = s.message_id and m.created_at = s.message_created_at
           where e.journey_id = $1 and s.node_id = any($2::text[]) and m.status in ('sent', 'delivered', 'read')
             and ($3::timestamptz is null or m.created_at >= $3))::int as offers,
         (select count(*) from journey_step_runs s join journey_enrollments e on e.id = s.enrollment_id
            join messages m on m.id = s.message_id and m.created_at = s.message_created_at
           where e.journey_id = $1 and s.node_id = any($2::text[]) and m.first_clicked_at is not null
             and ($3::timestamptz is null or m.created_at >= $3))::int as tapped,
         count(l.id) filter (where l.status = 'paid')::int as paid,
         coalesce(sum(l.amount) filter (where l.status = 'paid'), 0)::text as collected,
         coalesce(sum(l.discount_amount) filter (where l.status = 'paid'), 0)::text as discounts,
         (select count(*) from orders o where o.payment_method = 'cod' and not o.is_test
             and ($3::timestamptz is null or o.placed_at >= $3))::int as cod_orders,
         (select count(*) from orders o where o.payment_method = 'cod' and not o.is_test and o.cod_status = 'converted_to_prepaid'
             and ($3::timestamptz is null or o.placed_at >= $3))::int as converted
       from payment_links l join journey_enrollments e on e.id = l.journey_enrollment_id
      where e.journey_id = $1 and ($3::timestamptz is null or l.created_at >= $3)`,
      [journeyId, offerNodes, since],
    );
    const x = r.rows[0]!;
    out.push({
      label,
      offers: x.offers,
      tapped: x.tapped,
      paid: x.paid,
      conversion: x.offers ? x.paid / x.offers : null,
      collected: Number(x.collected),
      discounts: Number(x.discounts),
      codOrders: x.cod_orders,
      converted: x.converted,
    });
  }
  return out;
}

async function prepaidTotals(db: Queryable, journeyId: string) {
  const r = await db.query<{ links: number; paid: number; collected: string; discounts: string }>(
    `select count(*)::int as links, count(*) filter (where l.status = 'paid')::int as paid,
            coalesce(sum(l.amount) filter (where l.status = 'paid'), 0)::text as collected,
            coalesce(sum(l.discount_amount) filter (where l.status = 'paid'), 0)::text as discounts
       from payment_links l join journey_enrollments e on e.id = l.journey_enrollment_id where e.journey_id = $1`,
    [journeyId],
  );
  const x = r.rows[0]!;
  return { discount: await savedPrepaidDiscount(db), links: x.links, paid: x.paid, collected: Number(x.collected), discounts: Number(x.discounts) };
}

/** Turn a journey on (publishes its latest version) or pause it. */
export async function setJourneyStatus(pool: Pool, actor: Actor, id: string, status: 'active' | 'paused'): Promise<void> {
  assertCan(actor.role, 'journeys.publish');
  if (!isUuid(id)) throw new JourneyError('not_found', 'Journey not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const j = await db.query<{ status: JourneyStatus; name: string }>(
      `select status, name from journeys where id = $1 and status <> 'archived' for update`,
      [id],
    );
    const cur = j.rows[0];
    if (!cur) throw new JourneyError('not_found', 'Journey not found.');
    if (cur.status === status) return;
    if (status === 'active') {
      const v = await latestVersion(db, id);
      if (!v) throw new JourneyError('not_found', 'Journey not found.');
      const problems = await journeyProblems(db, v.definition);
      if (problems.length) throw new JourneyError('blocked', problems[0]!.message);
      await db.query(`update journey_versions set published_at = coalesce(published_at, now()), published_by = coalesce(published_by, $2) where id = $1`, [v.id, actor.userId]);
      await db.query(`update journeys set status = 'active', active_version_id = $2, updated_at = now() where id = $1`, [id, v.id]);
      // Enrollments held while paused carry on (the runner re-checks waits and delays).
      await db.query(`update journey_enrollments set next_run_at = now() where journey_id = $1 and status in ('active', 'waiting') and next_run_at is null`, [id]);
    } else {
      await db.query(`update journeys set status = 'paused', updated_at = now() where id = $1`, [id]);
    }
    await journeyAudit(db, actor, status === 'active' ? 'journey.activated' : 'journey.paused', id, { name: cur.name });
  });
}

/**
 * Journeys set up with "switch on when Meta approves" (the setup wizard): turn on each draft one
 * whose checks now all pass. Runs inside the caller's workspace transaction, after a template
 * status changes. Returns the names of the journeys switched on.
 */
export async function activateReadyJourneys(db: Queryable, workspaceId: string): Promise<string[]> {
  const j = await db.query<{ id: string; name: string; created_by: string | null }>(
    `select id, name, created_by from journeys where status = 'draft' and auto_activate for update skip locked`,
  );
  const on: string[] = [];
  for (const row of j.rows) {
    const v = await latestVersion(db, row.id);
    if (!v || (await journeyProblems(db, v.definition)).length) continue;
    await db.query(`update journey_versions set published_at = coalesce(published_at, now()), published_by = coalesce(published_by, $2) where id = $1`, [v.id, row.created_by]);
    await db.query(`update journeys set status = 'active', active_version_id = $2, auto_activate = false, updated_at = now() where id = $1`, [row.id, v.id]);
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_label, action, target_type, target_id, after)
       values ($1, 'system', 'Setup: switched on after Meta approved its templates', 'journey.activated', 'journeys', $2, $3)`,
      [workspaceId, row.id, { name: row.name, auto: true }],
    );
    await db.query(
      `insert into notifications (workspace_id, user_id, type, payload)
       select workspace_id, user_id, 'journey_live', $2 from workspace_members
        where workspace_id = $1 and role::text in ('owner', 'admin', 'marketer')`,
      [workspaceId, { journey_id: row.id, name: row.name }],
    );
    on.push(row.name);
  }
  return on;
}

// ---------------------------------------------------------------------------
// Dispatch: domain events → goals and enrollments
// ---------------------------------------------------------------------------
interface DomainEventRow {
  id: string;
  occurred_at: Date;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string | null;
  contact_id: string | null;
  payload: Record<string, unknown>;
}

async function exitEnrollment(db: Queryable, enrollmentId: string, status: EnrollmentStatus, reason: string) {
  await db.query(
    `update journey_enrollments set status = $2, exit_reason = $3, exited_at = now(), next_run_at = null where id = $1 and status in ('active', 'waiting')`,
    [enrollmentId, status, reason],
  );
  await db.query(`update journey_wait_tokens set completed_at = now() where enrollment_id = $1 and completed_at is null`, [enrollmentId]);
  await db.query(
    `update journey_step_runs set status = 'cancelled', finished_at = now(), outcome = coalesce(outcome, $2)
      where enrollment_id = $1 and status in ('scheduled', 'waiting', 'deferred')`,
    [enrollmentId, reason],
  );
}

/** Playbook categories whose journeys send marketing; an opt-out ends them (doc 07 §4). */
const MARKETING_PLAYBOOK_CATEGORIES = ['cart_recovery', 'lifecycle', 'loyalty', 'reviews'];

/**
 * End a contact's running journeys after an opt-out keyword: marketing journeys for STOP,
 * every journey for STOP ALL. Sends already queued are re-checked by the send gate anyway.
 */
export async function exitContactEnrollments(db: Queryable, contactId: string, scope: 'marketing' | 'all', reason: string): Promise<number> {
  const r = await db.query<{ id: string }>(
    `select e.id from journey_enrollments e join journeys j on j.id = e.journey_id
       left join playbooks p on p.key = j.playbook_key
      where e.contact_id = $1 and e.status in ('active', 'waiting')
        and ($2 = 'all' or p.category = any($3::text[]))`,
    [contactId, scope, MARKETING_PLAYBOOK_CATEGORIES],
  );
  for (const x of r.rows) await exitEnrollment(db, x.id, 'exited', reason);
  return r.rowCount ?? 0;
}

async function applyGoals(db: Queryable, ev: DomainEventRow): Promise<number> {
  const goalsFor = EVENT_GOALS[ev.event_type];
  if (!goalsFor || !ev.contact_id) return 0;
  const enr = await db.query<{ id: string; contact_id: string; trigger_ref_type: string | null; trigger_ref_id: string | null; entered_at: Date; definition: JourneyDefinition }>(
    `select e.id, e.contact_id, e.trigger_ref_type, e.trigger_ref_id, e.entered_at, v.definition
       from journey_enrollments e join journey_versions v on v.id = e.journey_version_id
      where e.contact_id = $1 and e.status in ('active', 'waiting') for update of e`,
    [ev.contact_id],
  );
  let n = 0;
  for (const e of enr.rows) {
    // An order or cart goal only counts for the order or cart the enrollment is about.
    if (e.trigger_ref_type && e.trigger_ref_type === ev.aggregate_type && e.trigger_ref_id !== ev.aggregate_id) continue;
    const lookup = objectLookup({
      enrollment: { contact_id: e.contact_id },
      order: ev.aggregate_type === 'order' ? { id: ev.aggregate_id, contact_id: ev.contact_id } : {},
      event: {
        ...ev.payload,
        name: ev.event_type === 'api.event' ? ev.payload.name : goalsFor.find((g) => g.name)?.name,
        contact_id: ev.contact_id,
      },
    });
    const goal = (e.definition.goals ?? []).find((g) => {
      if (!goalsFor.some((x) => x.event === g.event)) return false;
      const within = parseDuration(g.within);
      if (within != null && e.entered_at.getTime() + within < Date.now()) return false;
      return evaluateRules(g.match, lookup);
    });
    if (!goal) continue;
    await exitEnrollment(db, e.id, 'exited', `goal:${goal.id}`);
    n++;
  }
  return n;
}

/**
 * A payment link was paid: the order is now prepaid, and the journey waiting for the payment
 * moves on at once. (With a real gateway, the order is also marked paid in Shopify.)
 */
async function settlePayment(db: Queryable, ev: DomainEventRow) {
  if (ev.aggregate_type !== 'order' || !isUuid(ev.aggregate_id)) return;
  await db.query(
    `update orders set financial_status = 'paid', cod_status = case when payment_method = 'cod' then 'converted_to_prepaid'::cod_status else cod_status end
      where id = $1 and cancelled_at is null`,
    [ev.aggregate_id],
  );
  // Payment wins over an earlier cancel request, but someone has to look (doc 03 F-11C edge case).
  await flagPaidThenCancel(db, ev.aggregate_id);
  const enrollment = ev.payload.enrollment_id;
  if (isUuid(enrollment))
    await db.query(`update journey_enrollments set next_run_at = now() where id = $1 and status in ('active', 'waiting')`, [enrollment]);
}

async function orderContext(db: Queryable, orderId: string): Promise<Record<string, unknown> | null> {
  const r = await db.query<{
    id: string; order_number: string | null; total: string; financial_status: string | null; payment_method: string; cod_status: string; status_url: string | null;
    rto_risk_band: string | null; rto_risk_score: number | null; address_quality: string | null; address_issues: string[]; ship_pincode: string | null;
  }>(
    `select id, order_number, total::text, financial_status, payment_method::text, cod_status::text, status_url,
            rto_risk_band, rto_risk_score, address_quality, address_issues, ship_pincode from orders where id = $1`,
    [orderId],
  );
  const o = r.rows[0];
  if (!o) return null;
  return {
    id: o.id,
    name: o.order_number,
    total: Number(o.total),
    financial_status: o.financial_status,
    payment_method: o.payment_method,
    cod_status: o.cod_status,
    status_url: o.status_url,
    // C7: journey filters can use order.rto_risk / order.address_quality; messages order.address_ask.
    rto_risk: o.rto_risk_band,
    rto_risk_score: o.rto_risk_score,
    address_quality: o.address_quality,
    address_ask: o.address_issues.length ? addressAskText(o.address_issues.filter((i): i is AddressIssue => (ADDRESS_ISSUES as readonly string[]).includes(i))) : null,
    ship_pincode: o.ship_pincode,
  };
}

/**
 * What is in one parcel, and whether the order ships in more than one (F-11F: "Part of your
 * order has shipped", one message per parcel naming its items). Unknown when Shopify sent no
 * line items: then the parcel is treated as the whole order.
 */
async function parcelContents(db: Queryable, fulfillmentId: string, orderId: string): Promise<{ partial: boolean; items: string | null }> {
  const r = await db.query<{ items: Array<{ title: string; quantity: number }>; ordered: number; shipped: number; parcels: number }>(
    `with mine as (
       select li->>'line_id' as line_id, (li->>'quantity')::int as quantity
         from fulfillments f, jsonb_array_elements(f.line_items) li where f.id = $1)
     select coalesce((select jsonb_agg(jsonb_build_object('title', coalesce(oi.title, 'Item'), 'quantity', m.quantity) order by oi.title)
                        from mine m left join order_items oi on oi.order_id = $2 and oi.external_line_id = m.line_id), '[]') as items,
            coalesce((select sum(quantity) from order_items where order_id = $2), 0)::int as ordered,
            coalesce((select sum((li->>'quantity')::int) from fulfillments f, jsonb_array_elements(f.line_items) li
                       where f.order_id = $2 and f.status not in ('cancelled', 'error', 'failure')), 0)::int as shipped,
            (select count(*) from fulfillments f where f.order_id = $2 and f.status not in ('cancelled', 'error', 'failure')
                and jsonb_array_length(f.line_items) > 0)::int as parcels`,
    [fulfillmentId, orderId],
  );
  const x = r.rows[0]!;
  if (!x.items.length || !x.ordered) return { partial: false, items: null };
  const listed = x.items.slice(0, 3).map((i) => `${i.title} ×${i.quantity}`);
  const more = x.items.length - listed.length;
  return {
    partial: x.parcels > 1 || x.shipped < x.ordered,
    items: (listed.join(', ') + (more > 0 ? ` and ${more} more` : '')).slice(0, 200),
  };
}

async function triggerContext(db: Queryable, ev: DomainEventRow): Promise<Record<string, unknown> | null> {
  if (ev.aggregate_type === 'checkout' && ev.aggregate_id) {
    const r = await db.query<{ id: string; total: string | null; first_item: string | null; recovery_url: string | null; phone_e164: string | null; email: string | null; status: string }>(
      `select id, total::text, line_items->0->>'title' as first_item, recovery_url, phone_e164, email::text, status from checkouts where id = $1`,
      [ev.aggregate_id],
    );
    const c = r.rows[0];
    if (!c) return null;
    return {
      checkout: {
        id: c.id,
        total: c.total == null ? null : Number(c.total),
        first_item_title: c.first_item,
        recovery_url: c.recovery_url,
        has_contact: !!(c.phone_e164 || c.email),
        status: c.status,
      },
    };
  }
  if (ev.aggregate_type === 'fulfillment' && ev.aggregate_id) {
    const f = await db.query<{ id: string; order_id: string; shipment_status: string | null; tracking_company: string | null; tracking_number: string | null; tracking_url: string | null }>(
      `select id, order_id, shipment_status, tracking_company, tracking_number, tracking_url from fulfillments where id = $1`,
      [ev.aggregate_id],
    );
    const row = f.rows[0];
    if (!row) return null;
    const order = await orderContext(db, row.order_id);
    if (!order) return null;
    const parcel = await parcelContents(db, row.id, row.order_id);
    return {
      order,
      fulfillment: {
        ...parcel,
        id: row.id,
        shipment_status: (ev.payload.shipment_status as string | undefined) ?? row.shipment_status,
        tracking_company: row.tracking_company,
        tracking_number: row.tracking_number,
        tracking_url: row.tracking_url,
      },
    };
  }
  if (ev.aggregate_type === 'order' && ev.aggregate_id) {
    const order = await orderContext(db, ev.aggregate_id);
    return order ? { order } : null;
  }
  // Loyalty webhooks: the values were read and checked when the webhook was processed.
  if (ev.aggregate_type === 'loyalty') return { loyalty: ev.payload };
  // WhatsApp calling: a missed call (the contact comes from the event).
  if (ev.aggregate_type === 'call') return { call: { id: ev.aggregate_id, missed: true } };
  // App integrations: a failed delivery attempt (Shiprocket NDR) with its order; a review (Judge.me).
  if (ev.aggregate_type === 'delivery') {
    const order = typeof ev.payload.order_id === 'string' ? await orderContext(db, ev.payload.order_id) : null;
    return order ? { order, delivery: ev.payload } : null;
  }
  if (ev.aggregate_type === 'review') return { review: ev.payload };
  if (ev.aggregate_type === 'ticket') return { ticket: ev.payload };
  // Predictions: the values from the nightly run, plus the product in their latest order.
  if (ev.aggregate_type === 'prediction' && ev.contact_id) {
    const r = await db.query<{ title: string | null }>(
      `select oi.title from orders o join order_items oi on oi.order_id = o.id
        where o.contact_id = $1 and o.cancelled_at is null and not o.is_test and oi.title is not null
        order by o.placed_at desc, oi.unit_price desc nulls last limit 1`,
      [ev.contact_id],
    );
    return { prediction: { ...ev.payload, last_product: r.rows[0]?.title ?? null } };
  }
  // Replenishment (G3): the product due for reorder, as product.* too (name, page, picture).
  if (ev.aggregate_type === 'reorder') {
    const pl = ev.payload;
    return {
      reorder: pl,
      product: { id: pl.product_id ?? null, title: pl.product_title ?? null, url: pl.product_url ?? null, image_url: pl.image_url ?? null },
    };
  }
  if (ev.aggregate_type === 'product' && ev.aggregate_id) {
    const product = await productContext(db, ev.aggregate_id);
    if (!product) return null;
    // Back in stock and price drop: the variant and the prices from the change.
    const pl = ev.payload;
    if (ev.event_type === 'product.back_in_stock' || ev.event_type === 'product.price_dropped')
      return {
        product: {
          ...product,
          variant_external_id: pl.variant_external_id ?? null,
          variant_title: pl.variant_title ?? null,
          price: pl.price ?? null,
          old_price: pl.old_price ?? null,
          drop_percent: pl.drop_percent ?? null,
        },
      };
    return { product };
  }
  return {};
}

/** Template values an API event carries in "variables" ({"body.2": "Gold"}). */
function eventVariables(ev: unknown): Record<string, string> {
  const vars = (ev as { variables?: unknown; properties?: { variables?: unknown } } | null)?.properties?.variables;
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars).slice(0, 20))
    if (/^(header|body|button)\.\d+(\.\d+)?$/.test(k) && typeof v === 'string' && v.length <= 1024) out[k] = v;
  return out;
}

/** A product from our Shopify copy: its name and its page on the store (built here, never from the event). */
async function productContext(db: Queryable, productId: string): Promise<Record<string, unknown> | null> {
  const r = await db.query<{ id: string; title: string; handle: string | null; image_url: string | null; status: string; shop_domain: string }>(
    `select p.id, p.title, p.handle, p.image_url, p.status, s.shop_domain::text from products p join stores s on s.id = p.store_id where p.id = $1`,
    [productId],
  );
  const p = r.rows[0];
  if (!p) return null;
  const handle = p.handle && /^[a-z0-9][a-z0-9-]{0,254}$/i.test(p.handle) ? p.handle : null;
  return {
    id: p.id,
    title: p.title.slice(0, 120),
    image_url: p.image_url,
    url: handle ? `https://${p.shop_domain}/products/${handle}` : `https://${p.shop_domain}/`,
  };
}

async function enroll(db: Queryable, workspaceId: string, ev: DomainEventRow): Promise<number> {
  const trigger = EVENT_TRIGGERS[ev.event_type];
  if (!trigger || !ev.contact_id) return 0;
  const journeys = await db.query<{ id: string; version_id: string; definition: JourneyDefinition }>(
    `select j.id, v.id as version_id, v.definition from journeys j join journey_versions v on v.id = j.active_version_id
      where j.status = 'active' and j.trigger_type = $1`,
    [trigger],
  );
  if (!journeys.rowCount) return 0;
  const context = await triggerContext(db, ev);
  if (!context) return 0;
  const contact = await db.query<{ phone_e164: string | null; email: string | null }>(
    `select phone_e164, email::text from contacts where id = $1 and deleted_at is null and pseudonymised_at is null`,
    [ev.contact_id],
  );
  const c = contact.rows[0];
  if (!c) return 0;
  const idKey = ev.aggregate_type === 'checkout' ? 'checkout_id' : ev.aggregate_type === 'order' ? 'order_id' : `${ev.aggregate_type}_id`;
  // `product_id` is also on the payload; keep the domain id either way.
  const event = { ...ev.payload, [idKey]: ev.aggregate_id, contact_id: ev.contact_id };
  const lookup = objectLookup({ context, ...context, event, enrollment: { contact_id: ev.contact_id } });
  let n = 0;
  for (const j of journeys.rows) {
    const def = j.definition;
    if (!evaluateRules(def.trigger.filters, lookup)) continue;
    // An event older than the journey's validity (e.g. 1 day for order updates, after an
    // outage) would only produce a stale message: don't enroll (AC-11F-05).
    const maxAge = parseDuration(def.settings?.max_enrollment_age);
    if (maxAge != null && new Date(ev.occurred_at).getTime() + maxAge < Date.now()) continue;
    // Browse abandonment (F-11E): one reminder per person at a time, at most once per cooldown.
    // Churn rescue (C6) shares it: once per person per cooldown, however often they slip.
    if (trigger === 'product_viewed' || trigger === 'back_in_stock' || trigger === 'price_drop' || trigger === 'churn_risk_high') {
      // Still running for this person: the newer event refreshes what the message will say.
      const running = await db.query<{ id: string }>(
        `select id from journey_enrollments where journey_id = $1 and contact_id = $2 and status in ('active', 'waiting') limit 1`,
        [j.id, ev.contact_id],
      );
      if (running.rows[0]) {
        if (def.reentry?.on_retrigger_while_active === 'update_context')
          await db.query(`update journey_enrollments set context = context || $2::jsonb where id = $1`, [running.rows[0].id, { ...context, trigger_event: event }]);
        continue;
      }
      // At most one message from this journey per person per cooldown (AC-11E-03).
      const cooldown = parseDuration(def.reentry?.cooldown);
      if (cooldown != null) {
        const recent = await db.query(
          `select 1 from messages where journey_id = $1 and contact_id = $2 and status in ('sending', 'sent', 'delivered', 'read')
              and created_at > now() - make_interval(secs => $3) limit 1`,
          [j.id, ev.contact_id, cooldown / 1000],
        );
        if (recent.rowCount) continue;
      }
    }
    const need = def.entry?.require_channel_reachable ?? [];
    if (need.length && !need.some((ch) => (ch === 'whatsapp' ? !!c.phone_e164 : ch === 'email' ? !!c.email : false))) continue;
    const key = renderPlaceholders(def.reentry?.entry_key ?? `${ev.aggregate_type}:{{event.${idKey}}}`, lookup);
    const dedupe = /:$/.test(key) || !key ? `event:${ev.id}` : key.slice(0, 200);
    // One reorder slot: "Running low? (predicted)" and "Time to reorder" never both nudge the same
    // customer in one window. The first to trigger wins; this one is recorded as skipped. The batch
    // holds a lock per customer (see dispatchDomainEvents), so two workers can't both take the slot.
    if (isReorderSlotTrigger(trigger) && (await reorderSlotBusy(db, j.id, ev.contact_id, def))) {
      const s = await db.query(
        `insert into journey_enrollments (workspace_id, journey_id, journey_version_id, contact_id, trigger_ref_type, trigger_ref_id,
                                          dedupe_key, status, context, exited_at, exit_reason, next_run_at, trigger_run_id)
         values ($1, $2, $3, $4, $5, $6, $7, 'exited', $8, now(), $9, null, $10)
         on conflict (workspace_id, journey_id, dedupe_key) do nothing`,
        [workspaceId, j.id, j.version_id, ev.contact_id, ev.aggregate_type, ev.aggregate_id, dedupe, { ...context, trigger_event: event }, REORDER_SLOT_SKIP, ev.id],
      );
      if (s.rowCount && ev.aggregate_type === 'reorder' && ev.aggregate_id)
        await db.query(`update replenishment_reminders set status = 'skipped', skip_reason = $2 where id = $1 and status = 'raised'`, [ev.aggregate_id, REORDER_SLOT_SKIP]);
      continue;
    }
    const r = await db.query(
      `insert into journey_enrollments (workspace_id, journey_id, journey_version_id, contact_id, trigger_ref_type, trigger_ref_id,
                                        dedupe_key, status, context, next_run_at, trigger_run_id)
       values ($1, $2, $3, $4, $5, $6, $7, 'active', $8, now(), $9)
       on conflict (workspace_id, journey_id, dedupe_key) do nothing`,
      // The trigger event is kept with the enrollment: later steps read `event.*` too (e.g. the
      // order status journey branches on event.shipment_status).
      [workspaceId, j.id, j.version_id, ev.contact_id, ev.aggregate_type, ev.aggregate_id, dedupe, { ...context, trigger_event: event }, ev.id],
    );
    // G1: the holdout group is fixed when the contact enters (they stay in the journey either way).
    if (r.rowCount) await journeyHoldoutStatus(db, ev.contact_id, j.id);
    n += r.rowCount ?? 0;
  }
  return n;
}

/**
 * Whether another reorder journey (the other side of the shared reorder slot) is still running
 * for this customer or sent them a message within the window (the larger of the two journeys'
 * `reentry.shared_slot_days`, 21 days by default). Skipped enrollments do not count.
 */
async function reorderSlotBusy(db: Queryable, journeyId: string, contactId: string, def: JourneyDefinition): Promise<boolean> {
  const r = await db.query<{ active: boolean; last_sent: Date | null; slot_days: unknown }>(
    `select exists (select 1 from journey_enrollments e where e.journey_id = j.id and e.contact_id = $2 and e.status in ('active', 'waiting')) as active,
            (select max(m.created_at) from messages m where m.journey_id = j.id and m.contact_id = $2
                and m.status in ('sending', 'sent', 'delivered', 'read')) as last_sent,
            v.definition -> 'reentry' -> 'shared_slot_days' as slot_days
       from journeys j left join journey_versions v on v.id = j.active_version_id
      where j.id <> $1 and j.trigger_type = any($3::text[])`,
    [journeyId, contactId, REORDER_SLOT_TRIGGERS],
  );
  return reorderSlotTaken(
    r.rows.map((x) => ({ active: x.active, lastSentAt: x.last_sent, slotDays: x.slot_days })),
    def.reentry?.shared_slot_days,
  );
}

/**
 * Fan out undispatched domain events of one workspace: first end enrollments whose goal the
 * event reached, then enroll contacts into active journeys it triggers. Marks events dispatched.
 */
/** Domain events that trigger the two journeys sharing the reorder slot. */
const REORDER_SLOT_EVENTS = ['prediction.order_due', 'product.reorder_due'];

export async function dispatchDomainEvents(
  pool: Pool,
  workspaceId: string,
  limit = 200,
): Promise<{ events: number; enrolled: number; goals: number }> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<DomainEventRow>(
      `select id, occurred_at, event_type, aggregate_type, aggregate_id, contact_id, payload from domain_events
        where dispatched_at is null and occurred_at > now() - interval '7 days'
        order by occurred_at, id limit $1 for update skip locked`,
      [Math.min(Math.max(limit, 1), 1000)],
    );
    // Shared reorder slot: lock each customer with a reorder event, in one sorted order (no deadlocks
    // between workers), held to commit, before any slot check reads the other journey's state.
    const slotContacts = [...new Set(r.rows.filter((ev) => ev.contact_id && REORDER_SLOT_EVENTS.includes(ev.event_type)).map((ev) => ev.contact_id!))].sort();
    for (const contactId of slotContacts) await db.query(`select pg_advisory_xact_lock(hashtext('reorder-slot:' || $1::text))`, [contactId]);
    let enrolled = 0;
    let goals = 0;
    for (const ev of r.rows) {
      if (ev.event_type === 'payment_link.paid') await settlePayment(db, ev);
      goals += await applyGoals(db, ev);
      enrolled += await enroll(db, workspaceId, ev);
    }
    if (r.rows.length)
      await db.query(`update domain_events set dispatched_at = now() where id = any($1::uuid[]) and dispatched_at is null`, [r.rows.map((x) => x.id)]);
    return { events: r.rows.length, enrolled, goals };
  });
}

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------
export interface JourneySender {
  template(provider: string, req: SendRequest): Promise<SendOutcome>;
  /**
   * Free-form reply; `interactive` (stored InteractiveMessage) sends buttons or a list instead of
   * plain text; `media` (a stored file: id, kind, filename) sends a photo or document with `caption`.
   */
  session(
    provider: string,
    req: {
      messageId: string;
      to: string;
      text: string;
      interactive?: unknown;
      media?: unknown;
      caption?: string;
      /** Instagram: a link button under the text, and the human-agent tag past 24 hours. */
      button?: { title: string; url: string };
      humanAgent?: boolean;
    },
  ): Promise<SendOutcome>;
  /** Email steps (absent: the step is skipped as not available). */
  email?(req: EmailSendRequest): Promise<SendOutcome>;
}

interface PendingSend {
  messageId: string;
  provider: string;
  to: string;
  kind: 'template' | 'session' | 'email';
  email?: EmailSendRequest;
  templateName?: string;
  language?: string;
  components?: unknown[];
  category?: string;
  text?: string;
  /** Free-form steps: buttons or a list, or a file with a caption. */
  interactive?: unknown;
  media?: unknown;
  caption?: string;
}

type StepResult = { kind: 'idle' } | { kind: 'continue' } | { kind: 'send'; send: PendingSend };

interface EnrollmentRowFull {
  id: string;
  journey_id: string;
  journey_name: string;
  journey_status: JourneyStatus;
  trigger_type: string;
  contact_id: string;
  short_id: string;
  status: EnrollmentStatus;
  current_node_id: string | null;
  context: Record<string, unknown>;
  entered_at: Date;
  trigger_ref_type: string | null;
  trigger_ref_id: string | null;
  definition: JourneyDefinition;
}

interface StepRun {
  id: string;
  status: string;
  started_at: Date;
  message_id: string | null;
  output: Record<string, unknown> | null;
}

function macFor(enrollmentId: string, shortId: string, nodeId: string, choice: string): string {
  return createHash('sha256').update(`${enrollmentId}|${shortId}|${nodeId}|${choice}`).digest('hex').slice(0, 4);
}

async function stepRunFor(db: Queryable, workspaceId: string, e: EnrollmentRowFull, node: JourneyNode): Promise<StepRun> {
  const r = await db.query<StepRun>(
    `insert into journey_step_runs (workspace_id, enrollment_id, node_id, node_type, attempt, status, scheduled_for, started_at, idempotency_key)
     values ($1, $2, $3, $4, 1, 'running', now(), now(), $5)
     on conflict (workspace_id, enrollment_id, node_id, attempt) do update set node_type = excluded.node_type
     returning id, status, started_at, message_id, output`,
    [workspaceId, e.id, node.id, node.type, `jsr:${e.id}:${node.id}`],
  );
  return r.rows[0]!;
}

async function finishStep(db: Queryable, runId: string, status: 'succeeded' | 'skipped' | 'failed', outcome: string, error?: string) {
  await db.query(
    `update journey_step_runs set status = $2, outcome = $3, error = $4, finished_at = now() where id = $1`,
    [runId, status, outcome.slice(0, 80), error?.slice(0, 500) ?? null],
  );
}

/** Finish this node and move to the next one (or complete the enrollment). */
async function moveOn(db: Queryable, e: EnrollmentRowFull, node: JourneyNode, port?: string | null): Promise<StepResult> {
  const next = nextNodeId(e.definition, node.id, port);
  if (!next) {
    await exitEnrollment(db, e.id, 'completed', 'completed');
    return { kind: 'idle' };
  }
  await db.query(`update journey_enrollments set current_node_id = $2, status = 'active', next_run_at = now() where id = $1`, [e.id, next]);
  return { kind: 'continue' };
}

async function waitUntil(db: Queryable, e: EnrollmentRowFull, runId: string, at: Date, runStatus: 'waiting' | 'deferred', enrollmentStatus: 'active' | 'waiting' = 'active') {
  await db.query(`update journey_step_runs set status = $2, scheduled_for = $3 where id = $1`, [runId, runStatus, at]);
  await db.query(`update journey_enrollments set status = $2, next_run_at = $3 where id = $1`, [e.id, enrollmentStatus, at]);
}

async function workspaceSettings(db: Queryable): Promise<Record<string, unknown>> {
  const r = await db.query<Record<string, unknown>>(
    `select cod_confirmation_timeout_hours, cart_offer_code, prepaid_offer_text, allow_journey_order_cancel, welcome_code, prepaid_discount_kind from workspace_settings limit 1`,
  );
  return r.rows[0] ?? {};
}

async function contactRow(db: Queryable, contactId: string) {
  // orders_count is live (contacts.total_orders is refreshed nightly with RFM): real, not
  // cancelled orders, so a welcome series can tell whether someone has bought yet.
  const r = await db.query<{ id: string; first_name: string | null; last_name: string | null; phone_e164: string | null; live: boolean; orders_count: number; tags: string[] }>(
    `select id, first_name, last_name, phone_e164, tags, (deleted_at is null and pseudonymised_at is null) as live,
            (select count(*)::int from orders o where o.contact_id = contacts.id and o.cancelled_at is null and not o.is_test) as orders_count
       from contacts where id = $1`,
    [contactId],
  );
  return r.rows[0] ?? null;
}

async function consentState(db: Queryable, contactId: string, purpose: 'marketing' | 'transactional'): Promise<ConsentState> {
  const r = await db.query<{ status: ConsentState }>(
    `select status::text as status from consents where contact_id = $1 and channel = 'whatsapp' and purpose = $2 and (expires_at is null or expires_at > now())`,
    [contactId, purpose],
  );
  return r.rows[0]?.status ?? 'unknown';
}

async function codState(db: Queryable, workspaceId: string, e: EnrollmentRowFull, state: string, onlyFrom?: string[]) {
  if (e.trigger_ref_type !== 'order' || !e.trigger_ref_id || e.trigger_type !== 'order_cod_created') return;
  await db.query(
    `insert into cod_confirmations (workspace_id, order_id, contact_id, journey_enrollment_id, state, actor)
     values ($1, $2, $3, $4, $5::cod_confirmation_state, 'system')
     on conflict (workspace_id, order_id) do update set state = excluded.state, state_changed_at = now(),
            journey_enrollment_id = excluded.journey_enrollment_id, actor = excluded.actor
      where $6::text[] is null or cod_confirmations.state::text = any($6::text[])`,
    [workspaceId, e.trigger_ref_id, e.contact_id, e.id, state, onlyFrom ?? null],
  );
  if (state === 'cancel_requested') await flagPaidThenCancel(db, e.trigger_ref_id);
}

/** Roles that work the COD orders queue: they hear about orders that need a decision. */
const COD_ROLES = WORKSPACE_ROLES.filter((r) => can(r, 'cod.act'));

/**
 * An order paid online whose customer also asked to cancel: keep the payment (it wins), hold the
 * "ships as usual" thank-you, and tell the people who work the COD queue. Called where either
 * half happens, so it fires once, when the second half arrives.
 */
async function flagPaidThenCancel(db: Queryable, orderId: string) {
  const r = await db.query<{ workspace_id: string; order_number: string | null }>(
    `select o.workspace_id, o.order_number from orders o join cod_confirmations k on k.order_id = o.id
      where o.id = $1 and o.cancelled_at is null and k.state = 'cancel_requested'
        and (o.cod_status = 'converted_to_prepaid' or o.financial_status = 'paid')`,
    [orderId],
  );
  const o = r.rows[0];
  if (!o) return;
  await db.query(
    `insert into notifications (workspace_id, user_id, type, payload)
     select workspace_id, user_id, 'cod_paid_then_cancel', $2 from workspace_members where workspace_id = $1 and role::text = any($3::text[])`,
    [o.workspace_id, { order_id: orderId, order_number: o.order_number }, COD_ROLES],
  );
}

/** A send node: gate, then prepare the message (the provider call happens outside). */
/** SMS values from the journey's context ({{first_name}} and {{brand_name}} are filled by queueSms). */
function smsValues(e: EnrollmentRowFull): SmsValues {
  const order = (e.context.order ?? {}) as Record<string, unknown>;
  const checkout = (e.context.checkout ?? {}) as Record<string, unknown>;
  const fulfillment = (e.context.fulfillment ?? {}) as Record<string, unknown>;
  const payment = (e.context.payment ?? {}) as Record<string, unknown>;
  return {
    order_name: (order.name as string | null) ?? null,
    order_total: formatInr(order.total),
    tracking_url: (fulfillment.tracking_url as string | null) ?? null,
    checkout_url: (checkout.recovery_url as string | null) ?? null,
    payment_url: (payment.url as string | null) ?? null,
  };
}

/** WhatsApp could not be tried for one of these reasons: the step's SMS fallback goes instead. */
const SMS_FALLBACK_SKIPS = ['invalid_recipient', 'suppressed', 'no_consent', 'template_not_approved', 'channel_paused', 'outside_session_window'];

/**
 * G2–G4 step options for a send: `discount_pool_id` (a code for this person), `recommend`
 * ({ strategy, count }: products picked for them), and the reorder link of a "Product due for
 * reorder" journey. Null when the message uses none of them.
 */
async function stepCommerce(
  db: Queryable,
  workspaceId: string,
  e: EnrollmentRowFull,
  node: JourneyNode,
  messageId: string,
  needs: CommerceNeeds,
  channel: 'whatsapp' | 'email',
): Promise<CommerceValues | null> {
  const rec = (node.config.recommend ?? {}) as { strategy?: unknown; count?: unknown };
  const recs = Math.max(needs.recs, rec.count != null ? Math.min(Math.max(Number(rec.count) || 0, 0), 10) : 0);
  if (!needs.discount && !needs.reorder && !recs) return null;
  const strategy = (REC_STRATEGIES as readonly string[]).includes(String(rec.strategy)) ? (rec.strategy as RecStrategy) : 'auto';
  // Seeds for "bought together": the order that started the journey (its products are also
  // left out: they just bought them).
  const orderId = e.trigger_ref_type === 'order' ? e.trigger_ref_id : ((e.context.order as { id?: unknown } | undefined)?.id as string | undefined);
  let seeds: string[] = [];
  if (isUuid(orderId)) {
    const r = await db.query<{ product_id: string }>(`select distinct product_id from order_items where order_id = $1 and product_id is not null`, [orderId]);
    seeds = r.rows.map((x) => x.product_id);
  }
  const product = (e.context.product ?? {}) as { id?: unknown };
  if (!seeds.length && isUuid(product.id)) seeds = [product.id];
  return commerceValues(db, {
    workspaceId,
    contactId: e.contact_id,
    message: { id: messageId },
    needs: { ...needs, recs },
    poolId: isUuid(node.config.discount_pool_id) ? node.config.discount_pool_id : null,
    source: { type: 'journey', id: e.journey_id, nodeId: node.id },
    utm: { source: channel, medium: 'nudgely_journey', campaign: utmSlug(e.journey_name), id: e.journey_id.slice(-12) },
    linkBase: (process.env.LINK_BASE_URL ?? 'https://go.nudgely.app').replace(/\/+$/, ''),
    channel,
    reorder: (e.context.reorder as Record<string, unknown> | undefined) ?? null,
    recStrategy: strategy,
    seedProductIds: seeds,
    excludeProductIds: seeds,
  });
}

async function runSend(db: Queryable, workspaceId: string, e: EnrollmentRowFull, node: JourneyNode, run: StepRun): Promise<StepResult> {
  const fallbackTemplate = isUuid(node.config.sms_fallback_template_id) ? node.config.sms_fallback_template_id : null;
  const skip = async (reason: string) => {
    let outcome = `skipped_${reason}`;
    if (fallbackTemplate && SMS_FALLBACK_SKIPS.includes(reason)) {
      const r = await queueSms(db, workspaceId, {
        contactId: e.contact_id, templateId: fallbackTemplate, values: smsValues(e), key: `smsfb:jsr:${run.id}`, journeyId: e.journey_id, enrollmentId: e.id,
      });
      outcome = r.ok ? `${outcome}+sms` : outcome;
    }
    await finishStep(db, run.id, 'skipped', outcome);
    return moveOn(db, e, node);
  };

  // A message already exists for this step: follow it instead of sending again.
  if (run.message_id) {
    const m = await db.query<{ status: string; stale: boolean; error_code: string | null; channel_account_id: string; to_address: string | null; rendered: Record<string, unknown> | null; provider: string | null }>(
      `select m.status::text, m.updated_at < now() - make_interval(mins => $2) as stale, m.error_code, m.channel_account_id, m.to_address, m.rendered, a.provider
         from messages m left join channel_accounts a on a.id = m.channel_account_id where m.id = $1`,
      [run.message_id, STALE_SEND_MINUTES],
    );
    const msg = m.rows[0];
    if (!msg) return skip('missing_variable');
    if (['sent', 'delivered', 'read'].includes(msg.status)) {
      await finishStep(db, run.id, 'succeeded', 'sent');
      const first = !(await db.query(`select 1 from cod_confirmations where order_id = $1`, [e.trigger_ref_id])).rowCount;
      if (!node.config.session_text) await codState(db, workspaceId, e, first ? 'sent' : 'reminded', first ? undefined : ['sent', 'pending']);
      return moveOn(db, e, node);
    }
    if (msg.status === 'failed') {
      await finishStep(db, run.id, 'failed', `failed_${msg.error_code ?? 'unknown'}`);
      return moveOn(db, e, node); // send failures do not stop the journey
    }
    if (msg.status === 'sending' && msg.stale) {
      await db.query(
        `update messages set status = 'failed', error_code = 'outcome_unknown', failed_at = now(), updated_at = now() where id = $1 and status = 'sending'`,
        [run.message_id],
      );
      await finishStep(db, run.id, 'failed', 'failed_outcome_unknown');
      return moveOn(db, e, node);
    }
    if (msg.status === 'queued' && msg.provider && msg.to_address && msg.rendered) {
      await db.query(`update messages set status = 'sending', updated_at = now() where id = $1 and status = 'queued'`, [run.message_id]);
      await db.query(`update journey_enrollments set next_run_at = now() + make_interval(mins => $2) where id = $1`, [e.id, STALE_SEND_MINUTES]);
      const r = msg.rendered;
      return {
        kind: 'send',
        send: {
          messageId: run.message_id,
          provider: msg.provider,
          to: msg.to_address,
          kind: r.kind === 'session' ? 'session' : 'template',
          templateName: r.template_name as string | undefined,
          language: r.language as string | undefined,
          components: r.components as unknown[] | undefined,
          text: r.text as string | undefined,
        },
      };
    }
    // In flight: look again when the lease ends.
    await db.query(`update journey_enrollments set next_run_at = now() + make_interval(mins => $2) where id = $1`, [e.id, STALE_SEND_MINUTES]);
    return { kind: 'idle' };
  }

  if (node.config.template_key === 'cod_to_prepaid_paid' && e.trigger_ref_type === 'order') {
    const asked = await db.query(`select 1 from cod_confirmations where order_id = $1 and state = 'cancel_requested'`, [e.trigger_ref_id]);
    if (asked.rowCount) return skip('order_under_review');
  }
  if (e.trigger_type === 'back_in_stock' || e.trigger_type === 'price_drop') {
    const product = (e.context.product ?? {}) as { id?: unknown; variant_external_id?: unknown; price?: unknown };
    if (!isUuid(product.id)) return skip('product_unavailable');
    const v = await db.query<{ status: string; inventory_quantity: number | null; price: string | null }>(
      `select p.status, v.inventory_quantity, v.price::text from products p
         left join product_variants v on v.product_id = p.id and v.external_id = $2 where p.id = $1`,
      [product.id, String(product.variant_external_id ?? '')],
    );
    const row = v.rows[0];
    if (!row || row.status !== 'active') return skip('product_unavailable');
    // Sold out again, or the price went back up since: the message would be wrong.
    if (e.trigger_type === 'back_in_stock' && row.inventory_quantity !== null && row.inventory_quantity <= 0) return skip('product_unavailable');
    if (e.trigger_type === 'price_drop' && row.price !== null && product.price != null && Number(row.price) > Number(product.price)) return skip('product_unavailable');
  }
  if (e.trigger_type === 'product_viewed') {
    const pid = (e.context.product as { id?: unknown } | undefined)?.id;
    const live = isUuid(pid) ? await db.query(`select 1 from products where id = $1 and status = 'active'`, [pid]) : null;
    if (!live?.rowCount) return skip('product_unavailable');
    // The cart journey has priority (AC-11E-06): someone it is already reminding gets nothing here.
    const cart = await db.query(
      `select 1 from journey_enrollments e join journeys j on j.id = e.journey_id
        where e.contact_id = $1 and j.trigger_type = 'checkout_abandoned' and e.status in ('active', 'waiting') limit 1`,
      [e.contact_id],
    );
    if (cart.rowCount) {
      await finishStep(db, run.id, 'skipped', 'skipped_cart_journey');
      await exitEnrollment(db, e.id, 'exited', 'cart_started');
      return { kind: 'idle' };
    }
  }
  const contact = await contactRow(db, e.contact_id);
  if (!contact?.live || !contact.phone_e164) return skip('invalid_recipient');
  const suppressed = await db.query(
    `select 1 from contact_identities i join suppression_list s on s.address_hmac = i.value_hmac and s.channel = 'whatsapp'
        and (s.expires_at is null or s.expires_at > now())
      where i.contact_id = $1 and i.type = 'phone' and i.value = $2 limit 1`,
    [contact.id, contact.phone_e164],
  );
  if (suppressed.rowCount) return skip('suppressed');

  const session = typeof node.config.session_text === 'string';
  const lookup = objectLookup({ context: e.context, event: e.context.trigger_event ?? {}, contact: { first_name: contact.first_name } });
  let tpl: Awaited<ReturnType<typeof approvedTemplate>> = null;
  let purpose: 'marketing' | 'transactional' | 'service';
  if (session) {
    // Free-form replies are only allowed within 24 hours of the customer's last message.
    const recent = await db.query(
      `select 1 from inbound_messages where contact_id = $1 and received_at > now() - interval '24 hours' limit 1`,
      [contact.id],
    );
    if (!recent.rowCount) return skip('outside_session_window');
    purpose = 'service';
    const marketing = await consentState(db, contact.id, 'marketing');
    const transactional = await consentState(db, contact.id, 'transactional');
    if (transactional === 'withdrawn' && marketing !== 'granted') return skip('no_consent');
  } else {
    tpl = isUuid(node.config.template_id) ? await approvedTemplate(db, node.config.template_id) : null;
    if (!tpl?.approved) return skip('template_not_approved');
    const category = tpl.approved.category;
    purpose = category === 'marketing' ? 'marketing' : 'transactional';
    const marketing = await consentState(db, contact.id, 'marketing');
    if (purpose === 'marketing') {
      if (!consentAllows('marketing', marketing)) return skip('no_consent');
    } else {
      // Order updates: transactional consent, or a marketing opt-in (which covers more);
      // a transactional withdrawal always wins.
      const transactional = await consentState(db, contact.id, 'transactional');
      if (transactional === 'withdrawn' || !(consentAllows('transactional', transactional) || marketing === 'granted')) return skip('no_consent');
    }
    const settings = e.definition.settings ?? {};
    const pol = await messagingPolicies(db);
    if (purpose === 'marketing' && settings.respect_frequency_caps !== false) {
      const c = await db.query<{ day: number; week: number }>(
        `select count(*) filter (where created_at > now() - interval '24 hours')::int as day, count(*)::int as week
           from (select created_at from messages where contact_id = $1 and channel = 'whatsapp' and purpose = 'marketing'
                   and status in ('sending', 'sent', 'delivered', 'read') and created_at > now() - interval '7 days'
                 union all ${groupMarketingForContactSql('$1')}) x`,
        [contact.id],
      );
      const n = c.rows[0]!;
      if ((pol.cap > 0 && n.day >= pol.cap) || (pol.weeklyCap > 0 && n.week >= pol.weeklyCap)) return skip('frequency_cap');
    }
    if (purpose === 'marketing' && settings.respect_quiet_hours !== false && inQuietHours(new Date(), pol.quiet)) {
      const at = nextSendableTime(new Date(), pol.quiet);
      const maxDelay = parseDuration(node.config.max_delay);
      if (maxDelay != null && at.getTime() > run.started_at.getTime() + maxDelay) return skip('max_delay');
      await waitUntil(db, e, run.id, at, 'deferred');
      return { kind: 'idle' };
    }
    // A step's own send window (F-11F rule 5: "out for delivery" only 07:00–21:00), for any
    // purpose. Outside it the step waits for the window to open.
    const win = node.config.send_window as { start?: unknown; end?: unknown } | undefined;
    if (win && typeof win.start === 'string' && typeof win.end === 'string' && HHMM.test(win.start) && HHMM.test(win.end)) {
      const closed = { start: win.end, end: win.start };
      if (inQuietHours(new Date(), closed)) {
        const at = nextSendableTime(new Date(), closed);
        const maxDelay = parseDuration(node.config.max_delay);
        if (maxDelay != null && at.getTime() > run.started_at.getTime() + maxDelay) return skip('max_delay');
        await waitUntil(db, e, run.id, at, 'deferred');
        return { kind: 'idle' };
      }
    }
    // A parcel update that waited for its window is pointless once the parcel has arrived.
    if (node.config.skip_if_delivered === true) {
      const fid = (e.context.fulfillment as { id?: unknown } | undefined)?.id;
      if (typeof fid === 'string' && isUuid(fid)) {
        const d = await db.query(`select 1 from fulfillments where id = $1 and delivered_at is not null`, [fid]);
        if (d.rowCount) return skip('already_delivered');
      }
    }
  }

  const acc = await db.query<{ id: string; provider: string }>(
    `select id, provider from channel_accounts where channel = 'whatsapp' and status = 'active'
      order by (id = $1) desc, created_at limit 1`,
    [tpl?.approved?.channelAccountId ?? null],
  );
  const account = acc.rows[0];
  if (!account) return skip('channel_paused');

  const ins = await db.query<{ id: string; created_at: Date }>(
    `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, template_id, template_version_id,
                           journey_id, journey_enrollment_id, idempotency_key, status, pricing_category)
     values ($1, 'whatsapp', $2, $3, $4, $5, $6, $7, $8, $9, $10, 'sending', $11)
     returning id, created_at`,
    [workspaceId, account.id, contact.id, contact.phone_e164, purpose, tpl?.approved?.templateId ?? null, tpl?.approved?.versionId ?? null,
     e.journey_id, e.id, `jsr:${run.id}`, session ? 'service' : null],
  );
  const msgId = ins.rows[0]!.id;
  // Link the step to its message in SQL (the partition key keeps its microseconds there).
  await db.query(
    `update journey_step_runs s set message_id = m.id, message_created_at = m.created_at from messages m where s.id = $1 and m.id = $2`,
    [run.id, msgId],
  );

  let rendered: Record<string, unknown>;
  let pending: PendingSend;
  if (session) {
    let text = renderPlaceholders(String(node.config.session_text), lookup).trim().slice(0, 4096);
    // G4 "Recommend products": a product list from the number's catalog, else links in the text.
    const recCfg = node.config.recommend as { as?: unknown } | undefined;
    const shop = recCfg ? await stepCommerce(db, workspaceId, e, node, msgId, { discount: false, recs: 0, reorder: false }, 'whatsapp') : null;
    const recs = shop?.recommendations ?? [];
    let interactive: InteractiveMessage | null = null;
    if (recs.length && recCfg?.as === 'catalog') {
      const cat = await db.query<{ catalog_id: string | null }>(`select catalog_id from channel_accounts where id = $1`, [account.id]);
      const ids = cat.rows[0]?.catalog_id ? await catalogIdsFor(db, account.id, recs.map((r) => r.id)) : [];
      if (ids.length === 1) interactive = { kind: 'product', body: text.slice(0, 1024), catalogId: cat.rows[0]!.catalog_id!, retailerId: ids[0]! };
      else if (ids.length > 1)
        interactive = {
          kind: 'product_list',
          body: text.slice(0, 1024) || 'Picked for you 👇',
          header: 'Picked for you',
          catalogId: cat.rows[0]!.catalog_id!,
          sections: [{ title: 'Picked for you', retailerIds: ids.slice(0, 30) }],
        };
    }
    if (!interactive && recs.length)
      text = `${text}\n\n${(shop?.values.recs ?? []).map((r) => `• ${r.title}${r.url ? `: ${r.url}` : ''}`).join('\n')}`.trim().slice(0, 4096);
    rendered = interactive ? { kind: 'session', text, interactive } : { kind: 'session', text };
    pending = { messageId: msgId, provider: account.provider, to: contact.phone_e164, kind: 'session', text, ...(interactive ? { interactive } : {}) };
  } else {
    const approved = tpl!.approved!;
    const d = approved.draft;
    const needsLink = Object.entries(d.variables).some(([slot, v]) => slot.startsWith('button.') && ['link.tracked', 'checkout.recovery_url', 'order.tracking_url', 'payment.url', 'product.url'].includes(v.binding ?? ''));
    let linkCode: string | null = null;
    if (needsLink) {
      const dest = await linkDestination(db, e);
      if (dest) {
        linkCode = newLinkCode();
        const utm = { source: 'whatsapp', medium: 'nudgely_journey', campaign: utmSlug(e.journey_name), id: e.journey_id.slice(-12) };
        await db.query(
          `insert into short_links (workspace_id, code, message_id, message_created_at, destination_url, expires_at, source_type, source_id, node_id)
           select $1, $2, m.id, m.created_at, $3, now() + make_interval(days => $4), 'journey', $5, $6 from messages m where m.id = $7`,
          [workspaceId, linkCode, trackedDestination(dest, utm, linkCode), LINK_DAYS, e.journey_id, node.id, msgId],
        );
      }
    }
    const payloads = (node.config.button_payloads ?? {}) as Record<string, string>;
    const quickReplyPayloads: Record<number, string> = {};
    for (const [i, choice] of Object.entries(payloads))
      quickReplyPayloads[Number(i)] = formatButtonPayload(e.short_id, replyNodeFor(e.definition, node), choice, macFor(e.id, e.short_id, replyNodeFor(e.definition, node), choice));
    const order = (e.context.order ?? {}) as Record<string, unknown>;
    const checkout = (e.context.checkout ?? {}) as Record<string, unknown>;
    const fulfillment = (e.context.fulfillment ?? {}) as Record<string, unknown>;
    const payment = (e.context.payment ?? {}) as Record<string, unknown>;
    const product = (e.context.product ?? {}) as Record<string, unknown>;
    const loyalty = (e.context.loyalty ?? {}) as Record<string, unknown>;
    const delivery = (e.context.delivery ?? {}) as Record<string, unknown>;
    const review = (e.context.review ?? {}) as Record<string, unknown>;
    const ticket = (e.context.ticket ?? {}) as Record<string, unknown>;
    const prediction = (e.context.prediction ?? {}) as Record<string, unknown>;
    // G2–G4: a code from the step's pool, a reorder link, recommended products.
    const shop = await stepCommerce(db, workspaceId, e, node, msgId, templateCommerceNeeds(d), 'whatsapp');
    if (shop?.problems.includes('pool_empty') || shop?.problems.includes('pool_not_active')) {
      await db.query(
        `update messages set status = 'failed', error_code = 'missing_variable', error_message = $2, failed_at = now(), updated_at = now() where id = $1`,
        [msgId, shop.problems.includes('pool_empty') ? 'The code pool has no free codes' : 'The code pool is not active'],
      );
      await finishStep(db, run.id, 'skipped', 'skipped_no_discount_code');
      return moveOn(db, e, node);
    }
    const { components, missing } = buildSendComponents(d, {
      ...shop?.values,
      firstName: contact.first_name,
      fullName: [contact.first_name, contact.last_name].filter(Boolean).join(' '),
      shopName: (await db.query<{ name: string }>(`select name from workspaces where id = $1`, [workspaceId])).rows[0]?.name ?? '',
      welcomeCode: (await db.query<{ welcome_code: string | null }>(`select welcome_code from workspace_settings limit 1`)).rows[0]?.welcome_code ?? null,
      linkCode,
      orderName: (order.name as string | null) ?? null,
      addressAsk: (order.address_ask as string | null) ?? null,
      orderTotal: formatInr(order.total),
      paymentMethod: order.payment_method === 'cod' ? 'Cash on delivery' : order.payment_method === 'prepaid' ? 'Prepaid' : null,
      trackingUrl: (fulfillment.tracking_url as string | null) ?? null,
      courier: (fulfillment.tracking_company as string | null) ?? null,
      parcelItems: (fulfillment.items as string | null) ?? null,
      checkoutRecoveryUrl: (checkout.recovery_url as string | null) ?? null,
      checkoutTotal: formatInr(checkout.total),
      checkoutFirstItem: (checkout.first_item_title as string | null) ?? null,
      productTitle: (product.title as string | null) ?? null,
      productUrl: (product.url as string | null) ?? null,
      productPrice: product.price == null ? null : formatInr(product.price),
      productOldPrice: product.old_price == null ? null : formatInr(product.old_price),
      loyaltyPoints: formatPoints(loyalty.points as number | null),
      loyaltyBalance: formatPoints(loyalty.balance as number | null),
      loyaltyCouponCode: (loyalty.coupon_code as string | null) ?? null,
      loyaltyExpiresOn: formatLoyaltyDate(loyalty.expires_on as string | null),
      loyaltyTier: (loyalty.tier as string | null) ?? null,
      loyaltyReferralLink: (loyalty.referral_link as string | null) ?? null,
      deliveryReason: (delivery.reason as string | null) ?? null,
      deliveryCourier: (delivery.courier as string | null) ?? null,
      deliveryAwb: (delivery.awb as string | null) ?? null,
      reviewRating: review.rating == null ? null : String(review.rating),
      reviewProduct: (review.product_title as string | null) ?? null,
      ticketNumber: ticket.ticket_number == null ? null : `#${String(ticket.ticket_number)}`,
      ticketSubject: (ticket.subject as string | null) ?? null,
      lastProduct: (prediction.last_product as string | null) ?? null,
      // API events: "variables" in the event fill template slots, as in POST /v1/messages.
      ...(e.trigger_type === 'api_event' ? { overrides: eventVariables(e.context.trigger_event) } : {}),
      paymentUrl: (payment.url as string | null) ?? null,
      paymentAmount: formatInr(payment.amount),
      paymentSaving: Number(payment.saving) > 0 ? formatInr(payment.saving) : null,
      quickReplyPayloads,
    });
    if (missing.length) {
      await db.query(
        `update messages set status = 'failed', error_code = 'missing_variable', error_message = $2, failed_at = now(), updated_at = now() where id = $1`,
        [msgId, `No value for ${missing.join(', ')}`],
      );
      await finishStep(db, run.id, 'skipped', 'skipped_missing_variable');
      return moveOn(db, e, node);
    }
    // The step may send its own header file (a stored file or a picture variable) instead of
    // the template's sample, when the template has a header of that kind.
    const hm = node.config.header_media as StepMedia | undefined;
    if (hm && d.header.type === hm.kind) {
      const src = await resolveStepMedia(db, hm, lookup);
      if (!src) {
        await db.query(
          `update messages set status = 'failed', error_code = 'media_missing', error_message = 'Header file not found', failed_at = now(), updated_at = now() where id = $1`,
          [msgId],
        );
        await finishStep(db, run.id, 'skipped', 'skipped_media_missing');
        return moveOn(db, e, node);
      }
      const ref = src.fileId ? { id: `${MEDIA_REF_PREFIX}${src.fileId}` } : { link: src.link! };
      const at = components.findIndex((x) => (x as { type?: string }).type === 'header');
      if (at >= 0) components[at] = { type: 'header', parameters: [{ type: hm.kind, [hm.kind]: ref }] };
    }
    const buttons = d.buttons.map((b, i) => (b.type === 'quick_reply' ? { text: b.text, payload: quickReplyPayloads[i] ?? null } : { text: 'text' in b ? b.text : '' }));
    rendered = { kind: 'template', template_name: approved.name, language: approved.language, components, buttons };
    pending = { messageId: msgId, provider: account.provider, to: contact.phone_e164, kind: 'template', templateName: approved.name, language: approved.language, components, category: approved.category };
  }
  // If this message fails (now or when WhatsApp reports it), one SMS goes instead.
  if (fallbackTemplate) rendered.sms_fallback = { template_id: fallbackTemplate, values: smsValues(e) };
  await db.query(`update messages set rendered = $2 where id = $1`, [msgId, rendered]);
  await db.query(`update journey_enrollments set next_run_at = now() + make_interval(mins => $2) where id = $1`, [e.id, STALE_SEND_MINUTES]);
  return { kind: 'send', send: pending };
}

// ---------------------------------------------------------------------------
// Free-form steps: "Reply with buttons" and "Send media" (only inside the 24-hour window)
// ---------------------------------------------------------------------------

/** A step's file, ready to send: a stored brand file or an https link. Null when missing. */
async function resolveStepMedia(
  db: Queryable,
  m: StepMedia,
  lookup: (path: string) => unknown,
): Promise<{ kind: StepMedia['kind']; fileId?: string; link?: string; filename: string | null } | null> {
  if (isUuid(m.file_id)) {
    const f = await db.query<{ kind: string; filename: string | null }>(
      `select kind, filename from media_files where id = $1 and purpose = 'template' and status = 'stored'`,
      [m.file_id],
    );
    const row = f.rows[0];
    if (!row || row.kind !== m.kind) return null;
    return { kind: m.kind, fileId: m.file_id, filename: row.filename };
  }
  if (typeof m.url !== 'string' || m.kind === 'sticker') return null;
  const link = renderPlaceholders(m.url, lookup).trim();
  if (!/^https:\/\/[^\s"'<>]{1,2000}$/.test(link)) return null;
  return { kind: m.kind, link, filename: m.filename ?? null };
}

type GateResult =
  | { reason: string }
  | { reason: null; contact: NonNullable<Awaited<ReturnType<typeof contactRow>>>; phone: string; account: { id: string; provider: string } };

/** What every free-form step checks before sending: a reachable contact, the window, consent, a number. */
async function freeFormGate(db: Queryable, e: EnrollmentRowFull): Promise<GateResult> {
  const contact = await contactRow(db, e.contact_id);
  if (!contact?.live || !contact.phone_e164) return { reason: 'invalid_recipient' };
  const suppressed = await db.query(
    `select 1 from contact_identities i join suppression_list s on s.address_hmac = i.value_hmac and s.channel = 'whatsapp'
        and (s.expires_at is null or s.expires_at > now())
      where i.contact_id = $1 and i.type = 'phone' and i.value = $2 limit 1`,
    [contact.id, contact.phone_e164],
  );
  if (suppressed.rowCount) return { reason: 'suppressed' };
  // Free-form messages are only allowed within 24 hours of the customer's last message.
  const recent = await db.query(
    `select 1 from inbound_messages where contact_id = $1 and received_at > now() - interval '24 hours' limit 1`,
    [contact.id],
  );
  if (!recent.rowCount) return { reason: 'outside_session_window' };
  const marketing = await consentState(db, contact.id, 'marketing');
  const transactional = await consentState(db, contact.id, 'transactional');
  if (transactional === 'withdrawn' && marketing !== 'granted') return { reason: 'no_consent' };
  const acc = await db.query<{ id: string; provider: string }>(
    `select id, provider from channel_accounts where channel = 'whatsapp' and status = 'active' order by created_at limit 1`,
  );
  if (!acc.rows[0]) return { reason: 'channel_paused' };
  return { reason: null, contact, phone: contact.phone_e164, account: acc.rows[0] };
}

/** A service message for a free-form step, linked to the step (status 'sending': we hold the lease). */
async function insertSessionMessage(
  db: Queryable,
  workspaceId: string,
  e: EnrollmentRowFull,
  run: StepRun,
  g: Extract<GateResult, { reason: null }>,
  rendered: Record<string, unknown>,
): Promise<string> {
  const ins = await db.query<{ id: string }>(
    `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, journey_id, journey_enrollment_id,
                           idempotency_key, status, pricing_category, rendered)
     values ($1, 'whatsapp', $2, $3, $4, 'service', $5, $6, $7, 'sending', 'service', $8) returning id`,
    [workspaceId, g.account.id, g.contact.id, g.phone, e.journey_id, e.id, `jsr:${run.id}`, rendered],
  );
  const msgId = ins.rows[0]!.id;
  await db.query(
    `update journey_step_runs s set message_id = m.id, message_created_at = m.created_at from messages m where s.id = $1 and m.id = $2`,
    [run.id, msgId],
  );
  await db.query(`update journey_enrollments set next_run_at = now() + make_interval(mins => $2) where id = $1`, [e.id, STALE_SEND_MINUTES]);
  return msgId;
}

/**
 * The message a free-form step already made: 'done' once sent, 'failed' (finished as failed),
 * a send to retry (queued after a provider back-off), or 'wait' while it is in flight.
 */
async function followSessionMessage(
  db: Queryable,
  e: EnrollmentRowFull,
  run: StepRun,
): Promise<{ state: 'done' } | { state: 'failed' } | { state: 'wait' } | { state: 'resend'; send: PendingSend }> {
  const m = await db.query<{ status: string; stale: boolean; error_code: string | null; to_address: string | null; rendered: Record<string, unknown> | null; provider: string | null }>(
    `select m.status::text, m.updated_at < now() - make_interval(mins => $2) as stale, m.error_code, m.to_address, m.rendered, a.provider
       from messages m left join channel_accounts a on a.id = m.channel_account_id where m.id = $1`,
    [run.message_id, STALE_SEND_MINUTES],
  );
  const msg = m.rows[0];
  if (!msg) {
    await finishStep(db, run.id, 'failed', 'failed_missing');
    return { state: 'failed' };
  }
  if (['sent', 'delivered', 'read'].includes(msg.status)) return { state: 'done' };
  if (msg.status === 'failed') {
    await finishStep(db, run.id, 'failed', `failed_${msg.error_code ?? 'unknown'}`);
    return { state: 'failed' };
  }
  if (msg.status === 'sending' && msg.stale) {
    await db.query(
      `update messages set status = 'failed', error_code = 'outcome_unknown', failed_at = now(), updated_at = now() where id = $1 and status = 'sending'`,
      [run.message_id],
    );
    await finishStep(db, run.id, 'failed', 'failed_outcome_unknown');
    return { state: 'failed' };
  }
  if (msg.status === 'queued' && msg.provider && msg.to_address && msg.rendered) {
    await db.query(`update messages set status = 'sending', updated_at = now() where id = $1 and status = 'queued'`, [run.message_id]);
    await db.query(`update journey_enrollments set next_run_at = now() + make_interval(mins => $2) where id = $1`, [e.id, STALE_SEND_MINUTES]);
    const r = msg.rendered;
    return {
      state: 'resend',
      send: {
        messageId: run.message_id!,
        provider: msg.provider,
        to: msg.to_address,
        kind: 'session',
        text: (r.text as string | undefined) ?? '',
        ...(r.interactive ? { interactive: r.interactive } : {}),
        ...(r.media ? { media: r.media, caption: (r.caption as string | undefined) ?? '' } : {}),
      },
    };
  }
  await db.query(`update journey_enrollments set next_run_at = now() + make_interval(mins => $2) where id = $1`, [e.id, STALE_SEND_MINUTES]);
  return { state: 'wait' };
}

const freeFormLookup = (e: EnrollmentRowFull, firstName: string | null) =>
  objectLookup({ context: e.context, event: e.context.trigger_event ?? {}, contact: { first_name: firstName } });

/**
 * "Reply with buttons": an interactive message (up to 3 reply buttons, or a list of up to 10
 * rows) whose answers each lead down their own path; "timeout" when nobody answers in time.
 * Each option's id is a signed journey payload, so the tap routes back here (routeJourneyReply).
 * Outside the 24-hour window the step is skipped and the journey takes the "No reply" path.
 */
async function runSendButtons(db: Queryable, workspaceId: string, e: EnrollmentRowFull, node: JourneyNode, run: StepRun): Promise<StepResult> {
  const c = node.config;
  const skip = async (reason: string) => {
    await finishStep(db, run.id, 'skipped', `skipped_${reason}`);
    await db.query(`update journey_wait_tokens set completed_at = coalesce(completed_at, now()) where enrollment_id = $1 and node_id = $2`, [e.id, node.id]);
    return moveOn(db, e, node, 'timeout');
  };
  if (run.message_id) {
    const f = await followSessionMessage(db, e, run);
    if (f.state === 'resend') return { kind: 'send', send: f.send };
    if (f.state === 'wait') return { kind: 'idle' };
    if (f.state === 'failed') {
      await db.query(`update journey_wait_tokens set completed_at = coalesce(completed_at, now()) where enrollment_id = $1 and node_id = $2`, [e.id, node.id]);
      return moveOn(db, e, node, 'timeout');
    }
    // Sent: wait for a tap (or a typed answer) until the token runs out.
    const choice = typeof run.output?.choice === 'string' ? run.output.choice : null;
    if (choice) {
      await finishStep(db, run.id, 'succeeded', `choice:${choice}`);
      return moveOn(db, e, node, `choice:${choice}`);
    }
    const t = await db.query<{ id: string; expires_at: Date; completed_at: Date | null }>(
      `select id, expires_at, completed_at from journey_wait_tokens where enrollment_id = $1 and node_id = $2 order by created_at desc limit 1`,
      [e.id, node.id],
    );
    const token = t.rows[0];
    if (token && !token.completed_at && token.expires_at.getTime() > Date.now()) {
      await waitUntil(db, e, run.id, token.expires_at, 'waiting', 'waiting');
      return { kind: 'idle' };
    }
    if (token) await db.query(`update journey_wait_tokens set completed_at = coalesce(completed_at, now()) where id = $1`, [token.id]);
    await finishStep(db, run.id, 'succeeded', 'timeout');
    return moveOn(db, e, node, 'timeout');
  }

  const g = await freeFormGate(db, e);
  if (g.reason !== null) return skip(g.reason);
  const lookup = freeFormLookup(e, g.contact.first_name);
  const body = renderPlaceholders(String(c.body ?? ''), lookup).trim().slice(0, 1024);
  if (!body) return skip('missing_variable');
  const choices = buttonsChoicesOf(node);
  if (!choices.length) return skip('missing_variable');
  const idFor = (choice: string) => formatButtonPayload(e.short_id, node.id, choice, macFor(e.id, e.short_id, node.id, choice));
  const header = typeof c.header === 'string' && c.header.trim() ? renderPlaceholders(c.header, lookup).trim().slice(0, 60) : undefined;
  const footer = typeof c.footer === 'string' && c.footer.trim() ? c.footer.trim().slice(0, 60) : undefined;
  let msg: InteractiveMessage;
  if (c.style === 'list') {
    msg = {
      kind: 'list',
      body,
      ...(header ? { header } : {}),
      ...(footer ? { footer } : {}),
      button: String(c.list_button ?? 'Choose').trim().slice(0, 20) || 'Choose',
      sections: [{ rows: choices.map((ch) => ({ id: idFor(ch.id), title: ch.label.trim().slice(0, 24), ...(ch.description ? { description: ch.description.slice(0, 72) } : {}) })) }],
    };
  } else {
    let headerMedia: Extract<InteractiveMessage, { kind: 'buttons' }>['headerMedia'];
    if (c.header_media) {
      const src = await resolveStepMedia(db, c.header_media as StepMedia, lookup);
      if (!src || src.kind === 'sticker') return skip('media_missing');
      headerMedia = { kind: src.kind, ...(src.fileId ? { fileId: src.fileId } : { link: src.link! }) };
    }
    msg = {
      kind: 'buttons',
      body,
      ...(header && !headerMedia ? { header } : {}),
      ...(footer ? { footer } : {}),
      buttons: choices.map((ch) => ({ id: idFor(ch.id), title: ch.label.trim().slice(0, 20) })),
      ...(headerMedia ? { headerMedia } : {}),
    };
  }
  const text = interactivePreview(msg);
  const msgId = await insertSessionMessage(db, workspaceId, e, run, g, { kind: 'session', text, interactive: msg });
  // The wait starts now, so a tap that arrives before the next pass is never lost. Typing an
  // option's title also counts.
  await db.query(
    `insert into journey_wait_tokens (workspace_id, enrollment_id, node_id, kind, event_type, match, trigger_token_id, expires_at)
     values ($1, $2, $3, 'event', 'button_reply', $4, $5, now() + make_interval(secs => $6))`,
    [workspaceId, e.id, node.id, { choices: choices.map((ch) => ({ id: ch.id, text_intents: [ch.label] })) }, `local:${e.id}:${node.id}`, Math.round((parseDuration(c.timeout) ?? 86_400_000) / 1000)],
  );
  return { kind: 'send', send: { messageId: msgId, provider: g.account.provider, to: g.phone, kind: 'session', text, interactive: msg } };
}

function buttonsChoicesOf(node: JourneyNode): Array<{ id: string; label: string; description?: string }> {
  const raw = Array.isArray(node.config.choices) ? (node.config.choices as Array<Record<string, unknown>>) : [];
  return raw
    .filter((x) => typeof x?.id === 'string' && /^[a-z0-9_]{1,24}$/.test(x.id) && typeof x.label === 'string' && x.label.trim())
    .slice(0, 10)
    .map((x) => ({ id: x.id as string, label: x.label as string, ...(typeof x.description === 'string' && x.description.trim() ? { description: x.description.trim() } : {}) }));
}

/** "Send media": a photo, video, PDF or sticker with an optional caption, inside the window. */
async function runSendMedia(db: Queryable, workspaceId: string, e: EnrollmentRowFull, node: JourneyNode, run: StepRun): Promise<StepResult> {
  const skip = async (reason: string) => {
    await finishStep(db, run.id, 'skipped', `skipped_${reason}`);
    return moveOn(db, e, node);
  };
  if (run.message_id) {
    const f = await followSessionMessage(db, e, run);
    if (f.state === 'resend') return { kind: 'send', send: f.send };
    if (f.state === 'wait') return { kind: 'idle' };
    if (f.state === 'done') await finishStep(db, run.id, 'succeeded', 'sent');
    return moveOn(db, e, node);
  }
  const g = await freeFormGate(db, e);
  if (g.reason !== null) return skip(g.reason);
  const lookup = freeFormLookup(e, g.contact.first_name);
  const m = node.config.media as StepMedia | undefined;
  const src = m ? await resolveStepMedia(db, m, lookup) : null;
  if (!src) return skip('media_missing');
  const caption = src.kind === 'sticker' ? '' : renderPlaceholders(String(node.config.caption ?? ''), lookup).trim().slice(0, 1024);
  const media = {
    kind: src.kind,
    library: true,
    ...(src.fileId ? { id: src.fileId } : { link: src.link }),
    ...(src.filename ? { filename: src.filename } : {}),
  };
  const text = caption || mediaLabel(src.kind, { filename: src.filename });
  const msgId = await insertSessionMessage(db, workspaceId, e, run, g, { kind: 'session', text, caption, media });
  return { kind: 'send', send: { messageId: msgId, provider: g.account.provider, to: g.phone, kind: 'session', text, media, caption } };
}

/**
 * An email step: the email gate (consent for the email's purpose, suppression, caps), the
 * active sender, then the rendered email with tracked links and, for marketing, an unsubscribe
 * link. A retry after a provider back-off re-renders the same message (same links, same token).
 */
async function runSendEmail(db: Queryable, workspaceId: string, e: EnrollmentRowFull, node: JourneyNode, run: StepRun, linkBase: string): Promise<StepResult> {
  const skip = async (reason: string) => {
    await finishStep(db, run.id, 'skipped', `skipped_${reason}`);
    return moveOn(db, e, node);
  };
  let msgId: string | null = null;
  if (run.message_id) {
    const m = await db.query<{ status: string; stale: boolean; error_code: string | null }>(
      `select status::text, updated_at < now() - make_interval(mins => $2) as stale, error_code from messages where id = $1`,
      [run.message_id, STALE_SEND_MINUTES],
    );
    const msg = m.rows[0];
    if (!msg) return skip('missing_variable');
    if (['sent', 'delivered', 'read'].includes(msg.status)) {
      await finishStep(db, run.id, 'succeeded', 'sent');
      return moveOn(db, e, node);
    }
    if (msg.status === 'failed') {
      await finishStep(db, run.id, 'failed', `failed_${msg.error_code ?? 'unknown'}`);
      return moveOn(db, e, node);
    }
    if (msg.status === 'sending' && msg.stale) {
      await db.query(`update messages set status = 'failed', error_code = 'outcome_unknown', failed_at = now(), updated_at = now() where id = $1 and status = 'sending'`, [run.message_id]);
      await finishStep(db, run.id, 'failed', 'failed_outcome_unknown');
      return moveOn(db, e, node);
    }
    if (msg.status !== 'queued') {
      await db.query(`update journey_enrollments set next_run_at = now() + make_interval(mins => $2) where id = $1`, [e.id, STALE_SEND_MINUTES]);
      return { kind: 'idle' };
    }
    msgId = run.message_id;
  }
  const tpl = isUuid(node.config.email_template_id) ? await emailTemplateRow(db, node.config.email_template_id) : null;
  if (!tpl) return skip('template_missing');
  const settings = e.definition.settings ?? {};
  const pol = await messagingPolicies(db);
  const caps = tpl.purpose === 'marketing' && settings.respect_frequency_caps !== false ? { cap: pol.cap, weeklyCap: pol.weeklyCap } : {};
  const gate = await emailGate(db, e.contact_id, tpl.purpose, { ...caps, ...(msgId ? { excludeMessageId: msgId } : {}) });
  if (gate.reason) {
    if (msgId) await db.query(`update messages set status = 'skipped', skip_reason = $2, updated_at = now() where id = $1`, [msgId, gate.reason]);
    return skip(gate.reason);
  }
  if (tpl.purpose === 'marketing' && settings.respect_quiet_hours !== false && inQuietHours(new Date(), pol.quiet)) {
    await waitUntil(db, e, run.id, nextSendableTime(new Date(), pol.quiet), 'deferred');
    return { kind: 'idle' };
  }
  const sender = await activeEmailSender(db);
  if (!sender) return skip('channel_paused');
  if (!msgId) {
    const ins = await db.query<{ id: string }>(
      `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, email_template_id,
                             journey_id, journey_enrollment_id, idempotency_key, status)
       values ($1, 'email', $2, $3, $4, $5, $6, $7, $8, $9, 'sending') returning id`,
      [workspaceId, sender.id, e.contact_id, gate.email, tpl.purpose, tpl.id, e.journey_id, e.id, `jsr:${run.id}`],
    );
    msgId = ins.rows[0]!.id;
    await db.query(
      `update journey_step_runs s set message_id = m.id, message_created_at = m.created_at from messages m where s.id = $1 and m.id = $2`,
      [run.id, msgId],
    );
  } else {
    await db.query(`update messages set status = 'sending', updated_at = now() where id = $1`, [msgId]);
  }
  const order = (e.context.order ?? {}) as Record<string, unknown>;
  const checkout = (e.context.checkout ?? {}) as Record<string, unknown>;
  // G2–G4: the person's code, a reorder link and product cards, when the email uses them.
  const shop = await stepCommerce(db, workspaceId, e, node, msgId, emailCommerceNeeds(tpl), 'email');
  const rendered = await prepareEmail(
    db,
    workspaceId,
    { id: msgId, contactId: e.contact_id, to: gate.email! },
    tpl,
    {
      first_name: gate.firstName,
      order_name: (order.name as string | null) ?? null,
      order_total: formatInr(order.total),
      checkout_url: (checkout.recovery_url as string | null) ?? null,
      ...(shop ? emailCommerceFields(shop.values) : {}),
    },
    {
      linkBase,
      utm: { medium: 'nudgely_journey', campaign: utmSlug(e.journey_name), id: e.journey_id.slice(-12) },
      source: { type: 'journey', id: e.journey_id, nodeId: node.id },
      ...(shop ? { products: emailCards(shop.recommendations) } : {}),
    },
  );
  await db.query(`update journey_enrollments set next_run_at = now() + make_interval(mins => $2) where id = $1`, [e.id, STALE_SEND_MINUTES]);
  return {
    kind: 'send',
    send: {
      messageId: msgId,
      provider: sender.provider,
      to: gate.email!,
      kind: 'email',
      email: {
        messageId: msgId, accountId: sender.id, provider: sender.provider, ...senderHeaders(sender), to: gate.email!,
        subject: rendered.subject, html: rendered.html, text: rendered.text, headers: rendered.headers,
      },
    },
  };
}

/** An SMS step: queued through the SMS gate; the SMS task sends it (promotional ones 10:00–21:00). */
async function runSendSms(db: Queryable, workspaceId: string, e: EnrollmentRowFull, node: JourneyNode, run: StepRun): Promise<StepResult> {
  const templateId = node.config.sms_template_id;
  if (!isUuid(templateId)) {
    await finishStep(db, run.id, 'skipped', 'skipped_template_missing');
    return moveOn(db, e, node);
  }
  const r = await queueSms(db, workspaceId, { contactId: e.contact_id, templateId, values: smsValues(e), key: `jsr:${run.id}`, journeyId: e.journey_id, enrollmentId: e.id });
  if (!r.ok) {
    await finishStep(db, run.id, 'skipped', `skipped_${r.reason}`);
    return moveOn(db, e, node);
  }
  await db.query(
    `update journey_step_runs s set message_id = m.id, message_created_at = m.created_at from messages m where s.id = $1 and m.id = $2`,
    [run.id, r.messageId],
  );
  await finishStep(db, run.id, 'succeeded', 'sent');
  return moveOn(db, e, node);
}

/** Quick replies to a send are answered at the reply wait that follows it. */
function replyNodeFor(def: JourneyDefinition, send: JourneyNode): string {
  const next = nodeById(def, nextNodeId(def, send.id));
  return next?.type === 'wait_until_event' ? next.id : send.id;
}

/**
 * Where a tracked button leads: the payment link for a COD-to-prepaid offer, the courier's
 * tracking page for a shipment, the cart for an abandoned checkout, otherwise the store's home page (e.g. a shipment without tracking).
 */
async function linkDestination(db: Queryable, e: EnrollmentRowFull): Promise<string | null> {
  const checkout = (e.context.checkout ?? {}) as Record<string, unknown>;
  const fulfillment = (e.context.fulfillment ?? {}) as Record<string, unknown>;
  const order = (e.context.order ?? {}) as Record<string, unknown>;
  const payment = (e.context.payment ?? {}) as Record<string, unknown>;
  const product = (e.context.product ?? {}) as Record<string, unknown>;
  // The payment page is ours (built from the configured link domain, which is plain http in local
  // runs); everything else comes from store data and must be https.
  if (typeof payment.url === 'string' && /^https?:\/\//.test(payment.url)) return payment.url;
  for (const url of [product.url, fulfillment.tracking_url, checkout.recovery_url, order.status_url])
    if (typeof url === 'string' && /^https:\/\//.test(url)) return url;
  const s = await db.query<{ shop_domain: string }>(`select shop_domain::text from stores where uninstalled_at is null order by created_at limit 1`);
  return s.rows[0] ? `https://${s.rows[0].shop_domain}/` : null;
}

const TOKEN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const payToken = () => Array.from({ length: 24 }, () => TOKEN_ALPHABET[randomInt(TOKEN_ALPHABET.length)]).join('');

/**
 * Create (or reuse) the order's payment link: the order total less the merchant's discount,
 * payable for the workspace's link lifetime. The order must still be an open, unpaid COD order
 * the customer has not asked to cancel; otherwise the journey ends here.
 */
async function runPaymentLink(db: Queryable, workspaceId: string, e: EnrollmentRowFull, node: JourneyNode, run: StepRun, linkBase: string): Promise<StepResult> {
  const orderId = e.trigger_ref_type === 'order' ? e.trigger_ref_id : null;
  const o = isUuid(orderId)
    ? (
        await db.query<{ total: string; financial_status: string | null; payment_method: string; cod_status: string; cancelled_at: Date | null; cod_state: string | null; hours: number | null }>(
          `select o.total::text, o.financial_status, o.payment_method::text, o.cod_status::text, o.cancelled_at, c.state::text as cod_state,
                  (select payment_link_hours from workspace_settings limit 1) as hours
             from orders o left join cod_confirmations c on c.order_id = o.id where o.id = $1`,
          [orderId],
        )
      ).rows[0]
    : undefined;
  const closed =
    !o ||
    o.cancelled_at ||
    o.payment_method !== 'cod' ||
    ['paid', 'refunded', 'voided'].includes(o.financial_status ?? '') ||
    ['cancelled', 'converted_to_prepaid'].includes(o.cod_status) ||
    o.cod_state === 'cancel_requested';
  if (closed) {
    await finishStep(db, run.id, 'skipped', 'skipped_order_closed');
    await exitEnrollment(db, e.id, 'exited', 'order_closed');
    return { kind: 'idle' };
  }
  let link = (
    await db.query<{ id: string; url: string; amount: string; discount_amount: string; expires_at: Date }>(
      `select id, url, amount::text, discount_amount::text, expires_at from payment_links where journey_enrollment_id = $1 and status = 'created' order by created_at desc limit 1`,
      [e.id],
    )
  ).rows[0];
  if (!link) {
    const total = Number(o.total);
    const saving = prepaidSaving(total, await savedPrepaidDiscount(db));
    const token = payToken();
    // With a gateway connected (Razorpay, Cashfree or PayU) the link is a real one: the worker
    // creates it at the gateway and our short URL redirects there. Otherwise it is a test link.
    const gateway = await activeGatewayFor(db);
    link = (
      await db.query<{ id: string; url: string; amount: string; discount_amount: string; expires_at: Date }>(
        `insert into payment_links (workspace_id, order_id, contact_id, journey_enrollment_id, provider, provider_link_id, url, amount, discount_amount, expires_at, gateway_id, test_mode)
         values ($1, $2, $3, $4, $10::payment_link_provider, $5, $6, $7, $8, now() + make_interval(hours => $9), $11, $12)
         returning id, url, amount::text, discount_amount::text, expires_at`,
        [workspaceId, orderId, e.contact_id, e.id, token, `${linkBase}/pay/${token}`, (total - saving).toFixed(2), saving.toFixed(2), o.hours ?? 24, gateway ? gateway.provider : 'test', gateway?.id ?? null, gateway?.mode === 'test'],
      )
    ).rows[0]!;
  }
  const payment = { id: link.id, url: link.url, amount: Number(link.amount), saving: Number(link.discount_amount), expires_at: link.expires_at.toISOString() };
  await db.query(`update journey_enrollments set context = context || jsonb_build_object('payment', $2::jsonb) where id = $1`, [e.id, payment]);
  e.context = { ...e.context, payment };
  await finishStep(db, run.id, 'succeeded', 'link_created');
  return moveOn(db, e, node);
}

/** Wait for the customer to pay the link; ends when it is paid or when the link expires. */
async function runPaymentWait(db: Queryable, workspaceId: string, e: EnrollmentRowFull, node: JourneyNode, run: StepRun): Promise<StepResult> {
  const close = async (port: 'event' | 'timeout') => {
    await db.query(`update journey_wait_tokens set completed_at = coalesce(completed_at, now()) where enrollment_id = $1 and node_id = $2`, [e.id, node.id]);
    if (port === 'timeout') await db.query(`update payment_links set status = 'expired' where journey_enrollment_id = $1 and status = 'created'`, [e.id]);
    await finishStep(db, run.id, 'succeeded', port === 'event' ? 'paid' : 'timeout');
    return moveOn(db, e, node, port);
  };
  const paid = await db.query(`select 1 from payment_links where journey_enrollment_id = $1 and status = 'paid' limit 1`, [e.id]);
  if (paid.rowCount) return close('event');
  const t = await db.query<{ expires_at: Date }>(
    `select expires_at from journey_wait_tokens where enrollment_id = $1 and node_id = $2 order by created_at desc limit 1`,
    [e.id, node.id],
  );
  let until = t.rows[0]?.expires_at;
  if (!until) {
    const linkEnds = (e.context.payment as { expires_at?: string } | undefined)?.expires_at;
    until = linkEnds ? new Date(linkEnds) : new Date(Date.now() + (parseDuration(node.config.timeout) ?? 0));
    await db.query(
      `insert into journey_wait_tokens (workspace_id, enrollment_id, node_id, kind, event_type, match, trigger_token_id, expires_at)
       values ($1, $2, $3, 'event', $4, '{}', $5, $6)`,
      [workspaceId, e.id, node.id, String(node.config.event), `local:${e.id}:${node.id}`, until],
    );
  }
  if (until.getTime() > Date.now()) {
    await waitUntil(db, e, run.id, until, 'waiting', 'waiting');
    return { kind: 'idle' };
  }
  return close('timeout');
}

async function runNode(db: Queryable, workspaceId: string, e: EnrollmentRowFull, node: JourneyNode, linkBase: string): Promise<StepResult> {
  const run = await stepRunFor(db, workspaceId, e, node);
  if (['succeeded', 'skipped', 'failed', 'cancelled'].includes(run.status)) return moveOn(db, e, node); // already done
  const c = node.config;
  // G1/G6: a marketing step for someone in a holdout, or likely to block, sends nothing.
  if (!run.message_id) {
    const held = await journeyStepGate(db, { contactId: e.contact_id, journeyId: e.journey_id, nodeType: node.type, config: c });
    if (held) {
      await finishStep(db, run.id, 'skipped', `skipped_${held}`);
      return moveOn(db, e, node);
    }
  }
  switch (node.type) {
    case 'send_whatsapp':
      return runSend(db, workspaceId, e, node, run);

    case 'send_email':
      return runSendEmail(db, workspaceId, e, node, run, linkBase);

    case 'send_sms':
      return runSendSms(db, workspaceId, e, node, run);

    case 'send_buttons':
      return runSendButtons(db, workspaceId, e, node, run);

    case 'send_media':
      return runSendMedia(db, workspaceId, e, node, run);

    case 'wait_delay': {
      const base = c.relative_to === 'enrollment_start' ? e.entered_at : run.started_at;
      const at = new Date(base.getTime() + (parseDuration(c.duration) ?? 0));
      if (at.getTime() > Date.now()) {
        await waitUntil(db, e, run.id, at, 'waiting');
        return { kind: 'idle' };
      }
      await finishStep(db, run.id, 'succeeded', 'done');
      return moveOn(db, e, node);
    }

    case 'wait_until_event': {
      if (isEventWait(node)) return runPaymentWait(db, workspaceId, e, node, run);
      const t = await db.query<{ id: string; expires_at: Date; completed_at: Date | null }>(
        `select id, expires_at, completed_at from journey_wait_tokens where enrollment_id = $1 and node_id = $2 order by created_at desc limit 1`,
        [e.id, node.id],
      );
      const token = t.rows[0];
      const choice = typeof run.output?.choice === 'string' ? run.output.choice : null;
      if (choice) {
        await finishStep(db, run.id, 'succeeded', `choice:${choice}`);
        return moveOn(db, e, node, `choice:${choice}`);
      }
      if (!token) {
        const at = new Date(Date.now() + (parseDuration(c.timeout) ?? 0));
        await db.query(
          `insert into journey_wait_tokens (workspace_id, enrollment_id, node_id, kind, event_type, match, trigger_token_id, expires_at)
           values ($1, $2, $3, 'event', $4, $5, $6, $7)`,
          [workspaceId, e.id, node.id, String(c.event ?? 'button_reply'), { choices: c.choices ?? [] }, `local:${e.id}:${node.id}`, at],
        );
        await waitUntil(db, e, run.id, at, 'waiting', 'waiting');
        return { kind: 'idle' };
      }
      if (!token.completed_at && token.expires_at.getTime() > Date.now()) {
        await waitUntil(db, e, run.id, token.expires_at, 'waiting', 'waiting');
        return { kind: 'idle' };
      }
      await db.query(`update journey_wait_tokens set completed_at = coalesce(completed_at, now()) where id = $1`, [token.id]);
      await finishStep(db, run.id, 'succeeded', 'timeout');
      return moveOn(db, e, node, 'timeout');
    }

    case 'condition': {
      const settings = await workspaceSettings(db);
      const contact = await contactRow(db, e.contact_id);
      const ok = evaluateRules(c.if as never, objectLookup({ context: e.context, event: e.context.trigger_event ?? {}, contact: contact ?? {}, workspace: { settings }, enrollment: { contact_id: e.contact_id } }));
      await finishStep(db, run.id, 'succeeded', ok ? 'branch:true' : 'branch:false');
      return moveOn(db, e, node, ok ? 'true' : 'false');
    }

    case 'update_contact': {
      const lookup = objectLookup({ context: e.context, event: e.context.trigger_event ?? {}, enrollment: { contact_id: e.contact_id } });
      const tags = Array.isArray(c.add_tags) ? (c.add_tags as unknown[]).map(String).filter((t) => /^[a-z0-9_:-]{1,64}$/i.test(t)) : [];
      const attrs: Record<string, string> = {};
      if (c.set_attributes && typeof c.set_attributes === 'object')
        for (const [k, v] of Object.entries(c.set_attributes as Record<string, unknown>))
          if (/^[a-z0-9_]{1,64}$/.test(k)) attrs[k] = renderPlaceholders(String(v ?? ''), lookup).slice(0, 500);
      await db.query(
        `update contacts set tags = (select coalesce(array_agg(distinct t order by t), '{}') from unnest(tags || $2::text[]) t),
                             attributes = attributes || $3::jsonb, updated_at = now()
          where id = $1`,
        [e.contact_id, tags, attrs],
      );
      await finishStep(db, run.id, 'succeeded', 'done');
      return moveOn(db, e, node);
    }

    case 'commerce_action': {
      const orderId = e.trigger_ref_type === 'order' ? e.trigger_ref_id : ((e.context.order as Record<string, unknown> | undefined)?.id as string | undefined);
      const tag = String(c.value ?? '').slice(0, 64);
      if (c.action !== 'add_order_tag' || !isUuid(orderId) || !/^[a-z0-9_:-]{1,64}$/i.test(tag)) {
        await finishStep(db, run.id, 'skipped', c.action !== 'add_order_tag' ? 'skipped_not_available' : 'skipped_no_order');
        return moveOn(db, e, node);
      }
      await db.query(
        `update orders set tags = (select coalesce(array_agg(distinct t order by t), '{}') from unnest(tags || array[$2]::text[]) t),
                           cod_status = case
                             when $2 = 'cod_confirmed' and cod_status in ('pending_confirmation', 'unconfirmed_timeout') then 'confirmed'::cod_status
                             when $2 = 'cod_unconfirmed' and cod_status = 'pending_confirmation' then 'unconfirmed_timeout'::cod_status
                             else cod_status end
          where id = $1`,
        [orderId, tag],
      );
      const state = { cod_confirmed: 'confirmed', cod_cancel_requested: 'cancel_requested', cod_address_change: 'address_change_requested', cod_unconfirmed: 'unconfirmed' }[tag];
      if (state) await codState(db, workspaceId, e, state);
      await finishStep(db, run.id, 'succeeded', `tag:${tag}`);
      return moveOn(db, e, node);
    }

    case 'exit':
      await finishStep(db, run.id, 'succeeded', 'done');
      await exitEnrollment(db, e.id, 'completed', typeof c.reason === 'string' ? c.reason.slice(0, 60) : 'completed');
      return { kind: 'idle' };

    case 'webhook_call':
      if (isPaymentLinkStep(node)) return runPaymentLink(db, workspaceId, e, node, run, linkBase);
      await finishStep(db, run.id, 'skipped', 'skipped_not_available');
      return moveOn(db, e, node);

    default:
      // Anything unknown: passed over, recorded.
      await finishStep(db, run.id, 'skipped', 'skipped_not_available');
      return moveOn(db, e, node);
  }
}

/** One node of one enrollment, in its own transaction. */
async function stepOnce(pool: Pool, workspaceId: string, enrollmentId: string, linkBase: string): Promise<StepResult> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<EnrollmentRowFull>(
      `select e.id, e.journey_id, j.name as journey_name, j.status as journey_status, j.trigger_type, e.contact_id, e.short_id, e.status,
              e.current_node_id, e.context, e.entered_at, e.trigger_ref_type, e.trigger_ref_id, v.definition
         from journey_enrollments e join journeys j on j.id = e.journey_id join journey_versions v on v.id = e.journey_version_id
        where e.id = $1 and e.status in ('active', 'waiting') and e.next_run_at <= now()
        for update of e skip locked`,
      [enrollmentId],
    );
    const e = r.rows[0];
    if (!e) return { kind: 'idle' };
    if (e.journey_status !== 'active') {
      // Held while the journey is paused; turning it back on wakes it.
      await db.query(`update journey_enrollments set next_run_at = null where id = $1`, [e.id]);
      return { kind: 'idle' };
    }
    const maxAge = parseDuration(e.definition.settings?.max_enrollment_age);
    if (maxAge != null && e.entered_at.getTime() + maxAge < Date.now()) {
      await exitEnrollment(db, e.id, 'exited', 'expired');
      return { kind: 'idle' };
    }
    let node = nodeById(e.definition, e.current_node_id);
    if (!node) {
      const first = nodeById(e.definition, nextNodeId(e.definition, 'trigger'));
      if (!first) {
        await exitEnrollment(db, e.id, 'failed', 'invalid_definition');
        return { kind: 'idle' };
      }
      await db.query(`update journey_enrollments set current_node_id = $2 where id = $1`, [e.id, first.id]);
      node = first;
    }
    return runNode(db, workspaceId, e, node, linkBase);
  });
}

async function recordSend(pool: Pool, workspaceId: string, s: PendingSend, out: SendOutcome): Promise<{ providerMessageId: string; sentAt: Date } | null> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    let sent: { providerMessageId: string; sentAt: Date } | null = null;
    if (out.ok) {
      const r = await db.query<{ sent_at: Date }>(
        `with u as (
           update messages set status = 'sent', provider_message_id = $2, pricing_category = coalesce($3, pricing_category),
                  send_route = coalesce($5, send_route), sent_at = now(), updated_at = now()
            where id = $1 and status = 'sending' returning id, created_at, sent_at),
         ev as (
           insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, provider_status)
           select $4, now(), id, created_at, 'sent', 'accepted' from u)
         select sent_at from u`,
        [s.messageId, out.providerMessageId, out.pricingCategory ?? null, workspaceId, sendRoute(out.route)],
      );
      if (r.rows[0]) sent = { providerMessageId: out.providerMessageId!, sentAt: r.rows[0].sent_at };
    } else if (out.retryable) {
      await db.query(`update messages set status = 'queued', updated_at = now() where id = $1 and status = 'sending'`, [s.messageId]);
    } else {
      await db.query(
        `with u as (
           update messages set status = 'failed', error_code = $2, error_message = $3, failed_at = now(), updated_at = now()
            where id = $1 and status = 'sending' returning id, created_at)
         insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, error_code)
         select $4, now(), id, created_at, 'failed', $2 from u`,
        [s.messageId, out.errorKind ?? 'unknown', out.errorCode ?? null, workspaceId],
      );
    }
    // Look at the enrollment again now (or after the provider's back-off).
    const delayMs = out.ok || !out.retryable ? 0 : Math.min(out.retryAfterMs ?? 30_000, 15 * 60_000);
    await db.query(
      `update journey_enrollments e set next_run_at = now() + make_interval(secs => $2)
         from journey_step_runs s where s.message_id = $1 and e.id = s.enrollment_id and e.status in ('active', 'waiting')`,
      [s.messageId, delayMs / 1000],
    );
    return sent;
  });
}

/**
 * Queued keyword confirmation replies (messages with idempotency_key 'auto:...', written by
 * inbound processing): claim them as the lease, then send each as a session message. A reply
 * older than a day, or left 'sending' past the stale limit, is failed instead of sent late.
 */
async function sendAutoReplies(pool: Pool, workspaceId: string, sender: JourneySender, result: AdvanceResult) {
  const claimed = await withWorkspace(pool, sys(workspaceId), async (db) => {
    await db.query(
      `with u as (
         update messages set status = 'failed', error_code = case when status = 'sending' then 'outcome_unknown' else 'expired' end,
                failed_at = now(), updated_at = now()
          where idempotency_key like 'auto:%'
            and ((status = 'sending' and updated_at < now() - make_interval(mins => $1))
              or (status = 'queued' and created_at < now() - interval '1 day'))
          returning id, created_at, error_code)
       insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, error_code)
       select $2, now(), id, created_at, 'failed', error_code from u`,
      [STALE_SEND_MINUTES, workspaceId],
    );
    const r = await db.query<{ id: string; to_address: string | null; text: string | null; interactive: unknown; media: unknown; caption: string | null; provider: string; tpl: { template_name: string; language: string; components: unknown[]; category?: string } | null; button: { title: string; url: string } | null; human_agent: boolean }>(
      `with c as (
         select m.id from messages m
          where m.status = 'queued' and m.idempotency_key like 'auto:%' and m.created_at > now() - interval '1 day'
          order by m.created_at limit 50 for update skip locked)
       update messages m set status = 'sending', updated_at = now()
         from c, channel_accounts a
        where m.id = c.id and a.id = m.channel_account_id
       returning m.id, m.to_address, m.rendered->>'text' as text, m.rendered->'interactive' as interactive,
                 m.rendered->'media' as media, m.rendered->>'caption' as caption, a.provider,
                 case when m.rendered->>'kind' = 'template' then m.rendered end as tpl,
                 m.rendered->'button' as button, coalesce((m.rendered->>'human_agent')::boolean, false) as human_agent`,
    );
    return r.rows;
  });
  for (const m of claimed) {
    const send: PendingSend = { messageId: m.id, provider: m.provider, to: m.to_address ?? '', kind: m.tpl ? 'template' : 'session', text: m.text ?? '' };
    let out: SendOutcome;
    if (m.tpl && m.to_address) {
      // A template queued by the public API (POST /v1/messages).
      try {
        out = await sender.template(m.provider, {
          messageId: m.id, to: m.to_address, templateName: m.tpl.template_name, language: m.tpl.language,
          components: m.tpl.components ?? [], ...(m.tpl.category ? { category: m.tpl.category } : {}),
        });
      } catch (err) {
        out = { ok: false, errorKind: 'unknown', errorCode: String((err as Error)?.message ?? err).slice(0, 60), retryable: false };
      }
    } else if (!m.to_address || !m.text) out = { ok: false, errorKind: 'invalid_request', errorCode: 'no_address', retryable: false };
    else
      try {
        out = await sender.session(m.provider, {
          messageId: m.id, to: m.to_address, text: m.text, ...(m.interactive ? { interactive: m.interactive } : {}),
          ...(m.media ? { media: m.media, caption: m.caption ?? '' } : {}),
          ...(m.button ? { button: m.button } : {}),
          ...(m.human_agent ? { humanAgent: true } : {}),
        });
      } catch (err) {
        out = { ok: false, errorKind: 'unknown', errorCode: String((err as Error)?.message ?? err).slice(0, 60), retryable: false };
      }
    const sent = await recordSend(pool, workspaceId, send, out);
    if (sent) result.sent.push({ provider: m.provider, ...sent });
  }
  result.autoReplies = claimed.length;
}

export interface AdvanceResult {
  enrollments: number;
  steps: number;
  sent: Array<{ provider: string; providerMessageId: string; sentAt: Date }>;
  /** Keyword confirmation replies picked up this run. */
  autoReplies: number;
  /** Emails sent this run (the worker records test-sender receipts for these). */
  emailSent?: Array<{ provider: string; messageId: string; to: string; providerMessageId: string; sentAt: Date }>;
}

/** Advance every due enrollment of one workspace (worker task `journeys-advance`). */
export async function advanceDueEnrollments(
  pool: Pool,
  workspaceId: string,
  sender: JourneySender,
  opts: { limit?: number; deadlineMs?: number; linkBase?: string } = {},
): Promise<AdvanceResult> {
  // The short-link domain also serves payment pages (/pay/<token>: test links, or a redirect to Razorpay).
  const linkBase = (opts.linkBase ?? process.env.LINK_BASE_URL ?? 'https://go.nudgely.app').replace(/\/+$/, '');
  const due = await withWorkspace(pool, sys(workspaceId), async (db) =>
    (
      await db.query<{ id: string }>(
        `select id from journey_enrollments where status in ('active', 'waiting') and next_run_at <= now() order by next_run_at limit $1`,
        [Math.min(Math.max(opts.limit ?? 100, 1), 1000)],
      )
    ).rows.map((x) => x.id),
  );
  const started = Date.now();
  const result: AdvanceResult = { enrollments: 0, steps: 0, sent: [], autoReplies: 0 };
  await sendAutoReplies(pool, workspaceId, sender, result);
  for (const id of due) {
    if (opts.deadlineMs && Date.now() - started > opts.deadlineMs) break;
    result.enrollments++;
    for (let i = 0; i < MAX_STEPS_PER_CALL; i++) {
      const r = await stepOnce(pool, workspaceId, id, linkBase);
      result.steps++;
      if (r.kind === 'idle') break;
      if (r.kind === 'send') {
        let out: SendOutcome;
        try {
          out =
            r.send.kind === 'email'
              ? sender.email
                ? await sender.email(r.send.email!)
                : { ok: false, errorKind: 'bad_request', errorCode: 'email_not_available', retryable: false }
              : r.send.kind === 'session'
              ? await sender.session(r.send.provider, {
                  messageId: r.send.messageId, to: r.send.to, text: r.send.text ?? '',
                  ...(r.send.interactive ? { interactive: r.send.interactive } : {}),
                  ...(r.send.media ? { media: r.send.media, caption: r.send.caption ?? '' } : {}),
                })
              : await sender.template(r.send.provider, {
                  messageId: r.send.messageId,
                  to: r.send.to,
                  templateName: r.send.templateName ?? '',
                  language: r.send.language ?? 'en',
                  components: r.send.components ?? [],
                  ...(r.send.category ? { category: r.send.category } : {}),
                });
        } catch (err) {
          out = { ok: false, errorKind: 'unknown', errorCode: String((err as Error)?.message ?? err).slice(0, 60), retryable: false };
        }
        const sent = await recordSend(pool, workspaceId, r.send, out);
        if (sent && r.send.kind === 'email') (result.emailSent ??= []).push({ provider: r.send.provider, messageId: r.send.messageId, to: r.send.to, ...sent });
        else if (sent) result.sent.push({ provider: r.send.provider, ...sent });
        if (!out.ok && out.retryable) break;
      }
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Replies → waiting enrollments (called inside inbound processing)
// ---------------------------------------------------------------------------
/**
 * Route an inbound reply to the enrollment waiting for it (doc 08 §11): a journey quick-reply
 * payload first (verified against the enrollment and its contact), else a typed answer that
 * matches exactly one choice of exactly one waiting enrollment of this contact.
 */
export async function routeJourneyReply(
  db: Queryable,
  contactId: string,
  reply: { payload?: string | null; text?: string | null; intent: string },
): Promise<{ enrollmentId: string; choice: string } | null> {
  const p = parseButtonPayload(reply.payload);
  let hit: { enrollmentId: string; nodeId: string; choice: string; via: string } | null = null;
  if (p) {
    const e = await db.query<{ id: string }>(
      `select id from journey_enrollments where short_id = $1 and contact_id = $2 and status = 'waiting'`,
      [p.shortId, contactId],
    );
    const id = e.rows[0]?.id;
    if (id && macFor(id, p.shortId, p.nodeId, p.choice) === p.mac) hit = { enrollmentId: id, nodeId: p.nodeId, choice: p.choice, via: 'button' };
  } else if (reply.intent === 'free_text' || reply.intent === 'other') {
    const open = await db.query<{ enrollment_id: string; node_id: string; match: { choices?: WaitChoice[] } }>(
      `select t.enrollment_id, t.node_id, t.match from journey_wait_tokens t join journey_enrollments e on e.id = t.enrollment_id
        where e.contact_id = $1 and e.status = 'waiting' and t.completed_at is null and t.expires_at > now() and t.kind = 'event'`,
      [contactId],
    );
    const matches = open.rows
      .map((t) => ({ t, choice: matchTextChoice(t.match.choices ?? [], reply.text) }))
      .filter((x) => x.choice);
    if (matches.length === 1) hit = { enrollmentId: matches[0]!.t.enrollment_id, nodeId: matches[0]!.t.node_id, choice: matches[0]!.choice!, via: 'text' };
  }
  if (!hit) return null;
  const tok = await db.query<{ id: string; match: { choices?: WaitChoice[] } }>(
    `update journey_wait_tokens set completed_at = now()
      where enrollment_id = $1 and node_id = $2 and completed_at is null and expires_at > now() returning id, match`,
    [hit.enrollmentId, hit.nodeId],
  );
  if (!tok.rows[0]) return null;
  if (!(tok.rows[0].match.choices ?? []).some((c) => c.id === hit.choice)) return null;
  await db.query(
    `update journey_step_runs set output = jsonb_build_object('choice', $3::text, 'via', $4::text) where enrollment_id = $1 and node_id = $2 and attempt = 1`,
    [hit.enrollmentId, hit.nodeId, hit.choice, hit.via],
  );
  await db.query(`update journey_enrollments set status = 'active', next_run_at = now() where id = $1 and status = 'waiting'`, [hit.enrollmentId]);
  return { enrollmentId: hit.enrollmentId, choice: hit.choice };
}

/** Workspaces with events to dispatch or enrollments due (worker sweep). */
export async function workspacesWithJourneyWork(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_journey_work($1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

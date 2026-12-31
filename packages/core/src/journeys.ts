import { normaliseKeyword } from './replies';
import { INTERACTIVE_LIMITS } from './interactive';

/**
 * Journey definitions (doc 08, schema_version 1.0): a graph of nodes joined by edges, a
 * trigger, goals that end an enrollment early, and re-entry rules. This module is pure: types,
 * ISO-8601 durations, the validator, the rule evaluator and the quick-reply payload format.
 * The runner that executes a definition lives in @nudgely/db (journeys.ts).
 */

export type JourneyStatus = 'draft' | 'active' | 'paused' | 'archived';
export type EnrollmentStatus =
  'active' | 'waiting' | 'completed' | 'exited' | 'failed' | 'cancelled';

export type RuleOperator =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'not_in'
  | 'is_true'
  | 'is_false'
  | 'exists'
  | 'not_exists'
  | 'contains';

export interface Rule {
  field: string;
  operator: RuleOperator;
  value?: unknown;
}
export interface RuleGroup {
  op: 'and' | 'or';
  rules: Array<Rule | RuleGroup>;
}

export interface JourneyNode {
  id: string;
  type: string;
  label?: string;
  config: Record<string, unknown>;
}
export interface JourneyEdge {
  from: string;
  to: string;
  port?: string;
}
export interface JourneyGoal {
  id: string;
  event: string;
  match?: RuleGroup;
  action?: string;
  within?: string;
  counts_as_conversion?: boolean;
}
export interface JourneyDefinition {
  schema_version: string;
  trigger: { type: string; filters?: RuleGroup; abandon_after?: string };
  entry?: { require_channel_reachable?: string[] };
  goals?: JourneyGoal[];
  nodes: JourneyNode[];
  edges: JourneyEdge[];
  reentry?: {
    mode?: string;
    entry_key?: string;
    cooldown?: string;
    on_retrigger_while_active?: string;
    /** Reorder journeys (order_due, reorder_due): days the shared reorder slot stays taken (default 21). */
    shared_slot_days?: number;
  };
  settings?: {
    max_enrollment_age?: string;
    respect_quiet_hours?: boolean;
    respect_frequency_caps?: boolean;
    conversion_window?: string;
    timezone_strategy?: string;
  };
}

/** Node types the runner executes. */
export const RUNNABLE_NODE_TYPES = [
  'send_whatsapp',
  'send_email',
  'send_sms',
  'send_buttons',
  'send_media',
  'wait_delay',
  'wait_until_event',
  'condition',
  'update_contact',
  'commerce_action',
  'exit',
] as const;
/**
 * Node types the runner passes over (recorded as skipped, then the next step runs): their
 * channel or integration is not built yet. A journey that uses one says so on its page.
 */
export const PASS_THROUGH_NODE_TYPES = ['webhook_call'] as const;

export const NODE_TYPE_LABELS: Record<string, string> = {
  send_whatsapp: 'Send WhatsApp',
  send_email: 'Send email',
  send_sms: 'Send SMS',
  send_buttons: 'Reply with buttons',
  send_media: 'Send media',
  wait_delay: 'Wait',
  wait_until_event: 'Wait for reply',
  condition: 'Check',
  split_random: 'Random split',
  update_contact: 'Update contact',
  commerce_action: 'Tag order',
  webhook_call: 'Call webhook',
  exit: 'Finish',
};

export const TRIGGER_LABELS: Record<string, string> = {
  checkout_abandoned: 'Cart abandoned',
  order_created: 'Order placed',
  order_cod_created: 'Cash-on-delivery order placed',
  order_cod_confirmed: 'Customer confirms a cash-on-delivery order',
  order_paid: 'Order paid',
  order_cancelled: 'Order cancelled',
  fulfillment_created: 'Order shipped',
  fulfillment_status_changed: 'Delivery status changed',
  customer_created: 'New customer',
  marketing_consent_granted: 'Subscribed to marketing',
  product_viewed: 'Viewed a product',
  api_event: 'An event sent through the API',
  back_in_stock: 'A product they wanted is back in stock',
  price_drop: 'A product they wanted got cheaper',
  birthday: 'Their birthday',
  loyalty_points_earned: 'They earned loyalty points',
  loyalty_points_expiring: 'Their loyalty points are about to expire',
  loyalty_coupon_issued: 'They got a loyalty coupon',
  loyalty_tier_changed: 'Their loyalty tier changed',
  loyalty_referral_reward: 'They got a referral reward',
  delivery_failed: 'A delivery attempt failed (NDR)',
  review_created: 'They left a product review',
  ticket_created: 'A support ticket was opened for them',
  ticket_resolved: 'Their support ticket was resolved',
  churn_risk_high: 'They moved into high churn risk (predicted)',
  cod_high_risk: 'COD order with high RTO risk',
  address_check_needed: 'COD order with an incomplete address',
  order_due: 'Their predicted next order date arrived',
  call_missed: 'They called on WhatsApp and nobody answered',
  reorder_due: 'A product they bought is due for reorder',
};

/** Domain event type (outbox) → journey trigger type. */
export const EVENT_TRIGGERS: Record<string, string> = {
  'checkout.abandoned': 'checkout_abandoned',
  'order.created': 'order_created',
  'order.cod_created': 'order_cod_created',
  'order.cod_confirmed': 'order_cod_confirmed',
  'order.paid': 'order_paid',
  'order.cancelled': 'order_cancelled',
  'fulfillment.created': 'fulfillment_created',
  'fulfillment.status_changed': 'fulfillment_status_changed',
  'customer.created': 'customer_created',
  'consent.marketing_granted': 'marketing_consent_granted',
  'storefront.product_viewed': 'product_viewed',
  // POST /v1/events: filter on event.name in the journey's trigger.
  'api.event': 'api_event',
  'product.back_in_stock': 'back_in_stock',
  'product.price_dropped': 'price_drop',
  'contact.birthday': 'birthday',
  // Loyalty program webhooks (Nector, Settings → Loyalty).
  'loyalty.points_earned': 'loyalty_points_earned',
  'loyalty.points_expiring': 'loyalty_points_expiring',
  'loyalty.coupon_issued': 'loyalty_coupon_issued',
  'loyalty.tier_changed': 'loyalty_tier_changed',
  'loyalty.referral_reward': 'loyalty_referral_reward',
  // App integrations (Settings → Integrations): Shiprocket NDR, Judge.me reviews.
  'delivery.failed': 'delivery_failed',
  'review.created': 'review_created',
  // Helpdesks (Gorgias, Freshdesk).
  'ticket.created': 'ticket_created',
  'ticket.resolved': 'ticket_resolved',
  // Predictions (nightly).
  'prediction.churn_risk_high': 'churn_risk_high',
  'prediction.order_due': 'order_due',
  // COD risk (C7), raised when a new COD order syncs.
  'order.cod_high_risk': 'cod_high_risk',
  'order.address_check_needed': 'address_check_needed',
  // WhatsApp calling (C8): a customer call nobody answered (or the team declined).
  'call.missed': 'call_missed',
  // Replenishment (G3): N days before a product they bought runs out.
  'product.reorder_due': 'reorder_due',
};

/**
 * One reorder slot per customer. "Running low? (predicted)" (trigger order_due: the customer's
 * own predicted next order date) and "Time to reorder" (trigger reorder_due: each product's usual
 * reorder time) both ask the customer to buy again, so a customer gets only one of them per
 * window: whichever triggers first wins, and the other is skipped with REORDER_SLOT_SKIP.
 */
export const REORDER_SLOT_TRIGGERS: readonly string[] = ['order_due', 'reorder_due'];
export const REORDER_SLOT_DEFAULT_DAYS = 21;
export const REORDER_SLOT_SKIP = 'reorder_already_nudged';
export const REORDER_SLOT_PLAYBOOKS: Record<string, string> = {
  order_due_reminder: 'order_due',
  product_reorder: 'reorder_due',
};

export const isReorderSlotTrigger = (trigger: string | null | undefined): boolean =>
  !!trigger && REORDER_SLOT_TRIGGERS.includes(trigger);

/**
 * An enrollment the shared reorder slot skipped never started the journey: it is left out of
 * "Started" and every rate built on it, and shown as its own count instead.
 */
export const isReorderSlotSkip = (exitReason: string | null | undefined): boolean =>
  exitReason === REORDER_SLOT_SKIP;
export const REORDER_SLOT_SKIP_LABEL = 'Skipped (other reorder journey)';

/** Share of started enrollments, 0–1 (null with none started); skipped ones are never in `started`. */
export const journeyRate = (part: number, started: number): number | null =>
  started > 0 ? Math.min(1, Math.max(0, part / started)) : null;

/**
 * The shared window in days: the larger of the two journeys' own windows
 * (`reentry.shared_slot_days`, 1–180), each defaulting to 21 days.
 */
export function reorderSlotDays(...windows: Array<unknown>): number {
  const days = windows.map((w) => {
    const n = typeof w === 'string' && w.trim() !== '' ? Number(w) : w;
    return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 180
      ? n
      : REORDER_SLOT_DEFAULT_DAYS;
  });
  return days.length ? Math.max(...days) : REORDER_SLOT_DEFAULT_DAYS;
}

/**
 * Whether the reorder slot is taken for this customer: the other reorder journey is still running
 * for them, or sent them a message within the window.
 */
export function reorderSlotTaken(
  others: Array<{ active: boolean; lastSentAt: Date | null; slotDays?: unknown }>,
  ownSlotDays: unknown,
  now: Date = new Date(),
): boolean {
  return others.some((o) => {
    if (o.active) return true;
    if (!o.lastSentAt) return false;
    const days = reorderSlotDays(ownSlotDays, o.slotDays);
    return now.getTime() - o.lastSentAt.getTime() < days * 86_400_000;
  });
}

/** The note shown on the cards of both reorder journeys (playbook gallery and journey list). */
export function reorderSlotNote(
  key: string | null | undefined,
  triggerType?: string | null,
): string | null {
  const trigger = (key ? REORDER_SLOT_PLAYBOOKS[key] : undefined) ?? triggerType ?? null;
  if (trigger === 'order_due')
    return `Shares one reorder slot with “Time to reorder”: if both are on, a customer gets only the one that triggers first, and the other is skipped for ${REORDER_SLOT_DEFAULT_DAYS} days. This one uses each customer’s own predicted next order date; “Time to reorder” uses each product’s usual reorder time.`;
  if (trigger === 'reorder_due')
    return `Shares one reorder slot with “Running low? (predicted)”: if both are on, a customer gets only the one that triggers first, and the other is skipped for ${REORDER_SLOT_DEFAULT_DAYS} days. This one uses each product’s usual reorder time; “Running low? (predicted)” uses each customer’s own predicted next order date.`;
  return null;
}

/** One line for a journey list row: which journey it shares the slot with. */
export function reorderSlotShortNote(
  key: string | null | undefined,
  triggerType?: string | null,
): string | null {
  const trigger = (key ? REORDER_SLOT_PLAYBOOKS[key] : undefined) ?? triggerType ?? null;
  if (trigger === 'order_due')
    return 'Shares one reorder slot with “Time to reorder”: the first to trigger wins.';
  if (trigger === 'reorder_due')
    return 'Shares one reorder slot with “Running low? (predicted)”: the first to trigger wins.';
  return null;
}

/**
 * Domain event type → goal event names it satisfies. `custom_event` goals match on
 * `event.name` (the COD playbook ends on "order_cancelled").
 */
export const EVENT_GOALS: Record<string, { event: string; name?: string }[]> = {
  'order.created': [{ event: 'order_created' }],
  // Repeat-purchase journeys (replenishment, cross-sell, win-back) end on a COD order too.
  'order.cod_created': [{ event: 'order_cod_created' }],
  'order.paid': [{ event: 'order_paid' }],
  'order.cancelled': [
    { event: 'custom_event', name: 'order_cancelled' },
    { event: 'order_cancelled' },
  ],
  'checkout.recovered': [{ event: 'checkout_completed' }],
  'payment_link.paid': [{ event: 'payment_link_paid' }],
  // Browse abandonment ends when they start buying: the cart journey takes over (AC-11E-02/06).
  'storefront.cart_updated': [{ event: 'custom_event', name: 'cart_updated' }],
  'storefront.checkout_started': [{ event: 'custom_event', name: 'checkout_started' }],
  'checkout.abandoned': [{ event: 'custom_event', name: 'checkout_started' }],
  // API events carry their own name (matched by the goal's rules on event.name).
  'api.event': [{ event: 'custom_event' }],
};

/** Waits that end on a business event rather than a customer's reply: ports "event" and "timeout". */
export const EVENT_WAITS = ['payment_link_paid'] as const;
export const isEventWait = (n: JourneyNode): boolean =>
  n.type === 'wait_until_event' &&
  (EVENT_WAITS as readonly string[]).includes(String(n.config.event ?? ''));

// ---------------------------------------------------------------------------
// Media and buttons in journeys (free-form: only inside the 24-hour window)
// ---------------------------------------------------------------------------
export const STEP_MEDIA_KINDS = ['image', 'video', 'document', 'sticker'] as const;
export type StepMediaKind = (typeof STEP_MEDIA_KINDS)[number];

/**
 * A file a journey step sends: one of the brand's stored files (`file_id`), or a web address
 * (`url`, which may be a variable such as {{context.product.image_url}}).
 */
export interface StepMedia {
  kind: StepMediaKind;
  file_id?: string;
  url?: string;
  filename?: string;
}

/** Variables that hold a picture, offered as a media source in the editor. */
export const MEDIA_URL_VARIABLES: ReadonlyArray<{ value: string; label: string }> = [
  {
    value: '{{context.product.image_url}}',
    label: 'Product picture (viewed, back in stock or cheaper)',
  },
];

export interface ButtonsChoice {
  id: string;
  label: string;
  /** List rows only: small text under the title. */
  description?: string;
}

/** Steps that send a free-form message: WhatsApp only delivers them within 24 hours of the customer's last message. */
export function isFreeFormStep(n: JourneyNode): boolean {
  return (
    n.type === 'send_buttons' ||
    n.type === 'send_media' ||
    (n.type === 'send_whatsapp' && typeof n.config.session_text === 'string')
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Problems with a step's media source, or null. `kinds` limits what this step may send. */
export function stepMediaProblem(
  raw: unknown,
  kinds: readonly string[] = STEP_MEDIA_KINDS,
): string | null {
  if (!raw || typeof raw !== 'object') return 'Choose the file to send.';
  const m = raw as Record<string, unknown>;
  if (!kinds.includes(String(m.kind))) return 'Choose what kind of file to send.';
  const url = typeof m.url === 'string' ? m.url.trim() : '';
  if (typeof m.file_id === 'string' && UUID_RE.test(m.file_id)) return null;
  if (!url) return 'Choose the file to send, or a web address.';
  if (!/^https:\/\/\S+$/.test(url) && !/^\{\{\s*[a-z0-9_.]+\s*\}\}$/i.test(url))
    return 'The web address must start with https://.';
  if (m.kind === 'sticker') return 'Stickers must be one of your files, not a web address.';
  return null;
}

/** The choices of a "Reply with buttons" step. */
export function buttonsChoices(n: JourneyNode): ButtonsChoice[] {
  return Array.isArray(n.config.choices) ? (n.config.choices as ButtonsChoice[]) : [];
}

/** Problems with a "Reply with buttons" step's message, in plain words. */
export function buttonsStepProblems(n: JourneyNode): string[] {
  const c = n.config;
  const p: string[] = [];
  const L = INTERACTIVE_LIMITS;
  const list = c.style === 'list';
  const len = (v: unknown) => (typeof v === 'string' ? v.trim().length : 0);
  if (!len(c.body)) p.push('Write the message text.');
  if (len(c.body) > L.body) p.push(`Keep the message under ${L.body} characters.`);
  if (len(c.header) > L.header) p.push(`Keep the heading under ${L.header} characters.`);
  if (len(c.footer) > L.footer) p.push(`Keep the small print under ${L.footer} characters.`);
  if (list && (!len(c.list_button) || len(c.list_button) > L.listButton))
    p.push(`The list button needs 1 to ${L.listButton} characters.`);
  const choices = buttonsChoices(n);
  const max = list ? L.maxRows : L.maxButtons;
  const titleMax = list ? L.rowTitle : L.buttonTitle;
  if (choices.length < 1 || choices.length > max)
    p.push(list ? `A list has 1 to ${max} options.` : `Use 1 to ${max} buttons.`);
  const ids = new Set<string>();
  const titles = new Set<string>();
  for (const ch of choices) {
    if (!ch?.id || !/^[a-z0-9_]{1,24}$/.test(ch.id) || ids.has(ch.id)) {
      p.push('Two options have the same name.');
      break;
    }
    ids.add(ch.id);
    const t = typeof ch.label === 'string' ? ch.label.trim() : '';
    if (!t) p.push(list ? 'An option has no title.' : 'A button has no text.');
    else if (t.length > titleMax) p.push(`“${t}” is over ${titleMax} characters.`);
    else if (titles.has(t.toLowerCase())) p.push(`“${t}” is used twice.`);
    titles.add(t.toLowerCase());
    if (list && len(ch.description) > L.rowDescription)
      p.push(`Keep the small text under ${L.rowDescription} characters.`);
  }
  if (c.header_media != null) {
    if (list) p.push('A list cannot have a picture or video above it.');
    else {
      const mp = stepMediaProblem(c.header_media, ['image', 'video', 'document']);
      if (mp) p.push(`Picture above the buttons: ${mp}`);
    }
  }
  if (parseDuration(c.timeout) == null) p.push('Choose how long to wait for an answer.');
  return p;
}

/**
 * Free-form steps someone may reach without having just answered us: WhatsApp drops them
 * unless the customer wrote in the last 24 hours, so the editor warns (it does not block).
 * A step reached only through a reply path ("Yes", a button) is fine: they just wrote.
 */
export function freeFormWarnings(def: JourneyDefinition): DefinitionProblem[] {
  if (!def || !Array.isArray(def.nodes) || !Array.isArray(def.edges)) return [];
  const byId = new Map(def.nodes.map((n) => [n.id, n]));
  const replyPort = (from: string, port?: string) => {
    const n = byId.get(from);
    return (
      !!port &&
      port.startsWith('choice:') &&
      !!n &&
      (n.type === 'send_buttons' || (n.type === 'wait_until_event' && !isEventWait(n)))
    );
  };
  const seen = new Set<string>();
  const queue = [TRIGGER_NODE];
  while (queue.length) {
    const id = queue.shift()!;
    for (const e of def.edges)
      if (e.from === id && !replyPort(e.from, e.port) && !seen.has(e.to)) {
        seen.add(e.to);
        queue.push(e.to);
      }
  }
  return def.nodes
    .filter((n) => isFreeFormStep(n) && seen.has(n.id))
    .map((n) => ({
      nodeId: n.id,
      message: `"${n.label ?? NODE_TYPE_LABELS[n.type] ?? n.id}" only reaches people who messaged you in the last 24 hours. Everyone else skips it${n.type === 'send_buttons' ? ' and goes down “No reply”' : ''}.`,
    }));
}

// ---------------------------------------------------------------------------
// Durations
// ---------------------------------------------------------------------------
const DURATION_RE = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;

/** ISO-8601 duration (weeks, days, hours, minutes, seconds) in milliseconds, or null. */
export function parseDuration(iso: unknown): number | null {
  if (typeof iso !== 'string') return null;
  const m = DURATION_RE.exec(iso);
  if (!m || iso === 'P' || iso.endsWith('T')) return null;
  const [w, d, h, min, s] = m.slice(1).map((x) => Number(x ?? 0));
  return ((((w! * 7 + d!) * 24 + h!) * 60 + min!) * 60 + s!) * 1000;
}

/** "PT12H" → "12 hours", "P1D" → "1 day". */
export function describeDuration(iso: unknown): string {
  const ms = parseDuration(iso);
  if (ms == null) return String(iso ?? '');
  const units: Array<[number, string]> = [
    [86_400_000, 'day'],
    [3_600_000, 'hour'],
    [60_000, 'minute'],
    [1000, 'second'],
  ];
  for (const [size, name] of units)
    if (ms >= size && ms % size === 0) {
      const n = ms / size;
      return `${n} ${name}${n === 1 ? '' : 's'}`;
    }
  return `${Math.round(ms / 1000)} seconds`;
}

// ---------------------------------------------------------------------------
// Graph helpers
// ---------------------------------------------------------------------------
export const TRIGGER_NODE = 'trigger';

/** The node an edge from `from` leads to on `port` (a missing port means the default edge). */
export function nextNodeId(
  def: JourneyDefinition,
  from: string,
  port?: string | null,
): string | null {
  const out = def.edges.filter((e) => e.from === from);
  const hit = port ? out.find((e) => e.port === port) : out.find((e) => !e.port);
  return (hit ?? (port ? null : out[0]))?.to ?? null;
}

export function nodeById(
  def: JourneyDefinition,
  id: string | null | undefined,
): JourneyNode | null {
  return (id && def.nodes.find((n) => n.id === id)) || null;
}

/** Nodes in the order a reader follows them: breadth-first from the trigger. */
export function orderedNodes(def: JourneyDefinition): JourneyNode[] {
  // Steps in flow order: a step comes after every step that leads to it (definitions are
  // acyclic, see validateDefinition), branches in edge order, so shared steps such as a
  // common "Finish" come after both branches. Unreachable steps go last.
  const reachable = new Set<string>();
  const stack = [TRIGGER_NODE];
  while (stack.length) {
    const id = stack.pop()!;
    for (const e of def.edges)
      if (e.from === id && !reachable.has(e.to)) {
        reachable.add(e.to);
        stack.push(e.to);
      }
  }
  const indegree = new Map<string, number>();
  for (const e of def.edges)
    if (reachable.has(e.to) && (e.from === TRIGGER_NODE || reachable.has(e.from)))
      indegree.set(e.to, (indegree.get(e.to) ?? 0) + 1);
  const order: JourneyNode[] = [];
  const queue = [TRIGGER_NODE];
  const placed = new Set<string>();
  while (queue.length) {
    const id = queue.shift()!;
    for (const e of def.edges.filter((x) => x.from === id)) {
      const left = (indegree.get(e.to) ?? 1) - 1;
      indegree.set(e.to, left);
      if (left > 0 || placed.has(e.to)) continue;
      placed.add(e.to);
      const n = nodeById(def, e.to);
      if (n) order.push(n);
      queue.push(e.to);
    }
  }
  for (const n of def.nodes) if (!placed.has(n.id)) order.push(n);
  return order;
}

/** Plain-language names for the fields playbook conditions test. */
const FIELD_LABELS: Record<string, string> = {
  'event.shipment_status': 'Parcel status',
  'workspace.settings.cod_to_prepaid_after_confirm': 'Prepaid offers after COD confirmation',
  'workspace.settings.prepaid_incentive_enabled': 'Prepaid incentive',
  'workspace.settings.prepaid_discount_kind': 'Discount for paying online',
  'contact.orders_count': 'Orders placed',
};

/** Whole sentences for yes/no conditions that read badly as "<field> is true". */
const RULE_SENTENCES: Record<string, string> = {
  'context.fulfillment.partial=true': 'The order ships in more than one parcel',
  'context.fulfillment.partial=false': 'The order ships in one parcel',
};

function valueText(v: unknown): string {
  if (Array.isArray(v)) return v.map(valueText).join(' or ');
  return typeof v === 'string' ? v.replace(/_/g, ' ') : String(v);
}

/** One line for a condition step, e.g. "Parcel status is delivered". */
export function describeRules(group: RuleGroup | undefined): string {
  if (!group?.rules?.length) return 'Always';
  const parts = group.rules.map((r) => {
    if ('rules' in r) return `(${describeRules(r)})`;
    if (r.operator === 'eq' && typeof r.value === 'boolean') {
      const sentence = RULE_SENTENCES[`${r.field}=${r.value}`];
      if (sentence) return sentence;
    }
    const f = FIELD_LABELS[r.field] ?? r.field.split('.').pop()!.replace(/_/g, ' ');
    switch (r.operator) {
      case 'eq':
        return `${f} is ${valueText(r.value)}`;
      case 'neq':
        return `${f} is not ${valueText(r.value)}`;
      case 'in':
        return `${f} is ${valueText(r.value)}`;
      case 'not_in':
        return `${f} is not ${valueText(r.value)}`;
      case 'gt':
        return `${f} is more than ${valueText(r.value)}`;
      case 'gte':
        return `${f} is at least ${valueText(r.value)}`;
      case 'lt':
        return `${f} is less than ${valueText(r.value)}`;
      case 'lte':
        return `${f} is at most ${valueText(r.value)}`;
      case 'is_true':
        return `${f} is turned on`;
      case 'is_false':
        return `${f} is turned off`;
      case 'exists':
        return `${f} is known`;
      case 'not_exists':
        return `${f} is not known`;
      case 'contains':
        return `${f} contains ${valueText(r.value)}`;
      default:
        return f;
    }
  });
  return parts.join(group.op === 'or' ? ' or ' : ' and ');
}

export interface WaitChoice {
  id: string;
  payloads?: string[];
  text_intents?: string[];
}

/** Ports a node must have (and may have) outgoing edges for. */
function requiredPorts(n: JourneyNode): string[] {
  switch (n.type) {
    case 'exit':
      return [];
    case 'condition':
      return ['true', 'false'];
    case 'wait_until_event': {
      if (isEventWait(n)) return ['event', 'timeout'];
      const choices = Array.isArray(n.config.choices) ? (n.config.choices as WaitChoice[]) : [];
      return [...choices.map((c) => `choice:${c.id}`), 'timeout'];
    }
    case 'send_buttons':
      return [...buttonsChoices(n).map((c) => `choice:${c.id}`), 'timeout'];
    default:
      return [''];
  }
}

/** How a path is named to people: "Yes", "No reply", "the answer Confirm". */
function portName(n: JourneyNode, port: string): string {
  if (port === 'true') return '“Yes”';
  if (port === 'false') return '“No”';
  if (port === 'timeout') return isEventWait(n) ? '“Not paid”' : '“No reply”';
  if (port === 'event') return '“Paid”';
  if (port.startsWith('choice:')) {
    const id = port.slice(7);
    const c = (
      Array.isArray(n.config.choices)
        ? (n.config.choices as Array<WaitChoice & { label?: string }>)
        : []
    ).find((x) => x.id === id);
    return `the answer “${c?.label ?? id.replace(/_/g, ' ')}”`;
  }
  return port;
}

export interface DefinitionProblem {
  nodeId?: string;
  message: string;
}

/**
 * Structural checks (doc 08 §6, V1–V10, the subset that applies to what the runner executes).
 * Template approval and mapping are checked by the database layer, which can see templates.
 */
export function validateDefinition(def: JourneyDefinition): DefinitionProblem[] {
  const p: DefinitionProblem[] = [];
  if (!def || typeof def !== 'object' || !Array.isArray(def.nodes) || !Array.isArray(def.edges))
    return [{ message: 'The journey definition is malformed.' }];
  if (def.schema_version !== '1.0')
    p.push({ message: `Unsupported schema version ${String(def.schema_version)}.` });
  if (!def.trigger || !TRIGGER_LABELS[def.trigger.type])
    p.push({ message: 'The trigger is missing or not supported.' });

  const ids = new Set<string>();
  for (const n of def.nodes) {
    if (!n || typeof n.id !== 'string' || !/^[a-z0-9_]{1,40}$/.test(n.id)) {
      p.push({ message: 'A step has an invalid id.' });
      continue;
    }
    if (n.id === TRIGGER_NODE || ids.has(n.id))
      p.push({ nodeId: n.id, message: `Step id "${n.id}" is used twice.` });
    ids.add(n.id);
    if (!n.config || typeof n.config !== 'object') n.config = {};
    const runnable = (RUNNABLE_NODE_TYPES as readonly string[]).includes(n.type);
    const passThrough = (PASS_THROUGH_NODE_TYPES as readonly string[]).includes(n.type);
    if (!runnable && !passThrough)
      p.push({
        nodeId: n.id,
        message: `${NODE_TYPE_LABELS[n.type] ?? n.type} steps are not supported yet.`,
      });
    if (n.type === 'send_email' && typeof n.config.email_template_id !== 'string')
      p.push({ nodeId: n.id, message: 'Choose the email this step sends.' });
    if (n.type === 'send_sms' && typeof n.config.sms_template_id !== 'string')
      p.push({ nodeId: n.id, message: 'Choose the SMS this step sends.' });
    if (n.type === 'wait_delay' && parseDuration(n.config.duration) == null)
      p.push({ nodeId: n.id, message: 'The wait has no valid duration.' });
    if (n.type === 'wait_until_event') {
      if (parseDuration(n.config.timeout) == null)
        p.push({ nodeId: n.id, message: 'The reply wait has no valid timeout.' });
      const choices = n.config.choices;
      if (
        !isEventWait(n) &&
        (!Array.isArray(choices) ||
          !choices.length ||
          choices.some((c: WaitChoice) => !c?.id || !/^[a-z0-9_]{1,24}$/.test(c.id)))
      )
        p.push({ nodeId: n.id, message: 'The reply wait needs choices.' });
    }
    if (
      n.type === 'send_whatsapp' &&
      n.config.max_delay != null &&
      parseDuration(n.config.max_delay) == null
    )
      p.push({ nodeId: n.id, message: 'The send has an invalid latest-send window.' });
    if (n.type === 'condition' && !isRuleGroup(n.config.if))
      p.push({ nodeId: n.id, message: 'The check has no rule.' });
    if (n.type === 'send_buttons')
      for (const message of buttonsStepProblems(n)) p.push({ nodeId: n.id, message });
    if (n.type === 'send_media') {
      const mp = stepMediaProblem(n.config.media);
      if (mp) p.push({ nodeId: n.id, message: mp });
      const caption = typeof n.config.caption === 'string' ? n.config.caption.trim() : '';
      if (caption.length > 1024)
        p.push({ nodeId: n.id, message: 'Keep the caption under 1024 characters.' });
      if (caption && (n.config.media as { kind?: unknown } | undefined)?.kind === 'sticker')
        p.push({ nodeId: n.id, message: 'Stickers cannot have a caption.' });
    }
    if (n.type === 'send_whatsapp' && n.config.header_media != null) {
      const mp = stepMediaProblem(n.config.header_media, ['image', 'video', 'document']);
      if (mp) p.push({ nodeId: n.id, message: `Template header: ${mp}` });
    }
  }

  const starts = def.edges.filter((e) => e.from === TRIGGER_NODE);
  if (starts.length !== 1) p.push({ message: 'The journey must have exactly one first step.' });
  for (const e of def.edges) {
    if (e.from !== TRIGGER_NODE && !ids.has(e.from))
      p.push({ message: `A link starts at unknown step "${e.from}".` });
    if (!ids.has(e.to)) p.push({ message: `A link points to unknown step "${e.to}".` });
  }

  // Every step has the outgoing links it needs.
  for (const n of def.nodes) {
    if (!ids.has(n.id)) continue;
    const ports = new Set(def.edges.filter((e) => e.from === n.id).map((e) => e.port ?? ''));
    for (const port of requiredPorts(n))
      if (!ports.has(port))
        p.push({
          nodeId: n.id,
          message: port
            ? `"${n.label ?? n.id}" has no path for ${portName(n, port)}.`
            : `"${n.label ?? n.id}" leads nowhere.`,
        });
  }

  // Reachable from the trigger, and no loops (every path ends at a finish step).
  const visited = new Set<string>();
  const queue = [TRIGGER_NODE];
  while (queue.length) {
    const id = queue.shift()!;
    for (const e of def.edges.filter((x) => x.from === id))
      if (!visited.has(e.to)) {
        visited.add(e.to);
        queue.push(e.to);
      }
  }
  for (const n of def.nodes)
    if (ids.has(n.id) && !visited.has(n.id))
      p.push({ nodeId: n.id, message: `"${n.label ?? n.id}" can never be reached.` });
  if (hasCycle(def)) p.push({ message: 'The journey loops back on itself.' });

  for (const k of ['max_enrollment_age', 'conversion_window'] as const) {
    const v = def.settings?.[k];
    if (v != null && parseDuration(v) == null)
      p.push({ message: `Setting ${k} is not a valid duration.` });
  }
  return p;
}

function hasCycle(def: JourneyDefinition): boolean {
  const state = new Map<string, 1 | 2>();
  const visit = (id: string): boolean => {
    if (state.get(id) === 1) return true;
    if (state.get(id) === 2) return false;
    state.set(id, 1);
    for (const e of def.edges.filter((x) => x.from === id)) if (visit(e.to)) return true;
    state.set(id, 2);
    return false;
  };
  return visit(TRIGGER_NODE);
}

// ---------------------------------------------------------------------------
// Rules and placeholders
// ---------------------------------------------------------------------------
export type Lookup = (path: string) => unknown;

/** A lookup over a nested object: "context.order.total" → obj.context.order.total. */
export function objectLookup(root: Record<string, unknown>): Lookup {
  return (path) => {
    let cur: unknown = root;
    for (const part of path.split('.')) {
      if (cur == null || typeof cur !== 'object') return undefined;
      cur = (cur as Record<string, unknown>)[part];
    }
    return cur;
  };
}

/** Replaces {{path}} placeholders; missing values become "". */
export function renderPlaceholders(text: string, lookup: Lookup): string {
  return text.replace(/\{\{\s*([a-z0-9_.]+)\s*\}\}/gi, (_, path: string) => {
    const v = lookup(path);
    return v == null ? '' : String(v);
  });
}

function isRuleGroup(v: unknown): v is RuleGroup {
  return !!v && typeof v === 'object' && Array.isArray((v as RuleGroup).rules);
}

function resolveValue(v: unknown, lookup: Lookup): unknown {
  if (typeof v === 'string') {
    const whole = /^\{\{\s*([a-z0-9_.]+)\s*\}\}$/i.exec(v);
    return whole ? lookup(whole[1]!) : renderPlaceholders(v, lookup);
  }
  return v;
}

const num = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
};

function evalRule(r: Rule, lookup: Lookup): boolean {
  const actual = lookup(r.field);
  const expected = resolveValue(r.value, lookup);
  switch (r.operator) {
    case 'eq':
      return actual != null && String(actual) === String(expected);
    case 'neq':
      return actual == null || String(actual) !== String(expected);
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const a = num(actual);
      const b = num(expected);
      if (a == null || b == null) return false;
      return r.operator === 'gt'
        ? a > b
        : r.operator === 'gte'
          ? a >= b
          : r.operator === 'lt'
            ? a < b
            : a <= b;
    }
    case 'in':
    case 'not_in': {
      const list = Array.isArray(expected) ? expected.map(String) : [];
      const hit = actual != null && list.includes(String(actual));
      return r.operator === 'in' ? hit : !hit;
    }
    case 'is_true':
      return actual === true || actual === 'true';
    case 'is_false':
      return !(actual === true || actual === 'true');
    case 'exists':
      return actual != null && actual !== '';
    case 'not_exists':
      return actual == null || actual === '';
    case 'contains':
      return Array.isArray(actual)
        ? actual.map(String).includes(String(expected))
        : String(actual ?? '').includes(String(expected));
    default:
      return false;
  }
}

/** Evaluates a rule group. An empty or missing group passes. Unknown operators fail. */
export function evaluateRules(group: RuleGroup | undefined | null, lookup: Lookup): boolean {
  if (!isRuleGroup(group) || !group.rules.length) return true;
  const results = group.rules.map((r) =>
    isRuleGroup(r) ? evaluateRules(r, lookup) : evalRule(r as Rule, lookup),
  );
  return group.op === 'or' ? results.some(Boolean) : results.every(Boolean);
}

// ---------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------
/**
 * Quick-reply payload (doc 08 §11): `j1.<enrollment short id>.<node>.<choice>.<mac>`. The
 * mac (4 hex) is computed by the caller from a secret the payload does not carry, so a typed
 * or forwarded payload cannot steer someone else's enrollment.
 */
export function formatButtonPayload(
  shortId: string,
  nodeId: string,
  choice: string,
  mac: string,
): string {
  return `j1.${shortId}.${nodeId}.${choice}.${mac}`;
}

export function parseButtonPayload(
  payload: string | null | undefined,
): { shortId: string; nodeId: string; choice: string; mac: string } | null {
  const m = /^j1\.([0-9a-f]{10})\.([a-z0-9_]{1,40})\.([a-z0-9_]{1,24})\.([0-9a-f]{4})$/.exec(
    payload ?? '',
  );
  return m ? { shortId: m[1]!, nodeId: m[2]!, choice: m[3]!, mac: m[4]! } : null;
}

/** The choice a typed reply means, if exactly one choice's intents match the whole message. */
export function matchTextChoice(
  choices: WaitChoice[],
  text: string | null | undefined,
): string | null {
  const t = normaliseKeyword(text ?? '');
  if (!t) return null;
  const hits = choices.filter((c) => (c.text_intents ?? []).some((i) => normaliseKeyword(i) === t));
  return hits.length === 1 ? hits[0]!.id : null;
}

/** "₹1,299" style amounts for message variables. */
export function formatInr(amount: unknown): string {
  const n = num(amount);
  if (n == null) return '';
  return `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2, minimumFractionDigits: Number.isInteger(n) ? 0 : 2 })}`;
}

// ---------------------------------------------------------------------------
// Playbook updates (FR-PBK-008)
// ---------------------------------------------------------------------------
const stable = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : x,
  ) ?? 'null';

const stepName = (n: JourneyNode) => `“${n.label ?? NODE_TYPE_LABELS[n.type] ?? n.id}”`;
const edgeKey = (e: JourneyEdge) => `${e.from}>${e.port ?? ''}>${e.to}`;

/**
 * What an update would change, in plain words, comparing the journey as it runs now with the
 * journey the new playbook version would give (built with the same setup choices). Empty when
 * nothing that affects people changes.
 */
export function definitionChanges(before: JourneyDefinition, after: JourneyDefinition): string[] {
  const out: string[] = [];
  const old = new Map(before.nodes.map((n) => [n.id, n]));
  const now = new Map(after.nodes.map((n) => [n.id, n]));
  for (const n of orderedNodes(after)) {
    const o = old.get(n.id);
    if (!o) {
      out.push(`Adds a step: ${stepName(n)} (${NODE_TYPE_LABELS[n.type] ?? n.type}).`);
      continue;
    }
    if (o.type !== n.type) {
      out.push(`${stepName(o)} becomes ${stepName(n)} (${NODE_TYPE_LABELS[n.type] ?? n.type}).`);
      continue;
    }
    const said: string[] = [];
    if ((o.label ?? '') !== (n.label ?? '')) said.push(`is renamed ${stepName(n)}`);
    const oc = { ...o.config };
    const nc = { ...n.config };
    for (const key of ['duration', 'timeout']) {
      if (oc[key] !== nc[key] && parseDuration(nc[key]) != null)
        said.push(
          key === 'duration'
            ? `waits ${describeDuration(nc[key])} instead of ${describeDuration(oc[key])}`
            : `gives up after ${describeDuration(nc[key])} instead of ${describeDuration(oc[key])}`,
        );
      delete oc[key];
      delete nc[key];
    }
    if (
      oc.template_key !== nc.template_key ||
      oc.template_id !== nc.template_id ||
      oc.session_text !== nc.session_text
    )
      said.push('sends a different message');
    for (const key of ['template_key', 'template_id', 'session_text']) {
      delete oc[key];
      delete nc[key];
    }
    if (oc.max_delay !== nc.max_delay && parseDuration(nc.max_delay) != null)
      said.push(
        `is skipped when it would go out more than ${describeDuration(nc.max_delay)} late${
          parseDuration(oc.max_delay) != null ? ` (was ${describeDuration(oc.max_delay)})` : ''
        }`,
      );
    delete oc.max_delay;
    delete nc.max_delay;
    if (stable(oc) !== stable(nc)) said.push('works differently');
    if (said.length) out.push(`${stepName(o)} ${said.join(', ')}.`);
  }
  for (const o of orderedNodes(before))
    if (!now.has(o.id)) out.push(`Removes the step ${stepName(o)}.`);
  const surviving = (e: JourneyEdge) =>
    (old.has(e.from) || e.from === TRIGGER_NODE) &&
    old.has(e.to) &&
    now.has(e.to) &&
    (now.has(e.from) || e.from === TRIGGER_NODE);
  const oe = new Set(before.edges.filter(surviving).map(edgeKey));
  const ne = new Set(after.edges.filter(surviving).map(edgeKey));
  const sameSteps =
    before.nodes.length === after.nodes.length && after.nodes.every((n) => old.has(n.id));
  // With steps added or removed, the new wiring is already explained by those lines.
  if (sameSteps && (oe.size !== ne.size || [...oe].some((k) => !ne.has(k))))
    out.push('Changes the order of the steps.');
  if (stable(before.trigger.filters ?? null) !== stable(after.trigger.filters ?? null))
    out.push(
      `Changes who starts it: ${describeRules(after.trigger.filters) || 'everyone the trigger fires for'}.`,
    );
  if (stable(before.goals ?? []) !== stable(after.goals ?? []))
    out.push('Changes when people leave early.');
  if (stable(before.entry ?? null) !== stable(after.entry ?? null))
    out.push('Changes who can be reached.');
  if (stable(before.reentry ?? null) !== stable(after.reentry ?? null))
    out.push('Changes how often someone can go through it again.');
  if (stable(before.settings ?? null) !== stable(after.settings ?? null))
    out.push(
      'Changes its sending rules (quiet hours, message limits or how long someone can stay in it).',
    );
  return out;
}

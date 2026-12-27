import {
  NODE_TYPE_LABELS,
  TRIGGER_LABELS,
  STEP_MEDIA_KINDS,
  TRIGGER_NODE,
  buttonsChoices,
  isEventWait,
  parseDuration,
  type ButtonsChoice,
  type StepMedia,
  type JourneyDefinition,
  type JourneyEdge,
  type JourneyGoal,
  type JourneyNode,
  type Rule,
  type RuleGroup,
  type RuleOperator,
  type WaitChoice,
} from './journeys';

/**
 * The visual journey editor's model (BUILD-PLAN B11, doc 03 F-10): pure edit operations on a
 * journey definition, the ports each step offers, a layered auto-layout for journeys that have
 * no saved positions, and the cleaning a draft gets before it is stored. Runs in the browser
 * (the canvas) and on the server (save and publish), so it has no Node dependencies.
 */

export const EDITOR_LIMITS = {
  nodes: 80,
  edges: 240,
  /** Whole definition as JSON. */
  bytes: 200_000,
  /** One step's settings as JSON. */
  nodeConfigBytes: 16_000,
  label: 80,
  choices: 10,
  rules: 10,
  tags: 10,
  attributes: 10,
  goals: 5,
} as const;

export interface Point {
  x: number;
  y: number;
}
export type Layout = Record<string, Point>;

/** Steps the palette offers, in order, with a one-line hint. */
export const PALETTE: ReadonlyArray<{ type: string; label: string; hint: string }> = [
  {
    type: 'send_whatsapp',
    label: 'Send WhatsApp',
    hint: 'A template, or a chat reply inside 24 hours',
  },
  { type: 'send_email', label: 'Send email', hint: 'One of your email templates' },
  { type: 'send_sms', label: 'Send SMS', hint: 'A DLT-registered SMS template' },
  {
    type: 'send_buttons',
    label: 'Reply with buttons',
    hint: 'Buttons or a list, a path per answer (24-hour window)',
  },
  {
    type: 'send_media',
    label: 'Send media',
    hint: 'A photo, video, PDF or sticker (24-hour window)',
  },
  { type: 'wait_delay', label: 'Wait', hint: 'Pause for minutes, hours or days' },
  {
    type: 'wait_until_event',
    label: 'Wait for reply',
    hint: 'Branch on what the customer answers',
  },
  { type: 'condition', label: 'Check', hint: 'Yes / no branch on contact or order details' },
  { type: 'update_contact', label: 'Update contact', hint: 'Add tags or save a detail' },
  { type: 'commerce_action', label: 'Tag order', hint: 'Add a tag to the Shopify order' },
  { type: 'exit', label: 'Finish', hint: 'The journey ends here' },
];

/** Triggers a journey built from scratch may start on. */
export const EDITOR_TRIGGERS = Object.keys(TRIGGER_LABELS);

/** Goals the editor offers: reaching one ends the journey early and counts as a win. */
export const GOAL_OPTIONS: ReadonlyArray<{ event: string; label: string }> = [
  { event: 'order_created', label: 'They place an order' },
  { event: 'order_paid', label: 'The order is paid' },
  { event: 'checkout_completed', label: 'They check out the cart' },
  { event: 'order_cancelled', label: 'The order is cancelled' },
];

/** Fields a "Check" step can test, with how the value is entered. */
export const RULE_FIELDS: ReadonlyArray<{
  field: string;
  label: string;
  kind: 'number' | 'text' | 'choice' | 'tags';
  options?: ReadonlyArray<{ value: string; label: string }>;
}> = [
  { field: 'contact.orders_count', label: 'Orders they have placed', kind: 'number' },
  { field: 'contact.tags', label: 'Contact tags', kind: 'tags' },
  { field: 'contact.first_name', label: 'First name', kind: 'text' },
  { field: 'context.order.total', label: 'Order total (₹)', kind: 'number' },
  {
    field: 'context.order.payment_method',
    label: 'Payment method',
    kind: 'choice',
    options: [
      { value: 'cod', label: 'Cash on delivery' },
      { value: 'prepaid', label: 'Paid online' },
    ],
  },
  { field: 'context.checkout.total', label: 'Cart total (₹)', kind: 'number' },
  { field: 'event.name', label: 'API event name', kind: 'text' },
];

/** Operators offered per kind of field, with plain names. */
export const RULE_OPERATORS: Record<
  'number' | 'text' | 'choice' | 'tags',
  ReadonlyArray<{ op: RuleOperator; label: string; needsValue: boolean }>
> = {
  number: [
    { op: 'gt', label: 'is more than', needsValue: true },
    { op: 'gte', label: 'is at least', needsValue: true },
    { op: 'lt', label: 'is less than', needsValue: true },
    { op: 'lte', label: 'is at most', needsValue: true },
    { op: 'eq', label: 'is', needsValue: true },
  ],
  text: [
    { op: 'eq', label: 'is', needsValue: true },
    { op: 'neq', label: 'is not', needsValue: true },
    { op: 'contains', label: 'contains', needsValue: true },
    { op: 'exists', label: 'is known', needsValue: false },
    { op: 'not_exists', label: 'is not known', needsValue: false },
  ],
  choice: [
    { op: 'eq', label: 'is', needsValue: true },
    { op: 'neq', label: 'is not', needsValue: true },
  ],
  tags: [{ op: 'contains', label: 'include', needsValue: true }],
};

export const ruleField = (field: string) => RULE_FIELDS.find((f) => f.field === field);

// ---------------------------------------------------------------------------
// Durations as "number + unit" for the inspector
// ---------------------------------------------------------------------------
export type DurationUnit = 'minutes' | 'hours' | 'days';
const UNIT_MS: Record<DurationUnit, number> = {
  minutes: 60_000,
  hours: 3_600_000,
  days: 86_400_000,
};

export function toDuration(amount: number, unit: DurationUnit): string {
  const n = Math.max(1, Math.floor(amount));
  return unit === 'days' ? `P${n}D` : unit === 'hours' ? `PT${n}H` : `PT${n}M`;
}

/** "PT90M" → { amount: 90, unit: 'minutes' }; "P2D" → { 2, days }. */
export function fromDuration(iso: unknown): { amount: number; unit: DurationUnit } {
  const ms = parseDuration(iso) ?? UNIT_MS.hours;
  for (const unit of ['days', 'hours', 'minutes'] as const)
    if (ms >= UNIT_MS[unit] && ms % UNIT_MS[unit] === 0)
      return { amount: ms / UNIT_MS[unit], unit };
  return { amount: Math.max(1, Math.round(ms / UNIT_MS.minutes)), unit: 'minutes' };
}

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------
export interface PortInfo {
  /** '' is the single "next" path. */
  port: string;
  label: string;
}

/** A reply-wait choice id from what the brand typed ("Yes, confirm" → "yes_confirm"). */
export function choiceId(label: string, taken: Iterable<string> = []): string {
  const base =
    label
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 20) || 'choice';
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let i = 2; ; i++) if (!used.has(`${base}_${i}`)) return `${base}_${i}`;
}

export function choiceLabel(c: WaitChoice & { label?: string }): string {
  return c.label ?? c.id.replace(/_/g, ' ').replace(/^./, (s) => s.toUpperCase());
}

/** The paths a step can continue on, in the order the canvas draws them. */
export function nodePorts(n: JourneyNode): PortInfo[] {
  switch (n.type) {
    case 'exit':
      return [];
    case 'condition':
      return [
        { port: 'true', label: 'Yes' },
        { port: 'false', label: 'No' },
      ];
    case 'wait_until_event': {
      if (isEventWait(n))
        return [
          { port: 'event', label: 'Paid' },
          { port: 'timeout', label: 'Not paid' },
        ];
      const choices = Array.isArray(n.config.choices) ? (n.config.choices as WaitChoice[]) : [];
      return [
        ...choices.map((c) => ({ port: `choice:${c.id}`, label: choiceLabel(c) })),
        { port: 'timeout', label: 'No reply' },
      ];
    }
    case 'send_buttons':
      return [
        ...buttonsChoices(n).map((c) => ({ port: `choice:${c.id}`, label: choiceLabel(c) })),
        { port: 'timeout', label: 'No reply' },
      ];
    default:
      return [{ port: '', label: 'Next' }];
  }
}

// ---------------------------------------------------------------------------
// Edit operations (each returns a new definition; the input is not changed)
// ---------------------------------------------------------------------------
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export function defaultConfig(type: string): Record<string, unknown> {
  switch (type) {
    case 'send_whatsapp':
      return {};
    case 'send_email':
      return {};
    case 'wait_delay':
      return { duration: 'PT1H' };
    case 'wait_until_event':
      return {
        event: 'button_reply',
        timeout: 'P1D',
        choices: [
          { id: 'yes', label: 'Yes', text_intents: ['yes'] },
          { id: 'no', label: 'No', text_intents: ['no'] },
        ],
      };
    case 'condition':
      return {
        if: { op: 'and', rules: [{ field: 'contact.orders_count', operator: 'gt', value: 0 }] },
      };
    case 'send_buttons':
      return {
        style: 'buttons',
        body: 'Hi {{contact.first_name}}, how can we help?',
        timeout: 'P1D',
        choices: [
          { id: 'yes', label: 'Yes' },
          { id: 'no', label: 'No' },
        ],
      };
    case 'send_media':
      return { media: { kind: 'image' } };
    case 'update_contact':
      return { add_tags: [] };
    case 'commerce_action':
      return { action: 'add_order_tag', value: '' };
    default:
      return {};
  }
}

export function newNodeId(def: JourneyDefinition, type: string): string {
  const names: Record<string, string> = {
    send_whatsapp: 'whatsapp',
    send_email: 'email',
    send_sms: 'sms',
    send_buttons: 'buttons',
    send_media: 'media',
    wait_delay: 'wait',
    wait_until_event: 'reply',
    condition: 'check',
    update_contact: 'contact',
    commerce_action: 'order_tag',
    exit: 'finish',
  };
  const base = names[type] ?? type.replace(/[^a-z0-9_]/g, '').slice(0, 30);
  const ids = new Set(def.nodes.map((n) => n.id));
  for (let i = 1; ; i++) if (!ids.has(`${base}_${i}`)) return `${base}_${i}`;
}

export function addNode(
  def: JourneyDefinition,
  type: string,
): { def: JourneyDefinition; id: string } {
  const next = clone(def);
  const id = newNodeId(next, type);
  next.nodes.push({ id, type, label: NODE_TYPE_LABELS[type] ?? type, config: defaultConfig(type) });
  return { def: next, id };
}

/** Join `from` (on `port`) to `to`. A path already leaving that port is replaced. */
export function connect(
  def: JourneyDefinition,
  from: string,
  port: string,
  to: string,
): JourneyDefinition {
  if (from === to || to === TRIGGER_NODE) return def;
  if (from !== TRIGGER_NODE && !def.nodes.some((n) => n.id === from)) return def;
  if (!def.nodes.some((n) => n.id === to)) return def;
  const next = clone(def);
  next.edges = next.edges.filter((e) => !(e.from === from && (e.port ?? '') === port));
  const edge: JourneyEdge = { from, to };
  if (port) edge.port = port;
  next.edges.push(edge);
  return next;
}

export function disconnect(def: JourneyDefinition, from: string, port: string): JourneyDefinition {
  const next = clone(def);
  next.edges = next.edges.filter((e) => !(e.from === from && (e.port ?? '') === port));
  return next;
}

export function removeNode(def: JourneyDefinition, id: string): JourneyDefinition {
  const next = clone(def);
  next.nodes = next.nodes.filter((n) => n.id !== id);
  next.edges = next.edges.filter((e) => e.from !== id && e.to !== id);
  return next;
}

/**
 * The "Wait for reply" step a message's quick-reply buttons answer: the step right after it,
 * as the runner reads it. Null when the message is not followed by one.
 */
export function replyStepAfter(def: JourneyDefinition, sendId: string): JourneyNode | null {
  const to = def.edges.find((e) => e.from === sendId && !e.port)?.to;
  const n = def.nodes.find((x) => x.id === to);
  return n && n.type === 'wait_until_event' && !isEventWait(n) ? n : null;
}

export function updateNode(
  def: JourneyDefinition,
  id: string,
  patch: { label?: string; config?: Record<string, unknown> },
): JourneyDefinition {
  const next = clone(def);
  const n = next.nodes.find((x) => x.id === id);
  if (!n) return def;
  if (patch.label !== undefined) n.label = patch.label.slice(0, EDITOR_LIMITS.label);
  if (patch.config) {
    const before = nodePorts(n).map((p) => p.port);
    n.config = clone(patch.config);
    // Paths for ports that no longer exist (a removed reply choice) go away with them.
    const after = new Set(nodePorts(n).map((p) => p.port));
    const gone = before.filter((p) => !after.has(p));
    if (gone.length)
      next.edges = next.edges.filter((e) => !(e.from === id && gone.includes(e.port ?? '')));
  }
  return next;
}

/** A blank journey: the trigger leads to a single "Finish" step. */
export function blankDefinition(triggerType: string): JourneyDefinition {
  return {
    schema_version: '1.0',
    trigger: { type: triggerType },
    goals: [],
    nodes: [{ id: 'finish', type: 'exit', label: 'Finish', config: {} }],
    edges: [{ from: TRIGGER_NODE, to: 'finish' }],
    reentry: { mode: 'once_per_trigger_ref' },
    settings: { respect_quiet_hours: true, respect_frequency_caps: true },
  };
}

export function setGoals(def: JourneyDefinition, events: string[]): JourneyDefinition {
  const next = clone(def);
  const keep = (next.goals ?? []).filter(
    (g) => events.includes(g.event) || !GOAL_OPTIONS.some((o) => o.event === g.event),
  );
  const have = new Set(keep.map((g) => g.event));
  const added: JourneyGoal[] = events
    .filter((e) => GOAL_OPTIONS.some((o) => o.event === e) && !have.has(e))
    .map((event) => ({
      id: `goal_${event}`,
      event,
      action: 'exit',
      counts_as_conversion: event !== 'order_cancelled',
    }));
  next.goals = [...keep, ...added].slice(0, EDITOR_LIMITS.goals);
  return next;
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------
export const LAYOUT = { colWidth: 300, rowHeight: 150 } as const;

/**
 * Positions for steps without saved ones: columns by the longest path from the trigger
 * (left to right), rows in path order within a column. The trigger sits at x = 0.
 */
export function autoLayout(def: JourneyDefinition, saved: Layout = {}): Layout {
  const depth = new Map<string, number>([[TRIGGER_NODE, 0]]);
  // Longest path on an acyclic graph; a loop (invalid, flagged by validation) is cut off by
  // the iteration bound.
  for (let round = 0; round <= def.nodes.length; round++) {
    let changed = false;
    for (const e of def.edges) {
      const d = depth.get(e.from);
      if (d == null) continue;
      if ((depth.get(e.to) ?? -1) < d + 1 && d + 1 <= def.nodes.length) {
        depth.set(e.to, d + 1);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const maxDepth = Math.max(0, ...depth.values());
  const columns = new Map<number, string[]>();
  const place = (id: string, d: number) => columns.set(d, [...(columns.get(d) ?? []), id]);
  // Visit in edge order from the trigger so branches keep their port order top to bottom.
  const seen = new Set<string>([TRIGGER_NODE]);
  const queue = [TRIGGER_NODE];
  place(TRIGGER_NODE, 0);
  while (queue.length) {
    const id = queue.shift()!;
    const node = def.nodes.find((n) => n.id === id);
    const order = node ? nodePorts(node).map((p) => p.port) : [''];
    const out = def.edges
      .filter((e) => e.from === id)
      .sort((a, b) => order.indexOf(a.port ?? '') - order.indexOf(b.port ?? ''));
    for (const e of out)
      if (!seen.has(e.to) && depth.has(e.to)) {
        seen.add(e.to);
        place(e.to, depth.get(e.to)!);
        queue.push(e.to);
      }
  }
  // Steps nothing leads to go in a column after the rest.
  for (const n of def.nodes) if (!seen.has(n.id)) place(n.id, maxDepth + 1);
  const out: Layout = {};
  for (const [d, ids] of columns)
    ids.forEach((id, i) => {
      out[id] = saved[id] ?? {
        x: d * LAYOUT.colWidth,
        y: (i - (ids.length - 1) / 2) * LAYOUT.rowHeight,
      };
    });
  return out;
}

// ---------------------------------------------------------------------------
// Cleaning what the browser sends
// ---------------------------------------------------------------------------
export class DraftError extends Error {}

const ID_RE = /^[a-z0-9_]{1,40}$/;
const plainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, max: number): string | undefined =>
  typeof v === 'string' ? v.slice(0, max) : undefined;

function cleanRule(r: unknown, depth: number): Rule | RuleGroup | null {
  if (!plainObject(r)) return null;
  if (Array.isArray(r.rules)) {
    if (depth > 2) return null;
    const rules = r.rules
      .slice(0, EDITOR_LIMITS.rules)
      .map((x) => cleanRule(x, depth + 1))
      .filter((x): x is Rule | RuleGroup => !!x);
    return { op: r.op === 'or' ? 'or' : 'and', rules };
  }
  const field = str(r.field, 120);
  const operator = str(r.operator, 20) as RuleOperator | undefined;
  if (!field || !/^[a-z0-9_.]+$/i.test(field) || !operator) return null;
  const rule: Rule = { field, operator };
  const v = r.value;
  if (typeof v === 'string') rule.value = v.slice(0, 200);
  else if (typeof v === 'number' && Number.isFinite(v)) rule.value = v;
  else if (typeof v === 'boolean') rule.value = v;
  else if (Array.isArray(v)) rule.value = v.slice(0, 20).map((x) => String(x).slice(0, 100));
  return rule;
}

const TAG_RE = /^[a-z0-9_:-]{1,64}$/i;
const UUID_RE = /^[0-9a-f-]{36}$/i;

/** A step's media source as stored: kind plus a stored file or a web address/variable. */
function cleanMedia(v: unknown, kinds: readonly string[]): StepMedia | undefined {
  if (!plainObject(v) || !kinds.includes(String(v.kind))) return undefined;
  const out: StepMedia = { kind: v.kind as StepMedia['kind'] };
  if (typeof v.file_id === 'string' && UUID_RE.test(v.file_id)) out.file_id = v.file_id;
  else {
    const url = str(v.url, 500)?.trim();
    if (url) out.url = url;
  }
  const filename = str(v.filename, 120)?.trim();
  if (filename) out.filename = filename;
  return out;
}

/** The settings a step type keeps; anything else the browser sends is dropped. */
function cleanConfig(
  type: string,
  c: Record<string, unknown>,
  previous?: Record<string, unknown>,
): Record<string, unknown> {
  // Settings the editor does not show (playbook markers such as template_key, variant,
  // prepaid steps) are carried over from the stored step with the same id and type.
  const out: Record<string, unknown> = previous ? clone(previous) : {};
  switch (type) {
    case 'send_whatsapp': {
      delete out.template_id;
      delete out.session_text;
      if (typeof c.template_id === 'string' && /^[0-9a-f-]{36}$/i.test(c.template_id))
        out.template_id = c.template_id;
      const text = str(c.session_text, 1024);
      if (text && text.trim()) out.session_text = text;
      if (plainObject(c.button_payloads)) {
        const bp: Record<string, string> = {};
        for (const [k, v] of Object.entries(c.button_payloads))
          if (/^[0-9]$/.test(k) && typeof v === 'string' && /^[a-z0-9_]{1,24}$/.test(v)) bp[k] = v;
        if (Object.keys(bp).length) out.button_payloads = bp;
        else delete out.button_payloads;
      }
      if (c.max_delay === null) delete out.max_delay;
      else if (typeof c.max_delay === 'string' && parseDuration(c.max_delay) != null)
        out.max_delay = c.max_delay;
      if (typeof c.skip_if_delivered === 'boolean') out.skip_if_delivered = c.skip_if_delivered;
      const header = cleanMedia(c.header_media, ['image', 'video', 'document']);
      if (header && out.template_id) out.header_media = header;
      else delete out.header_media;
      if (c.sms_fallback_template_id === null || c.sms_fallback_template_id === '')
        delete out.sms_fallback_template_id;
      else if (
        typeof c.sms_fallback_template_id === 'string' &&
        /^[0-9a-f-]{36}$/i.test(c.sms_fallback_template_id)
      )
        out.sms_fallback_template_id = c.sms_fallback_template_id;
      return out;
    }
    case 'send_buttons': {
      const list = c.style === 'list';
      const result: Record<string, unknown> = {
        style: list ? 'list' : 'buttons',
        body: str(c.body, 1024) ?? '',
        timeout:
          typeof c.timeout === 'string' && parseDuration(c.timeout) != null ? c.timeout : 'P1D',
      };
      const header = str(c.header, 60)?.trim();
      if (header) result.header = header;
      const footer = str(c.footer, 60)?.trim();
      if (footer) result.footer = footer;
      if (list) result.list_button = str(c.list_button, 20)?.trim() || 'Choose';
      else {
        const hm = cleanMedia(c.header_media, ['image', 'video', 'document']);
        if (hm) result.header_media = hm;
      }
      const choices: ButtonsChoice[] = [];
      for (const raw of Array.isArray(c.choices) ? c.choices.slice(0, EDITOR_LIMITS.choices) : []) {
        if (!plainObject(raw) || typeof raw.id !== 'string' || !/^[a-z0-9_]{1,24}$/.test(raw.id))
          continue;
        if (choices.some((x) => x.id === raw.id)) continue;
        const choice: ButtonsChoice = { id: raw.id, label: str(raw.label, 24) ?? '' };
        const d = list ? str(raw.description, 72)?.trim() : undefined;
        if (d) choice.description = d;
        choices.push(choice);
      }
      result.choices = choices;
      return result;
    }
    case 'send_media': {
      const result: Record<string, unknown> = {};
      const media = cleanMedia(c.media, STEP_MEDIA_KINDS);
      result.media = media ?? { kind: 'image' };
      const caption = str(c.caption, 1024);
      if (caption?.trim() && media?.kind !== 'sticker') result.caption = caption;
      return result;
    }
    case 'send_sms':
      delete out.sms_template_id;
      if (typeof c.sms_template_id === 'string' && /^[0-9a-f-]{36}$/i.test(c.sms_template_id))
        out.sms_template_id = c.sms_template_id;
      return out;
    case 'send_email':
      delete out.email_template_id;
      if (typeof c.email_template_id === 'string' && /^[0-9a-f-]{36}$/i.test(c.email_template_id))
        out.email_template_id = c.email_template_id;
      return out;
    case 'wait_delay':
      out.duration =
        typeof c.duration === 'string' && parseDuration(c.duration) != null ? c.duration : 'PT1H';
      if (c.relative_to === 'enrollment_start') out.relative_to = 'enrollment_start';
      else delete out.relative_to;
      return out;
    case 'wait_until_event': {
      out.timeout =
        typeof c.timeout === 'string' && parseDuration(c.timeout) != null ? c.timeout : 'P1D';
      if (previous && String(previous.event ?? '') === 'payment_link_paid') return out; // payment wait: only the timeout
      out.event = 'button_reply';
      const choices: Array<WaitChoice & { label?: string }> = [];
      for (const raw of Array.isArray(c.choices) ? c.choices.slice(0, EDITOR_LIMITS.choices) : []) {
        if (!plainObject(raw) || typeof raw.id !== 'string' || !/^[a-z0-9_]{1,24}$/.test(raw.id))
          continue;
        if (choices.some((x) => x.id === raw.id)) continue;
        const choice: WaitChoice & { label?: string } = { id: raw.id };
        const label = str(raw.label, 40);
        if (label) choice.label = label;
        const intents = Array.isArray(raw.text_intents)
          ? raw.text_intents
              .slice(0, 10)
              .map((x) => String(x).trim().slice(0, 40))
              .filter(Boolean)
          : [];
        if (intents.length) choice.text_intents = intents;
        if (Array.isArray(raw.payloads))
          choice.payloads = raw.payloads.slice(0, 5).map((x) => String(x).slice(0, 60));
        choices.push(choice);
      }
      out.choices = choices;
      return out;
    }
    case 'condition': {
      const g = cleanRule(c.if, 0);
      out.if = g && 'rules' in g ? g : { op: 'and', rules: [] };
      return out;
    }
    case 'update_contact': {
      out.add_tags = (Array.isArray(c.add_tags) ? c.add_tags : [])
        .slice(0, EDITOR_LIMITS.tags)
        .map((t) => String(t).trim())
        .filter((t) => TAG_RE.test(t));
      if (plainObject(c.set_attributes)) {
        const attrs: Record<string, string> = {};
        for (const [k, v] of Object.entries(c.set_attributes).slice(0, EDITOR_LIMITS.attributes))
          if (/^[a-z0-9_]{1,64}$/.test(k)) attrs[k] = String(v ?? '').slice(0, 500);
        if (Object.keys(attrs).length) out.set_attributes = attrs;
        else delete out.set_attributes;
      }
      return out;
    }
    case 'commerce_action':
      out.action = 'add_order_tag';
      out.value = String(c.value ?? '')
        .trim()
        .slice(0, 64);
      return out;
    case 'exit':
      return out;
    default:
      // Steps the editor cannot change (a payment link, a webhook) keep their stored settings.
      return previous ? out : {};
  }
}

const EDITABLE_TYPES = new Set(PALETTE.map((p) => p.type));

/**
 * Turn what the browser sent into a definition safe to store: known shapes only, bounded sizes,
 * step settings per type. Steps the editor cannot create (a payment link) must already exist in
 * `base`, the version being edited. Structural problems (a step that leads nowhere) are left for
 * validateDefinition, so a half-built draft can still be saved.
 */
export function cleanDraft(input: unknown, base: JourneyDefinition): JourneyDefinition {
  if (!plainObject(input) || !Array.isArray(input.nodes) || !Array.isArray(input.edges))
    throw new DraftError('The journey could not be read.');
  if (JSON.stringify(input).length > EDITOR_LIMITS.bytes)
    throw new DraftError('The journey is too large.');
  if (input.nodes.length > EDITOR_LIMITS.nodes)
    throw new DraftError(`A journey can have at most ${EDITOR_LIMITS.nodes} steps.`);
  if (input.edges.length > EDITOR_LIMITS.edges)
    throw new DraftError('The journey has too many paths.');
  const prev = new Map(base.nodes.map((n) => [n.id, n]));
  const nodes: JourneyNode[] = [];
  for (const raw of input.nodes) {
    if (
      !plainObject(raw) ||
      typeof raw.id !== 'string' ||
      !ID_RE.test(raw.id) ||
      raw.id === TRIGGER_NODE
    )
      throw new DraftError('A step has an invalid id.');
    if (nodes.some((n) => n.id === raw.id))
      throw new DraftError(`Step id "${raw.id}" is used twice.`);
    const type = String(raw.type ?? '');
    const old = prev.get(raw.id);
    const sameType = old && old.type === type;
    if (!EDITABLE_TYPES.has(type) && !sameType)
      throw new DraftError(
        `${NODE_TYPE_LABELS[type] ?? 'This kind of'} step cannot be added here.`,
      );
    const config = cleanConfig(
      type,
      plainObject(raw.config) ? raw.config : {},
      sameType ? old.config : undefined,
    );
    if (JSON.stringify(config).length > EDITOR_LIMITS.nodeConfigBytes)
      throw new DraftError(`"${String(raw.label ?? raw.id)}" has too much in it.`);
    const node: JourneyNode = { id: raw.id, type, config };
    const label = str(raw.label, EDITOR_LIMITS.label)?.trim();
    if (label) node.label = label;
    nodes.push(node);
  }
  const ids = new Set(nodes.map((n) => n.id));
  const edges: JourneyEdge[] = [];
  for (const raw of input.edges) {
    if (!plainObject(raw)) continue;
    const from = String(raw.from ?? '');
    const to = String(raw.to ?? '');
    const port = typeof raw.port === 'string' ? raw.port.slice(0, 40) : '';
    if (!(from === TRIGGER_NODE || ids.has(from)) || !ids.has(to) || from === to) continue;
    if (edges.some((e) => e.from === from && (e.port ?? '') === port)) continue;
    const node = nodes.find((n) => n.id === from);
    if (node && !nodePorts(node).some((p) => p.port === port)) continue;
    if (from === TRIGGER_NODE && port) continue;
    const edge: JourneyEdge = { from, to };
    if (port) edge.port = port;
    edges.push(edge);
  }
  const trigger = plainObject(input.trigger) ? input.trigger : {};
  const type =
    typeof trigger.type === 'string' && TRIGGER_LABELS[trigger.type]
      ? trigger.type
      : base.trigger.type;
  const next: JourneyDefinition = { ...clone(base), nodes, edges };
  // The trigger's filters and timing are kept from the version being edited when the type stays.
  next.trigger = type === base.trigger.type ? clone(base.trigger) : { type };
  const goals = Array.isArray(input.goals)
    ? input.goals.filter(plainObject).map((g) => String(g.event ?? ''))
    : (base.goals ?? []).map((g) => g.event);
  return setGoals(next, goals);
}

export function cleanLayout(input: unknown, def: JourneyDefinition): Layout {
  const out: Layout = {};
  if (!plainObject(input)) return out;
  const ids = new Set([TRIGGER_NODE, ...def.nodes.map((n) => n.id)]);
  for (const [id, p] of Object.entries(input)) {
    if (!ids.has(id) || !plainObject(p)) continue;
    const x = Number(p.x);
    const y = Number(p.y);
    if (Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) < 1e5 && Math.abs(y) < 1e5)
      out[id] = { x: Math.round(x), y: Math.round(y) };
  }
  return out;
}

/** Same journey (for "unsaved changes"), ignoring key order. */
export function sameDefinition(a: JourneyDefinition, b: JourneyDefinition): boolean {
  const s = (v: unknown): string =>
    JSON.stringify(v, (_k, x: unknown) =>
      x && typeof x === 'object' && !Array.isArray(x)
        ? Object.fromEntries(
            Object.entries(x as Record<string, unknown>).sort(([p], [q]) => p.localeCompare(q)),
          )
        : x,
    );
  return s(a) === s(b);
}

/**
 * Shopify-native surfaces (A5). Pure helpers for:
 *  (a) Shopify Flow: our action extensions (Flow calls our runtime URL, HMAC-signed) and trigger
 *      extensions (we call the Admin API's flowTriggerReceive);
 *  (b) the thank-you / order status page opt-in block (a checkout UI extension);
 *  (c) the "Send WhatsApp message" admin action on an order.
 * The extension source lives in shopify/extensions; the endpoints in apps/web; data in @nudgely/db.
 *
 * Handles and field keys here must match the shopify.extension.toml files exactly
 * (shopify-extensions.test.ts checks it). Sources:
 *  https://shopify.dev/docs/apps/build/flow/actions/endpoints
 *  https://shopify.dev/docs/apps/build/flow/triggers/reference  (checked 2 Jan 2027; recheck on API bumps)
 */

// -- Flow actions --------------------------------------------------------------------------

export const FLOW_ACTIONS = {
  sendTemplate: 'nudgely-send-whatsapp-template',
  addTag: 'nudgely-add-contact-tag',
  startJourney: 'nudgely-start-journey',
} as const;
export type FlowActionHandle = (typeof FLOW_ACTIONS)[keyof typeof FLOW_ACTIONS];
export const FLOW_ACTION_HANDLES: readonly FlowActionHandle[] = Object.values(FLOW_ACTIONS);

/** Property keys of our actions' custom fields (customer_reference arrives as customer_id). */
export const FLOW_ACTION_FIELDS = {
  [FLOW_ACTIONS.sendTemplate]: ['template_name', 'template_language', 'variables'],
  [FLOW_ACTIONS.addTag]: ['tag'],
  [FLOW_ACTIONS.startJourney]: ['event_name'],
} as const satisfies Record<FlowActionHandle, readonly string[]>;

export interface FlowActionRequest {
  handle: FlowActionHandle;
  shopDomain: string;
  shopId: number | null;
  /** Unique per run: our idempotency key (Flow retries a run with the same id). */
  actionRunId: string;
  /** Numeric Shopify customer id from the customer_reference field. */
  customerId: string;
  properties: Record<string, string>;
}

export type FlowParse =
  | { ok: true; request: FlowActionRequest }
  | { ok: false; status: 400 | 401 | 404; message: string };

const SHOP_RE = /^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$/;

/** "gid://shopify/Customer/123" or "123" → "123"; anything else → null. */
export function shopifyLegacyId(v: unknown, resource: 'Customer' | 'Order'): string | null {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return String(v);
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (/^\d{1,20}$/.test(s)) return s;
  const m = new RegExp(`^gid://shopify/${resource}/(\\d{1,20})(?:\\?.*)?$`).exec(s);
  return m ? m[1]! : null;
}

/**
 * Checks the body of a Flow action request (after the HMAC check). Shopify asks for: a raw body
 * that starts with "{" and parses to an object, and a handle that is one of ours. 401 for a bad
 * body, 404 for an unknown handle, 400 for missing fields (Flow shows `message` to the merchant).
 */
export function parseFlowActionRequest(raw: string): FlowParse {
  if (!raw.startsWith('{'))
    return { ok: false, status: 401, message: 'Body must be a JSON object.' };
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { ok: false, status: 401, message: 'Body is not valid JSON.' };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return { ok: false, status: 401, message: 'Body must be a JSON object.' };
  const o = body as Record<string, unknown>;
  const handle = o.handle;
  if (typeof handle !== 'string' || !(FLOW_ACTION_HANDLES as readonly string[]).includes(handle))
    return { ok: false, status: 404, message: 'Unknown Nudgely action.' };
  const shop = typeof o.shopify_domain === 'string' ? o.shopify_domain.toLowerCase() : '';
  if (!SHOP_RE.test(shop)) return { ok: false, status: 400, message: 'shopify_domain is missing.' };
  const runId = typeof o.action_run_id === 'string' ? o.action_run_id.trim() : '';
  if (!/^[\x21-\x7e]{1,200}$/.test(runId))
    return { ok: false, status: 400, message: 'action_run_id is missing.' };
  const p =
    o.properties && typeof o.properties === 'object' && !Array.isArray(o.properties)
      ? (o.properties as Record<string, unknown>)
      : {};
  const customerId = shopifyLegacyId(p.customer_id, 'Customer');
  if (!customerId)
    return { ok: false, status: 400, message: 'Pick a customer for this Nudgely action.' };
  const properties: Record<string, string> = {};
  for (const key of FLOW_ACTION_FIELDS[handle as FlowActionHandle]) {
    const v = p[key];
    if (typeof v === 'string') properties[key] = v.trim().slice(0, 4000);
    else if (typeof v === 'number' || typeof v === 'boolean') properties[key] = String(v);
  }
  return {
    ok: true,
    request: {
      handle: handle as FlowActionHandle,
      shopDomain: shop,
      shopId: typeof o.shop_id === 'number' ? o.shop_id : null,
      actionRunId: runId,
      customerId,
      properties,
    },
  };
}

/**
 * Template values typed in Flow, one per line: "body.1=Asha" or "1=Asha" (body slot). Lines
 * without "=" fill body.1, body.2… in order. Flow's own variables ({{order.name}}) are filled in
 * by Flow before we see them.
 */
export function parseFlowVariables(text: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!text) return out;
  let next = 1;
  for (const line of text.split(/\r?\n/).slice(0, 20)) {
    const t = line.trim();
    if (!t) continue;
    const m = /^((?:body|header)\.\d{1,2}|button\.\d|\d{1,2})\s*=\s*(.*)$/.exec(t);
    if (m) {
      const slot = /^\d+$/.test(m[1]!) ? `body.${m[1]}` : m[1]!;
      out[slot] = m[2]!.slice(0, 1024);
    } else {
      while (out[`body.${next}`] !== undefined) next++;
      out[`body.${next}`] = t.slice(0, 1024);
    }
  }
  return out;
}

const TAG_RE = /^[\p{L}\p{N} _\-.:]{1,40}$/u;
export function cleanFlowTag(v: string | undefined): string | null {
  const t = (v ?? '').trim().replace(/\s+/g, ' ');
  return TAG_RE.test(t) ? t : null;
}

// -- Flow triggers -------------------------------------------------------------------------

export const FLOW_TRIGGERS = {
  optedIn: 'nudgely-customer-opted-in',
  messageFailed: 'nudgely-message-failed',
  handedToAgent: 'nudgely-conversation-handed-to-agent',
} as const;
export type FlowTriggerHandle = (typeof FLOW_TRIGGERS)[keyof typeof FLOW_TRIGGERS];
export const FLOW_TRIGGER_HANDLES: readonly FlowTriggerHandle[] = Object.values(FLOW_TRIGGERS);

/** Custom field keys of each trigger, besides customer_reference (sent as customer_id). */
export const FLOW_TRIGGER_FIELDS = {
  [FLOW_TRIGGERS.optedIn]: ['Channel', 'Purpose', 'Source'],
  [FLOW_TRIGGERS.messageFailed]: ['Template', 'Error code', 'Error message', 'Campaign'],
  [FLOW_TRIGGERS.handedToAgent]: ['Reason', 'Inbox link'],
} as const satisfies Record<FlowTriggerHandle, readonly string[]>;

/** Shopify refuses trigger payloads of 50,000 bytes or more. */
export const FLOW_TRIGGER_MAX_BYTES = 50_000;

export type FlowTriggerEvent =
  | {
      kind: 'opted_in';
      customerId: string;
      channel: 'whatsapp' | 'email' | 'sms';
      purpose: 'marketing' | 'transactional';
      source: string | null;
    }
  | {
      kind: 'message_failed';
      customerId: string;
      template: string | null;
      errorCode: string | null;
      errorMessage: string | null;
      campaign: string | null;
    }
  | { kind: 'handed_to_agent'; customerId: string; reason: string | null; inboxUrl: string };

const cut = (v: string | null | undefined, n: number) =>
  (v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/**
 * The flowTriggerReceive arguments for an event. Every field in the trigger's TOML must be in
 * the payload (Shopify's rule), so empty values are sent as "". null when the customer id is
 * not a Shopify id (a contact that never came from Shopify cannot start a Flow).
 */
export function buildFlowTriggerPayload(
  e: FlowTriggerEvent,
): { handle: FlowTriggerHandle; payload: Record<string, string | number> } | null {
  const id = shopifyLegacyId(e.customerId, 'Customer');
  if (!id || !Number.isSafeInteger(Number(id))) return null;
  const customer_id = Number(id);
  let out: { handle: FlowTriggerHandle; payload: Record<string, string | number> };
  if (e.kind === 'opted_in')
    out = {
      handle: FLOW_TRIGGERS.optedIn,
      payload: { customer_id, Channel: e.channel, Purpose: e.purpose, Source: cut(e.source, 80) },
    };
  else if (e.kind === 'message_failed')
    out = {
      handle: FLOW_TRIGGERS.messageFailed,
      payload: {
        customer_id,
        Template: cut(e.template, 120),
        'Error code': cut(e.errorCode, 40),
        'Error message': cut(e.errorMessage, 300),
        Campaign: cut(e.campaign, 120),
      },
    };
  else {
    if (!/^https?:\/\//.test(e.inboxUrl)) return null;
    out = {
      handle: FLOW_TRIGGERS.handedToAgent,
      payload: { customer_id, Reason: cut(e.reason, 200), 'Inbox link': e.inboxUrl.slice(0, 500) },
    };
  }
  if (new TextEncoder().encode(JSON.stringify(out.payload)).length >= FLOW_TRIGGER_MAX_BYTES)
    return null;
  return out;
}

export const FLOW_TRIGGER_RECEIVE_MUTATION = `mutation FlowTrigger($handle: String!, $payload: JSON!) {
  flowTriggerReceive(handle: $handle, payload: $payload) { userErrors { field message } }
}`;

// -- Thank-you / order status opt-in -------------------------------------------------------

/**
 * Shown when the brand has not published its own WhatsApp notices (Settings → Compliance). The
 * version string is stored with each consent so the exact words can be shown later.
 */
export const DEFAULT_OPT_IN_NOTICES = {
  transactional: {
    version: 'shopify-optin-default-1',
    text: 'Get order updates on WhatsApp: confirmation, shipping and delivery messages for this order and future orders. You can reply STOP at any time.',
  },
  marketing: {
    version: 'shopify-optin-default-1',
    text: 'Also send me offers and new arrivals on WhatsApp (a few messages a month). Optional; reply STOP at any time.',
  },
} as const;

export const OPT_IN_TARGETS = [
  'purchase.thank-you.block.render',
  'customer-account.order-status.block.render',
] as const;
export type OptInTarget = (typeof OPT_IN_TARGETS)[number];

export interface OptInRequest {
  orderId: string;
  phone: string;
  /** The customer ticked "Get order updates on WhatsApp". */
  orderUpdates: true;
  /** Ticked separately; never implied by orderUpdates. */
  marketing: boolean;
  transactionalNotice: string;
  marketingNotice: string | null;
  target: OptInTarget;
}

export function parseOptInRequest(
  body: unknown,
): { ok: true; value: OptInRequest } | { ok: false; message: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return { ok: false, message: 'Send a JSON object.' };
  const o = body as Record<string, unknown>;
  const orderId = shopifyLegacyId(o.order_id, 'Order');
  if (!orderId) return { ok: false, message: 'order_id is missing.' };
  if (o.order_updates !== true)
    return { ok: false, message: 'Tick the box to get order updates on WhatsApp.' };
  const phone = typeof o.phone === 'string' ? o.phone.trim().slice(0, 40) : '';
  if (!/^\+?[\d\s()-]{8,20}$/.test(phone)) return { ok: false, message: 'Enter a mobile number.' };
  const tv = typeof o.transactional_notice === 'string' ? o.transactional_notice.trim() : '';
  if (!tv || tv.length > 80) return { ok: false, message: 'transactional_notice is missing.' };
  const marketing = o.marketing === true;
  const mv = typeof o.marketing_notice === 'string' ? o.marketing_notice.trim() : '';
  if (marketing && (!mv || mv.length > 80))
    return { ok: false, message: 'marketing_notice is missing.' };
  const target = (OPT_IN_TARGETS as readonly string[]).includes(String(o.target))
    ? (o.target as OptInTarget)
    : OPT_IN_TARGETS[0];
  return {
    ok: true,
    value: {
      orderId,
      phone,
      orderUpdates: true,
      marketing,
      transactionalNotice: tv,
      marketingNotice: marketing ? mv : null,
      target,
    },
  };
}

// -- Admin order action --------------------------------------------------------------------

export interface OrderMessageRequest {
  orderId: string;
  templateId: string;
  variables: Record<string, string>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseOrderMessageRequest(
  body: unknown,
): { ok: true; value: OrderMessageRequest } | { ok: false; message: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return { ok: false, message: 'Send a JSON object.' };
  const o = body as Record<string, unknown>;
  const orderId = shopifyLegacyId(o.order_id, 'Order');
  if (!orderId) return { ok: false, message: 'order_id is missing.' };
  if (typeof o.template_id !== 'string' || !UUID.test(o.template_id))
    return { ok: false, message: 'Pick a template.' };
  const vars = o.variables ?? {};
  if (!vars || typeof vars !== 'object' || Array.isArray(vars))
    return { ok: false, message: 'variables must be an object.' };
  const variables: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars as Record<string, unknown>).slice(0, 20)) {
    if (!/^(?:body|header)\.\d{1,2}$|^button\.\d$/.test(k) || typeof v !== 'string')
      return { ok: false, message: `Bad value for ${k.slice(0, 20)}.` };
    variables[k] = v.slice(0, 1024);
  }
  return { ok: true, value: { orderId, templateId: o.template_id, variables } };
}

/**
 * CORS for extension requests. Extensions run in a sandboxed worker whose origin Shopify does not
 * promise (it can be "null"), so Shopify asks for "*". Safe here: no cookies are used; every
 * request carries a Shopify session token, checked on our side.
 */
export const EXTENSION_CORS_HEADERS: Readonly<Record<string, string>> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-max-age': '600',
};

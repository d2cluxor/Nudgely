import {
  ApiError,
  DEFAULT_OPT_IN_NOTICES,
  FLOW_ACTIONS,
  buildFlowTriggerPayload,
  buildSendComponents,
  cleanFlowTag,
  normalizePhone,
  parseFlowVariables,
  type FlowActionRequest,
  type FlowTriggerEvent,
  type OptInRequest,
  type OrderMessageRequest,
} from '@nudgely/core';
import type { CredentialVault } from './credentials';
import { sendTemplateIn } from './api-v1';
import { approvedTemplate } from './campaigns';
import { prepareContact, upsertPrepared } from './contacts';
import type { IdentityHasher } from './identity-hasher';
import { API_EVENT_NAME_RE } from './journeys';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Shopify-native surfaces (A5), the data side:
 *  - Flow actions (Shopify Flow → us): send a WhatsApp template, tag a contact, start a journey.
 *    One row per Flow action run, so Flow's retries never act twice.
 *  - Flow triggers (us → Shopify Flow): an outbox filled from consent grants, failed messages and
 *    AI handovers; the worker sends it with flowTriggerReceive.
 *  - The thank-you / order status opt-in block: records WhatsApp consent for order updates, and
 *    for marketing only when that box was ticked separately.
 *  - The admin "Send WhatsApp message" order action: templates, a preview and the send, through
 *    the same send gate as everything else (consent, opt-outs, caps, quiet hours).
 * The web endpoints verify Shopify's HMAC or session token first and resolve the shop to the
 * brand (shopifyShopLink); everything here runs in that brand's context.
 */
type Json = Record<string, unknown>;
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export interface ShopifyLinkRef {
  workspaceId: string;
  storeId: string;
}

async function audit(db: Queryable, workspaceId: string, label: string, action: string, targetType: string, targetId: string | null, after: Json) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'system', null, $2, $3, $4, $5, $6)`,
    [workspaceId, label, action, targetType, targetId, after],
  );
}

/** The contact linked to a Shopify customer id (synced customers and orders carry it). */
export async function contactForShopifyCustomer(db: Queryable, hasher: IdentityHasher, workspaceId: string, customerId: string): Promise<string | null> {
  const h = await hasher.hash(workspaceId, 'shopify_customer_id', customerId);
  const r = await db.query<{ contact_id: string }>(
    `select ci.contact_id from contact_identities ci join contacts c on c.id = ci.contact_id
      where ci.type = 'shopify_customer_id' and ci.value_hmac = $1 and c.deleted_at is null and c.pseudonymised_at is null limit 1`,
    [h],
  );
  return r.rows[0]?.contact_id ?? null;
}

// -- Flow actions --------------------------------------------------------------------------

export interface FlowActionResult {
  /** HTTP status for Flow: 200 done or skipped (no retry), 400 the merchant must fix something. */
  status: 200 | 400;
  body: { outcome: 'done' | 'skipped' | 'failed'; message: string; replayed?: boolean } & Json;
}

class FlowFail extends Error {}

/** Runs one Flow action once per action_run_id. */
export async function runFlowAction(pool: Pool, hasher: IdentityHasher, link: ShopifyLinkRef, req: FlowActionRequest): Promise<FlowActionResult> {
  return withWorkspace(pool, sys(link.workspaceId), async (db) => {
    const prior = await db.query<{ outcome: 'done' | 'skipped' | 'failed'; detail: Json }>(
      `select outcome, detail from shopify_flow_action_runs where action_run_id = $1`,
      [req.actionRunId],
    );
    if (prior.rows[0]) {
      const p = prior.rows[0];
      return { status: p.outcome === 'failed' ? 400 : 200, body: { outcome: p.outcome, message: String(p.detail.message ?? ''), replayed: true } };
    }
    let outcome: 'done' | 'skipped' | 'failed' = 'done';
    let message: string;
    let detail: Json = {};
    const contactId = await contactForShopifyCustomer(db, hasher, link.workspaceId, req.customerId);
    try {
      if (!contactId) throw new FlowFail('This customer is not in Nudgely yet. Customers appear after their first order or sign-up syncs.');
      if (req.handle === FLOW_ACTIONS.sendTemplate) {
        const name = (req.properties.template_name ?? '').trim();
        if (!name) throw new FlowFail('Type the name of an approved WhatsApp template.');
        const language = (req.properties.template_language ?? '').trim() || 'en';
        let res: { status: number; body: Json };
        try {
          res = await sendTemplateIn(
            db,
            hasher,
            { workspaceId: link.workspaceId, environment: 'live', keyPrefix: 'shopify', keySuffix: `flow:${req.actionRunId}`, rendered: { via: 'shopify_flow', flow_action_run_id: req.actionRunId } },
            { contactId, template: { name, language }, variables: parseFlowVariables(req.properties.variables), onBlock: 'skip' },
          );
        } catch (err) {
          if (err instanceof ApiError) throw new FlowFail(err.code === 'unknown_template' ? `No WhatsApp template called “${name}” (${language}).` : err.message);
          throw err;
        }
        const st = String(res.body.status ?? '');
        detail = { message_id: res.body.id ?? null, status: st, skip_reason: res.body.skip_reason ?? null, template: name };
        if (st === 'skipped') {
          outcome = 'skipped';
          message = `Not sent: ${String(res.body.skip_reason ?? 'blocked').replace(/_/g, ' ')}.`;
        } else message = 'WhatsApp message queued.';
      } else if (req.handle === FLOW_ACTIONS.addTag) {
        const tag = cleanFlowTag(req.properties.tag);
        if (!tag) throw new FlowFail('The tag must be 1 to 40 letters, digits, spaces, - _ . or :');
        const r = await db.query(
          `update contacts set tags = (select array(select distinct unnest(tags || array[$2::text]))), updated_at = now()
            where id = $1 and not ($2 = any(tags))`,
          [contactId, tag],
        );
        detail = { tag, added: Boolean(r.rowCount) };
        message = r.rowCount ? `Tag “${tag}” added.` : `Already tagged “${tag}”.`;
      } else {
        const event = (req.properties.event_name ?? '').trim();
        if (!API_EVENT_NAME_RE.test(event)) throw new FlowFail('The event name must be lowercase letters, digits, _ or . (for example vip.welcome).');
        const j = await db.query<{ id: string; name: string }>(
          `select id, name from journeys where trigger_type = 'api_event' and status = 'active'
              and trigger_filter @> jsonb_build_object('rules', jsonb_build_array(jsonb_build_object('field', 'event.name', 'value', $1::text)))
            limit 1`,
          [event],
        );
        if (!j.rows[0]) throw new FlowFail(`No journey that is on starts on “${event}”. In Nudgely, add a journey with the “Custom event” start and that name, and switch it on.`);
        await db.query(
          `insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload)
           values ($1, 'api.event', 'api_event', app.uuid_v7(), $2, $3)`,
          [link.workspaceId, contactId, { name: event, properties: { source: 'shopify_flow', flow_action_run_id: req.actionRunId } }],
        );
        detail = { event, journey_id: j.rows[0].id };
        message = `Started “${j.rows[0].name}”.`;
      }
    } catch (err) {
      if (!(err instanceof FlowFail)) throw err;
      outcome = 'failed';
      message = err.message;
    }
    await db.query(
      `insert into shopify_flow_action_runs (workspace_id, store_id, action_run_id, handle, contact_id, outcome, detail) values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (workspace_id, action_run_id) do nothing`,
      [link.workspaceId, link.storeId, req.actionRunId, req.handle, contactId, outcome, { ...detail, message }],
    );
    if (outcome !== 'failed')
      await audit(db, link.workspaceId, 'Shopify Flow', `shopify_flow.${req.handle.replace('nudgely-', '').replace(/-/g, '_')}`, 'contacts', contactId, {
        ...detail,
        outcome,
        action_run_id: req.actionRunId,
      });
    return { status: outcome === 'failed' ? 400 : 200, body: { outcome, message } };
  });
}

// -- Flow triggers -------------------------------------------------------------------------

const FIRST_LOOKBACK_MS = 10 * 60_000;
const OVERLAP_MS = 2 * 60_000;

/** Brands with a live Shopify store (the trigger sweep). */
export async function shopifyFlowWorkspaces(pool: Pool, limit = 500): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) =>
    (await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.shopify_flow_workspaces($1)`, [limit])).rows.map((r) => r.out_workspace_id),
  );
}

/**
 * Reads new consent grants, failed WhatsApp messages and AI handovers since the last pass into
 * the outbox. Each event has a dedupe key, so the small overlap between passes never doubles it.
 * Contacts without a Shopify customer id are left out (Flow needs a customer). Returns how many
 * events were queued.
 */
export async function collectFlowTriggers(pool: Pool, workspaceId: string, opts: { appBaseUrl: string; now?: Date }): Promise<number> {
  const now = opts.now ?? new Date();
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const cur = (await db.query<{ opted_in_at: Date | null; failed_at: Date | null; handoff_at: Date | null }>(`select opted_in_at, failed_at, handoff_at from shopify_flow_cursors`)).rows[0];
    const from = (d: Date | null | undefined) => new Date((d ? d.getTime() - OVERLAP_MS : now.getTime() - FIRST_LOOKBACK_MS));
    const slug = (await db.query<{ slug: string }>(`select slug::text from workspaces where id = $1`, [workspaceId])).rows[0]?.slug ?? '';
    const SHOPIFY_ID = `(select ci.value from contact_identities ci where ci.contact_id = x.contact_id and ci.type = 'shopify_customer_id' and ci.value is not null order by ci.created_at limit 1)`;
    const events: Array<{ key: string; contactId: string; e: FlowTriggerEvent | null }> = [];

    const grants = await db.query<{ id: string; contact_id: string; channel: string; purpose: string; source: string; shopify_id: string | null; at: Date }>(
      `select x.id, x.contact_id, x.created_at as at, x.channel::text, x.purpose::text, x.source, ${SHOPIFY_ID} as shopify_id
         from consent_events x where x.action = 'grant' and x.created_at > $1 and x.created_at <= $2 and x.channel in ('whatsapp', 'email', 'sms')
        order by x.created_at limit 500`,
      [from(cur?.opted_in_at), now],
    );
    for (const g of grants.rows)
      events.push({
        key: `optin:${g.id}`,
        contactId: g.contact_id,
        e: g.shopify_id ? { kind: 'opted_in', customerId: g.shopify_id, channel: g.channel as 'whatsapp', purpose: g.purpose as 'marketing', source: g.source } : null,
      });

    const failed = await db.query<{ id: string; contact_id: string; template: string | null; error_code: string | null; error_message: string | null; campaign: string | null; shopify_id: string | null; at: Date }>(
      `select x.id, x.contact_id, x.failed_at as at, coalesce(t.name, x.rendered->>'template_name') as template, x.error_code, x.error_message, c.name as campaign, ${SHOPIFY_ID} as shopify_id
         from messages x left join templates t on t.id = x.template_id left join campaigns c on c.id = x.campaign_id
        where x.channel = 'whatsapp' and x.status = 'failed' and x.failed_at > $1 and x.failed_at <= $2 and x.contact_id is not null
        order by x.failed_at limit 500`,
      [from(cur?.failed_at), now],
    );
    for (const f of failed.rows)
      events.push({
        key: `failed:${f.id}`,
        contactId: f.contact_id,
        e: f.shopify_id ? { kind: 'message_failed', customerId: f.shopify_id, template: f.template, errorCode: f.error_code, errorMessage: f.error_message, campaign: f.campaign } : null,
      });

    const handoffs = await db.query<{ contact_id: string; handoff_at: Date; handoff_reason: string | null; shopify_id: string | null }>(
      `select x.contact_id, x.handoff_at, x.handoff_reason, ${SHOPIFY_ID} as shopify_id
         from ai_chat_state x where x.handoff_at > $1 and x.handoff_at <= $2 order by x.handoff_at limit 500`,
      [from(cur?.handoff_at), now],
    );
    const base = opts.appBaseUrl.replace(/\/+$/, '');
    for (const h of handoffs.rows)
      events.push({
        key: `handoff:${h.contact_id}:${h.handoff_at.getTime()}`,
        contactId: h.contact_id,
        e: h.shopify_id
          ? { kind: 'handed_to_agent', customerId: h.shopify_id, reason: h.handoff_reason, inboxUrl: `${base}/w/${encodeURIComponent(slug)}/inbox?c=${h.contact_id}` }
          : null,
      });

    let queued = 0;
    for (const ev of events) {
      const built = ev.e ? buildFlowTriggerPayload(ev.e) : null;
      if (!built) continue;
      const r = await db.query(
        `insert into shopify_flow_triggers (workspace_id, handle, dedupe_key, contact_id, payload) values ($1, $2, $3, $4, $5)
         on conflict (workspace_id, dedupe_key) do nothing`,
        [workspaceId, built.handle, ev.key, ev.contactId, built.payload],
      );
      queued += r.rowCount ?? 0;
    }
    // A capped page moves the cursor only as far as it read.
    const last = <T>(rows: T[], at: (r: T) => Date) => (rows.length >= 500 ? at(rows[rows.length - 1]!) : now);
    await db.query(
      `insert into shopify_flow_cursors (workspace_id, opted_in_at, failed_at, handoff_at, updated_at) values ($1, $2, $3, $4, now())
       on conflict (workspace_id) do update set opted_in_at = excluded.opted_in_at, failed_at = excluded.failed_at,
              handoff_at = excluded.handoff_at, updated_at = now()`,
      [
        workspaceId,
        last(grants.rows, (r) => r.at),
        last(failed.rows, (r) => r.at),
        last(handoffs.rows, (r) => r.handoff_at),
      ],
    );
    return queued;
  });
}

export interface DueFlowTrigger {
  id: string;
  handle: string;
  payload: Record<string, string | number>;
  attempts: number;
}

export async function dueFlowTriggers(pool: Pool, workspaceId: string, limit = 50): Promise<DueFlowTrigger[]> {
  return withWorkspace(pool, sys(workspaceId), async (db) =>
    (
      await db.query<DueFlowTrigger>(
        `select id, handle, payload, attempts from shopify_flow_triggers where status = 'pending' and next_attempt_at <= now()
          order by created_at limit $1`,
        [limit],
      )
    ).rows,
  );
}

export const FLOW_TRIGGER_MAX_ATTEMPTS = 8;

/** Sent, or failed (retried with back-off: 1, 2, 4… minutes; given up after 8 attempts). */
export async function markFlowTrigger(pool: Pool, workspaceId: string, id: string, error: string | null, retryable = true): Promise<void> {
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    if (error === null) {
      await db.query(`update shopify_flow_triggers set status = 'sent', sent_at = now(), attempts = attempts + 1, last_error = null where id = $1`, [id]);
      return;
    }
    await db.query(
      `update shopify_flow_triggers set attempts = attempts + 1, last_error = $2,
              status = case when not $3 or attempts + 1 >= $4 then 'failed' else 'pending' end,
              next_attempt_at = now() + make_interval(mins => power(2, least(attempts, 10))::int)
        where id = $1`,
      [id, error.slice(0, 300), retryable, FLOW_TRIGGER_MAX_ATTEMPTS],
    );
  });
}

/** The shop and its offline token, for flowTriggerReceive (no sync lease: read-only use). */
export async function shopifyFlowAccount(pool: Pool, vault: CredentialVault, workspaceId: string): Promise<{ shop: string; token: string } | null> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ shop_domain: string; credential_id: string | null }>(
      `select shop_domain::text, credential_id from stores where platform = 'shopify' and uninstalled_at is null
          and external_shop_id not like 'test:%' and status in ('active', 'error') order by created_at limit 1`,
    );
    const row = r.rows[0];
    if (!row?.credential_id) return null;
    const token = await vault.use(db, workspaceId, row.credential_id, async (secret) => secret.toString('utf8'));
    return { shop: row.shop_domain, token };
  });
}

// -- Thank-you / order status opt-in -------------------------------------------------------

export interface OptInNotice {
  version: string;
  text: string;
}

async function noticesIn(db: Queryable): Promise<{ transactional: OptInNotice; marketing: OptInNotice }> {
  const r = await db.query<{ purpose: 'marketing' | 'transactional'; version: number; text: string }>(
    `select purpose::text, version, text from consent_notices where channel = 'whatsapp' and language = 'en'
        and published_at is not null and retired_at is null`,
  );
  const pick = (purpose: 'marketing' | 'transactional'): OptInNotice => {
    const n = r.rows.find((x) => x.purpose === purpose);
    return n ? { version: String(n.version), text: n.text } : { ...DEFAULT_OPT_IN_NOTICES[purpose] };
  };
  return { transactional: pick('transactional'), marketing: pick('marketing') };
}

/** The words the opt-in block shows: the brand's published WhatsApp notices, or our default. */
export async function shopifyOptInNotices(pool: Pool, link: ShopifyLinkRef): Promise<{ transactional: OptInNotice; marketing: OptInNotice; brand: string }> {
  return withWorkspace(pool, sys(link.workspaceId), async (db) => {
    const brand = (await db.query<{ name: string }>(`select name from workspaces where id = $1`, [link.workspaceId])).rows[0]?.name ?? '';
    return { ...(await noticesIn(db)), brand };
  });
}

export class OptInError extends Error {
  constructor(
    readonly code: 'invalid_phone' | 'notice_changed',
    message: string,
  ) {
    super(message);
  }
}

/**
 * Records what the customer ticked on the thank-you or order status page: WhatsApp consent for
 * order updates (transactional) and, only if ticked separately, for marketing. The notice
 * versions sent back must be the ones live now (else the customer saw other words). The contact is
 * the order's contact when the phone matches, otherwise found or created by phone.
 */
export async function recordShopifyOptIn(
  pool: Pool,
  hasher: IdentityHasher,
  link: ShopifyLinkRef,
  req: OptInRequest,
  meta: { shop: string; customerGid: string | null; tokenId: string | null; userAgent?: string | null },
): Promise<{ contactId: string; granted: Array<'transactional' | 'marketing'>; already: Array<'transactional' | 'marketing'> }> {
  const phone = normalizePhone(req.phone);
  if (!phone.ok) throw new OptInError('invalid_phone', 'Enter a valid mobile number.');
  const customerId = meta.customerGid?.split('/').pop() ?? null;
  const prepared = await prepareContact(hasher, link.workspaceId, { phone: phone.e164, shopifyCustomerId: customerId, source: 'shopify_thank_you' });
  if (!prepared.ok) throw new OptInError('invalid_phone', 'Enter a valid mobile number.');
  return withWorkspace(pool, sys(link.workspaceId), async (db) => {
    const notices = await noticesIn(db);
    if (notices.transactional.version !== req.transactionalNotice || (req.marketing && notices.marketing.version !== req.marketingNotice))
      throw new OptInError('notice_changed', 'The wording changed. Reload the page and try again.');
    const order = (
      await db.query<{ id: string; contact_id: string | null; contact_phone: string | null }>(
        `select o.id, o.contact_id, c.phone_e164 as contact_phone from orders o left join contacts c on c.id = o.contact_id
          where o.store_id = $1 and o.external_id = $2 limit 1`,
        [link.storeId, req.orderId],
      )
    ).rows[0];
    const contactId =
      order?.contact_id && order.contact_phone === phone.e164 ? order.contact_id : (await upsertPrepared(db, link.workspaceId, prepared)).contactId;
    const source = req.target === 'purchase.thank-you.block.render' ? 'shopify_thank_you' : 'shopify_order_status';
    const granted: Array<'transactional' | 'marketing'> = [];
    const already: Array<'transactional' | 'marketing'> = [];
    const wanted: Array<['transactional' | 'marketing', OptInNotice]> = [['transactional', notices.transactional]];
    if (req.marketing) wanted.push(['marketing', notices.marketing]);
    for (const [purpose, notice] of wanted) {
      const cur = await db.query<{ status: string }>(`select status::text from consents where contact_id = $1 and channel = 'whatsapp' and purpose = $2`, [contactId, purpose]);
      if (cur.rows[0]?.status === 'granted') {
        already.push(purpose);
        continue;
      }
      await db.query(
        `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, actor_id, evidence)
         values ($1, $2, 'whatsapp', $3, 'grant', $4, $5, 'contact', $2, $6)`,
        [
          link.workspaceId, contactId, purpose, notice.version, source,
          {
            shop: meta.shop, order_id: req.orderId, nudgely_order_id: order?.id ?? null, page: req.target,
            checkbox: purpose === 'transactional' ? 'order_updates' : 'marketing', notice_text: notice.text,
            session_token_id: meta.tokenId, signed_in_customer: Boolean(meta.customerGid),
            ...(meta.userAgent ? { user_agent: meta.userAgent.slice(0, 200) } : {}),
          },
        ],
      );
      granted.push(purpose);
    }
    return { contactId, granted, already };
  });
}

// -- Admin order action --------------------------------------------------------------------

export interface OrderMessageContext {
  order: { id: string; number: string | null; total: string | null; placedAt: string | null } | null;
  contact: { id: string; name: string | null; phone: string | null; consent: { marketing: string; orderUpdates: string } } | null;
  templates: Array<{ id: string; name: string; language: string; category: string; body: string; slots: string[] }>;
}

/** What the order page action shows: the customer, their WhatsApp consent and approved templates. */
export async function shopifyOrderMessageContext(pool: Pool, link: ShopifyLinkRef, orderId: string): Promise<OrderMessageContext> {
  return withWorkspace(pool, sys(link.workspaceId), async (db) => {
    const o = (
      await db.query<{ id: string; order_number: string | null; total: string | null; placed_at: Date | null; contact_id: string | null }>(
        `select id, order_number, total::text, placed_at, contact_id from orders where store_id = $1 and external_id = $2 limit 1`,
        [link.storeId, orderId],
      )
    ).rows[0];
    let contact: OrderMessageContext['contact'] = null;
    if (o?.contact_id) {
      const c = (
        await db.query<{ id: string; first_name: string | null; last_name: string | null; phone_e164: string | null; m: string | null; t: string | null }>(
          `select c.id, c.first_name, c.last_name, c.phone_e164,
                  (select status::text from consents where contact_id = c.id and channel = 'whatsapp' and purpose = 'marketing') as m,
                  (select status::text from consents where contact_id = c.id and channel = 'whatsapp' and purpose = 'transactional') as t
             from contacts c where c.id = $1 and c.deleted_at is null and c.pseudonymised_at is null`,
          [o.contact_id],
        )
      ).rows[0];
      if (c)
        contact = {
          id: c.id,
          name: [c.first_name, c.last_name].filter(Boolean).join(' ') || null,
          phone: c.phone_e164,
          consent: { marketing: c.m ?? 'unknown', orderUpdates: c.t ?? 'unknown' },
        };
    }
    const t = await db.query<{ id: string }>(
      `select id from templates where channel = 'whatsapp' and status in ('approved', 'submitted') order by (category = 'utility') desc, name limit 50`,
    );
    const templates: OrderMessageContext['templates'] = [];
    for (const row of t.rows) {
      const a = (await approvedTemplate(db, row.id))?.approved;
      if (!a) continue;
      const { missing } = buildSendComponents(a.draft, { firstName: null, fullName: '', shopName: '', welcomeCode: null, overrides: {} });
      templates.push({ id: a.templateId, name: a.name, language: a.language, category: a.category, body: a.draft.body, slots: missing });
    }
    return { order: o ? { id: o.id, number: o.order_number, total: o.total, placedAt: iso(o.placed_at) } : null, contact, templates };
  });
}

/** Fills {{n}} in a template body with the values that would be sent. */
export function previewBody(body: string, components: unknown[]): string {
  const bodyComp = (components as Array<{ type?: string; parameters?: Array<{ text?: string }> }>).find((c) => c.type === 'body');
  const nums = [...new Set([...body.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
  let out = body;
  nums.forEach((n, i) => {
    const v = bodyComp?.parameters?.[i]?.text;
    out = out.split(`{{${n}}}`).join(v ? v : `{{${n}}}`);
  });
  return out;
}

export class OrderMessageError extends Error {
  constructor(
    readonly code: 'no_contact' | 'template' | 'missing_variables',
    message: string,
  ) {
    super(message);
  }
}

/**
 * Preview or send one approved template to the order's customer from the Shopify admin order page.
 * Sending goes through the send gate: without the right WhatsApp consent it is stored as skipped
 * with the reason, never sent. Audit-logged with the Shopify staff member's id.
 */
export async function shopifyOrderMessage(
  pool: Pool,
  hasher: IdentityHasher,
  link: ShopifyLinkRef,
  req: OrderMessageRequest,
  opts: { preview: boolean; staffUserId: string | null; requestId: string },
): Promise<{ preview: string; missing: string[]; sent?: { status: string; skipReason: string | null; messageId: string | null } }> {
  return withWorkspace(pool, sys(link.workspaceId), async (db) => {
    const o = (await db.query<{ id: string; contact_id: string | null; order_number: string | null }>(`select id, contact_id, order_number from orders where store_id = $1 and external_id = $2 limit 1`, [link.storeId, req.orderId])).rows[0];
    if (!o?.contact_id) throw new OrderMessageError('no_contact', 'This order has no customer with a phone number in Nudgely yet.');
    const c = (await db.query<{ first_name: string | null; last_name: string | null }>(`select first_name, last_name from contacts where id = $1`, [o.contact_id])).rows[0];
    const at = await approvedTemplate(db, req.templateId);
    if (!at?.approved) throw new OrderMessageError('template', 'Pick an approved WhatsApp template.');
    const ws = (await db.query<{ name: string; welcome: string | null }>(`select w.name, (select welcome_code from workspace_settings limit 1) as welcome from workspaces w where w.id = $1`, [link.workspaceId])).rows[0];
    const { components, missing } = buildSendComponents(at.approved.draft, {
      firstName: c?.first_name ?? null,
      fullName: [c?.first_name, c?.last_name].filter(Boolean).join(' '),
      shopName: ws?.name ?? '',
      welcomeCode: ws?.welcome ?? null,
      overrides: req.variables,
    });
    const preview = previewBody(at.approved.draft.body, components);
    if (opts.preview) return { preview, missing };
    if (missing.length) throw new OrderMessageError('missing_variables', `Fill in ${missing.join(', ')}.`);
    const res = await sendTemplateIn(
      db,
      hasher,
      {
        workspaceId: link.workspaceId,
        environment: 'live',
        keyPrefix: 'shopify',
        keySuffix: `admin:${opts.requestId}`,
        rendered: { via: 'shopify_admin', shopify_staff_id: opts.staffUserId, order_id: o.id },
      },
      { contactId: o.contact_id, template: { id: req.templateId }, variables: req.variables, onBlock: 'skip' },
    );
    const status = String(res.body.status ?? '');
    const sent = { status, skipReason: (res.body.skip_reason as string | null) ?? null, messageId: (res.body.id as string | null) ?? null };
    await audit(db, link.workspaceId, `Shopify admin${opts.staffUserId ? ` (staff ${opts.staffUserId})` : ''}`, 'shopify_admin.message_sent', 'contacts', o.contact_id, {
      order_id: o.id, order_number: o.order_number, template: at.approved.name, status, skip_reason: sent.skipReason,
    });
    return { preview, missing, sent };
  });
}

import { randomBytes, randomUUID } from 'node:crypto';
import {
  WEBHOOK_EVENT_TYPES,
  WEBHOOK_HEADERS,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_TYPE_SET,
  WEBHOOK_USER_AGENT,
  assertCan,
  checkEndpointUrl,
  classifyResponse,
  maskEmail,
  maskPhone,
  nextRetryDelayMs,
  parseRetryAfter,
  webhookEnvelope,
  type WorkspaceRole,
} from '@nudgely/core';
import { signWebhook } from '@nudgely/crypto';
import type { CredentialVault } from './credentials';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Outbound webhooks (doc 06 §6), run by our worker without a workflow engine:
 *
 * 1. Fan-out: domain events of a public type become one `webhook_deliveries` row per subscribed
 *    endpoint, with the envelope built then (a snapshot), and `domain_events.webhooks_at` set.
 * 2. Delivery: due rows are claimed (`in_flight` is the lease), signed with a fresh timestamp,
 *    POSTed over HTTPS by the worker's transport (10 s, no redirects, public addresses only),
 *    and recorded: success, retry on the 12-step schedule with jitter, or the dead-letter queue.
 * 3. Health: consecutive failures and `failing_since` on the endpoint; 410 disables it; three
 *    days of failure with 50+ failed attempts pauses it. Owners, admins and developers get an
 *    in-app notice (email comes with the system email provider).
 *
 * Signing secrets live in the credential vault and are shown once, when created or rotated.
 */
export class WebhookError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'conflict',
    message: string,
  ) {
    super(message);
    this.name = 'WebhookError';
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

const ROTATION_HOURS = 24;
const LEASE_MINUTES = 2;
const PAUSE_AFTER_HOURS = 72;
const PAUSE_AFTER_FAILURES = 50;

export type EndpointStatus = 'active' | 'paused_auto' | 'paused_manual' | 'disabled';
export type DeliveryStatus = 'pending' | 'in_flight' | 'succeeded' | 'retrying' | 'dead_lettered' | 'cancelled';

export interface EndpointSummary {
  id: string;
  url: string;
  description: string | null;
  eventTypes: string[];
  includePii: boolean;
  status: EndpointStatus;
  pausedReason: string | null;
  consecutiveFailures: number;
  failingSince: Date | null;
  lastSuccessAt: Date | null;
  createdAt: Date;
  counts: { pending: number; succeeded: number; failing: number; deadLetters: number };
}

export interface DeliveryRow {
  id: string;
  eventId: string;
  eventType: string;
  status: DeliveryStatus;
  attemptCount: number;
  nextAttemptAt: Date | null;
  lastAttemptAt: Date | null;
  lastResponseStatus: number | null;
  lastError: string | null;
  lastDurationMs: number | null;
  createdAt: Date;
  isReplay: boolean;
  /** Dead-lettered and not replayed yet. */
  canReplay: boolean;
}

export interface EndpointDetail extends EndpointSummary {
  deliveries: DeliveryRow[];
  secretRotatingUntil: Date | null;
}

function newSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`;
}

function cleanTypes(types: string[]): string[] {
  const set = new Set(types.filter((t) => WEBHOOK_TYPE_SET.has(t)));
  return WEBHOOK_EVENT_TYPES.map((e) => e.type).filter((t) => set.has(t));
}

async function audit(db: Queryable, actor: Actor, action: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'webhook_endpoints', $4, $5)`,
    [actor.workspaceId, actor.userId, action, id, after],
  );
}

async function notifyDevelopers(db: Queryable, type: string, payload: Record<string, unknown>) {
  await db.query(
    `insert into notifications (workspace_id, user_id, type, payload)
     select workspace_id, user_id, $1, $2 from workspace_members
      where role in ('owner', 'admin', 'developer') and status = 'active'`,
    [type, payload],
  );
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------
export interface EndpointInput {
  url: string;
  description?: string | null;
  eventTypes: string[];
  includePii?: boolean;
}

/** Create an endpoint; returns its signing secret, which is never shown again. */
export async function createWebhookEndpoint(
  pool: Pool,
  vault: CredentialVault,
  actor: Actor,
  input: EndpointInput,
  opts: { allowPrivate?: boolean } = {},
): Promise<{ id: string; secret: string }> {
  assertCan(actor.role, 'webhooks.manage');
  const u = checkEndpointUrl(input.url, opts);
  if (!u.ok) throw new WebhookError('invalid', u.message);
  const types = cleanTypes(input.eventTypes);
  if (!types.length) throw new WebhookError('invalid', 'Choose at least one event to send.');
  const description = input.description?.trim().slice(0, 200) || null;
  const secret = newSecret();
  return withWorkspace(pool, ctx(actor), async (db) => {
    const live = await db.query<{ n: number }>(`select count(*)::int as n from webhook_endpoints where status <> 'disabled'`);
    if (live.rows[0]!.n >= 10) throw new WebhookError('conflict', 'A workspace can have up to 10 webhook endpoints.');
    const cred = await vault.store(db, actor.workspaceId, { provider: 'webhook_signing', purpose: 'signing_secret', secret });
    const r = await db.query<{ id: string }>(
      `insert into webhook_endpoints (workspace_id, url, description, event_types, signing_credential_id, include_pii, created_by)
       values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [actor.workspaceId, u.url.href, description, types, cred.id, Boolean(input.includePii), actor.userId],
    );
    const id = r.rows[0]!.id;
    await audit(db, actor, 'webhook.created', id, { url: u.url.href, event_types: types, include_pii: Boolean(input.includePii) });
    return { id, secret };
  });
}

/** New secret now; the old one keeps signing for 24 hours so receivers can switch over. */
export async function rotateWebhookSecret(pool: Pool, vault: CredentialVault, actor: Actor, id: string): Promise<{ secret: string; previousValidUntil: Date }> {
  assertCan(actor.role, 'webhooks.manage');
  if (!isUuid(id)) throw new WebhookError('not_found', 'Endpoint not found.');
  const secret = newSecret();
  return withWorkspace(pool, ctx(actor), async (db) => {
    const cur = await db.query<{ signing_credential_id: string; previous_credential_id: string | null }>(
      `select signing_credential_id, previous_credential_id from webhook_endpoints where id = $1 and status <> 'disabled' for update`,
      [id],
    );
    const row = cur.rows[0];
    if (!row) throw new WebhookError('not_found', 'Endpoint not found.');
    if (row.previous_credential_id) await vault.revoke(db, row.previous_credential_id);
    const cred = await vault.store(db, actor.workspaceId, { provider: 'webhook_signing', purpose: 'signing_secret', secret });
    const r = await db.query<{ until: Date }>(
      `update webhook_endpoints set previous_credential_id = signing_credential_id, signing_credential_id = $2,
              previous_secret_expires_at = now() + make_interval(hours => $3)
        where id = $1 returning previous_secret_expires_at as until`,
      [id, cred.id, ROTATION_HOURS],
    );
    await audit(db, actor, 'webhook.secret_rotated', id, {});
    return { secret, previousValidUntil: r.rows[0]!.until };
  });
}

/** Pause, resume or remove. Resuming sends the backlog, oldest first. */
export async function setWebhookEndpointStatus(
  pool: Pool,
  vault: CredentialVault,
  actor: Actor,
  id: string,
  action: 'pause' | 'resume' | 'remove',
): Promise<void> {
  assertCan(actor.role, 'webhooks.manage');
  if (!isUuid(id)) throw new WebhookError('not_found', 'Endpoint not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const cur = await db.query<{ status: EndpointStatus; url: string; signing_credential_id: string; previous_credential_id: string | null }>(
      `select status, url, signing_credential_id, previous_credential_id from webhook_endpoints where id = $1 and status <> 'disabled' for update`,
      [id],
    );
    const e = cur.rows[0];
    if (!e) throw new WebhookError('not_found', 'Endpoint not found.');
    if (action === 'pause') {
      await db.query(`update webhook_endpoints set status = 'paused_manual', paused_at = now(), paused_reason = 'Paused by a team member' where id = $1`, [id]);
    } else if (action === 'resume') {
      await db.query(
        `update webhook_endpoints set status = 'active', paused_at = null, paused_reason = null, consecutive_failures = 0,
                failing_since = null, owner_notified_at = null where id = $1`,
        [id],
      );
      await db.query(`update webhook_deliveries set next_attempt_at = least(next_attempt_at, now()) where endpoint_id = $1 and status in ('pending', 'retrying')`, [id]);
    } else {
      await db.query(`update webhook_endpoints set status = 'disabled', paused_reason = 'Removed' where id = $1`, [id]);
      await db.query(`update webhook_deliveries set status = 'cancelled' where endpoint_id = $1 and status in ('pending', 'retrying')`, [id]);
      await vault.revoke(db, e.signing_credential_id);
      if (e.previous_credential_id) await vault.revoke(db, e.previous_credential_id);
    }
    await audit(db, actor, `webhook.${action === 'remove' ? 'removed' : action === 'pause' ? 'paused' : 'resumed'}`, id, { url: e.url });
  });
}

function toSummary(r: Record<string, unknown>): EndpointSummary {
  return {
    id: r.id as string,
    url: r.url as string,
    description: (r.description as string | null) ?? null,
    eventTypes: r.event_types as string[],
    includePii: r.include_pii as boolean,
    status: r.status as EndpointStatus,
    pausedReason: (r.paused_reason as string | null) ?? null,
    consecutiveFailures: r.consecutive_failures as number,
    failingSince: (r.failing_since as Date | null) ?? null,
    lastSuccessAt: (r.last_success_at as Date | null) ?? null,
    createdAt: r.created_at as Date,
    counts: {
      pending: Number(r.pending ?? 0),
      succeeded: Number(r.succeeded ?? 0),
      failing: Number(r.failing ?? 0),
      deadLetters: Number(r.dead_letters ?? 0),
    },
  };
}

const SUMMARY_SQL = `
  select e.id, e.url, e.description, e.event_types, e.include_pii, e.status, e.paused_reason, e.consecutive_failures,
         e.failing_since, e.last_success_at, e.created_at, e.previous_secret_expires_at,
         (select count(*) from webhook_deliveries d where d.endpoint_id = e.id and d.status in ('pending', 'in_flight')) as pending,
         (select count(*) from webhook_deliveries d where d.endpoint_id = e.id and d.status = 'succeeded'
             and d.created_at > now() - interval '7 days') as succeeded,
         (select count(*) from webhook_deliveries d where d.endpoint_id = e.id and d.status = 'retrying') as failing,
         (select count(*) from webhook_dead_letters l where l.endpoint_id = e.id and l.replayed_at is null and l.expires_at > now()) as dead_letters
    from webhook_endpoints e`;

export async function listWebhookEndpoints(pool: Pool, actor: Actor): Promise<EndpointSummary[]> {
  assertCan(actor.role, 'webhooks.manage');
  return withWorkspace(pool, ctx(actor), async (db) =>
    (await db.query(`${SUMMARY_SQL} where e.status <> 'disabled' order by e.created_at`)).rows.map(toSummary),
  );
}

export async function getWebhookEndpoint(pool: Pool, actor: Actor, id: string, opts: { limit?: number } = {}): Promise<EndpointDetail | null> {
  assertCan(actor.role, 'webhooks.manage');
  if (!isUuid(id)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query(`${SUMMARY_SQL} where e.id = $1 and e.status <> 'disabled'`, [id]);
    const row = r.rows[0];
    if (!row) return null;
    const d = await db.query<{
      id: string; event_id: string; event_type: string; status: DeliveryStatus; attempt_count: number; next_attempt_at: Date;
      last_attempt_at: Date | null; last_response_status: number | null; last_error: string | null; last_duration_ms: number | null;
      created_at: Date; replay_of_delivery_id: string | null; can_replay: boolean;
    }>(
      `select d.id, d.event_id, d.event_type, d.status, d.attempt_count, d.next_attempt_at, d.last_attempt_at, d.last_response_status,
              d.last_error, d.last_duration_ms, d.created_at, d.replay_of_delivery_id,
              exists (select 1 from webhook_dead_letters l where l.delivery_id = d.id and l.replayed_at is null and l.expires_at > now()) as can_replay
         from webhook_deliveries d where d.endpoint_id = $1 order by d.created_at desc limit $2`,
      [id, Math.min(Math.max(opts.limit ?? 50, 1), 200)],
    );
    const rotating = row.previous_secret_expires_at as Date | null;
    return {
      ...toSummary(row),
      secretRotatingUntil: rotating && rotating.getTime() > Date.now() ? rotating : null,
      deliveries: d.rows.map((x) => ({
        id: x.id,
        eventId: x.event_id,
        eventType: x.event_type,
        status: x.status,
        attemptCount: x.attempt_count,
        nextAttemptAt: ['pending', 'retrying'].includes(x.status) ? x.next_attempt_at : null,
        lastAttemptAt: x.last_attempt_at,
        lastResponseStatus: x.last_response_status,
        lastError: x.last_error,
        lastDurationMs: x.last_duration_ms,
        createdAt: x.created_at,
        isReplay: Boolean(x.replay_of_delivery_id),
        canReplay: x.can_replay,
      })),
    };
  });
}

/** A `ping` to one endpoint, delivered like any other event (doc 06 §6.1). */
export async function sendWebhookTest(pool: Pool, actor: Actor, id: string): Promise<string> {
  assertCan(actor.role, 'webhooks.manage');
  if (!isUuid(id)) throw new WebhookError('not_found', 'Endpoint not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const e = await db.query<{ status: EndpointStatus }>(`select status from webhook_endpoints where id = $1 and status <> 'disabled'`, [id]);
    if (!e.rows[0]) throw new WebhookError('not_found', 'Endpoint not found.');
    const eventId = randomUUID();
    const payload = webhookEnvelope({ eventId, type: 'ping', createdAt: new Date(), workspaceId: actor.workspaceId, object: {}, livemode: await livemode(db) });
    const r = await db.query<{ id: string }>(
      `insert into webhook_deliveries (workspace_id, endpoint_id, event_id, event_type, payload, max_attempts)
       values ($1, $2, $3, 'ping', $4, 1) returning id`,
      [actor.workspaceId, id, eventId, payload],
    );
    return r.rows[0]!.id;
  });
}

/**
 * Replay dead-lettered deliveries: one, or every one of an endpoint not replayed yet. Each
 * replay is a new delivery with the same event id, on the normal schedule (doc 06 §6.5).
 */
export async function replayWebhookDeliveries(pool: Pool, actor: Actor, endpointId: string, deliveryId?: string): Promise<number> {
  assertCan(actor.role, 'webhook_deliveries.manage');
  if (!isUuid(endpointId) || (deliveryId !== undefined && !isUuid(deliveryId))) throw new WebhookError('not_found', 'Delivery not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const e = await db.query(`select 1 from webhook_endpoints where id = $1 and status <> 'disabled'`, [endpointId]);
    if (!e.rowCount) throw new WebhookError('not_found', 'Endpoint not found.');
    const l = await db.query<{ id: string; delivery_id: string; event_id: string; event_type: string; payload: unknown }>(
      `select id, delivery_id, event_id, event_type, payload from webhook_dead_letters
        where endpoint_id = $1 and replayed_at is null and expires_at > now() and ($2::uuid is null or delivery_id = $2)
        order by dead_lettered_at limit 1000 for update`,
      [endpointId, deliveryId ?? null],
    );
    if (deliveryId && !l.rowCount) throw new WebhookError('not_found', 'Nothing to replay: it was replayed already or is older than 30 days.');
    for (const x of l.rows) {
      const r = await db.query<{ id: string }>(
        `insert into webhook_deliveries (workspace_id, endpoint_id, event_id, event_type, payload, replay_of_delivery_id)
         values ($1, $2, $3, $4, $5, $6) returning id`,
        [actor.workspaceId, endpointId, x.event_id, x.event_type, x.payload, x.delivery_id],
      );
      await db.query(`update webhook_dead_letters set replayed_at = now(), replay_delivery_id = $2, replayed_by = $3 where id = $1`, [
        x.id,
        r.rows[0]!.id,
        actor.userId,
      ]);
    }
    if (l.rowCount) await audit(db, actor, 'webhook.replayed', endpointId, { count: l.rowCount });
    return l.rowCount ?? 0;
  });
}

// ---------------------------------------------------------------------------
// Fan-out (worker)
// ---------------------------------------------------------------------------
async function livemode(db: Queryable): Promise<boolean> {
  // Test mode: the test store or the sandbox WhatsApp number (no real customer involved).
  const s = await db.query<{ test: boolean }>(
    `select exists (select 1 from stores where uninstalled_at is null and external_shop_id like 'test:%')
         or exists (select 1 from channel_accounts where provider = 'sandbox') as test`,
  );
  return !s.rows[0]?.test;
}

interface EventRow {
  id: string;
  occurred_at: Date;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string | null;
  contact_id: string | null;
  payload: Record<string, unknown>;
}

async function contactBits(db: Queryable, contactId: string | null, pii: boolean): Promise<Record<string, unknown>> {
  if (!contactId) return { contact_id: null };
  const c = await db.query<{ phone_e164: string | null; email: string | null; external_id: string | null }>(
    `select phone_e164, email::text, (select value from contact_identities i where i.contact_id = contacts.id and i.type = 'shopify_customer_id' limit 1) as external_id
       from contacts where id = $1`,
    [contactId],
  );
  const row = c.rows[0];
  return {
    contact_id: contactId,
    ...(row?.external_id ? { shopify_customer_id: row.external_id } : {}),
    ...(pii && row ? { phone: row.phone_e164, email: row.email } : {}),
  };
}

/** The `data.object` for one event, as of now. Personal data only with include_pii. */
async function buildObject(db: Queryable, ev: EventRow, pii: boolean): Promise<Record<string, unknown> | null> {
  const p = ev.payload;
  if (ev.event_type.startsWith('consent.')) {
    return {
      object: 'consent',
      ...(await contactBits(db, ev.contact_id, pii)),
      channel: p.channel,
      purpose: p.purpose,
      status: ev.event_type === 'consent.withdrawn' ? 'withdrawn' : 'granted',
      source: p.source,
      notice_version: p.notice_version,
      occurred_at: p.occurred_at ?? ev.occurred_at,
    };
  }
  if (ev.event_type.startsWith('order.cod_') || ev.event_type === 'cod_confirmation.state_changed') {
    const o = await db.query<{ id: string; external_id: string | null; order_number: string | null; total: string; currency: string; cod_status: string; is_test: boolean; updated_at: Date }>(
      `select id, external_id, order_number, total::text, currency, cod_status::text, is_test, updated_at from orders where id = $1`,
      [ev.aggregate_id],
    );
    const order = o.rows[0];
    if (!order) return null;
    const cod = { state: p.state, previous_state: p.previous_state ?? null, actor: p.actor, state_changed_at: p.state_changed_at };
    if (ev.event_type === 'cod_confirmation.state_changed') return { object: 'cod_confirmation', order_id: order.id, order_number: order.order_number, ...cod };
    return {
      object: 'order',
      id: order.id,
      external_id: order.external_id,
      order_number: order.order_number,
      total: order.total,
      currency: order.currency,
      cod_status: order.cod_status,
      test: order.is_test,
      updated_at: order.updated_at,
      ...(await contactBits(db, ev.contact_id, pii)),
      cod_confirmation: cod,
    };
  }
  if (ev.event_type.startsWith('checkout.')) {
    const c = await db.query<{ id: string; external_id: string | null; total: string | null; currency: string | null; status: string; abandoned_at: Date | null; completed_order_id: string | null; updated_at: Date }>(
      `select id, external_id, total::text, currency, status, abandoned_at, completed_order_id, updated_at from checkouts where id = $1`,
      [ev.aggregate_id],
    );
    const ck = c.rows[0];
    if (!ck) return null;
    return {
      object: 'checkout',
      id: ck.id,
      external_id: ck.external_id,
      total: ck.total,
      currency: ck.currency,
      status: ck.status,
      abandoned_at: ck.abandoned_at,
      order_id: ck.completed_order_id,
      updated_at: ck.updated_at,
      ...(await contactBits(db, ev.contact_id, pii)),
    };
  }
  if (ev.event_type === 'payment_link.paid') {
    const l = await db.query<{ id: string; order_id: string; order_number: string | null; external_id: string | null; amount: string; discount_amount: string; currency: string; provider: string; paid_at: Date | null; is_test: boolean; test_mode: boolean }>(
      `select l.id, l.order_id, o.order_number, o.external_id, l.amount::text, l.discount_amount::text, l.currency, l.provider::text, l.paid_at, o.is_test, l.test_mode
         from payment_links l join orders o on o.id = l.order_id where l.id = $1`,
      [p.payment_link_id],
    );
    const link = l.rows[0];
    if (!link) return null;
    return {
      object: 'payment_link',
      id: link.id,
      order_id: link.order_id,
      order_number: link.order_number,
      external_order_id: link.external_id,
      amount: link.amount,
      discount: link.discount_amount,
      currency: link.currency,
      provider: link.provider,
      test: link.provider === 'test' || link.test_mode || link.is_test,
      paid_at: link.paid_at,
      ...(await contactBits(db, ev.contact_id, pii)),
    };
  }
  if (ev.event_type === 'whatsapp_payment.paid') {
    const l = await db.query<{ id: string; reference_id: string; total_paise: string; subtotal_paise: string; shipping_paise: string; discount_paise: string; tax_paise: string; currency: string; provider: string; method: string | null; pg_transaction_id: string | null; paid_at: Date | null; order_id: string | null; items: unknown; sim: boolean }>(
      `select r.id, r.reference_id, r.total_paise::text, r.subtotal_paise::text, r.shipping_paise::text, r.discount_paise::text, r.tax_paise::text,
              r.currency, r.provider, r.method, r.pg_transaction_id, r.paid_at, r.order_id, r.items, r.sim_status is not null as sim
         from wa_payment_requests r where r.id = $1`,
      [p.request_id],
    );
    const r = l.rows[0];
    if (!r) return null;
    const rupees = (v: string) => (Number(v) / 100).toFixed(2);
    return {
      object: 'whatsapp_payment',
      id: r.id,
      reference_id: r.reference_id,
      amount: rupees(r.total_paise),
      subtotal: rupees(r.subtotal_paise),
      shipping: rupees(r.shipping_paise),
      discount: rupees(r.discount_paise),
      tax: rupees(r.tax_paise),
      currency: r.currency,
      provider: r.provider,
      method: r.method,
      gateway_payment_id: r.pg_transaction_id,
      order_id: r.order_id,
      items: r.items,
      test: r.sim,
      paid_at: r.paid_at,
      ...(await contactBits(db, ev.contact_id, pii)),
    };
  }
  if (ev.event_type === 'contact.erased') {
    // Never personal data: the person is gone. The Shopify ID lets the merchant find their copy.
    return {
      object: 'contact',
      id: ev.contact_id,
      erased: true,
      shopify_customer_id: p.shopify_customer_id ?? null,
      erasure_request_id: p.erasure_request_id ?? null,
      erased_at: p.erased_at ?? ev.occurred_at,
    };
  }
  if (ev.event_type.startsWith('inbound.')) {
    const m = await db.query<{ id: string; message_type: string; intent: string; body: string | null; payload: Record<string, unknown>; received_at: Date }>(
      `select id, message_type, intent::text, body, payload, received_at from inbound_messages where id = $1`,
      [ev.aggregate_id],
    );
    const msg = m.rows[0];
    if (!msg) return null;
    return {
      object: 'inbound_message',
      id: msg.id,
      type: msg.message_type,
      intent: msg.intent,
      // What a customer types can hold an address or phone number: personal data.
      text: pii ? msg.body : null,
      button_payload: (msg.payload.button_payload as string | undefined) ?? null,
      keyword: (msg.payload.keyword as string | undefined) ?? null,
      journey: msg.payload.journey_enrollment_id ? { enrollment_id: msg.payload.journey_enrollment_id, choice: msg.payload.choice ?? null } : null,
      ...(ev.event_type === 'inbound.form_submitted'
        ? { form_id: (msg.payload.form_id as string | undefined) ?? null, answers: pii ? await formAnswers(db, msg.id) : null }
        : {}),
      received_at: msg.received_at,
      ...(await contactBits(db, ev.contact_id, pii)),
    };
  }
  return null;
}

/**
 * Turn new domain events into deliveries for every endpoint subscribed to them. Endpoints only
 * get events from after they were created. Paused endpoints still collect deliveries.
 */
export async function fanOutWebhookEvents(pool: Pool, workspaceId: string, limit = 500): Promise<{ events: number; deliveries: number }> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const endpoints = await db.query<{ id: string; event_types: string[]; include_pii: boolean; created_at: Date }>(
      `select id, event_types, include_pii, created_at from webhook_endpoints where status in ('active', 'paused_auto', 'paused_manual')`,
    );
    const r = await db.query<EventRow>(
      `select id, occurred_at, event_type, aggregate_type, aggregate_id, contact_id, payload from domain_events
        where webhooks_at is null and occurred_at > now() - interval '7 days'
        order by occurred_at, id limit $1 for update skip locked`,
      [Math.min(Math.max(limit, 1), 2000)],
    );
    if (!r.rows.length) return { events: 0, deliveries: 0 };
    const live = await livemode(db);
    let deliveries = 0;
    for (const ev of r.rows) {
      if (!WEBHOOK_TYPE_SET.has(ev.event_type)) continue;
      const targets = endpoints.rows.filter((e) => e.created_at <= ev.occurred_at && (e.event_types.includes(ev.event_type) || e.event_types.includes('*')));
      const objects = new Map<boolean, Record<string, unknown> | null>();
      for (const e of targets) {
        if (!objects.has(e.include_pii)) objects.set(e.include_pii, await buildObject(db, ev, e.include_pii));
        const object = objects.get(e.include_pii);
        if (!object) continue;
        const payload = webhookEnvelope({ eventId: ev.id, type: ev.event_type, createdAt: ev.occurred_at, workspaceId, object, livemode: live });
        const ins = await db.query(
          `insert into webhook_deliveries (workspace_id, endpoint_id, event_id, event_type, payload, max_attempts)
           values ($1, $2, $3, $4, $5, $6)
           on conflict (workspace_id, endpoint_id, event_id) where replay_of_delivery_id is null do nothing`,
          [workspaceId, e.id, ev.id, ev.event_type, payload, WEBHOOK_MAX_ATTEMPTS],
        );
        deliveries += ins.rowCount ?? 0;
      }
    }
    await db.query(`update domain_events set webhooks_at = now() where id = any($1::uuid[]) and webhooks_at is null`, [r.rows.map((x) => x.id)]);
    return { events: r.rows.length, deliveries };
  });
}

// ---------------------------------------------------------------------------
// Delivery (worker)
// ---------------------------------------------------------------------------
export interface WebhookRequest {
  url: string;
  body: string;
  headers: Record<string, string>;
}
export interface WebhookResponse {
  status: number | null;
  /** First 2 KB of the response body. */
  excerpt?: string | null;
  durationMs: number;
  error?: string | null;
  retryAfter?: string | null;
}
export type WebhookTransport = (req: WebhookRequest) => Promise<WebhookResponse>;

interface Claimed {
  id: string;
  endpoint_id: string;
  event_id: string;
  event_type: string;
  payload: unknown;
  attempt_count: number;
  max_attempts: number;
  url: string;
  signing_credential_id: string;
  previous_credential_id: string | null;
}

export interface DeliverResult {
  attempted: number;
  succeeded: number;
  failed: number;
  deadLettered: number;
}

/** Claim due deliveries (at most max_in_flight per endpoint), send each, record the outcome. */
export async function deliverDueWebhooks(
  pool: Pool,
  workspaceId: string,
  vault: CredentialVault,
  transport: WebhookTransport,
  opts: { limit?: number; random?: () => number } = {},
): Promise<DeliverResult> {
  const random = opts.random ?? Math.random;
  const claimed = await withWorkspace(pool, sys(workspaceId), async (db) => {
    // A lease left by a crashed attempt: count it as a failed attempt and retry.
    // With no attempts left it goes to the dead-letter list.
    await db.query(
      `with stale as (
         update webhook_deliveries set status = case when attempt_count >= max_attempts then 'dead_lettered' else 'retrying' end,
                next_attempt_at = now(), last_error = 'The attempt was interrupted'
          where status = 'in_flight' and last_attempt_at < now() - make_interval(mins => $1)
          returning *)
       insert into webhook_dead_letters (workspace_id, delivery_id, endpoint_id, event_id, event_type, payload, attempt_count, final_status, final_error)
       select workspace_id, id, endpoint_id, event_id, event_type, payload, attempt_count, last_response_status, last_error
         from stale where status = 'dead_lettered'
       on conflict (workspace_id, delivery_id) do nothing`,
      [LEASE_MINUTES],
    );
    const r = await db.query<Claimed>(
      `with due as (
         select d.id, row_number() over (partition by d.endpoint_id order by d.next_attempt_at, d.created_at) as rn, e.max_in_flight,
                (select count(*) from webhook_deliveries f where f.endpoint_id = d.endpoint_id and f.status = 'in_flight') as busy
           from webhook_deliveries d join webhook_endpoints e on e.id = d.endpoint_id and e.status = 'active'
          where d.status in ('pending', 'retrying') and d.next_attempt_at <= now() and d.attempt_count < d.max_attempts),
       pick as (
         select d.id from webhook_deliveries d join due on due.id = d.id
          where due.rn + due.busy <= due.max_in_flight
          order by d.next_attempt_at limit $1 for update of d skip locked)
       update webhook_deliveries d set status = 'in_flight', attempt_count = d.attempt_count + 1, last_attempt_at = now()
         from pick, webhook_endpoints e
        where d.id = pick.id and e.id = d.endpoint_id
       returning d.id, d.endpoint_id, d.event_id, d.event_type, d.payload, d.attempt_count, d.max_attempts,
                 e.url, e.signing_credential_id,
                 case when e.previous_secret_expires_at > now() then e.previous_credential_id end as previous_credential_id`,
      [Math.min(Math.max(opts.limit ?? 100, 1), 500)],
    );
    return r.rows;
  });

  const result: DeliverResult = { attempted: 0, succeeded: 0, failed: 0, deadLettered: 0 };
  for (const d of claimed) {
    result.attempted++;
    const body = JSON.stringify(d.payload);
    let res: WebhookResponse;
    try {
      const secrets = await withWorkspace(pool, sys(workspaceId), async (db) => {
        const out: string[] = [];
        for (const id of [d.signing_credential_id, d.previous_credential_id].filter((x): x is string => Boolean(x)))
          out.push(await vault.use(db, workspaceId, id, async (s) => s.toString('utf8')));
        return out;
      });
      const t = Math.floor(Date.now() / 1000);
      res = await transport({
        url: d.url,
        body,
        headers: {
          'content-type': 'application/json',
          'user-agent': WEBHOOK_USER_AGENT,
          [WEBHOOK_HEADERS.id.toLowerCase()]: d.event_id,
          [WEBHOOK_HEADERS.timestamp.toLowerCase()]: String(t),
          [WEBHOOK_HEADERS.signature.toLowerCase()]: signWebhook(secrets, body, t),
        },
      });
    } catch (err) {
      res = { status: null, durationMs: 0, error: String((err as Error)?.message ?? err).slice(0, 200) };
    }
    const outcome = await recordAttempt(pool, workspaceId, d, res, random());
    if (outcome === 'succeeded') result.succeeded++;
    else result.failed++;
    if (outcome === 'dead_lettered') result.deadLettered++;
  }
  return result;
}

async function recordAttempt(pool: Pool, workspaceId: string, d: Claimed, res: WebhookResponse, random: number): Promise<'succeeded' | 'retrying' | 'dead_lettered'> {
  const kind = classifyResponse(res.status);
  const excerpt = res.excerpt ? res.excerpt.slice(0, 2048) : null;
  const error = kind === 'succeeded' ? null : (res.error ?? (res.status != null ? `HTTP ${res.status}` : 'no response')).slice(0, 500);
  const entry = { at: new Date().toISOString(), status: res.status, ms: res.durationMs, ...(error ? { error } : {}) };
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const common = [d.id, res.status, excerpt, error, Math.round(res.durationMs), entry];
    const setCommon = `last_response_status = $2, last_response_excerpt = $3, last_error = $4, last_duration_ms = $5,
                       attempt_log = (select coalesce(jsonb_agg(x), '[]') from (select x from jsonb_array_elements(attempt_log || jsonb_build_array($6::jsonb)) x offset greatest(jsonb_array_length(attempt_log) + 1 - 20, 0)) s)`;
    if (kind === 'succeeded') {
      await db.query(`update webhook_deliveries set status = 'succeeded', succeeded_at = now(), ${setCommon} where id = $1 and status = 'in_flight'`, common);
      await db.query(
        `update webhook_endpoints set consecutive_failures = 0, failing_since = null, last_success_at = now(), owner_notified_at = null where id = $1`,
        [d.endpoint_id],
      );
      return 'succeeded';
    }
    const delay = kind === 'gone' ? null : nextRetryDelayMs(d.attempt_count, random, parseRetryAfter(res.retryAfter));
    const exhausted = delay == null || d.attempt_count >= d.max_attempts;
    if (!exhausted) {
      await db.query(
        `update webhook_deliveries set status = 'retrying', next_attempt_at = now() + make_interval(secs => $7), ${setCommon} where id = $1 and status = 'in_flight'`,
        [...common, delay / 1000],
      );
    } else {
      await db.query(`update webhook_deliveries set status = 'dead_lettered', ${setCommon} where id = $1 and status = 'in_flight'`, common);
      await db.query(
        `insert into webhook_dead_letters (workspace_id, delivery_id, endpoint_id, event_id, event_type, payload, attempt_count, final_status, final_error)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (workspace_id, delivery_id) do nothing`,
        [workspaceId, d.id, d.endpoint_id, d.event_id, d.event_type, d.payload, d.attempt_count, res.status, error],
      );
    }
    if (d.event_type === 'ping') return exhausted ? 'dead_lettered' : 'retrying'; // a test does not count against health
    const h = await db.query<{ consecutive_failures: number; failing_since: Date; status: EndpointStatus; url: string; dlq_before: boolean }>(
      `update webhook_endpoints set consecutive_failures = consecutive_failures + 1, failing_since = coalesce(failing_since, now())
        where id = $1
        returning consecutive_failures, failing_since, status, url,
                  exists (select 1 from webhook_dead_letters l where l.endpoint_id = $1 and l.delivery_id <> $2 and l.dead_lettered_at > now() - interval '24 hours') as dlq_before`,
      [d.endpoint_id, d.id],
    );
    const ep = h.rows[0]!;
    if (kind === 'gone' && ep.status === 'active') {
      await db.query(`update webhook_endpoints set status = 'disabled', paused_at = now(), paused_reason = 'The receiver answered 410 Gone' where id = $1`, [d.endpoint_id]);
      await db.query(`update webhook_deliveries set status = 'cancelled' where endpoint_id = $1 and status in ('pending', 'retrying')`, [d.endpoint_id]);
      await notifyDevelopers(db, 'webhook_disabled', { endpoint_id: d.endpoint_id, url: ep.url, reason: '410 Gone' });
    } else if (
      ep.status === 'active' &&
      ep.consecutive_failures >= PAUSE_AFTER_FAILURES &&
      ep.failing_since.getTime() < Date.now() - PAUSE_AFTER_HOURS * 3_600_000
    ) {
      await db.query(
        `update webhook_endpoints set status = 'paused_auto', paused_at = now(), owner_notified_at = now(),
                paused_reason = 'No successful delivery for 3 days' where id = $1`,
        [d.endpoint_id],
      );
      await notifyDevelopers(db, 'webhook_paused', { endpoint_id: d.endpoint_id, url: ep.url, failures: ep.consecutive_failures });
    } else if (exhausted && !ep.dlq_before) {
      await notifyDevelopers(db, 'webhook_dead_letter', { endpoint_id: d.endpoint_id, url: ep.url, event_type: d.event_type, error });
    }
    return exhausted ? 'dead_lettered' : 'retrying';
  });
}

/** Workspaces whose webhooks need the worker (cross-workspace; ids only). */
export async function workspacesWithWebhookWork(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_webhook_work($1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

/** Personal data shown on the endpoint page is masked (doc 10). */
export function maskedContact(phone: string | null, email: string | null): string {
  return phone ? maskPhone(phone) : email ? maskEmail(email) : '—';
}

/** A form submission's answers ({key: text}) for the webhook payload. */
async function formAnswers(db: Queryable, inboundId: string): Promise<Record<string, string> | null> {
  const r = await db.query<{ answers: Array<{ key: string; text: string }> }>(
    `select answers from wa_form_responses where inbound_message_id = $1`,
    [inboundId],
  );
  const a = r.rows[0]?.answers;
  return Array.isArray(a) ? Object.fromEntries(a.map((x) => [x.key, x.text])) : null;
}

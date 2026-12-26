import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  DELIVERY_SHIPMENT_STATUS,
  INTEGRATION_APP_INFO,
  assertCan,
  isIntegrationApp,
  normalizeEmail,
  normalizePhone,
  isHelpdeskApp,
  parseCheckoutWebhook,
  parseHelpdeskWebhook,
  parseJudgemeWebhook,
  parseShiprocketWebhook,
  type IntegrationApp,
  type WorkspaceRole,
} from '@nudgely/core';
import { prepareContact, upsertPrepared } from './contacts';
import { readHelpdeskEvent } from './helpdesk';
import type { IdentityHasher } from './identity-hasher';
import { MAX_INBOUND_ATTEMPTS } from './shopify-sync';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * App integrations (BUILD-PLAN C5; migration 071): Shiprocket, GoKwik, Shopflo, Judge.me.
 *
 * Connecting an app in Settings → Integrations makes a webhook address with a random 40-hex key
 * (and, for Shiprocket, a token shown once that Shiprocket sends back in x-api-key). The ingress
 * stores each webhook in inbound_events (provider 'app_webhook'); this file checks it and:
 * - Shiprocket: matches the parcel by AWB (or the order by number), keeps its shipment status,
 *   starts the order status journey for out for delivery / delivered, and turns a failed
 *   delivery attempt (NDR) into a delivery.failed event for the NDR journey.
 * - GoKwik / Shopflo: puts the abandoned cart into checkouts (source = the app), creating or
 *   matching the contact, so the usual abandonment sweep and cart recovery journey take over.
 * - Judge.me: a review from a known contact (email, then phone) becomes review.created.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

export class IntegrationError extends Error {
  constructor(
    readonly code: 'not_found' | 'invalid',
    message: string,
  ) {
    super(message);
  }
}

export interface AppIntegration {
  id: string;
  app: IntegrationApp;
  status: 'active' | 'disconnected';
  webhookKey: string;
  createdAt: Date;
  lastEventAt: Date | null;
  eventsReceived: number;
}

export type IntegrationEventStatus = 'applied' | 'no_match' | 'ignored' | 'rejected' | 'duplicate';

export interface IntegrationEventRow {
  id: string;
  app: IntegrationApp;
  kind: string | null;
  status: IntegrationEventStatus;
  reason: string | null;
  contactId: string | null;
  contactName: string | null;
  summary: Record<string, unknown>;
  receivedAt: Date;
}

type ConnRow = {
  id: string;
  app: IntegrationApp;
  status: 'active' | 'disconnected';
  webhook_key: string;
  created_at: Date;
  last_event_at: Date | null;
  events_received: number;
};
const toIntegration = (r: ConnRow): AppIntegration => ({
  id: r.id,
  app: r.app,
  status: r.status,
  webhookKey: r.webhook_key,
  createdAt: r.created_at,
  lastEventAt: r.last_event_at,
  eventsReceived: r.events_received,
});
const CONN_COLS = 'id, app, status, webhook_key, created_at, last_event_at, events_received';

async function audit(db: Queryable, actor: Actor, action: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'app_integrations', $4, $5)`,
    [actor.workspaceId, actor.userId, action, id, after],
  );
}

export async function listIntegrations(pool: Pool, actor: Actor): Promise<AppIntegration[]> {
  assertCan(actor.role, 'channels.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<ConnRow>(`select ${CONN_COLS} from app_integrations order by created_at`);
    return r.rows.map(toIntegration);
  });
}

/**
 * Connect (or reconnect) an app: a new address (and for Shiprocket a new token, returned once
 * and stored only as a hash). The old address stops working.
 */
export async function connectIntegration(pool: Pool, actor: Actor, app: string): Promise<{ integration: AppIntegration; token: string | null }> {
  assertCan(actor.role, 'channels.manage');
  if (!isIntegrationApp(app)) throw new IntegrationError('invalid', 'Unknown app.');
  if (isHelpdeskApp(app)) throw new IntegrationError('invalid', `Connect ${INTEGRATION_APP_INFO[app].name} with its subdomain and API key.`);
  const key = randomBytes(20).toString('hex');
  // Shiprocket tokens may not contain quotes, backslashes or control characters.
  const token = INTEGRATION_APP_INFO[app].tokenHeader ? `nut_${randomBytes(24).toString('hex')}` : null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<ConnRow>(
      `insert into app_integrations (workspace_id, app, status, webhook_key, secret_hash, created_by)
       values ($1, $2, 'active', $3, $4, $5)
       on conflict (workspace_id, app) do update set status = 'active', webhook_key = excluded.webhook_key,
         secret_hash = excluded.secret_hash, created_by = excluded.created_by, created_at = now()
       returning ${CONN_COLS}`,
      [actor.workspaceId, app, key, token ? sha256(token) : null, actor.userId],
    );
    const integration = toIntegration(r.rows[0]!);
    await audit(db, actor, 'integration.connected', integration.id, { app });
    return { integration, token };
  });
}

export async function disconnectIntegration(pool: Pool, actor: Actor, app: string): Promise<void> {
  assertCan(actor.role, 'channels.manage');
  if (!isIntegrationApp(app)) throw new IntegrationError('invalid', 'Unknown app.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string }>(`update app_integrations set status = 'disconnected' where app = $1 and status = 'active' returning id`, [app]);
    if (!r.rows[0]) throw new IntegrationError('not_found', `${INTEGRATION_APP_INFO[app].name} is not connected.`);
    await audit(db, actor, 'integration.disconnected', r.rows[0].id, { app });
  });
}

export async function recentIntegrationEvents(pool: Pool, actor: Actor, limit = 40): Promise<IntegrationEventRow[]> {
  assertCan(actor.role, 'channels.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string;
      app: IntegrationApp;
      kind: string | null;
      status: IntegrationEventStatus;
      reason: string | null;
      contact_id: string | null;
      contact_name: string | null;
      summary: Record<string, unknown>;
      received_at: Date;
    }>(
      `select e.id, e.app, e.kind, e.status, e.reason, e.contact_id,
              nullif(trim(concat_ws(' ', c.first_name, c.last_name)), '') as contact_name, e.summary, e.received_at
         from app_integration_events e left join contacts c on c.id = e.contact_id
        order by e.received_at desc limit $1`,
      [Math.min(Math.max(limit, 1), 200)],
    );
    return r.rows.map((x) => ({
      id: x.id,
      app: x.app,
      kind: x.kind,
      status: x.status,
      reason: x.reason,
      contactId: x.contact_id,
      contactName: x.contact_name,
      summary: x.summary,
      receivedAt: x.received_at,
    }));
  });
}

// ---------------------------------------------------------------------------
// Webhooks (inbound_events provider 'app_webhook')
// ---------------------------------------------------------------------------
interface StoredWebhook {
  key?: string;
  body?: unknown;
  /** sha256 of each credential-looking header the request carried (x-api-key, Authorization…). */
  token_sha256?: string[];
}

type Outcome = { status: IntegrationEventStatus; reason?: string | null };

async function record(
  db: Queryable,
  workspaceId: string,
  app: IntegrationApp,
  v: { kind: string | null; status: IntegrationEventStatus; reason?: string | null; contactId?: string | null; dedupe?: string | null; summary?: Record<string, unknown> },
): Promise<string | null> {
  const r = await db.query<{ id: string }>(
    `insert into app_integration_events (workspace_id, app, kind, status, reason, contact_id, dedupe_key, summary)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (workspace_id, dedupe_key) where dedupe_key is not null do nothing returning id`,
    [workspaceId, app, v.kind?.slice(0, 40) ?? null, v.status, v.reason?.slice(0, 80) ?? null, v.contactId ?? null, v.dedupe ?? null, v.summary ?? {}],
  );
  return r.rows[0]?.id ?? null;
}

const dedupeKey = (parts: string[]) => sha256(parts.join('|')).slice(0, 40);

async function domainEvent(db: Queryable, workspaceId: string, type: string, aggregateType: string, aggregateId: string | null, contactId: string | null, payload: Record<string, unknown>) {
  await db.query(
    `insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload) values ($1, $2, $3, $4, $5, $6)`,
    [workspaceId, type, aggregateType, aggregateId, contactId, payload],
  );
}

/** Thrown to retry later (with the inbound backoff) when the order may not have synced yet. */
class NotYetMatched extends Error {}

async function applyShiprocket(db: Queryable, workspaceId: string, body: unknown, lastTry: boolean): Promise<Outcome> {
  const parsed = parseShiprocketWebhook(body);
  if (!parsed.ok) {
    await record(db, workspaceId, 'shiprocket', { kind: null, status: 'ignored', reason: parsed.reason });
    return { status: 'ignored' };
  }
  const u = parsed.update;
  if (u.isTest) {
    await record(db, workspaceId, 'shiprocket', { kind: u.kind, status: 'ignored', reason: 'test_webhook', summary: { awb: u.awb } });
    return { status: 'ignored' };
  }
  // The parcel by AWB, else the order by its number (Shiprocket's order_id is the store's).
  let match = (
    await db.query<{ fulfillment_id: string | null; shipment_status: string | null; order_id: string; contact_id: string | null; is_test: boolean; order_number: string | null }>(
      `select f.id as fulfillment_id, f.shipment_status, o.id as order_id, o.contact_id, o.is_test, o.order_number
         from fulfillments f join orders o on o.id = f.order_id
        where f.tracking_number = $1 order by f.created_at desc limit 1`,
      [u.awb],
    )
  ).rows[0];
  if (!match && u.orderRef) {
    const ref = u.orderRef.replace(/^#/, '');
    const refHead = ref.split('_')[0]!;
    match = (
      await db.query<{ fulfillment_id: string | null; shipment_status: string | null; order_id: string; contact_id: string | null; is_test: boolean; order_number: string | null }>(
        `select f.id as fulfillment_id, f.shipment_status, o.id as order_id, o.contact_id, o.is_test, o.order_number
           from orders o
           -- only a parcel with no tracking number yet or this AWB (not another parcel of a split order)
           left join lateral (select id, shipment_status from fulfillments
                               where order_id = o.id and (tracking_number is null or tracking_number = $3)
                               order by created_at desc limit 1) f on true
          where o.external_id in ($1, $2) or o.order_number in ($1, $2, '#' || $1, '#' || $2)
          order by o.placed_at desc limit 1`,
        [ref, refHead, u.awb],
      )
    ).rows[0];
  }
  const summary: Record<string, unknown> = { awb: u.awb, status: u.statusLabel, ...(u.reason ? { reason: u.reason } : {}), ...(match?.order_number ? { order: match.order_number } : {}) };
  if (!match) {
    // Shiprocket does not resend: the order may not have arrived from Shopify yet, so retry.
    if (!lastTry) throw new NotYetMatched('order not synced yet');
    await record(db, workspaceId, 'shiprocket', { kind: u.kind, status: 'no_match', reason: 'no_order_with_this_awb_or_number', summary });
    return { status: 'no_match' };
  }
  const id = await record(db, workspaceId, 'shiprocket', { kind: u.kind, status: 'applied', contactId: match.contact_id, dedupe: dedupeKey(u.dedupeParts), summary });
  if (!id) return { status: 'duplicate' };

  const shipment = DELIVERY_SHIPMENT_STATUS[u.kind];
  if (match.fulfillment_id && shipment && shipment !== match.shipment_status) {
    await db.query(
      `update fulfillments set shipment_status = $2, tracking_number = coalesce(tracking_number, $3), tracking_company = coalesce(tracking_company, $4),
              delivered_at = case when $2 = 'delivered' then coalesce(delivered_at, now()) else delivered_at end
        where id = $1`,
      [match.fulfillment_id, shipment, u.awb, u.courier],
    );
    // Out for delivery / delivered start the order status journey, as when Shopify reports them.
    if (!match.is_test && (u.kind === 'out_for_delivery' || u.kind === 'delivered'))
      await domainEvent(db, workspaceId, 'fulfillment.status_changed', 'fulfillment', match.fulfillment_id, match.contact_id, {
        order_id: match.order_id,
        shipment_status: shipment,
        source: 'shiprocket',
      });
  }
  // RTO: kept on the order, where later Shopify fulfilment updates cannot overwrite it (COD risk outcomes).
  if (u.kind === 'rto') await db.query(`update orders set returned_at = coalesce(returned_at, now()) where id = $1`, [match.order_id]);
  if (u.kind === 'ndr' && !match.is_test && match.contact_id)
    await domainEvent(db, workspaceId, 'delivery.failed', 'delivery', id, match.contact_id, {
      order_id: match.order_id,
      fulfillment_id: match.fulfillment_id,
      awb: u.awb,
      courier: u.courier,
      reason: u.reason,
      reason_code: u.reasonCode,
      attempts: u.attempts,
      etd: u.etd,
    });
  return { status: 'applied' };
}

async function applyCheckout(db: Queryable, hasher: IdentityHasher, workspaceId: string, app: 'gokwik' | 'shopflo', body: unknown): Promise<Outcome> {
  const parsed = parseCheckoutWebhook(body);
  if (!parsed.ok) {
    await record(db, workspaceId, app, { kind: parsed.event ?? 'checkout', status: 'ignored', reason: parsed.reason });
    return { status: 'ignored' };
  }
  const k = parsed.checkout;
  const store = (
    await db.query<{ id: string; currency: string }>(`select id, currency from stores order by uninstalled_at desc nulls first, created_at desc limit 1`)
  ).rows[0];
  const summary = { total: k.total, items: k.lineItems.length, has_link: !!k.recoveryUrl };
  if (!store) {
    await record(db, workspaceId, app, { kind: 'abandoned_cart', status: 'ignored', reason: 'connect_your_shopify_store_first', summary });
    return { status: 'ignored' };
  }
  const prepared = await prepareContact(hasher, workspaceId, { phone: k.phone, email: k.email, firstName: k.firstName, lastName: k.lastName, source: app });
  if (!prepared.ok) {
    await record(db, workspaceId, app, { kind: 'abandoned_cart', status: 'ignored', reason: 'phone_and_email_not_usable', summary });
    return { status: 'ignored' };
  }
  const contact = await upsertPrepared(db, workspaceId, prepared);
  const id = await record(db, workspaceId, app, {
    kind: 'abandoned_cart',
    status: 'applied',
    contactId: contact.contactId,
    dedupe: dedupeKey([app, k.checkoutId, k.abandonedAt ?? '', String(k.total ?? '')]),
    summary,
  });
  if (!id) return { status: 'duplicate' };
  if (contact.created) await domainEvent(db, workspaceId, 'customer.created', 'contact', contact.contactId, contact.contactId, { source: app });
  // Into checkouts as an open cart: the abandonment sweep marks it abandoned after the quiet
  // period (or closes it if they ordered meanwhile) and the cart recovery journey starts.
  await db.query(
    `insert into checkouts (workspace_id, store_id, external_id, contact_id, email, phone_e164, currency, total, line_items,
                            recovery_url, status, external_updated_at, created_at, source)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'open', least(coalesce($11::timestamptz, now()), now()), least(coalesce($11::timestamptz, now()), now()), $12)
     on conflict (workspace_id, store_id, external_id) do update set
       contact_id = excluded.contact_id, email = coalesce(excluded.email, checkouts.email), phone_e164 = coalesce(excluded.phone_e164, checkouts.phone_e164),
       total = coalesce(excluded.total, checkouts.total),
       line_items = case when jsonb_array_length(excluded.line_items) > 0 then excluded.line_items else checkouts.line_items end,
       recovery_url = coalesce(excluded.recovery_url, checkouts.recovery_url),
       external_updated_at = greatest(checkouts.external_updated_at, excluded.external_updated_at)`,
    [
      workspaceId,
      store.id,
      `${app}:${k.checkoutId}`.slice(0, 200),
      contact.contactId,
      prepared.email,
      prepared.phone,
      k.currency ?? store.currency,
      k.total,
      JSON.stringify(k.lineItems),
      k.recoveryUrl,
      k.abandonedAt,
      app,
    ],
  );
  return { status: 'applied' };
}

async function applyJudgeme(db: Queryable, workspaceId: string, body: unknown): Promise<Outcome> {
  const parsed = parseJudgemeWebhook(body);
  if (!parsed.ok) {
    await record(db, workspaceId, 'judgeme', { kind: 'review', status: 'ignored', reason: parsed.reason });
    return { status: 'ignored' };
  }
  const v = parsed.review;
  let contactId: string | null = null;
  const em = v.reviewerEmail ? normalizeEmail(v.reviewerEmail) : null;
  if (em)
    contactId = (await db.query<{ id: string }>(`select id from contacts where email = $1::citext and deleted_at is null and pseudonymised_at is null limit 1`, [em])).rows[0]?.id ?? null;
  const ph = v.reviewerPhone ? normalizePhone(v.reviewerPhone) : null;
  if (!contactId && ph?.ok)
    contactId = (await db.query<{ id: string }>(`select id from contacts where phone_e164 = $1 and deleted_at is null and pseudonymised_at is null limit 1`, [ph.e164])).rows[0]?.id ?? null;
  const summary = { rating: v.rating, product: v.productTitle };
  const id = await record(db, workspaceId, 'judgeme', {
    kind: 'review',
    status: contactId ? 'applied' : 'no_match',
    reason: contactId ? null : 'reviewer_is_not_a_contact',
    contactId,
    dedupe: dedupeKey(['judgeme', v.reviewId]),
    summary,
  });
  if (!id) return { status: 'duplicate' };
  if (!contactId) return { status: 'no_match' };
  await domainEvent(db, workspaceId, 'review.created', 'review', id, contactId, {
    judgeme_review_id: v.reviewId,
    rating: v.rating,
    title: v.title,
    product_title: v.productTitle,
    product_handle: v.productHandle,
  });
  return { status: 'applied' };
}

async function applyHelpdesk(db: Queryable, workspaceId: string, app: 'gorgias' | 'freshdesk', body: unknown, subdomain: string | null): Promise<Outcome> {
  const pre = parseHelpdeskWebhook(app, body);
  const dedupe = pre.ok ? dedupeKey(pre.event.dedupeParts) : null;
  const seen = !!dedupe && !!(await db.query(`select 1 from app_integration_events where dedupe_key = $1`, [dedupe])).rows[0];
  // Even a repeat keeps our copy of the ticket current (reopened and closed again); it starts nothing.
  const res = await readHelpdeskEvent(db, app, body, subdomain);
  if (seen) return { status: 'duplicate' };
  const id = await record(db, workspaceId, app, {
    kind: res.kind,
    status: res.status,
    reason: res.reason ?? null,
    contactId: res.contactId ?? null,
    dedupe: res.status === 'applied' ? dedupe : null,
    summary: res.summary,
  });
  if (res.status === 'applied' && !id) return { status: 'duplicate' };
  if (res.domainEvent && id) await domainEvent(db, workspaceId, res.domainEvent.type, 'ticket', res.ticketRowId ?? id, res.contactId ?? null, res.domainEvent.payload);
  return { status: res.status };
}

function tokenMatches(secretHash: string | null, sent: string[] | undefined): boolean {
  if (!secretHash) return false;
  const want = Buffer.from(secretHash, 'hex');
  return (sent ?? []).some((h) => /^[0-9a-f]{64}$/.test(h) && timingSafeEqual(want, Buffer.from(h, 'hex')));
}

/** waiting: Shiprocket updates retried later because their order is not here yet. */
export type IntegrationProcessSummary = Record<IntegrationEventStatus | 'failed' | 'waiting', number>;

/** Process stored app webhooks for one brand. */
export async function processIntegrationEvents(pool: Pool, hasher: IdentityHasher, workspaceId: string, limit = 200): Promise<IntegrationProcessSummary> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const out: IntegrationProcessSummary = { applied: 0, no_match: 0, ignored: 0, duplicate: 0, rejected: 0, failed: 0, waiting: 0 };
    const conns = (
      await db.query<{ id: string; app: IntegrationApp; webhook_key: string; secret_hash: string | null; status: string; config: { subdomain?: string } }>(
        `select id, app, webhook_key, secret_hash, status, config from app_integrations`,
      )
    ).rows;
    const r = await db.query<{ id: string; payload: StoredWebhook; attempts: number }>(
      `select id, payload, attempts from inbound_events
        where provider = 'app_webhook' and (status = 'received' or (status = 'failed' and attempts < ${MAX_INBOUND_ATTEMPTS}
          and coalesce(processed_at, received_at) <= now() - make_interval(mins => attempts * attempts)))
        order by received_at limit $1 for update skip locked`,
      [Math.min(Math.max(limit, 1), 500)],
    );
    const seen = new Map<string, number>();
    for (const ev of r.rows) {
      const p = ev.payload ?? {};
      const conn = conns.find((c) => c.status === 'active' && c.webhook_key === p.key);
      const bad = !conn ? 'old_address' : INTEGRATION_APP_INFO[conn.app].tokenHeader && !tokenMatches(conn.secret_hash, p.token_sha256) ? 'bad_token' : null;
      if (bad || !conn) {
        await db.query(`update inbound_events set status = 'ignored', attempts = attempts + 1, processed_at = now(), last_error = $2 where id = $1`, [ev.id, bad]);
        if (conn) await record(db, workspaceId, conn.app, { kind: null, status: 'rejected', reason: 'token_missing_or_wrong' });
        out.rejected++;
        continue;
      }
      await db.query('savepoint app_event');
      try {
        const res =
          conn.app === 'shiprocket'
            ? await applyShiprocket(db, workspaceId, p.body, ev.attempts + 1 >= MAX_INBOUND_ATTEMPTS)
            : conn.app === 'judgeme'
              ? await applyJudgeme(db, workspaceId, p.body)
              : conn.app === 'gorgias' || conn.app === 'freshdesk'
                ? await applyHelpdesk(db, workspaceId, conn.app, p.body, conn.config?.subdomain ?? null)
                : await applyCheckout(db, hasher, workspaceId, conn.app, p.body);
        await db.query(`update inbound_events set status = 'processed', attempts = attempts + 1, processed_at = now(), last_error = null where id = $1`, [ev.id]);
        out[res.status]++;
        seen.set(conn.id, (seen.get(conn.id) ?? 0) + 1);
      } catch (err) {
        await db.query('rollback to savepoint app_event');
        if (err instanceof NotYetMatched) {
          await db.query(`update inbound_events set status = 'failed', attempts = attempts + 1, processed_at = now(), last_error = 'not_matched_yet' where id = $1`, [ev.id]);
          out.waiting++;
          continue;
        }
        await db.query(`update inbound_events set status = 'failed', attempts = attempts + 1, processed_at = now(), last_error = $2 where id = $1`, [
          ev.id,
          String(err).slice(0, 200),
        ]);
        out.failed++;
      }
    }
    for (const [id, n] of seen)
      await db.query(`update app_integrations set last_event_at = now(), events_received = events_received + $2 where id = $1`, [id, n]);
    return out;
  });
}

export async function workspacesWithPendingIntegrationEvents(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_pending_inbound('app_webhook', $1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

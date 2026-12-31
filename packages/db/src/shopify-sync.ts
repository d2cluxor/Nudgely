import {
  SHOPIFY_REDACT_DAYS,
  isCodOrder,
  normalizeEmail,
  normalizePhone,
  parseCheckout,
  parseCustomer,
  parseFulfillment,
  parseOrder,
  parsePrivacy,
  parseProduct,
  shopifyId,
  shopifyTopicKind,
  utmFromLandingSite,
  variantChanges,
  shopifyManagedPricingOptions,
  shopifyPricingMode,
  type ShopifyMarketing,
} from '@nudgely/core';
import { noteDiscountRedemptions } from './discount-pools';
import { assessCodOrder, riskEventPayload } from './cod-risk';
import { prepareContact, upsertPrepared } from './contacts';
import type { IdentityHasher } from './identity-hasher';
import { raiseProductChangeEvents } from './product-journeys';
import { handleStorefrontEvent } from './storefront';
import { endShopifyBillingOnUninstall, noteShopifySubscriptionUpdate } from './shopify-billing';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Shopify normaliser (`normalize-inbound` in doc 04 §7; doc 03 F-03; FR-SHOP-007..013).
 *
 * Ingress has already verified, routed and de-duplicated each webhook into inbound_events. This
 * turns them into orders, order_items, checkouts, products, fulfillments, contacts and consent
 * events, and writes ids-only business events to the domain_events outbox for journeys.
 *
 * - One transaction per event, claimed with SKIP LOCKED, so several workers can share the load.
 * - Out-of-order delivery: every upsert compares Shopify's updated_at with what is stored and
 *   ignores older versions (last writer wins).
 * - A failure rolls back that event only; it is retried up to 5 times with a growing pause.
 *   Payload problems that retrying cannot fix are marked failed at once.
 * - No personal data in logs or last_error, and orders.raw is not kept: the webhook body stays in
 *   inbound_events for its 30-day retention only.
 */

export const MAX_INBOUND_ATTEMPTS = 5;
/** DEFAULT abandonment delay (doc 08 §8.1: 30 min after the checkout's last activity). */
export const ABANDON_AFTER_MINUTES = 30;
export const DEFAULT_COD_GATEWAYS = ['Cash on Delivery (COD)', 'COD', 'cash_on_delivery'];

const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });

type Outcome = { status: 'processed' | 'ignored' | 'failed'; note?: string; final?: boolean };

/** Thrown for problems that retrying may fix (e.g. a fulfilment that arrived before its order). */
export class RetryLater extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryLater';
  }
}

interface InboundRow {
  id: string;
  provider: string;
  topic: string;
  external_account_id: string;
  payload: unknown;
  attempts: number;
  sync?: boolean;
}

interface StoreRow {
  id: string;
  currency: string;
  status: string;
  uninstalled_at: Date | null;
  shop_domain: string;
}

interface Settings {
  codGatewayNames: string[];
  deriveTransactional: boolean;
}

interface Ctx {
  db: Queryable;
  hasher: IdentityHasher;
  workspaceId: string;
  store: StoreRow;
  eventId: string;
  settings: () => Promise<Settings>;
  /**
   * A record read by the backfill/reconcile (not a webhook) that is older than a day: it fills
   * in history but must not start journeys or other automations (no COD confirmation for a
   * year-old order).
   */
  quiet?: boolean;
}

/** Sync records whose own time (placed/created) is older than this are applied quietly. */
export const SYNC_QUIET_AFTER_MS = 24 * 60 * 60 * 1000;

function syncRecordIsOld(payload: unknown): boolean {
  const p = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const at = Date.parse(String(p.processed_at ?? p.created_at ?? ''));
  return !Number.isFinite(at) || at < Date.now() - SYNC_QUIET_AFTER_MS;
}

export interface ShopifyProcessSummary {
  processed: number;
  ignored: number;
  failed: number;
}

const PENDING = `provider in ('shopify', 'storefront_pixel') and (status = 'received' or (status = 'failed' and attempts < ${MAX_INBOUND_ATTEMPTS}
  and coalesce(processed_at, received_at) <= now() - make_interval(mins => attempts * attempts)))`;

/** Process up to `limit` pending Shopify events of one workspace, oldest first. */
export async function processShopifyEvents(
  pool: Pool,
  hasher: IdentityHasher,
  workspaceId: string,
  limit = 200,
): Promise<ShopifyProcessSummary> {
  const sum: ShopifyProcessSummary = { processed: 0, ignored: 0, failed: 0 };
  for (let i = 0; i < limit; i++) {
    const status = await withWorkspace(pool, sys(workspaceId), async (db) => {
      const r = await db.query<InboundRow>(
        `select id, provider::text, topic, external_account_id, payload, attempts, headers ? 'x-nudgely-sync' as sync from inbound_events
          where ${PENDING}
          -- Store data before storefront events received at the same moment: a product view
          -- needs the product it names, which may be in a sync event queued alongside it.
          order by received_at, (provider = 'storefront_pixel'), id limit 1 for update skip locked`,
      );
      const ev = r.rows[0];
      if (!ev) return null;
      let outcome: Outcome;
      await db.query('savepoint ev');
      try {
        outcome =
          ev.provider === 'storefront_pixel'
            ? await handleStorefrontEvent(db, workspaceId, ev.id, ev.topic, ev.payload)
            : await handleEvent(db, hasher, workspaceId, ev);
        await db.query('release savepoint ev');
      } catch (err) {
        await db.query('rollback to savepoint ev');
        outcome = {
          status: 'failed',
          note: err instanceof Error ? `${err.name === 'RetryLater' ? '' : 'error: '}${err.message}` : 'error',
        };
      }
      await db.query(
        `update inbound_events set status = $2::inbound_status, attempts = case when $4 then $5 else attempts + 1 end,
                processed_at = now(), last_error = $3
          where id = $1`,
        [ev.id, outcome.status, outcome.note?.slice(0, 500) ?? null, Boolean(outcome.final), MAX_INBOUND_ATTEMPTS],
      );
      return outcome.status;
    });
    if (!status) break;
    sum[status]++;
  }
  return sum;
}

async function handleEvent(db: Queryable, hasher: IdentityHasher, workspaceId: string, ev: InboundRow): Promise<Outcome> {
  const kind = shopifyTopicKind(ev.topic);
  if (!kind) return { status: 'ignored', note: 'topic not used' };
  const s = await db.query<StoreRow>(
    `select id, currency, status, uninstalled_at, shop_domain::text from stores
      where platform = 'shopify' and shop_domain = $1::citext
      order by uninstalled_at desc nulls first, created_at desc limit 1`,
    [ev.external_account_id],
  );
  const store = s.rows[0];
  if (!store) return { status: 'ignored', note: 'no store for this shop' };
  const privacy = kind === 'customers_redact' || kind === 'shop_redact' || kind === 'customers_data_request';
  if (store.uninstalled_at && !privacy) return { status: 'ignored', note: 'store disconnected' };

  let cached: Settings | null = null;
  const ctx: Ctx = {
    db,
    hasher,
    workspaceId,
    store,
    eventId: ev.id,
    quiet: Boolean(ev.sync) && syncRecordIsOld(ev.payload),
    async settings() {
      if (cached) return cached;
      const r = await db.query<{ cod_gateway_names: string[]; derive_transactional_consent: boolean }>(
        `select cod_gateway_names, derive_transactional_consent from workspace_settings limit 1`,
      );
      cached = {
        codGatewayNames: r.rows[0]?.cod_gateway_names ?? DEFAULT_COD_GATEWAYS,
        deriveTransactional: r.rows[0]?.derive_transactional_consent ?? false,
      };
      return cached;
    },
  };

  switch (kind) {
    case 'order':
      return handleOrder(ctx, ev.payload);
    case 'checkout':
      return handleCheckout(ctx, ev.payload);
    case 'customer':
      return handleCustomer(ctx, ev.payload);
    case 'product':
      return handleProduct(ctx, ev.payload);
    case 'product_delete':
      return handleProductDelete(ctx, ev.payload);
    case 'fulfillment':
      return handleFulfillment(ctx, ev.payload);
    case 'app_uninstalled':
      return handleUninstall(ctx);
    case 'app_subscription':
      // Managed pricing (SHOPIFY_PRICING_MODE=managed): a plan chosen on Shopify's page.
      return (await noteShopifySubscriptionUpdate(db, ev.payload, {
        mode: shopifyPricingMode(process.env),
        workspaceId,
        planMap: shopifyManagedPricingOptions(process.env)?.planMap ?? {},
      }))
        ? { status: 'processed' }
        : { status: 'ignored', note: 'charge not found' };
    case 'customers_redact':
      return handleCustomerRedact(ctx, ev.payload);
    case 'shop_redact':
      return handleShopRedact(ctx);
    case 'customers_data_request':
      return handleDataRequest(ctx, ev.payload);
  }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------
async function resolveContact(
  c: Ctx,
  i: { phone: string | null; email: string | null; shopifyCustomerId: string | null; firstName: string | null; lastName: string | null },
): Promise<{ contactId: string; created: boolean } | null> {
  const prepared = await prepareContact(c.hasher, c.workspaceId, {
    phone: i.phone,
    email: i.email,
    shopifyCustomerId: i.shopifyCustomerId,
    firstName: i.firstName,
    lastName: i.lastName,
    source: 'shopify',
  });
  if (!prepared.ok) return null;
  const r = await upsertPrepared(c.db, c.workspaceId, prepared);
  if (r.created) await domainEvent(c, 'customer.created', 'contact', r.contactId, r.contactId, {});
  return { contactId: r.contactId, created: r.created };
}

async function domainEvent(
  c: Ctx,
  type: string,
  aggregateType: string,
  aggregateId: string | null,
  contactId: string | null,
  payload: Record<string, string | number | boolean | null>,
): Promise<void> {
  if (c.quiet) return;
  await c.db.query(
    `insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload, source_event_id)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [c.workspaceId, type, aggregateType, aggregateId, contactId, payload, c.eventId],
  );
}

/**
 * Shopify email marketing state → our email/marketing ledger. Writes only on a real change, and
 * never lets an older Shopify state overwrite a newer one of ours (e.g. an unsubscribe here).
 * WhatsApp is never written from Shopify fields (doc 07 §8.2 DEFAULT).
 */
async function applyEmailMarketing(
  c: Ctx,
  contactId: string,
  m: Pick<ShopifyMarketing, 'state' | 'at'>,
  source: string,
  fallbackAt: Date,
  evidence: Record<string, unknown>,
  channel: 'email' | 'sms' = 'email',
): Promise<void> {
  if (!m.state) return;
  const cur = await c.db.query<{ status: string; at: Date }>(
    `select status::text, coalesce(withdrawn_at, captured_at) as at from consents
      where contact_id = $1 and channel = $2 and purpose = 'marketing'`,
    [contactId, channel],
  );
  const now = cur.rows[0];
  if (now?.status === m.state) return;
  if (!now && m.state === 'withdrawn') return;
  const at = m.at ?? fallbackAt;
  if (now && now.at > at) return;
  await c.db.query(
    `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, actor_id, evidence, occurred_at)
     values ($1, $2, $7, 'marketing', $3, 'shopify', $4, 'contact', $2, $5, $6)`,
    [c.workspaceId, contactId, m.state === 'granted' ? 'grant' : 'withdraw', source, { ...evidence, store_id: c.store.id }, at, channel],
  );
  // The consent trigger writes consent.marketing_granted for every source (migration 024).
}

/**
 * FR-CNS-005 (OPEN, counsel): an order placed with a phone/email under a published
 * transactional notice grants transactional consent — only when the workspace turned
 * derive_transactional_consent on (default off).
 */
async function deriveTransactional(c: Ctx, contactId: string, hasPhone: boolean, hasEmail: boolean, orderId: string, at: Date) {
  if (!(await c.settings()).deriveTransactional) return;
  for (const [channel, present] of [['whatsapp', hasPhone], ['email', hasEmail]] as const) {
    if (!present) continue;
    const n = await c.db.query<{ version: number }>(
      `select version from consent_notices where channel = $1 and purpose = 'transactional'
          and published_at is not null and retired_at is null order by version desc limit 1`,
      [channel],
    );
    if (!n.rows[0]) continue;
    const cur = await c.db.query(`select 1 from consents where contact_id = $1 and channel = $2 and purpose = 'transactional'`, [contactId, channel]);
    if (cur.rowCount) continue; // never re-grant over a withdrawal, never duplicate a grant
    await c.db.query(
      `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, actor_id, evidence, occurred_at)
       values ($1, $2, $3, 'transactional', 'grant', $4, 'order_placed_with_phone', 'contact', $2, $5, $6)`,
      [c.workspaceId, contactId, channel, String(n.rows[0].version), { order_id: orderId, store_id: c.store.id }, at],
    );
  }
}

async function refreshContactTotals(db: Queryable, contactId: string) {
  await db.query(
    `update contacts c set total_orders = a.n, total_spent = a.s, first_order_at = a.f, last_order_at = a.l
       from (select count(*)::int n, coalesce(sum(total), 0) s, min(placed_at) f, max(placed_at) l
               from orders where contact_id = $1 and cancelled_at is null and not is_test) a
      where c.id = $1 and (c.total_orders, c.total_spent, c.first_order_at, c.last_order_at) is distinct from (a.n, a.s, a.f, a.l)`,
    [contactId],
  );
}

function phoneE164(raw: string | null): string | null {
  const p = normalizePhone(raw);
  return p.ok ? p.e164 : null;
}

async function notifyAdmins(c: Ctx, type: string, payload: Record<string, unknown>) {
  await c.db.query(
    `insert into notifications (workspace_id, user_id, type, payload)
     select workspace_id, user_id, $1, $2 from workspace_members where role in ('owner', 'admin')`,
    [type, payload],
  );
}

async function audit(c: Ctx, action: string, targetType: string, targetId: string | null, after: Record<string, unknown>) {
  await c.db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_label, action, target_type, target_id, after)
     values ($1, 'system', 'Shopify', $2, $3, $4, $5)`,
    [c.workspaceId, action, targetType, targetId, after],
  );
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------
async function handleOrder(c: Ctx, payload: unknown): Promise<Outcome> {
  const o = parseOrder(payload);
  if (!o) return { status: 'failed', note: 'order is missing id, created_at or total_price', final: true };
  const prev = await c.db.query<{
    id: string;
    external_updated_at: Date | null;
    cancelled_at: Date | null;
    financial_status: string | null;
    contact_id: string | null;
  }>(
    `select id, external_updated_at, cancelled_at, financial_status, contact_id from orders
      where store_id = $1 and external_id = $2 for update`,
    [c.store.id, o.externalId],
  );
  const before = prev.rows[0];
  if (before?.external_updated_at && before.external_updated_at > o.updatedAt) return { status: 'ignored', note: 'older version' };

  const contact = await resolveContact(c, {
    phone: o.phone,
    email: o.email,
    shopifyCustomerId: o.customer?.externalId ?? null,
    firstName: o.firstName,
    lastName: o.lastName,
  });
  const cod = isCodOrder(o.gateways, (await c.settings()).codGatewayNames);
  const paymentMethod = cod ? 'cod' : o.gateways.length ? 'prepaid' : 'unknown';
  // History from the import is never waiting for a COD confirmation we will not send.
  const codStatus = cod && !o.test && !c.quiet ? 'pending_confirmation' : 'not_applicable';

  const r = await c.db.query<{ id: string }>(
    `insert into orders (workspace_id, store_id, external_id, order_number, contact_id, email, phone_e164, currency,
                         subtotal, discount_total, tax_total, shipping_total, total, payment_method, payment_gateway,
                         financial_status, fulfillment_status, cod_status, checkout_external_id, source_name,
                         landing_site, referring_site, utm, placed_at, cancelled_at, external_updated_at, is_test, status_url, shop_tags)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::payment_method_kind, $15, $16, $17,
             $18::cod_status, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29)
     on conflict (workspace_id, store_id, external_id) do update set
       order_number = excluded.order_number, contact_id = coalesce(excluded.contact_id, orders.contact_id),
       email = excluded.email, phone_e164 = excluded.phone_e164, currency = excluded.currency,
       subtotal = excluded.subtotal, discount_total = excluded.discount_total, tax_total = excluded.tax_total,
       shipping_total = excluded.shipping_total, total = excluded.total, payment_method = excluded.payment_method,
       payment_gateway = excluded.payment_gateway, financial_status = excluded.financial_status,
       fulfillment_status = excluded.fulfillment_status,
       -- COD confirmation state is ours; Shopify updates never reset it (doc 03 F-03 edge cases)
       cod_status = case when orders.cod_status = 'not_applicable' then excluded.cod_status else orders.cod_status end,
       checkout_external_id = excluded.checkout_external_id, source_name = excluded.source_name,
       landing_site = excluded.landing_site, referring_site = excluded.referring_site, utm = excluded.utm,
       placed_at = excluded.placed_at, cancelled_at = excluded.cancelled_at,
       external_updated_at = excluded.external_updated_at, is_test = excluded.is_test,
       status_url = coalesce(excluded.status_url, orders.status_url), shop_tags = excluded.shop_tags
     returning id`,
    [
      c.workspaceId,
      c.store.id,
      o.externalId,
      o.orderNumber,
      contact?.contactId ?? null,
      normalizeEmail(o.email),
      phoneE164(o.phone),
      o.currency ?? c.store.currency,
      o.subtotal,
      o.discountTotal,
      o.taxTotal,
      o.shippingTotal,
      o.total,
      paymentMethod,
      o.gateways.join(', ').slice(0, 200) || null,
      o.financialStatus,
      o.fulfillmentStatus,
      codStatus,
      o.checkoutExternalId,
      o.sourceName,
      o.landingSite,
      o.referringSite,
      utmFromLandingSite(o.landingSite),
      o.placedAt,
      o.cancelledAt,
      o.updatedAt,
      o.test,
      o.statusUrl,
      o.tags.slice(0, 100).map((t) => t.slice(0, 100)),
    ],
  );
  const orderId = r.rows[0]!.id;
  // H5 outcome pricing: refunds come off counted revenue.
  await c.db.query(`update orders set refunded_total = $2 where id = $1 and refunded_total is distinct from $2`, [orderId, o.refundedTotal.toFixed(2)]);

  await c.db.query(`delete from order_items where order_id = $1`, [orderId]);
  for (const li of o.lineItems) {
    await c.db.query(
      `insert into order_items (workspace_id, order_id, product_id, variant_id, external_line_id, title, sku, quantity, unit_price, discount_total)
       values ($1, $2,
               (select id from products where store_id = $3 and external_id = $4),
               (select v.id from product_variants v join products p on p.id = v.product_id
                 where p.store_id = $3 and v.external_id = $5 limit 1),
               $6, $7, $8, $9, $10, $11)`,
      [c.workspaceId, orderId, c.store.id, li.productExternalId, li.variantExternalId, li.externalLineId, li.title, li.sku, li.quantity, li.unitPrice, li.discountTotal],
    );
  }

  // G2: codes from our pools used on this order are marked redeemed (exact attribution).
  await noteDiscountRedemptions(c.db, { id: orderId, payload, total: o.total, placedAt: o.placedAt, cancelled: Boolean(o.cancelledAt), test: o.test });

  // COD address check (every COD order, history too: pincode outcomes) and, for a new live
  // order, the RTO risk score from this store's own history (C7).
  const assessed = cod ? await assessCodOrder(c.db, orderId, o.shippingAddress && { ...o.shippingAddress, phone: o.shippingAddress.phone ?? o.phone }, { score: !before && !o.test && !c.quiet }) : null;

  const contactId = contact?.contactId ?? before?.contact_id ?? null;
  if (contactId) await refreshContactTotals(c.db, contactId);
  if (before?.contact_id && before.contact_id !== contactId) await refreshContactTotals(c.db, before.contact_id);

  if (contactId) {
    if (o.customer) {
      await applyEmailMarketing(c, contactId, o.customer.emailMarketing, 'shopify_customer_accepts_marketing', o.updatedAt, { order_id: orderId });
    } else if (o.buyerAcceptsMarketing && o.email) {
      await applyEmailMarketing(c, contactId, { state: 'granted', at: o.placedAt }, 'shopify_checkout_marketing_optin', o.placedAt, { order_id: orderId });
    }
    if (!o.test) await deriveTransactional(c, contactId, Boolean(phoneE164(o.phone)), Boolean(normalizeEmail(o.email)), orderId, o.placedAt);
  }

  // The checkout this order came from is done (recovered when it had been marked abandoned).
  if (o.checkoutToken || o.checkoutExternalId) {
    const done = await c.db.query<{ id: string; status: string }>(
      `update checkouts set status = case when status = 'abandoned' then 'recovered' else 'completed' end,
              completed_at = coalesce(completed_at, $4), completed_order_id = $5
        where store_id = $1 and status in ('open', 'abandoned')
          and (($2::text is not null and token = $2) or ($3::text is not null and external_id = $3))
        returning id, status`,
      [c.store.id, o.checkoutToken, o.checkoutExternalId, o.placedAt, orderId],
    );
    for (const d of done.rows)
      if (d.status === 'recovered' && !o.test) await domainEvent(c, 'checkout.recovered', 'checkout', d.id, contactId, { order_id: orderId });
  }

  if (!o.test) {
    const info = { order_id: orderId, cod, total: o.total };
    if (!before) {
      await domainEvent(c, 'order.created', 'order', orderId, contactId, info);
      if (cod) {
        const risk = assessed ? riskEventPayload(assessed) : {};
        await domainEvent(c, 'order.cod_created', 'order', orderId, contactId, { ...info, ...risk });
        if (assessed?.risk?.band === 'high') await domainEvent(c, 'order.cod_high_risk', 'order', orderId, contactId, { ...info, ...risk });
        if (assessed?.risk && assessed.address.quality !== 'good')
          await domainEvent(c, 'order.address_check_needed', 'order', orderId, contactId, { ...info, ...risk });
      }
    }
    if (o.financialStatus === 'paid' && before?.financial_status !== 'paid')
      await domainEvent(c, 'order.paid', 'order', orderId, contactId, info);
    if (o.cancelledAt && !before?.cancelled_at) await domainEvent(c, 'order.cancelled', 'order', orderId, contactId, info);
  }
  return { status: 'processed' };
}

// ---------------------------------------------------------------------------
// Checkouts
// ---------------------------------------------------------------------------
async function handleCheckout(c: Ctx, payload: unknown): Promise<Outcome> {
  const k = parseCheckout(payload);
  if (!k) return { status: 'failed', note: 'checkout is missing id or updated_at', final: true };
  const prev = await c.db.query<{ external_updated_at: Date | null; status: string; contact_id: string | null }>(
    `select external_updated_at, status, contact_id from checkouts where store_id = $1 and external_id = $2 for update`,
    [c.store.id, k.externalId],
  );
  const before = prev.rows[0];
  if (before?.external_updated_at && before.external_updated_at > k.updatedAt) return { status: 'ignored', note: 'older version' };

  const contact = await resolveContact(c, {
    phone: k.phone,
    email: k.email,
    shopifyCustomerId: k.customer?.externalId ?? null,
    firstName: k.firstName,
    lastName: k.lastName,
  });
  const status = k.completedAt ? (before?.status === 'abandoned' ? 'recovered' : 'completed') : (before?.status ?? 'open');
  const r = await c.db.query<{ id: string }>(
    `insert into checkouts (workspace_id, store_id, external_id, token, contact_id, email, phone_e164, currency, total,
                            line_items, recovery_url, status, completed_at, external_updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     on conflict (workspace_id, store_id, external_id) do update set
       token = excluded.token, contact_id = coalesce(excluded.contact_id, checkouts.contact_id),
       email = excluded.email, phone_e164 = excluded.phone_e164, currency = excluded.currency, total = excluded.total,
       line_items = excluded.line_items, recovery_url = excluded.recovery_url, status = excluded.status,
       completed_at = excluded.completed_at, external_updated_at = excluded.external_updated_at
     returning id`,
    [
      c.workspaceId,
      c.store.id,
      k.externalId,
      k.token,
      contact?.contactId ?? null,
      normalizeEmail(k.email),
      phoneE164(k.phone),
      k.currency ?? c.store.currency,
      k.total,
      JSON.stringify(k.lineItems),
      k.recoveryUrl,
      status,
      k.completedAt,
      k.updatedAt,
    ],
  );
  const contactId = contact?.contactId ?? before?.contact_id ?? null;
  if (contactId) {
    if (k.customer) {
      await applyEmailMarketing(c, contactId, k.customer.emailMarketing, 'shopify_customer_accepts_marketing', k.updatedAt, { checkout_id: r.rows[0]!.id });
    } else if (k.buyerAcceptsMarketing && k.email) {
      await applyEmailMarketing(c, contactId, { state: 'granted', at: k.updatedAt }, 'shopify_checkout_marketing_optin', k.updatedAt, { checkout_id: r.rows[0]!.id });
    }
  }
  return { status: 'processed' };
}

/**
 * Abandonment sweep for one workspace (doc 08 §8.1): an open checkout quiet for `minutes`.
 * If the same contact has ordered since the checkout started it is closed as completed;
 * otherwise it is marked abandoned, and a checkout.abandoned event is written when there is
 * someone to remind (a contact with a phone or email).
 */
export async function abandonCheckouts(pool: Pool, workspaceId: string, minutes = ABANDON_AFTER_MINUTES): Promise<{ abandoned: number; completed: number }> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const due = await db.query<{ id: string; contact_id: string | null; ordered: boolean; reachable: boolean }>(
      `select k.id, k.contact_id,
              exists (select 1 from orders o where o.contact_id = k.contact_id and o.placed_at >= k.created_at - interval '5 minutes') as ordered,
              (k.phone_e164 is not null or k.email is not null) as reachable
         from checkouts k
        where k.status = 'open' and k.completed_at is null
          and coalesce(k.external_updated_at, k.updated_at) <= now() - make_interval(mins => $1)
        order by k.updated_at limit 500 for update skip locked`,
      [Math.max(1, minutes)],
    );
    let abandoned = 0;
    let completed = 0;
    for (const k of due.rows) {
      if (k.contact_id && k.ordered) {
        await db.query(`update checkouts set status = 'completed' where id = $1`, [k.id]);
        completed++;
        continue;
      }
      await db.query(`update checkouts set status = 'abandoned', abandoned_at = now() where id = $1`, [k.id]);
      abandoned++;
      if (k.contact_id && k.reachable)
        await db.query(
          `insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload)
           values ($1, 'checkout.abandoned', 'checkout', $2, $3, $4)`,
          [workspaceId, k.id, k.contact_id, { checkout_id: k.id }],
        );
    }
    return { abandoned, completed };
  });
}

// ---------------------------------------------------------------------------
// Customers, products, fulfilments
// ---------------------------------------------------------------------------
async function handleCustomer(c: Ctx, payload: unknown): Promise<Outcome> {
  const cu = parseCustomer(payload);
  if (!cu) return { status: 'failed', note: 'customer is missing id', final: true };
  const contact = await resolveContact(c, {
    phone: cu.phone,
    email: cu.email,
    shopifyCustomerId: cu.externalId,
    firstName: cu.firstName,
    lastName: cu.lastName,
  });
  if (!contact) return { status: 'ignored', note: 'customer has no usable identity' };
  await applyEmailMarketing(c, contact.contactId, cu.emailMarketing, 'shopify_customer_accepts_marketing', cu.updatedAt ?? new Date(), {
    shopify_customer_id: cu.externalId,
  });
  // Shopify's SMS marketing checkbox is SMS consent (not WhatsApp: doc 07 Q3).
  if (cu.phone) await applyEmailMarketing(c, contact.contactId, cu.smsMarketing, 'shopify_sms_marketing', cu.updatedAt ?? new Date(), { shopify_customer_id: cu.externalId }, 'sms');
  return { status: 'processed' };
}

async function handleProduct(c: Ctx, payload: unknown): Promise<Outcome> {
  const p = parseProduct(payload);
  if (!p) return { status: 'failed', note: 'product is missing id or title', final: true };
  const syncedAt = p.updatedAt ?? new Date();
  // Stock and prices before this update: a restock or a price cut starts B6 journeys.
  const before = await c.db.query<{ external_id: string; title: string | null; price: string | null; inventory_quantity: number | null }>(
    `select v.external_id, v.title, v.price::text, v.inventory_quantity from product_variants v join products pr on pr.id = v.product_id
      where pr.store_id = $1 and pr.external_id = $2`,
    [c.store.id, p.externalId],
  );
  const r = await c.db.query<{ id: string }>(
    `insert into products (workspace_id, store_id, external_id, title, handle, product_type, vendor, status, image_url, tags,
                           price_min, price_max, currency, synced_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     on conflict (workspace_id, store_id, external_id) do update set
       title = excluded.title, handle = excluded.handle, product_type = excluded.product_type, vendor = excluded.vendor,
       status = excluded.status, image_url = excluded.image_url, tags = excluded.tags, price_min = excluded.price_min,
       price_max = excluded.price_max, synced_at = excluded.synced_at
       where products.synced_at is null or products.synced_at <= excluded.synced_at
     returning id`,
    [c.workspaceId, c.store.id, p.externalId, p.title, p.handle, p.productType, p.vendor, p.status, p.imageUrl, p.tags, p.priceMin, p.priceMax, c.store.currency, syncedAt],
  );
  const productId = r.rows[0]?.id;
  if (!productId) return { status: 'ignored', note: 'older version' };
  for (const v of p.variants) {
    await c.db.query(
      `insert into product_variants (workspace_id, product_id, external_id, sku, title, price, compare_at_price, inventory_quantity, image_url)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (workspace_id, product_id, external_id) do update set
         sku = excluded.sku, title = excluded.title, price = excluded.price, compare_at_price = excluded.compare_at_price,
         inventory_quantity = excluded.inventory_quantity, image_url = excluded.image_url`,
      [c.workspaceId, productId, v.externalId, v.sku, v.title, v.price, v.compareAtPrice, v.inventoryQuantity, v.imageUrl],
    );
  }
  await c.db.query(`delete from product_variants where product_id = $1 and not (external_id = any($2::text[]))`, [
    productId,
    p.variants.map((v) => v.externalId),
  ]);
  if (!c.quiet && before.rows.length) {
    const changes = variantChanges(
      before.rows.map((v) => ({ externalId: v.external_id, title: v.title, price: v.price === null ? null : Number(v.price), inventoryQuantity: v.inventory_quantity })),
      p.variants.map((v) => ({ externalId: v.externalId, title: v.title, price: v.price, inventoryQuantity: v.inventoryQuantity })),
    );
    if (changes.restocked.length || changes.priceDrops.length) {
      const n = await raiseProductChangeEvents(c.db, c.workspaceId, { id: productId, externalId: p.externalId, status: p.status }, changes);
      if (n.backInStock || n.priceDrop) return { status: 'processed', note: `back in stock: ${n.backInStock}, price drop: ${n.priceDrop}` };
    }
  }
  return { status: 'processed' };
}

async function handleProductDelete(c: Ctx, payload: unknown): Promise<Outcome> {
  const id = shopifyId((payload as { id?: unknown } | null)?.id);
  if (!id) return { status: 'failed', note: 'product delete is missing id', final: true };
  // Kept (order items point at it) but hidden from pickers.
  await c.db.query(`update products set status = 'deleted', synced_at = now() where store_id = $1 and external_id = $2`, [c.store.id, id]);
  return { status: 'processed' };
}

async function handleFulfillment(c: Ctx, payload: unknown): Promise<Outcome> {
  const f = parseFulfillment(payload);
  if (!f) return { status: 'failed', note: 'fulfillment is missing id or order_id', final: true };
  const o = await c.db.query<{ id: string; contact_id: string | null; is_test: boolean }>(
    `select id, contact_id, is_test from orders where store_id = $1 and external_id = $2`,
    [c.store.id, f.orderExternalId],
  );
  const order = o.rows[0];
  if (!order) throw new RetryLater('order not synced yet');
  const prev = await c.db.query<{ shipment_status: string | null; external_updated_at: Date | null }>(
    `select shipment_status, external_updated_at from fulfillments where order_id = $1 and external_id = $2 for update`,
    [order.id, f.externalId],
  );
  const before = prev.rows[0];
  if (before?.external_updated_at && f.updatedAt && before.external_updated_at > f.updatedAt) return { status: 'ignored', note: 'older version' };
  const r = await c.db.query<{ id: string }>(
    `insert into fulfillments (workspace_id, order_id, external_id, status, shipment_status, tracking_company, tracking_number,
                               tracking_url, estimated_delivery_at, delivered_at, external_updated_at, line_items)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, case when $5 = 'delivered' then coalesce($10, now()) end, $10, $11)
     on conflict (workspace_id, order_id, external_id) do update set
       status = excluded.status, shipment_status = excluded.shipment_status, tracking_company = excluded.tracking_company,
       tracking_number = excluded.tracking_number, tracking_url = excluded.tracking_url,
       estimated_delivery_at = excluded.estimated_delivery_at,
       delivered_at = coalesce(fulfillments.delivered_at, excluded.delivered_at),
       external_updated_at = excluded.external_updated_at,
       -- updates often leave the items out; keep what the parcel was created with
       line_items = case when jsonb_array_length(excluded.line_items) > 0 then excluded.line_items else fulfillments.line_items end
     returning id`,
    [
      c.workspaceId, order.id, f.externalId, f.status, f.shipmentStatus, f.trackingCompany, f.trackingNumber, f.trackingUrl, f.estimatedDeliveryAt, f.updatedAt,
      JSON.stringify(f.lineItems.map((l) => ({ line_id: l.lineId, quantity: l.quantity }))),
    ],
  );
  if (!order.is_test) {
    const id = r.rows[0]!.id;
    if (!before) await domainEvent(c, 'fulfillment.created', 'fulfillment', id, order.contact_id, { order_id: order.id, has_tracking: Boolean(f.trackingUrl || f.trackingNumber) });
    // A new successful fulfilment means the parcel has left: Shopify often has no shipment
    // status yet (the courier app fills it in later), so it counts as in transit. The order
    // status journey sends one message per fulfilment and status (doc 08 §16, F-11F rule 2).
    const shipment = f.shipmentStatus ?? (!before && f.status === 'success' ? 'in_transit' : null);
    if (shipment && shipment !== (before?.shipment_status ?? null))
      await domainEvent(c, 'fulfillment.status_changed', 'fulfillment', id, order.contact_id, {
        order_id: order.id,
        shipment_status: shipment,
        ...(f.shipmentStatus ? {} : { assumed: true }),
      });
  }
  return { status: 'processed' };
}

// ---------------------------------------------------------------------------
// Uninstall and privacy
// ---------------------------------------------------------------------------
/**
 * FR-SHOP-012: mark the store disconnected and stop sending — running campaigns pause (their
 * send slices check status before each batch, so this takes effect within a minute) and
 * scheduled ones go back to draft. Owners and admins get a notification.
 */
async function handleUninstall(c: Ctx): Promise<Outcome> {
  await c.db.query(`update stores set status = 'uninstalled', uninstalled_at = coalesce(uninstalled_at, now()) where id = $1`, [c.store.id]);
  const reason = 'Stopped because the Shopify app was uninstalled.';
  const paused = await c.db.query(`update campaigns set status = 'paused', status_reason = $1 where status = 'running'`, [reason]);
  const unscheduled = await c.db.query(`update campaigns set status = 'draft', status_reason = $1 where status = 'scheduled'`, [reason]);
  // Shopify cancels the app's plan charges on uninstall.
  await endShopifyBillingOnUninstall(c.db, c.workspaceId);
  await notifyAdmins(c, 'store_uninstalled', { store_id: c.store.id });
  await audit(c, 'store.uninstalled', 'stores', c.store.id, { paused_campaigns: paused.rowCount ?? 0, unscheduled_campaigns: unscheduled.rowCount ?? 0 });
  return { status: 'processed' };
}

async function findContact(c: Ctx, i: { shopifyId: string | null; phone: string | null; email: string | null }) {
  const ids: Array<{ type: string; value: string }> = [];
  if (i.shopifyId) ids.push({ type: 'shopify_customer_id', value: i.shopifyId });
  const phone = phoneE164(i.phone);
  if (phone) ids.push({ type: 'phone', value: phone });
  const email = normalizeEmail(i.email);
  if (email) ids.push({ type: 'email', value: email });
  const hashed = await Promise.all(ids.map(async (x) => ({ ...x, hmac: await c.hasher.hash(c.workspaceId, x.type, x.value) })));
  for (const h of hashed) {
    const r = await c.db.query<{ contact_id: string }>(`select contact_id from contact_identities where type = $1 and value_hmac = $2`, [h.type, h.hmac]);
    if (r.rows[0]) return { contactId: r.rows[0].contact_id, subject: hashed[0]!.hmac };
  }
  return { contactId: null, subject: hashed[0]?.hmac ?? null };
}

/** AC-03-07: customers/redact creates an erasure request that needs no approval (FR-ERA-002). */
async function handleCustomerRedact(c: Ctx, payload: unknown): Promise<Outcome> {
  const p = parsePrivacy(payload);
  const found = await findContact(c, { shopifyId: p.customerExternalId, phone: p.phone, email: p.email });
  if (!found.subject) return { status: 'ignored', note: 'redact request names no customer' };
  const open = await c.db.query(
    `select 1 from erasure_requests where origin = 'shopify_customers_redact' and subject_hmac = $1 and status not in ('completed', 'rejected')`,
    [found.subject],
  );
  if (open.rowCount) return { status: 'ignored', note: 'already requested' };
  const r = await c.db.query<{ id: string }>(
    `insert into erasure_requests (workspace_id, contact_id, subject_hmac, origin, status, due_at, steps)
     values ($1, $2, $3, 'shopify_customers_redact', 'received', now() + make_interval(days => $4), $5) returning id`,
    [
      c.workspaceId,
      found.contactId,
      found.subject,
      SHOPIFY_REDACT_DAYS,
      JSON.stringify([{ at: new Date().toISOString(), step: 'auto_approved', note: 'Shopify customer redact request', orders: p.orderExternalIds.length }]),
    ],
  );
  await notifyAdmins(c, 'erasure_requested', { erasure_request_id: r.rows[0]!.id, origin: 'shopify_customers_redact' });
  await audit(c, 'erasure.requested', 'erasure_requests', r.rows[0]!.id, { origin: 'shopify_customers_redact', matched_contact: Boolean(found.contactId) });
  return { status: 'processed' };
}

async function handleShopRedact(c: Ctx): Promise<Outcome> {
  const subject = await c.hasher.hash(c.workspaceId, 'shop', c.store.shop_domain.toLowerCase());
  const open = await c.db.query(`select 1 from erasure_requests where origin = 'shopify_shop_redact' and subject_hmac = $1 and status not in ('completed', 'rejected')`, [subject]);
  if (open.rowCount) return { status: 'ignored', note: 'already requested' };
  const r = await c.db.query<{ id: string }>(
    `insert into erasure_requests (workspace_id, subject_hmac, origin, status, due_at, steps)
     values ($1, $2, 'shopify_shop_redact', 'received', now() + make_interval(days => $3), $4) returning id`,
    [c.workspaceId, subject, SHOPIFY_REDACT_DAYS, JSON.stringify([{ at: new Date().toISOString(), step: 'received', note: 'Shopify shop redact request', store_id: c.store.id }])],
  );
  await notifyAdmins(c, 'erasure_requested', { erasure_request_id: r.rows[0]!.id, origin: 'shopify_shop_redact' });
  await audit(c, 'erasure.requested', 'erasure_requests', r.rows[0]!.id, { origin: 'shopify_shop_redact' });
  return { status: 'processed' };
}

/** customers/data_request: tell owners and admins; the contact page can export the data. */
async function handleDataRequest(c: Ctx, payload: unknown): Promise<Outcome> {
  const p = parsePrivacy(payload);
  const found = await findContact(c, { shopifyId: p.customerExternalId, phone: p.phone, email: p.email });
  await notifyAdmins(c, 'shopify_data_request', { contact_id: found.contactId, request_id: p.requestId });
  await audit(c, 'privacy.data_requested', 'contacts', found.contactId, { origin: 'shopify', request_id: p.requestId });
  return { status: 'processed' };
}

// ---------------------------------------------------------------------------
// Sweeps (cross-workspace listings return ids only)
// ---------------------------------------------------------------------------
export async function workspacesWithPendingShopify(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    // Storefront pixel events (browse abandonment) are processed with the Shopify webhooks.
    const r = await db.query<{ out_workspace_id: string }>(
      `select out_workspace_id from app.workspaces_with_pending_inbound('shopify', $1)
       union select out_workspace_id from app.workspaces_with_pending_inbound('storefront_pixel', $1)`,
      [limit],
    );
    return r.rows.map((x) => x.out_workspace_id);
  });
}

export async function workspacesWithCheckoutsToAbandon(pool: Pool, minutes = ABANDON_AFTER_MINUTES, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_checkouts_to_abandon($1, $2)`, [minutes, limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

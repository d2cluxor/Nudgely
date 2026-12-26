import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import {
  assertCan,
  can,
  maskEmail,
  maskPhone,
  normalizePhone,
  sampleCheckoutPayload,
  sampleFulfillmentPayload,
  sampleOrderPayload,
  type WorkspaceRole,
} from '@nudgely/core';
import { DEFAULT_COD_GATEWAYS } from './shopify-sync';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Store connection, sync health and the test store (doc 03 F-03 UI notes, FR-SHOP-015).
 *
 * Real stores connect through Shopify OAuth (needs the Shopify app's credentials; not built
 * yet). The test store is a stand-in for local runs and demos, offered only when
 * ENABLE_SANDBOX_CHANNEL=1: its events are Shopify-shaped samples that go through the same
 * inbound_events → normaliser path as real webhooks, and nothing is sent to Shopify.
 */
export class StoreError extends Error {
  constructor(
    public readonly code: 'exists' | 'not_found' | 'invalid',
    message: string,
  ) {
    super(message);
    this.name = 'StoreError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const userCtx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });

export interface StoreInfo {
  id: string;
  shopDomain: string;
  displayName: string | null;
  status: 'connecting' | 'active' | 'error' | 'uninstalled';
  test: boolean;
  currency: string;
  installedAt: Date | null;
  uninstalledAt: Date | null;
}

type StoreRow = {
  id: string;
  shop_domain: string;
  display_name: string | null;
  status: StoreInfo['status'];
  external_shop_id: string;
  currency: string;
  installed_at: Date | null;
  uninstalled_at: Date | null;
};
const STORE_COLS = `id, shop_domain::text, display_name, status, external_shop_id, currency, installed_at, uninstalled_at`;
const toStore = (r: StoreRow): StoreInfo => ({
  id: r.id,
  shopDomain: r.shop_domain,
  displayName: r.display_name,
  status: r.status,
  test: r.external_shop_id.startsWith('test:'),
  currency: r.currency,
  installedAt: r.installed_at,
  uninstalledAt: r.uninstalled_at,
});

async function latestStore(db: Queryable): Promise<StoreInfo | null> {
  const r = await db.query<StoreRow>(`select ${STORE_COLS} from stores order by uninstalled_at desc nulls first, created_at desc limit 1`);
  return r.rows[0] ? toStore(r.rows[0]) : null;
}

/** The live store, or the most recently disconnected one. */
export async function getStore(pool: Pool, actor: Actor): Promise<StoreInfo | null> {
  assertCan(actor.role, 'stores.read');
  return withWorkspace(pool, userCtx(actor), latestStore);
}

export interface SyncHealth {
  lastEventAt: Date | null;
  processed24h: number;
  ignored24h: number;
  failed24h: number;
  /** Waiting for the worker, including failures that will be retried. */
  backlog: number;
  /** Failed for good (5 attempts, or a payload that cannot be read). */
  stuck: number;
  orders: number;
  customers: number;
  products: number;
  openCheckouts: number;
  abandonedCheckouts: number;
}

export async function storeSyncHealth(pool: Pool, actor: Actor): Promise<SyncHealth> {
  assertCan(actor.role, 'stores.read');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const e = await db.query<{ last: Date | null; processed: number; ignored: number; failed: number; backlog: number; stuck: number }>(
      `select max(received_at) as last,
              count(*) filter (where status = 'processed' and received_at > now() - interval '24 hours')::int as processed,
              count(*) filter (where status = 'ignored' and received_at > now() - interval '24 hours')::int as ignored,
              count(*) filter (where status = 'failed' and received_at > now() - interval '24 hours')::int as failed,
              count(*) filter (where status = 'received' or (status = 'failed' and attempts < 5))::int as backlog,
              count(*) filter (where status = 'failed' and attempts >= 5)::int as stuck
         from inbound_events where provider = 'shopify'`,
    );
    const n = await db.query<{ orders: number; customers: number; products: number; open: number; abandoned: number }>(
      `select (select count(*) from orders)::int as orders,
              (select count(distinct contact_id) from contact_identities where type = 'shopify_customer_id')::int
                + (select count(*) from contacts c where c.source = 'shopify'
                     and not exists (select 1 from contact_identities i where i.contact_id = c.id and i.type = 'shopify_customer_id'))::int as customers,
              (select count(*) from products where status <> 'deleted')::int as products,
              (select count(*) from checkouts where status = 'open')::int as open,
              (select count(*) from checkouts where status = 'abandoned')::int as abandoned`,
    );
    const x = e.rows[0]!;
    const y = n.rows[0]!;
    return {
      lastEventAt: x.last,
      processed24h: x.processed,
      ignored24h: x.ignored,
      failed24h: x.failed,
      backlog: x.backlog,
      stuck: x.stuck,
      orders: y.orders,
      customers: y.customers,
      products: y.products,
      openCheckouts: y.open,
      abandonedCheckouts: y.abandoned,
    };
  });
}

export interface SyncProblem {
  id: string;
  topic: string;
  receivedAt: Date;
  attempts: number;
  error: string | null;
  willRetry: boolean;
}

/** Recent failed events: topic and reason only, never the payload. */
export async function recentSyncProblems(pool: Pool, actor: Actor, limit = 10): Promise<SyncProblem[]> {
  assertCan(actor.role, 'stores.read');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ id: string; topic: string; received_at: Date; attempts: number; last_error: string | null }>(
      `select id, topic, received_at, attempts, last_error from inbound_events
        where provider = 'shopify' and status = 'failed' order by received_at desc limit $1`,
      [Math.min(Math.max(limit, 1), 50)],
    );
    return r.rows.map((x) => ({
      id: x.id,
      topic: x.topic,
      receivedAt: x.received_at,
      attempts: x.attempts,
      error: x.last_error,
      willRetry: x.attempts < 5,
    }));
  });
}

export interface OrderSummary {
  id: string;
  orderNumber: string | null;
  placedAt: Date;
  total: string;
  currency: string;
  paymentMethod: 'prepaid' | 'cod' | 'unknown';
  codStatus: string;
  financialStatus: string | null;
  fulfillmentStatus: string | null;
  cancelled: boolean;
  test: boolean;
  contactId: string | null;
  contactName: string | null;
  /** Masked unless the member may see personal data. */
  contactPhone: string | null;
  attributedCampaign: string | null;
}

type OrderRow = {
  id: string;
  order_number: string | null;
  placed_at: Date;
  total: string;
  currency: string;
  payment_method: OrderSummary['paymentMethod'];
  cod_status: string;
  financial_status: string | null;
  fulfillment_status: string | null;
  cancelled: boolean;
  is_test: boolean;
  contact_id: string | null;
  contact_name: string | null;
  phone_e164: string | null;
  email: string | null;
  campaign_name: string | null;
};

function toOrders(rows: OrderRow[], role: WorkspaceRole): OrderSummary[] {
  const pii = can(role, 'contacts.read_pii');
  return rows.map((r) => ({
    id: r.id,
    orderNumber: r.order_number,
    placedAt: r.placed_at,
    total: r.total,
    currency: r.currency,
    paymentMethod: r.payment_method,
    codStatus: r.cod_status,
    financialStatus: r.financial_status,
    fulfillmentStatus: r.fulfillment_status,
    cancelled: r.cancelled,
    test: r.is_test,
    contactId: r.contact_id,
    contactName: r.contact_name,
    contactPhone: r.phone_e164 ? (pii ? r.phone_e164 : maskPhone(r.phone_e164)) : r.email ? (pii ? r.email : maskEmail(r.email)) : null,
    attributedCampaign: r.campaign_name,
  }));
}

const ORDER_SELECT = `
  select o.id, o.order_number, o.placed_at, o.total::text, o.currency, o.payment_method::text as payment_method,
         o.cod_status::text as cod_status, o.financial_status, o.fulfillment_status, o.cancelled_at is not null as cancelled,
         o.is_test, o.contact_id, nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), '') as contact_name,
         coalesce(o.phone_e164, c.phone_e164) as phone_e164, coalesce(o.email, c.email)::text as email,
         (select cp.name from conversions v join campaigns cp on cp.id = v.campaign_id where v.order_id = o.id limit 1) as campaign_name
    from orders o left join contacts c on c.id = o.contact_id`;

export async function listRecentOrders(pool: Pool, actor: Actor, limit = 20): Promise<OrderSummary[]> {
  assertCan(actor.role, 'stores.read');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<OrderRow>(`${ORDER_SELECT} order by o.placed_at desc limit $1`, [Math.min(Math.max(limit, 1), 100)]);
    return toOrders(r.rows, actor.role);
  });
}

/** FR-CON-004 orders summary on the contact profile. */
export async function listContactOrders(pool: Pool, actor: Actor, contactId: string, limit = 20): Promise<OrderSummary[]> {
  assertCan(actor.role, 'contacts.read');
  if (!/^[0-9a-f-]{36}$/i.test(contactId)) return [];
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<OrderRow>(`${ORDER_SELECT} where o.contact_id = $1 order by o.placed_at desc limit $2`, [contactId, Math.min(Math.max(limit, 1), 100)]);
    return toOrders(r.rows, actor.role);
  });
}

// ---------------------------------------------------------------------------
// Settings: COD gateway names (FR-SHOP-010)
// ---------------------------------------------------------------------------
export interface StoreSettings {
  codGatewayNames: string[];
  deriveTransactionalConsent: boolean;
}

export async function getStoreSettings(pool: Pool, actor: Actor): Promise<StoreSettings> {
  assertCan(actor.role, 'stores.read');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ cod_gateway_names: string[]; derive_transactional_consent: boolean }>(
      `select cod_gateway_names, derive_transactional_consent from workspace_settings limit 1`,
    );
    return {
      codGatewayNames: r.rows[0]?.cod_gateway_names ?? DEFAULT_COD_GATEWAYS,
      deriveTransactionalConsent: r.rows[0]?.derive_transactional_consent ?? false,
    };
  });
}

/** One name per line or comma; trimmed, de-duplicated, 1–20 names of at most 100 characters. */
export function parseGatewayNames(text: string): string[] {
  const names = [...new Set(text.split(/[\n,]/).map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean))];
  if (names.length === 0) throw new StoreError('invalid', 'Add at least one payment method name.');
  if (names.length > 20) throw new StoreError('invalid', 'Use at most 20 names.');
  if (names.some((n) => n.length > 100)) throw new StoreError('invalid', 'Each name can be at most 100 characters.');
  return names;
}

export async function updateCodGateways(pool: Pool, actor: Actor, text: string): Promise<string[]> {
  assertCan(actor.role, 'stores.manage');
  const names = parseGatewayNames(text);
  return withWorkspace(pool, userCtx(actor), async (db) => {
    await db.query(
      `insert into workspace_settings (workspace_id, cod_gateway_names, updated_by) values ($1, $2, $3)
       on conflict (workspace_id) do update set cod_gateway_names = excluded.cod_gateway_names, updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, names, actor.userId],
    );
    return names;
  });
}

// ---------------------------------------------------------------------------
// Test store
// ---------------------------------------------------------------------------
async function auditUser(db: Queryable, actor: Actor, action: string, targetId: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'stores', $4, $5)`,
    [actor.workspaceId, actor.userId, action, targetId, after],
  );
}

export async function connectTestStore(pool: Pool, actor: Actor): Promise<StoreInfo> {
  assertCan(actor.role, 'stores.manage');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const live = await db.query(`select 1 from stores where uninstalled_at is null`);
    if (live.rowCount) throw new StoreError('exists', 'This workspace already has a connected store.');
    const suffix = randomBytes(4).toString('hex');
    const r = await db.query<StoreRow>(
      `insert into stores (workspace_id, platform, external_shop_id, shop_domain, display_name, currency, timezone, status, installed_at)
       values ($1, 'shopify', $2, $3, 'Test store', 'INR', 'Asia/Kolkata', 'active', now())
       returning ${STORE_COLS}`,
      [actor.workspaceId, `test:${suffix}`, `nudgely-test-${suffix}.myshopify.com`],
    );
    const store = toStore(r.rows[0]!);
    await auditUser(db, actor, 'store.test_connected', store.id, { shop_domain: store.shopDomain });
    return store;
  });
}

export async function disconnectTestStore(pool: Pool, actor: Actor): Promise<void> {
  assertCan(actor.role, 'stores.manage');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ id: string }>(
      `update stores set status = 'uninstalled', uninstalled_at = now()
        where uninstalled_at is null and external_shop_id like 'test:%' returning id`,
    );
    if (!r.rows[0]) throw new StoreError('not_found', 'There is no test store to disconnect.');
    await auditUser(db, actor, 'store.test_disconnected', r.rows[0].id, {});
  });
}

export const TEST_EVENT_KINDS = ['order', 'cod_order', 'checkout', 'shipment', 'cancel', 'customer', 'product_view', 'add_to_cart', 'uninstall'] as const;

/** The test store's one product, created the first time a test customer looks at it. */
export const TEST_PRODUCT_ID = 7_000_000_001;
const testProductPayload = (shopDomain: string) => {
  const at = new Date().toISOString();
  return {
    id: TEST_PRODUCT_ID,
    title: 'Masala chai, 250 g',
    handle: 'masala-chai',
    status: 'active',
    product_type: 'Tea',
    vendor: shopDomain,
    tags: 'test',
    image: { src: 'https://cdn.shopify.com/s/files/test/masala-chai.jpg' },
    variants: [{ id: TEST_PRODUCT_ID + 1, sku: 'CHAI-250', title: 'Default Title', price: '349.00', inventory_quantity: 25 }],
    created_at: at,
    updated_at: at,
  };
};
export const TEST_SHIPMENT_STATUSES = ['shipped', 'out_for_delivery', 'delivered'] as const;
export type TestShipmentStatus = (typeof TEST_SHIPMENT_STATUSES)[number];
export type TestEventKind = (typeof TEST_EVENT_KINDS)[number];

export interface TestEventInput {
  kind: TestEventKind;
  phone?: string | null;
  email?: string | null;
  firstName?: string | null;
  amount?: number | null;
  /** Short-link code the customer came from: becomes ?ndg_ct= on the landing page (doc 14 §4.3). */
  linkCode?: string | null;
  emailMarketing?: boolean;
  /** Checkout only: make it look quiet for longer than the abandonment delay. */
  quietMinutes?: number | null;
  /** Shipment only: what happened to the parcel of the customer's latest order. */
  shipmentStatus?: TestShipmentStatus | null;
  /** Shipment only: leave the tracking link out. */
  noTracking?: boolean;
  /** Order only: two line items, so the order can ship in two parcels. */
  twoItems?: boolean;
  /** Order only: an incomplete shipping address (no house number, no pincode) for the COD address check. */
  badAddress?: boolean;
  /**
   * Shipment only: this is the first parcel of a split order, holding only the first item. A
   * later shipment without it is the second parcel, with everything else.
   */
  partial?: boolean;
}

/** A stable fake Shopify customer id per phone/email, so repeat events land on one customer. */
function fakeCustomerId(phone: string | null, email: string | null): number {
  const h = createHash('sha256').update(`${phone ?? ''}|${email?.toLowerCase() ?? ''}`).digest('hex');
  return 100_000_000 + (Number.parseInt(h.slice(0, 10), 16) % 900_000_000);
}

export async function sendTestStoreEvent(pool: Pool, actor: Actor, input: TestEventInput): Promise<{ eventId: string; topic: string }> {
  assertCan(actor.role, 'stores.manage');
  if (!(TEST_EVENT_KINDS as readonly string[]).includes(input.kind)) throw new StoreError('invalid', 'Choose what should happen.');
  const phone = input.phone?.trim() || null;
  const email = input.email?.trim() || null;
  const amount = input.amount ?? 999;
  if (!(amount > 0 && amount < 10_000_000)) throw new StoreError('invalid', 'Enter an amount above zero.');
  if (input.kind !== 'uninstall' && input.kind !== 'customer' && !phone && !email)
    throw new StoreError('invalid', 'Add a phone number or email so the event has a customer.');
  if (input.kind === 'customer' && !phone && !email) throw new StoreError('invalid', 'Add a phone number or email.');
  if (input.linkCode && !/^[A-Za-z0-9]{10}$/.test(input.linkCode)) throw new StoreError('invalid', 'A link code is the 10 letters and digits after /l/.');
  const customerId = fakeCustomerId(phone, email);
  const id = randomInt(100_000_000, 999_999_999_999);
  let topic: string;
  let payload: Record<string, unknown>;
  switch (input.kind) {
    case 'order':
    case 'cod_order':
      topic = 'orders/create';
      payload = sampleOrderPayload({
        id,
        phone,
        email,
        firstName: input.firstName ?? undefined,
        total: amount,
        cod: input.kind === 'cod_order',
        customerId,
        emailMarketing: input.emailMarketing,
        twoItems: input.twoItems,
        address: input.badAddress ? { address1: 'Near temple', city: 'Pune', provinceCode: 'MH', zip: null } : undefined,
        landingSite: input.linkCode ? `/collections/all?utm_source=whatsapp&utm_medium=nudgely_campaign&ndg_ct=${input.linkCode}` : '/',
      });
      break;
    case 'checkout': {
      const quiet = Math.min(Math.max(input.quietMinutes ?? 0, 0), 7 * 24 * 60);
      topic = 'checkouts/create';
      payload = sampleCheckoutPayload({
        id,
        token: randomBytes(16).toString('hex'),
        phone,
        email,
        firstName: input.firstName ?? undefined,
        total: amount,
        acceptsMarketing: input.emailMarketing,
        updatedAt: new Date(Date.now() - quiet * 60_000),
      });
      break;
    }
    case 'customer': {
      const at = new Date().toISOString();
      topic = 'customers/create';
      payload = {
        id: customerId,
        email,
        phone,
        first_name: input.firstName ?? null,
        last_name: null,
        email_marketing_consent: input.emailMarketing
          ? { state: 'subscribed', opt_in_level: 'single_opt_in', consent_updated_at: at }
          : { state: 'not_subscribed', opt_in_level: null, consent_updated_at: null },
        created_at: at,
        updated_at: at,
      };
      break;
    }
    case 'product_view':
    case 'add_to_cart':
      topic = input.kind === 'product_view' ? 'product_viewed' : 'product_added_to_cart';
      payload = {}; // built below: needs the customer as the store knows them
      break;
    case 'uninstall':
      topic = 'app/uninstalled';
      payload = { id, name: 'Test store' };
      break;
    case 'cancel':
      topic = 'orders/cancelled';
      payload = {}; // built below from the customer's latest order
      break;
    case 'shipment':
      if (!(TEST_SHIPMENT_STATUSES as readonly string[]).includes(input.shipmentStatus ?? ''))
        throw new StoreError('invalid', 'Choose what happened to the parcel.');
      topic = 'fulfillments/create'; // decided below, once we know whether it shipped before
      payload = {};
      break;
  }
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const store = await latestStore(db);
    if (!store || !store.test || store.uninstalledAt) throw new StoreError('not_found', 'Connect the test store first.');
    if (input.kind === 'order' || input.kind === 'cod_order')
      payload.order_status_url = `https://${store.shopDomain}/orders/${randomBytes(12).toString('hex')}`;
    if (input.kind === 'cancel') {
      const e164 = phone ? normalizePhone(phone) : null;
      const o = await db.query<{ external_id: string; total: string; payment_method: string; placed_at: Date; first_name: string | null; status_url: string | null }>(
        `select o.external_id, o.total::text, o.payment_method::text, o.placed_at, c.first_name, o.status_url
           from orders o join contacts c on c.id = o.contact_id
          where o.store_id = $1 and o.cancelled_at is null
            and ((c.phone_e164 is not null and c.phone_e164 = $2) or (c.email is not null and c.email = $3::citext))
          order by o.created_at desc limit 1`,
        [store.id, e164?.ok ? e164.e164 : null, email],
      );
      const order = o.rows[0];
      if (!order) throw new StoreError('not_found', 'This customer has no open test order to cancel.');
      payload = sampleOrderPayload({
        id: Number(order.external_id),
        phone,
        email,
        firstName: order.first_name ?? undefined,
        total: Number(order.total),
        cod: order.payment_method === 'cod',
        customerId,
        cancelled: true,
        createdAt: order.placed_at,
        statusUrl: order.status_url,
      });
    }
    if (input.kind === 'shipment') {
      // A parcel of this customer's latest test-store order: "shipped", "out for delivery" and
      // "delivered" update the same one. A split order has two: the first item alone (partial)
      // and the rest.
      const e164 = phone ? normalizePhone(phone) : null;
      const o = await db.query<{ id: string; external_id: string }>(
        `select o.id, o.external_id
           from orders o join contacts c on c.id = o.contact_id
          where o.store_id = $1 and o.cancelled_at is null
            and ((c.phone_e164 is not null and c.phone_e164 = $2) or (c.email is not null and c.email = $3::citext))
          order by o.created_at desc limit 1`,
        [store.id, e164?.ok ? e164.e164 : null, email],
      );
      const order = o.rows[0];
      if (!order) throw new StoreError('not_found', 'Send a test order for this customer first.');
      const parcelId = (key: string) => 500_000_000 + (Number.parseInt(createHash('sha256').update(key).digest('hex').slice(0, 8), 16) % 400_000_000);
      const firstPartId = parcelId(`${order.external_id}:part1`);
      const fid = input.partial ? firstPartId : parcelId(order.external_id);
      const items = await db.query<{ external_line_id: string; quantity: number }>(
        `select external_line_id, quantity from order_items where order_id = $1 and external_line_id ~ '^[0-9]+$' order by external_line_id`,
        [order.id],
      );
      const parcels = await db.query<{ external_id: string }>(`select external_id from fulfillments where order_id = $1`, [order.id]);
      const has = (pid: number) => parcels.rows.some((r) => r.external_id === String(pid));
      if (input.partial && items.rows.length < 2) throw new StoreError('invalid', 'Split shipments need a test order with two items.');
      const lines = items.rows.map((r) => ({ id: Number(r.external_line_id), quantity: r.quantity }));
      const awb = `TST${fid}`;
      topic = has(fid) ? 'fulfillments/update' : 'fulfillments/create';
      payload = sampleFulfillmentPayload({
        id: fid,
        orderId: order.external_id,
        // A fresh shipment has no courier status in Shopify yet; the courier app adds it later.
        shipmentStatus: input.shipmentStatus === 'shipped' ? null : input.shipmentStatus!,
        trackingCompany: 'Test Courier',
        trackingNumber: awb,
        trackingUrl: input.noTracking ? null : `https://track.example.com/${awb}`,
        lineItems: input.partial ? lines.slice(0, 1) : has(firstPartId) ? lines.slice(1) : lines,
      });
    }
    if (input.kind === 'product_view' || input.kind === 'add_to_cart') {
      // A logged-in shopper: the store's pixel reports their Shopify customer id.
      const e164 = phone ? normalizePhone(phone) : null;
      const c = await db.query<{ value: string }>(
        `select i.value from contacts c join contact_identities i on i.contact_id = c.id and i.type = 'shopify_customer_id'
          where c.deleted_at is null and ((c.phone_e164 is not null and c.phone_e164 = $1) or (c.email is not null and c.email = $2::citext))
          order by c.created_at limit 1`,
        [e164?.ok ? e164.e164 : null, email],
      );
      const customer = c.rows[0]?.value;
      if (!customer) throw new StoreError('not_found', 'The store does not know this customer yet: send a test order or a new customer for them first.');
      if (input.kind === 'product_view') {
        const has = await db.query(`select 1 from products where store_id = $1 and external_id = $2`, [store.id, String(TEST_PRODUCT_ID)]);
        if (!has.rowCount) await db.query(`select app.ingest_test_store_event('products/create', $1)`, [testProductPayload(store.shopDomain)]);
      }
      const event = {
        id: randomUUID(),
        name: topic,
        occurred_at: new Date().toISOString(),
        customer_id: `gid://shopify/Customer/${customer}`,
        product_id: input.kind === 'product_view' ? `gid://shopify/Product/${TEST_PRODUCT_ID}` : null,
        consent: { analytics: true, marketing: true },
      };
      const r = await db.query<{ id: string }>(`select app.ingest_test_storefront_event($1, $2) as id`, [topic, event]);
      return { eventId: r.rows[0]!.id, topic };
    }
    const r = await db.query<{ id: string }>(`select app.ingest_test_store_event($1, $2) as id`, [topic, payload]);
    return { eventId: r.rows[0]!.id, topic };
  });
}

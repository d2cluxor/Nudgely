import { assertCan, SHOPIFY_BACKFILL_DAYS, SHOPIFY_RECONCILE_MINUTES, SYNC_RESOURCES, SYNC_TOPIC, type SyncResource, type WorkspaceRole } from '@nudgely/core';
import type { CredentialVault } from './credentials';
import { StoreError, type StoreInfo } from './stores';
import { HIGH_RISK_ORDER_TAG } from './cod-risk';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Real Shopify stores (FR-SHOP-001…015). A store connects through OAuth: the web callback swaps
 * the code for an offline token, then calls `connectShopifyStore`, which keeps the token in the
 * credential vault (provider shopify, purpose offline_access_token) and starts a backfill.
 *
 * The worker then reads the store through the Admin API, page by page, and hands every record to
 * `ingestSyncRecords`: they enter inbound_events as Shopify-shaped events, so the one normaliser
 * (shopify-sync.ts) applies webhooks and backfill alike. Records older than a day go in quietly
 * (no journeys). Progress lives in stores.sync_state.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const userCtx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });

export interface ResourceProgress {
  cursor: string | null;
  done: boolean;
  count: number;
}

export interface SyncState {
  phase: 'backfill' | 'live';
  /** Backfill reads records changed since this time (now − 365 days at connect). */
  since: string;
  resources: Record<SyncResource, ResourceProgress>;
  backfillStartedAt: string;
  backfillDoneAt: string | null;
  /** High-water mark for the reconcile: the start of the last complete pass. */
  reconcileFrom: string | null;
  nextReconcileAt: string | null;
  /** A reconcile pass in progress: changes since `since`, resource by resource. */
  reconcile: { startedAt: string; since: string; resource: SyncResource; cursor: string | null } | null;
  lastError: string | null;
  lastErrorAt: string | null;
  webhooks: { created: number; failed: string[] } | null;
  pixel: 'created' | 'exists' | 'failed' | null;
}

const emptyProgress = (): ResourceProgress => ({ cursor: null, done: false, count: 0 });

export function initialSyncState(now = new Date()): SyncState {
  return {
    phase: 'backfill',
    since: new Date(now.getTime() - SHOPIFY_BACKFILL_DAYS * 86_400_000).toISOString(),
    resources: { products: emptyProgress(), customers: emptyProgress(), orders: emptyProgress() },
    backfillStartedAt: now.toISOString(),
    backfillDoneAt: null,
    reconcileFrom: null,
    nextReconcileAt: null,
    reconcile: null,
    lastError: null,
    lastErrorAt: null,
    webhooks: null,
    pixel: null,
  };
}

/** Reads a stored sync_state defensively (older rows hold `{}`). */
export function readSyncState(raw: unknown): SyncState {
  const base = initialSyncState(new Date(0));
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const res = (r.resources && typeof r.resources === 'object' ? r.resources : {}) as Record<string, Partial<ResourceProgress>>;
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  return {
    phase: r.phase === 'live' ? 'live' : 'backfill',
    since: str(r.since) ?? base.since,
    resources: Object.fromEntries(
      SYNC_RESOURCES.map((k) => [k, { cursor: str(res[k]?.cursor), done: Boolean(res[k]?.done), count: Number(res[k]?.count) || 0 }]),
    ) as SyncState['resources'],
    backfillStartedAt: str(r.backfillStartedAt) ?? base.backfillStartedAt,
    backfillDoneAt: str(r.backfillDoneAt),
    reconcileFrom: str(r.reconcileFrom),
    nextReconcileAt: str(r.nextReconcileAt),
    reconcile: readReconcile(r.reconcile),
    lastError: str(r.lastError),
    lastErrorAt: str(r.lastErrorAt),
    webhooks: r.webhooks && typeof r.webhooks === 'object' ? (r.webhooks as SyncState['webhooks']) : null,
    pixel: r.pixel === 'created' || r.pixel === 'exists' || r.pixel === 'failed' ? r.pixel : null,
  };
}

function readReconcile(v: unknown): SyncState['reconcile'] {
  const r = v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  if (!r || typeof r.startedAt !== 'string' || typeof r.since !== 'string') return null;
  const resource = SYNC_RESOURCES.find((k) => k === r.resource);
  if (!resource) return null;
  return { startedAt: r.startedAt, since: r.since, resource, cursor: typeof r.cursor === 'string' && r.cursor ? r.cursor : null };
}

/** Overlap between reconcile passes, so a record updated during the last pass is not missed. */
export const RECONCILE_OVERLAP_MS = 5 * 60_000;

/** Start a reconcile pass if none is running. */
export function beginReconcile(state: SyncState, now = new Date()): SyncState {
  if (state.reconcile) return state;
  const from = Date.parse(state.reconcileFrom ?? state.backfillStartedAt);
  return {
    ...state,
    reconcile: { startedAt: now.toISOString(), since: new Date((Number.isFinite(from) ? from : now.getTime()) - RECONCILE_OVERLAP_MS).toISOString(), resource: SYNC_RESOURCES[0]!, cursor: null },
    // Keep the store on the sweep's list until the pass ends.
    nextReconcileAt: now.toISOString(),
  };
}

/** Move a reconcile pass on after a page; finishing the last resource schedules the next pass. */
export function advanceReconcile(state: SyncState, next: string | null, now = new Date()): SyncState {
  const r = state.reconcile;
  if (!r) return state;
  if (next) return { ...state, lastError: null, reconcile: { ...r, cursor: next } };
  const i = SYNC_RESOURCES.indexOf(r.resource);
  const following = SYNC_RESOURCES[i + 1];
  if (following) return { ...state, lastError: null, reconcile: { ...r, resource: following, cursor: null } };
  return {
    ...state,
    lastError: null,
    reconcile: null,
    reconcileFrom: r.startedAt,
    nextReconcileAt: new Date(now.getTime() + SHOPIFY_RECONCILE_MINUTES * 60_000).toISOString(),
  };
}

/** sync_state as stored: snake_case keys the SQL sweep reads (phase, next_reconcile_at, lease_until). */
function toStored(s: SyncState, leaseUntil: Date | null = null): Record<string, unknown> {
  return { ...s, next_reconcile_at: s.nextReconcileAt, lease_until: leaseUntil?.toISOString() ?? null };
}

export interface ConnectShopifyInput {
  shop: string;
  accessToken: string;
  scopes: string[];
  externalShopId: string;
  name: string;
  currency: string;
  timezone: string | null;
}

/**
 * Save a store after OAuth. A test store in the workspace is disconnected first (the real one
 * replaces it); the same shop reconnecting to this workspace refreshes its token and restarts
 * the backfill. The shop connected to another workspace fails with 'exists'.
 */
export async function connectShopifyStore(pool: Pool, vault: CredentialVault, actor: Actor, input: ConnectShopifyInput): Promise<StoreInfo> {
  assertCan(actor.role, 'stores.manage');
  const shop = input.shop.toLowerCase();
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const live = await db.query<{ id: string; shop_domain: string; external_shop_id: string; credential_id: string | null }>(
      `select id, shop_domain::text, external_shop_id, credential_id from stores where uninstalled_at is null`,
    );
    for (const s of live.rows) {
      if (s.external_shop_id.startsWith('test:')) {
        await db.query(`update stores set status = 'uninstalled', uninstalled_at = now() where id = $1`, [s.id]);
      } else if (s.shop_domain !== shop) {
        throw new StoreError('exists', `This workspace is already connected to ${s.shop_domain}. Disconnect it first.`);
      }
    }
    const cred = await vault.store(db, actor.workspaceId, { provider: 'shopify', purpose: 'offline_access_token', secret: input.accessToken });
    const state = toStored(initialSyncState());
    const same = live.rows.find((s) => s.shop_domain === shop);
    let id: string;
    try {
      if (same) {
        await db.query(
          `update stores set credential_id = $2, scopes = $3, status = 'active', display_name = $4, currency = $5, timezone = $6,
                  external_shop_id = $7, sync_state = $8, updated_at = now() where id = $1`,
          [same.id, cred.id, input.scopes, input.name.slice(0, 200), input.currency.slice(0, 3), input.timezone, input.externalShopId, state],
        );
        if (same.credential_id) await vault.revoke(db, same.credential_id);
        id = same.id;
      } else {
        const r = await db.query<{ id: string }>(
          `insert into stores (workspace_id, platform, external_shop_id, shop_domain, display_name, currency, timezone, status,
                               scopes, credential_id, installed_at, sync_state)
           values ($1, 'shopify', $2, $3, $4, $5, $6, 'active', $7, $8, now(), $9) returning id`,
          [actor.workspaceId, input.externalShopId, shop, input.name.slice(0, 200), input.currency.slice(0, 3), input.timezone, input.scopes, cred.id, state],
        );
        id = r.rows[0]!.id;
      }
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new StoreError('exists', 'This Shopify store is already connected to another workspace.');
      throw err;
    }
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'store.shopify_connected', 'stores', $3, $4)`,
      [actor.workspaceId, actor.userId, id, { shop_domain: shop, scopes: input.scopes, reconnect: Boolean(same) }],
    );
    return {
      id,
      shopDomain: shop,
      displayName: input.name,
      status: 'active',
      test: false,
      currency: input.currency,
      installedAt: new Date(),
      uninstalledAt: null,
    };
  });
}

/**
 * Disconnect from our side. The token is revoked here; the merchant removes the app in Shopify
 * admin (which also sends app/uninstalled — already handled).
 */
export async function disconnectShopifyStore(pool: Pool, vault: CredentialVault, actor: Actor): Promise<void> {
  assertCan(actor.role, 'stores.manage');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ id: string; credential_id: string | null; shop_domain: string }>(
      `update stores set status = 'uninstalled', uninstalled_at = now(), updated_at = now()
        where uninstalled_at is null and platform = 'shopify' and external_shop_id not like 'test:%'
        returning id, credential_id, shop_domain::text`,
    );
    const row = r.rows[0];
    if (!row) throw new StoreError('not_found', 'There is no connected Shopify store.');
    if (row.credential_id) await vault.revoke(db, row.credential_id);
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'store.shopify_disconnected', 'stores', $3, $4)`,
      [actor.workspaceId, actor.userId, row.id, { shop_domain: row.shop_domain }],
    );
  });
}

// ---------------------------------------------------------------------------
// Worker side
// ---------------------------------------------------------------------------
export interface StoreWork {
  workspaceId: string;
  storeId: string;
}

/** Stores with a backfill running, a reconcile due, or write-back waiting. */
export async function shopifyStoresWithWork(pool: Pool, limit = 200): Promise<StoreWork[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string; out_store_id: string }>(`select * from app.shopify_stores_with_work($1)`, [limit]);
    return r.rows.map((x) => ({ workspaceId: x.out_workspace_id, storeId: x.out_store_id }));
  });
}

export interface SyncAccount {
  storeId: string;
  shop: string;
  token: string;
  state: SyncState;
}

/**
 * Claim a store for one sync pass (a lease so two workers don't page the same store) and
 * decrypt its token. Null when the store is gone, test-only, or leased by someone else.
 */
export async function claimShopifySync(pool: Pool, vault: CredentialVault, workspaceId: string, storeId: string, leaseSeconds = 120): Promise<SyncAccount | null> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ id: string; shop_domain: string; credential_id: string | null; sync_state: unknown }>(
      `select id, shop_domain::text, credential_id, sync_state from stores
        where id = $1 and uninstalled_at is null and external_shop_id not like 'test:%' and status in ('active', 'error')
          and coalesce((sync_state->>'lease_until')::timestamptz, '-infinity') < now()
        for update skip locked`,
      [storeId],
    );
    const row = r.rows[0];
    if (!row?.credential_id) return null;
    const state = readSyncState(row.sync_state);
    await db.query(`update stores set sync_state = $2 where id = $1`, [storeId, toStored(state, new Date(Date.now() + leaseSeconds * 1000))]);
    const token = await vault.use(db, workspaceId, row.credential_id, async (secret) => secret.toString('utf8'));
    return { storeId: row.id, shop: row.shop_domain, token, state };
  });
}

/** Save progress; `release` ends the lease. */
export async function saveShopifySync(pool: Pool, workspaceId: string, storeId: string, state: SyncState, opts: { release?: boolean; synced?: boolean } = {}): Promise<void> {
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    const lease = opts.release ? null : new Date(Date.now() + 120_000);
    await db.query(
      `update stores set sync_state = $2, last_synced_at = case when $3 then now() else last_synced_at end,
              status = case when status = 'error' and $4::text is null then 'active' else status end, updated_at = now()
        where id = $1`,
      [storeId, toStored(state, lease), Boolean(opts.synced), state.lastError],
    );
  });
}

/** The token stopped working (app removed without a webhook, or shop frozen): flag the store. */
export async function markShopifyAuthFailed(pool: Pool, workspaceId: string, storeId: string, state: SyncState, reason: string): Promise<void> {
  const next: SyncState = { ...state, lastError: reason, lastErrorAt: new Date().toISOString() };
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    await db.query(`update stores set status = 'error', sync_state = $2, updated_at = now() where id = $1`, [storeId, toStored(next)]);
  });
}

/** Move the backfill on: called after each page. */
export function advanceBackfill(state: SyncState, resource: SyncResource, page: { count: number; next: string | null }, now = new Date()): SyncState {
  const p = state.resources[resource];
  const resources = { ...state.resources, [resource]: { cursor: page.next, done: !page.next, count: p.count + page.count } };
  const done = SYNC_RESOURCES.every((k) => resources[k].done);
  return {
    ...state,
    resources,
    lastError: null,
    ...(done
      ? {
          phase: 'live' as const,
          backfillDoneAt: now.toISOString(),
          reconcileFrom: state.backfillStartedAt,
          nextReconcileAt: new Date(now.getTime() + SHOPIFY_RECONCILE_MINUTES * 60_000).toISOString(),
        }
      : {}),
  };
}

/** The next resource the backfill still has to read (products, then customers, then orders). */
export function nextBackfillResource(state: SyncState): SyncResource | null {
  return SYNC_RESOURCES.find((k) => !state.resources[k].done) ?? null;
}

/**
 * Feed records into inbound_events. Each is keyed by id + updated_at, so an unchanged record
 * read twice (backfill then reconcile, or a webhook already received) is a duplicate.
 */
export async function ingestSyncRecords(pool: Pool, workspaceId: string, resource: SyncResource, records: Array<Record<string, unknown>>): Promise<{ accepted: number; duplicate: number }> {
  if (!records.length) return { accepted: 0, duplicate: 0 };
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    let accepted = 0;
    let duplicate = 0;
    for (const rec of records) {
      const id = String(rec.admin_graphql_api_id ?? rec.id ?? '');
      if (!id) continue;
      const dedupe = `${resource}:${id.replace(/^gid:\/\/shopify\//, '')}:${String(rec.updated_at ?? '')}`.slice(0, 200);
      const r = await db.query<{ out: string }>(`select app.ingest_store_sync_event($1, $2, $3) as out`, [SYNC_TOPIC[resource], dedupe, rec]);
      if (r.rows[0]?.out === 'accepted') accepted++;
      else duplicate++;
    }
    return { accepted, duplicate };
  });
}

// ---------------------------------------------------------------------------
// Write-back: order tags and mark-as-paid
// ---------------------------------------------------------------------------
export const COD_ORDER_TAGS: Partial<Record<string, string>> = {
  confirmed: 'nudgely-cod-confirmed',
  manually_confirmed: 'nudgely-cod-confirmed',
  cancel_requested: 'nudgely-cod-cancel-requested',
  unconfirmed: 'nudgely-cod-unconfirmed',
  address_change_requested: 'nudgely-address-change',
};

export interface OrderAction {
  kind: 'tag' | 'risk_tag' | 'mark_paid';
  /** cod_confirmations.id, orders.id (risk_tag) or payment_links.id */
  id: string;
  orderExternalId: string;
  tag: string | null;
  state: string | null;
}

export async function pendingOrderActions(pool: Pool, workspaceId: string, storeId: string, limit = 50): Promise<OrderAction[]> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const t = await db.query<{ id: string; external_id: string; state: string }>(
      `select c.id, o.external_id, c.state::text from cod_confirmations c join orders o on o.id = c.order_id
         left join workspace_settings w on w.workspace_id = c.workspace_id
        where o.store_id = $1 and coalesce(w.shopify_order_tags, true) and not o.is_test
          and c.state in ('confirmed', 'manually_confirmed', 'cancel_requested', 'unconfirmed', 'address_change_requested')
          and c.shopify_tagged_state is distinct from c.state and c.state_changed_at > now() - interval '3 days'
        order by c.state_changed_at limit $2`,
      [storeId, limit],
    );
    const p = await db.query<{ id: string; external_id: string }>(
      `select p.id, o.external_id from payment_links p join orders o on o.id = p.order_id
         left join workspace_settings w on w.workspace_id = p.workspace_id
        where o.store_id = $1 and coalesce(w.shopify_mark_paid, true) and not o.is_test and p.provider <> 'test' and not p.test_mode
          and p.status = 'paid' and not p.shopify_marked_paid and p.paid_at > now() - interval '3 days'
        order by p.paid_at limit $2`,
      [storeId, limit],
    );
    // High RTO risk (C7): one tag per order, so the team can hold or call before shipping.
    const risk = await db.query<{ id: string; external_id: string }>(
      `select o.id, o.external_id from orders o left join workspace_settings w on w.workspace_id = o.workspace_id
        where o.store_id = $1 and coalesce(w.shopify_risk_tags, true) and coalesce(w.cod_risk_enabled, true) and not o.is_test
          and o.rto_risk_band = 'high' and not o.risk_tag_written and o.risk_scored_at > now() - interval '3 days'
        order by o.risk_scored_at limit $2`,
      [storeId, limit],
    );
    return [
      ...risk.rows.map((r) => ({ kind: 'risk_tag' as const, id: r.id, orderExternalId: r.external_id, tag: HIGH_RISK_ORDER_TAG, state: null })),
      ...t.rows.map((r) => ({ kind: 'tag' as const, id: r.id, orderExternalId: r.external_id, tag: COD_ORDER_TAGS[r.state] ?? null, state: r.state })),
      ...p.rows.map((r) => ({ kind: 'mark_paid' as const, id: r.id, orderExternalId: r.external_id, tag: null, state: null })),
    ];
  });
}

/** Record the outcome. A permanent failure is marked done too (with an audit line), so it is not retried forever. */
export async function completeOrderAction(pool: Pool, workspaceId: string, action: OrderAction, error: string | null = null): Promise<void> {
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    if (action.kind === 'risk_tag') {
      await db.query(`update orders set risk_tag_written = true where id = $1`, [action.id]);
    } else if (action.kind === 'tag') {
      await db.query(`update cod_confirmations set shopify_tagged_state = $2::cod_confirmation_state, shopify_tag_written = true where id = $1`, [action.id, action.state]);
    } else {
      await db.query(`update payment_links set shopify_marked_paid = true where id = $1`, [action.id]);
    }
    if (error) await auditSystem(db, workspaceId, action.kind !== 'mark_paid' ? 'store.order_tag_failed' : 'store.mark_paid_failed', action.id, { order: action.orderExternalId, error });
  });
}

async function auditSystem(db: Queryable, workspaceId: string, action: string, targetId: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_label, action, target_type, target_id, after)
     values ($1, 'system', 'shopify sync', $2, 'stores', $3, $4)`,
    [workspaceId, action, targetId, after],
  );
}

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------
export interface ShopifySyncStatus {
  phase: SyncState['phase'];
  resources: Record<SyncResource, { count: number; done: boolean; stored: number }>;
  backfillStartedAt: string;
  backfillDoneAt: string | null;
  lastSyncedAt: Date | null;
  nextReconcileAt: string | null;
  lastError: string | null;
  webhooks: SyncState['webhooks'];
  pixel: SyncState['pixel'];
  scopes: string[];
}

export async function shopifySyncStatus(pool: Pool, actor: Actor): Promise<ShopifySyncStatus | null> {
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ id: string; sync_state: unknown; last_synced_at: Date | null; scopes: string[] }>(
      `select id, sync_state, last_synced_at, scopes from stores
        where uninstalled_at is null and platform = 'shopify' and external_shop_id not like 'test:%' limit 1`,
    );
    const row = r.rows[0];
    if (!row) return null;
    const s = readSyncState(row.sync_state);
    const c = await db.query<{ products: number; customers: number; orders: number }>(
      `select (select count(*) from products where store_id = $1)::int as products,
              (select count(*) from contacts where deleted_at is null)::int as customers,
              (select count(*) from orders where store_id = $1)::int as orders`,
      [row.id],
    );
    const stored = c.rows[0] ?? { products: 0, customers: 0, orders: 0 };
    return {
      phase: s.phase,
      resources: Object.fromEntries(SYNC_RESOURCES.map((k) => [k, { count: s.resources[k].count, done: s.resources[k].done, stored: stored[k] }])) as ShopifySyncStatus['resources'],
      backfillStartedAt: s.backfillStartedAt,
      backfillDoneAt: s.backfillDoneAt,
      lastSyncedAt: row.last_synced_at,
      nextReconcileAt: s.nextReconcileAt,
      lastError: s.lastError,
      webhooks: s.webhooks,
      pixel: s.pixel,
      scopes: row.scopes,
    };
  });
}

/** "Sync now": run the reconcile at the next sweep. */
export async function requestShopifySync(pool: Pool, actor: Actor): Promise<void> {
  assertCan(actor.role, 'stores.manage');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query(
      `update stores set sync_state = jsonb_set(jsonb_set(sync_state, '{next_reconcile_at}', to_jsonb(now()::text)), '{nextReconcileAt}', to_jsonb(now()::text))
        where uninstalled_at is null and platform = 'shopify' and external_shop_id not like 'test:%'`,
    );
    if (!r.rowCount) throw new StoreError('not_found', 'There is no connected Shopify store.');
  });
}

/** Webhook and pixel set-up results from the OAuth callback, shown on the Store page. */
export async function recordShopifySetup(pool: Pool, workspaceId: string, setup: { webhooks?: SyncState['webhooks']; pixel?: SyncState['pixel'] }): Promise<void> {
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ id: string; sync_state: unknown }>(
      `select id, sync_state from stores where uninstalled_at is null and platform = 'shopify' and external_shop_id not like 'test:%' for update`,
    );
    const row = r.rows[0];
    if (!row) return;
    const s = readSyncState(row.sync_state);
    const next = { ...s, ...(setup.webhooks !== undefined ? { webhooks: setup.webhooks } : {}), ...(setup.pixel !== undefined ? { pixel: setup.pixel } : {}) };
    const lease = (row.sync_state as Record<string, unknown> | null)?.lease_until;
    await db.query(`update stores set sync_state = $2 where id = $1`, [row.id, { ...toStored(next), lease_until: lease ?? null }]);
  });
}

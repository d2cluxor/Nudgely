import { randomUUID } from 'node:crypto';
import {
  assertCan,
  interactivePreview,
  validateInteractive,
  type CatalogProduct,
  type InteractiveMessage,
  type WorkspaceRole,
} from '@nudgely/core';
import { InboxError, windowFor } from './conversations';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * WhatsApp catalog (BUILD-PLAN B4). A number links one Meta catalog; its approved products are
 * copied into catalog_products (on connect, then by the worker every few hours) so the inbox can
 * search them and send a product, a list of up to 30, or the whole catalog.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
export const CATALOG_ID_RE = /^\d{1,30}$/;
/** How often the worker refreshes a linked catalog. */
export const CATALOG_SYNC_HOURS = 6;

export class CatalogError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'no_catalog',
    message: string,
  ) {
    super(message);
    this.name = 'CatalogError';
  }
}

export interface CatalogLink {
  accountId: string;
  provider: string;
  phone: string | null;
  catalogId: string | null;
  catalogName: string | null;
  cartEnabled: boolean;
  catalogVisible: boolean;
  syncedAt: Date | null;
  syncError: string | null;
  products: number;
}

/** Every active WhatsApp number and its catalog link. */
export async function listCatalogLinks(pool: Pool, actor: Actor): Promise<CatalogLink[]> {
  assertCan(actor.role, 'channels.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string; provider: string; phone_e164: string | null; catalog_id: string | null; catalog_name: string | null;
      catalog_cart_enabled: boolean; catalog_visible: boolean; catalog_synced_at: Date | null; catalog_sync_error: string | null; n: string;
    }>(
      `select a.id, a.provider, a.phone_e164, a.catalog_id, a.catalog_name, a.catalog_cart_enabled, a.catalog_visible,
              a.catalog_synced_at, a.catalog_sync_error,
              (select count(*) from catalog_products p where p.channel_account_id = a.id) as n
         from channel_accounts a
        where a.channel = 'whatsapp' and a.status = 'active'
        order by a.created_at`,
    );
    return r.rows.map((x) => ({
      accountId: x.id, provider: x.provider, phone: x.phone_e164, catalogId: x.catalog_id, catalogName: x.catalog_name,
      cartEnabled: x.catalog_cart_enabled, catalogVisible: x.catalog_visible, syncedAt: x.catalog_synced_at,
      syncError: x.catalog_sync_error, products: Number(x.n),
    }));
  });
}

/** The account's provider (for the caller's Meta calls); throws when it is not an active WhatsApp number. */
export async function catalogAccount(pool: Pool, actor: Actor, accountId: string): Promise<{ id: string; provider: string; catalogId: string | null }> {
  assertCan(actor.role, 'channels.manage');
  if (!isUuid(accountId)) throw new CatalogError('not_found', 'WhatsApp number not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; provider: string; catalog_id: string | null }>(
      `select id, provider, catalog_id from channel_accounts where id = $1 and channel = 'whatsapp' and status = 'active'`,
      [accountId],
    );
    if (!r.rows[0]) throw new CatalogError('not_found', 'WhatsApp number not found.');
    return { id: r.rows[0].id, provider: r.rows[0].provider, catalogId: r.rows[0].catalog_id };
  });
}

/**
 * Record the catalog link after the caller connected it in Meta and set the commerce settings.
 * Changing catalogs drops the old products.
 */
export async function saveCatalogLink(
  pool: Pool,
  actor: Actor,
  accountId: string,
  input: { catalogId: string; catalogName?: string | null; cartEnabled: boolean; catalogVisible: boolean },
): Promise<void> {
  assertCan(actor.role, 'channels.manage');
  if (!CATALOG_ID_RE.test(input.catalogId)) throw new CatalogError('invalid', 'A catalog id is a number from Meta Commerce Manager.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const before = await db.query<{ catalog_id: string | null }>(
      `select catalog_id from channel_accounts where id = $1 and channel = 'whatsapp' and status = 'active' for update`,
      [accountId],
    );
    if (!before.rows[0]) throw new CatalogError('not_found', 'WhatsApp number not found.');
    const changed = before.rows[0].catalog_id !== input.catalogId;
    if (changed) await db.query(`delete from catalog_products where channel_account_id = $1`, [accountId]);
    await db.query(
      `update channel_accounts
          set catalog_id = $2, catalog_name = $3, catalog_cart_enabled = $4, catalog_visible = $5,
              catalog_synced_at = case when $6 then null else catalog_synced_at end, catalog_sync_error = null, updated_at = now()
        where id = $1`,
      [accountId, input.catalogId, input.catalogName?.trim().slice(0, 200) || null, input.cartEnabled, input.catalogVisible, changed],
    );
    await audit(db, actor, 'catalog.linked', accountId, { catalog_id: input.catalogId, cart: input.cartEnabled, visible: input.catalogVisible, changed });
  });
}

export async function unlinkCatalog(pool: Pool, actor: Actor, accountId: string): Promise<void> {
  assertCan(actor.role, 'channels.manage');
  if (!isUuid(accountId)) throw new CatalogError('not_found', 'WhatsApp number not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(`delete from catalog_products where channel_account_id = $1`, [accountId]);
    const r = await db.query(
      `update channel_accounts set catalog_id = null, catalog_name = null, catalog_synced_at = null, catalog_sync_error = null, updated_at = now()
        where id = $1 and catalog_id is not null`,
      [accountId],
    );
    if (r.rowCount) await audit(db, actor, 'catalog.unlinked', accountId, {});
  });
}

/**
 * Store a sync's products. `complete` (every page was read) also removes products no longer in
 * the catalog. Ignored when the account has since linked another catalog.
 */
export async function storeCatalogProducts(
  pool: Pool,
  workspaceId: string,
  accountId: string,
  catalogId: string,
  items: CatalogProduct[],
  opts: { complete: boolean; startedAt: Date },
): Promise<number> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const acc = await db.query(`select 1 from channel_accounts where id = $1 and catalog_id = $2 for update`, [accountId, catalogId]);
    if (!acc.rowCount) return 0;
    const unique = [...new Map(items.slice(0, 20000).map((p) => [p.retailerId, p])).values()];
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500);
      await db.query(
        `insert into catalog_products (workspace_id, channel_account_id, retailer_id, name, price_text, currency, image_url, url, availability, synced_at)
         select $1, $2, x.retailer_id, x.name, x.price_text, x.currency, x.image_url, x.url, x.availability, now()
           from jsonb_to_recordset($3::jsonb) as x(retailer_id text, name text, price_text text, currency text, image_url text, url text, availability text)
         on conflict (workspace_id, channel_account_id, retailer_id) do update
           set name = excluded.name, price_text = excluded.price_text, currency = excluded.currency, image_url = excluded.image_url,
               url = excluded.url, availability = excluded.availability, synced_at = now()`,
        [workspaceId, accountId, JSON.stringify(chunk.map((p) => ({
          retailer_id: p.retailerId, name: p.name, price_text: p.priceText, currency: p.currency,
          image_url: p.imageUrl, url: p.url, availability: p.availability,
        })))],
      );
    }
    if (opts.complete) await db.query(`delete from catalog_products where channel_account_id = $1 and synced_at < $2`, [accountId, opts.startedAt]);
    await db.query(`update channel_accounts set catalog_synced_at = now(), catalog_sync_error = null where id = $1`, [accountId]);
    return unique.length;
  });
}

export async function recordCatalogSyncError(pool: Pool, workspaceId: string, accountId: string, error: string): Promise<void> {
  await withWorkspace(pool, sys(workspaceId), (db) =>
    db.query(`update channel_accounts set catalog_sync_error = $2, catalog_synced_at = now() where id = $1`, [accountId, error.slice(0, 200)]),
  );
}

/** Worker: linked catalogs not refreshed for CATALOG_SYNC_HOURS (all workspaces). */
export async function catalogsDueForSync(pool: Pool, limit = 100): Promise<Array<{ workspaceId: string; accountId: string; catalogId: string; provider: string }>> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string; out_account_id: string; out_catalog_id: string; out_provider: string }>(
      `select out_workspace_id, out_account_id, out_catalog_id, out_provider from app.catalogs_due_for_sync($1, $2)`,
      [CATALOG_SYNC_HOURS, limit],
    );
    return r.rows.map((x) => ({ workspaceId: x.out_workspace_id, accountId: x.out_account_id, catalogId: x.out_catalog_id, provider: x.out_provider }));
  });
}

export interface ChatProducts {
  catalogId: string | null;
  products: Array<CatalogProduct>;
}

/** Products the inbox can send in this chat (from the catalog of the number the chat uses). */
export async function searchChatProducts(pool: Pool, actor: Actor, contactId: string, q = '', limit = 50): Promise<ChatProducts> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(contactId)) return { catalogId: null, products: [] };
  return withWorkspace(pool, ctx(actor), async (db) => {
    const w = await windowFor(db, contactId);
    if (!w.channelAccountId) return { catalogId: null, products: [] };
    const a = await db.query<{ catalog_id: string | null }>(`select catalog_id from channel_accounts where id = $1`, [w.channelAccountId]);
    const catalogId = a.rows[0]?.catalog_id ?? null;
    if (!catalogId) return { catalogId: null, products: [] };
    const term = q.trim().slice(0, 100);
    const r = await db.query<{ retailer_id: string; name: string; price_text: string | null; currency: string | null; image_url: string | null; url: string | null; availability: string | null }>(
      `select retailer_id, name, price_text, currency, image_url, url, availability from catalog_products
        where channel_account_id = $1
          and ($2 = '' or lower(name) like '%' || lower($2) || '%' or lower(retailer_id) like '%' || lower($2) || '%')
        order by (availability is distinct from 'in stock'), name limit $3`,
      [w.channelAccountId, term.replace(/[%_\\]/g, (c) => `\\${c}`), Math.min(Math.max(limit, 1), 200)],
    );
    return {
      catalogId,
      products: r.rows.map((x) => ({
        retailerId: x.retailer_id, name: x.name, priceText: x.price_text, currency: x.currency,
        imageUrl: x.image_url, url: x.url, availability: x.availability,
      })),
    };
  });
}

export interface ProductMessageInput {
  /** 1 product → a single-product message; 2–30 → a product list; 0 with `catalog` → the whole catalog. */
  retailerIds: string[];
  catalog?: boolean;
  header?: string | null;
  body?: string | null;
  footer?: string | null;
}

/** Queue a product, product-list or catalog message in a chat (inside the 24-hour window). */
export async function sendProductMessage(pool: Pool, actor: Actor, contactId: string, input: ProductMessageInput): Promise<{ messageId: string }> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(contactId)) throw new InboxError('not_found', 'Conversation not found.');
  const ids = [...new Set(input.retailerIds.map((x) => x.trim()).filter(Boolean))];
  const body = (input.body ?? '').replace(/\r\n/g, '\n').trim();
  const footer = input.footer?.trim() || undefined;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const w = await windowFor(db, contactId);
    if (w.reason === 'opted_out') throw new InboxError('opted_out', 'They opted out of all WhatsApp messages, so you cannot reply.');
    if (w.reason === 'no_number') throw new InboxError('not_found', 'This chat has no working WhatsApp number to reply from.');
    if (!w.open)
      throw new InboxError('window_closed', 'More than 24 hours since their last message. WhatsApp only allows an approved template now.');
    const a = await db.query<{ catalog_id: string | null }>(`select catalog_id from channel_accounts where id = $1`, [w.channelAccountId]);
    const catalogId = a.rows[0]?.catalog_id;
    if (!catalogId) throw new CatalogError('no_catalog', 'Connect a catalog to this number first (Settings → WhatsApp).');
    let names = new Map<string, string>();
    if (ids.length) {
      const known = await db.query<{ retailer_id: string; name: string }>(
        `select retailer_id, name from catalog_products where channel_account_id = $1 and retailer_id = any($2::text[])`,
        [w.channelAccountId, ids],
      );
      names = new Map(known.rows.map((x) => [x.retailer_id, x.name]));
      const missing = ids.filter((x) => !names.has(x));
      if (missing.length) throw new CatalogError('invalid', `Not in the catalog any more: ${missing.slice(0, 3).join(', ')}. Sync the catalog and try again.`);
    }
    let m: InteractiveMessage;
    if (input.catalog && !ids.length) m = { kind: 'catalog', body: body || 'Browse our catalog 👇', ...(footer ? { footer } : {}) };
    else if (ids.length === 1) m = { kind: 'product', body, ...(footer ? { footer } : {}), catalogId, retailerId: ids[0]! };
    else
      m = {
        kind: 'product_list',
        body: body || 'Here are a few picks for you 👇',
        header: input.header?.trim() || 'Our picks',
        ...(footer ? { footer } : {}),
        catalogId,
        // Meta needs sections; one section titled from the header (24 characters max).
        sections: [{ title: (input.header?.trim() || 'Products').slice(0, 24), retailerIds: ids }],
      };
    const errs = validateInteractive(m);
    if (errs.length) throw new CatalogError('invalid', errs[0]!);
    const preview =
      m.kind === 'product'
        ? `🛍️ ${names.get(m.retailerId) ?? m.retailerId}${body ? `\n${body}` : ''}`
        : interactivePreview(m);
    const r = await db.query<{ id: string }>(
      `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, pricing_category, rendered)
       values ($1, 'whatsapp', $2, $3, $4, 'service', $5, 'queued', 'service', $6) returning id`,
      [actor.workspaceId, w.channelAccountId, contactId, w.to, `auto:agent:${randomUUID()}`,
       { kind: 'agent_reply', text: preview, interactive: m, by: actor.userId, products: ids.map((x) => ({ id: x, name: names.get(x) })) }],
    );
    await audit(db, actor, 'inbox.products_sent', contactId, { message_id: r.rows[0]!.id, kind: m.kind, products: ids.length });
    return { messageId: r.rows[0]!.id };
  });
}

async function audit(db: Queryable, actor: Actor, action: string, targetId: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, $4, $5, $6)`,
    [actor.workspaceId, actor.userId, action, action.startsWith('inbox.') ? 'contacts' : 'channel_accounts', targetId, after],
  );
}

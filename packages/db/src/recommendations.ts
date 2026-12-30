import {
  assertCan,
  catalogRetailerId,
  mergePairCandidates,
  pickRecommendations,
  REC_LIMITS,
  scorePairs,
  type RecCandidate,
  type RecProduct,
  type RecStrategy,
  type Recommendation,
  type WorkspaceRole,
} from '@nudgely/core';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Product recommendations (G4). Nightly, product_pairs is rebuilt from the last 180 days of
 * orders (pairs scored by lift). At send time `recommendFor` mixes, per strategy: products often
 * bought with what this person bought, what they looked at on the store (pixel), and
 * bestsellers of the same type, then of the store. Out of stock, unpublished, already bought
 * and just bought products are left out.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** Days of product views that count as "browsed". */
export const BROWSED_DAYS = 30;
/** Days of orders behind bestsellers. */
export const BESTSELLER_DAYS = 90;

/**
 * Rebuild one workspace's bought-together pairs. Free lines (gifts, samples), test and cancelled
 * orders are left out. Replaces the table's rows for the workspace in one transaction.
 */
export async function rebuildProductPairs(pool: Pool, workspaceId: string, now: Date = new Date()): Promise<{ orders: number; pairs: number }> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ items: string[] }>(
      `select array_agg(distinct oi.product_id::text) as items
         from orders o join order_items oi on oi.order_id = o.id
        where o.placed_at > $1::timestamptz - make_interval(days => $2) and o.cancelled_at is null and not o.is_test
          and oi.product_id is not null and oi.unit_price > 0
        group by o.id`,
      [now, REC_LIMITS.windowDays],
    );
    const pairs = scorePairs(r.rows.map((x) => x.items));
    await db.query(`delete from product_pairs`);
    if (pairs.length)
      await db.query(
        `insert into product_pairs (workspace_id, product_id, other_product_id, co_orders, lift, computed_at)
         select $1, a, b, c, l, $6 from unnest($2::uuid[], $3::uuid[], $4::int[], $5::numeric[]) as x(a, b, c, l)`,
        [workspaceId, pairs.map((p) => p.a), pairs.map((p) => p.b), pairs.map((p) => p.coOrders), pairs.map((p) => p.lift), now],
      );
    return { orders: r.rows.length, pairs: pairs.length };
  });
}

/** Products with what a recommendation needs (page, picture, price, stock, a variant to buy). */
export async function recProducts(db: Queryable, ids: string[]): Promise<Map<string, RecProduct & { externalId: string; variantIds: string[]; skus: string[] }>> {
  const out = new Map<string, RecProduct & { externalId: string; variantIds: string[]; skus: string[] }>();
  const list = [...new Set(ids.filter(isUuid))];
  if (!list.length) return out;
  const r = await db.query<{
    id: string; external_id: string; title: string; handle: string | null; url: string | null; image_url: string | null; status: string;
    product_type: string | null; price_min: string | null; shop_domain: string; variants: Array<{ id: string; qty: number | null; price: string | null; sku: string | null }> | null;
  }>(
    `select p.id, p.external_id, p.title, p.handle, p.url, p.image_url, p.status, p.product_type, p.price_min::text, s.shop_domain::text,
            (select jsonb_agg(jsonb_build_object('id', v.external_id, 'qty', v.inventory_quantity, 'price', v.price::text, 'sku', v.sku) order by v.external_id)
               from product_variants v where v.product_id = p.id) as variants
       from products p join stores s on s.id = p.store_id
      where p.id = any($1::uuid[]) and s.uninstalled_at is null`,
    [list],
  );
  for (const p of r.rows) {
    const variants = p.variants ?? [];
    // Unknown stock (null) counts as in stock: Shopify only reports it for tracked items.
    const buyable = variants.filter((v) => v.qty == null || v.qty > 0);
    const handle = p.handle && /^[a-z0-9][a-z0-9-]{0,254}$/i.test(p.handle) ? p.handle : null;
    const url = p.url && /^https:\/\//.test(p.url) ? p.url : handle ? `https://${p.shop_domain}/products/${handle}` : null;
    const price = buyable[0]?.price ?? p.price_min;
    out.set(p.id, {
      id: p.id,
      externalId: p.external_id,
      title: p.title.slice(0, 120),
      url,
      imageUrl: p.image_url && /^https:\/\//.test(p.image_url) ? p.image_url : null,
      price: price == null ? null : Number(price),
      productType: p.product_type,
      variantExternalId: (buyable[0] ?? variants[0])?.id ?? null,
      inStock: !variants.length || buyable.length > 0,
      active: p.status === 'active',
      variantIds: variants.map((v) => v.id),
      skus: variants.map((v) => v.sku).filter((x): x is string => !!x),
    });
  }
  return out;
}

export interface RecommendOptions {
  strategy?: RecStrategy;
  count?: number;
  /** Products to build "bought together" from (e.g. the order that started a journey). Default: their latest orders. */
  seedProductIds?: string[];
  /** Also leave these out (e.g. the product just bought). */
  excludeProductIds?: string[];
  now?: Date;
}

/** Recommendations for one contact (inside the caller's transaction). */
export async function recommendFor(db: Queryable, contactId: string, opts: RecommendOptions = {}): Promise<Recommendation[]> {
  if (!isUuid(contactId)) return [];
  const now = opts.now ?? new Date();
  const count = Math.min(Math.max(opts.count ?? REC_LIMITS.variableSlots, 1), REC_LIMITS.maxCount);
  const bought = await db.query<{ product_id: string; latest: boolean }>(
    `with mine as (
       select oi.product_id, o.placed_at, dense_rank() over (order by o.placed_at desc) as rk
         from orders o join order_items oi on oi.order_id = o.id
        where o.contact_id = $1 and o.cancelled_at is null and not o.is_test and oi.product_id is not null)
     select product_id, bool_or(rk <= 3) as latest from mine group by product_id`,
    [contactId],
  );
  const boughtIds = bought.rows.map((x) => x.product_id);
  const seeds = (opts.seedProductIds?.filter(isUuid) ?? []).length ? opts.seedProductIds!.filter(isUuid) : bought.rows.filter((x) => x.latest).map((x) => x.product_id);
  const candidates: RecCandidate[] = [];

  if (seeds.length) {
    const p = await db.query<{ other: string; lift: string }>(
      `select other_product_id as other, lift::text from product_pairs where product_id = any($1::uuid[]) order by lift desc limit 100`,
      [seeds],
    );
    candidates.push(...mergePairCandidates(p.rows.map((x) => ({ other: x.other, lift: Number(x.lift) }))));
  }
  const viewed = await db.query<{ product_id: string; score: string }>(
    `select aggregate_id as product_id, (count(*) + extract(epoch from max(occurred_at)) / 1e10)::text as score
       from domain_events
      where event_type = 'storefront.product_viewed' and contact_id = $1 and aggregate_id is not null
        and occurred_at > $2::timestamptz - make_interval(days => $3)
      group by aggregate_id order by max(occurred_at) desc limit 30`,
    [contactId, now, BROWSED_DAYS],
  );
  candidates.push(...viewed.rows.map((x) => ({ productId: x.product_id, source: 'browsed' as const, score: Number(x.score) })));
  // Types they care about: from seeds, views and purchases.
  const typeSeeds = [...new Set([...seeds, ...viewed.rows.map((x) => x.product_id), ...boughtIds])].slice(0, 200);
  const best = await db.query<{ product_id: string; n: number; in_type: boolean }>(
    `with types as (select distinct lower(product_type) as t from products where id = any($1::uuid[]) and product_type is not null and product_type <> '')
     select oi.product_id, count(distinct o.id)::int as n,
            bool_or(lower(p.product_type) in (select t from types)) as in_type
       from orders o join order_items oi on oi.order_id = o.id join products p on p.id = oi.product_id
      where o.placed_at > $2::timestamptz - make_interval(days => $3) and o.cancelled_at is null and not o.is_test and oi.unit_price > 0
      group by oi.product_id order by count(distinct o.id) desc limit 60`,
    [typeSeeds, now, BESTSELLER_DAYS],
  );
  for (const b of best.rows) {
    if (b.in_type) candidates.push({ productId: b.product_id, source: 'top_in_category', score: b.n });
    candidates.push({ productId: b.product_id, source: 'bestseller', score: b.n });
  }
  // A new store without sales yet: newest active products.
  if (!best.rows.length) {
    const fresh = await db.query<{ id: string }>(`select id from products where status = 'active' order by created_at desc limit 20`);
    fresh.rows.forEach((x, i) => candidates.push({ productId: x.id, source: 'bestseller', score: -i }));
  }
  const products = await recProducts(db, candidates.map((c) => c.productId));
  return pickRecommendations(candidates, products, {
    strategy: opts.strategy ?? 'auto',
    count,
    exclude: [...boughtIds, ...(opts.excludeProductIds ?? [])],
  });
}

export interface RecPreview {
  contact: { id: string; name: string | null };
  strategy: RecStrategy;
  items: Recommendation[];
  /** How many pairs the nightly job found for this store. */
  pairs: number;
  pairsComputedAt: Date | null;
}

/** "What would this person be shown?" for the contact page and the journey editor. */
export async function previewRecommendations(pool: Pool, actor: Actor, contactId: string, strategy: RecStrategy = 'auto', count = 3): Promise<RecPreview> {
  assertCan(actor.role, 'contacts.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const c = await db.query<{ id: string; first_name: string | null; last_name: string | null }>(
      `select id, first_name, last_name from contacts where id = $1 and deleted_at is null`,
      [isUuid(contactId) ? contactId : null],
    );
    const row = c.rows[0];
    if (!row) throw new Error('Contact not found.');
    const items = await recommendFor(db, row.id, { strategy, count });
    const p = await db.query<{ n: number; at: Date | null }>(`select count(*)::int as n, max(computed_at) as at from product_pairs`);
    return {
      contact: { id: row.id, name: [row.first_name, row.last_name].filter(Boolean).join(' ') || null },
      strategy,
      items,
      pairs: p.rows[0]?.n ?? 0,
      pairsComputedAt: p.rows[0]?.at ?? null,
    };
  });
}

/** Retailer ids of recommended products in a WhatsApp number's Meta catalog (for product lists). */
export async function catalogIdsFor(db: Queryable, channelAccountId: string, productIds: string[]): Promise<string[]> {
  if (!isUuid(channelAccountId) || !productIds.length) return [];
  const cat = await db.query<{ retailer_id: string }>(
    `select retailer_id from catalog_products where channel_account_id = $1 and (availability is null or availability = 'in stock') limit 5000`,
    [channelAccountId],
  );
  if (!cat.rows.length) return [];
  const set = new Set(cat.rows.map((x) => x.retailer_id));
  const products = await recProducts(db, productIds);
  const out: string[] = [];
  for (const id of productIds) {
    const p = products.get(id);
    if (!p) continue;
    const rid = catalogRetailerId({ productExternalId: p.externalId, variantExternalIds: p.variantIds, skus: p.skus }, set);
    if (rid && !out.includes(rid)) out.push(rid);
  }
  return out;
}

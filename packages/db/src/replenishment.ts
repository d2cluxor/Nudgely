import {
  assertCan,
  effectiveInterval,
  istDate,
  learnIntervals,
  reminderStale,
  reorderDates,
  REPLENISH_LIMITS,
  type IntervalSource,
  type WorkspaceRole,
} from '@nudgely/core';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Replenishment reminders (G3). Nightly the worker learns how long each product lasts from
 * repeat purchases. Hourly it creates one reminder per new order line (when an interval is
 * known) and raises `product.reorder_due` for reminders whose day has come, unless the person
 * already reordered, the product is gone or out of stock, or the reminder is long overdue.
 * Journeys with the "Product due for reorder" trigger pick the event up.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export class ReplenishmentError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'ReplenishmentError';
  }
}

export interface ReplenishmentSettings {
  enabled: boolean;
  defaultIntervalDays: number | null;
  typeIntervals: Record<string, number>;
  leadDays: number;
  minPairs: number;
  discountPoolId: string | null;
}

const DEFAULTS: ReplenishmentSettings = { enabled: true, defaultIntervalDays: null, typeIntervals: {}, leadDays: 5, minPairs: 5, discountPoolId: null };

export async function readReplenishmentSettings(db: Queryable): Promise<ReplenishmentSettings> {
  const r = await db.query<{ enabled: boolean; default_interval_days: number | null; type_intervals: Record<string, number>; lead_days: number; min_pairs: number; discount_pool_id: string | null }>(
    `select enabled, default_interval_days, type_intervals, lead_days, min_pairs, discount_pool_id from replenishment_settings limit 1`,
  );
  const x = r.rows[0];
  return x
    ? { enabled: x.enabled, defaultIntervalDays: x.default_interval_days, typeIntervals: x.type_intervals ?? {}, leadDays: x.lead_days, minPairs: x.min_pairs, discountPoolId: x.discount_pool_id }
    : { ...DEFAULTS };
}

export async function getReplenishmentSettings(pool: Pool, actor: Actor): Promise<ReplenishmentSettings> {
  assertCan(actor.role, 'journeys.read');
  return withWorkspace(pool, ctx(actor), readReplenishmentSettings);
}

/** "Shampoo: 45\nHair oil = 60" → { Shampoo: 45, "Hair oil": 60 }. */
export function parseTypeIntervals(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split(/\n|;/)) {
    if (!line.trim()) continue;
    const m = /^\s*(.{1,80}?)\s*[:=]\s*(\d{1,3})\s*(days?)?\s*$/i.exec(line);
    if (!m) throw new ReplenishmentError('invalid', `Write each product type as "Type: days" (problem: "${line.trim().slice(0, 40)}").`);
    const days = Number(m[2]);
    if (days < REPLENISH_LIMITS.minDays || days > REPLENISH_LIMITS.maxDays)
      throw new ReplenishmentError('invalid', `Use ${REPLENISH_LIMITS.minDays} to ${REPLENISH_LIMITS.maxDays} days for "${m[1]}".`);
    out[m[1]!] = days;
  }
  if (Object.keys(out).length > 100) throw new ReplenishmentError('invalid', 'Use at most 100 product types.');
  return out;
}

export async function saveReplenishmentSettings(
  pool: Pool,
  actor: Actor,
  input: { enabled: boolean; defaultIntervalDays: number | null; typeIntervals: string | Record<string, number>; leadDays: number; minPairs: number; discountPoolId: string | null },
): Promise<ReplenishmentSettings> {
  assertCan(actor.role, 'journeys.write');
  const days = (n: number | null, what: string) => {
    if (n == null) return null;
    if (!Number.isInteger(n) || n < REPLENISH_LIMITS.minDays || n > REPLENISH_LIMITS.maxDays)
      throw new ReplenishmentError('invalid', `${what}: use ${REPLENISH_LIMITS.minDays} to ${REPLENISH_LIMITS.maxDays} days.`);
    return n;
  };
  const types = typeof input.typeIntervals === 'string' ? parseTypeIntervals(input.typeIntervals) : input.typeIntervals;
  if (!Number.isInteger(input.leadDays) || input.leadDays < 0 || input.leadDays > 30) throw new ReplenishmentError('invalid', 'Remind 0 to 30 days before they run out.');
  if (!Number.isInteger(input.minPairs) || input.minPairs < 2 || input.minPairs > 100) throw new ReplenishmentError('invalid', 'Learning needs 2 to 100 repeat purchases.');
  const s: ReplenishmentSettings = {
    enabled: input.enabled,
    defaultIntervalDays: days(input.defaultIntervalDays, 'Default'),
    typeIntervals: types,
    leadDays: input.leadDays,
    minPairs: input.minPairs,
    discountPoolId: isUuid(input.discountPoolId) ? input.discountPoolId : null,
  };
  return withWorkspace(pool, ctx(actor), async (db) => {
    if (s.discountPoolId) {
      const p = await db.query(`select 1 from discount_pools where id = $1 and status <> 'error'`, [s.discountPoolId]);
      if (!p.rowCount) throw new ReplenishmentError('invalid', 'That code pool was not found.');
    }
    const before = await readReplenishmentSettings(db);
    await db.query(
      `insert into replenishment_settings (workspace_id, enabled, default_interval_days, type_intervals, lead_days, min_pairs, discount_pool_id, updated_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (workspace_id) do update set enabled = excluded.enabled, default_interval_days = excluded.default_interval_days,
         type_intervals = excluded.type_intervals, lead_days = excluded.lead_days, min_pairs = excluded.min_pairs,
         discount_pool_id = excluded.discount_pool_id, updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, s.enabled, s.defaultIntervalDays, s.typeIntervals, s.leadDays, s.minPairs, s.discountPoolId, actor.userId],
    );
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, before, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'replenishment.settings_updated', 'replenishment_settings', $1, $3, $4)`,
      [actor.workspaceId, actor.userId, before, s],
    );
    return s;
  });
}

export interface ReplenishmentProduct {
  productId: string;
  title: string;
  productType: string | null;
  orders: number;
  ownDays: number | null;
  learnedDays: number | null;
  learnedPairs: number;
  effective: { days: number; source: IntervalSource } | null;
}

/** Products that sold in the last year, with their interval and where it comes from. */
export async function listReplenishmentProducts(pool: Pool, actor: Actor, limit = 100): Promise<ReplenishmentProduct[]> {
  assertCan(actor.role, 'journeys.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const s = await readReplenishmentSettings(db);
    const r = await db.query<{ id: string; title: string; product_type: string | null; orders: number; own: number | null; learned: number | null; pairs: number | null }>(
      `select p.id, p.title, p.product_type, count(distinct oi.order_id)::int as orders,
              pr.interval_days as own, pr.learned_days as learned, pr.learned_pairs as pairs
         from products p
         join order_items oi on oi.product_id = p.id
         join orders o on o.id = oi.order_id and o.placed_at > now() - interval '365 days' and o.cancelled_at is null and not o.is_test
         left join product_replenishment pr on pr.product_id = p.id and pr.variant_id is null
        group by p.id, pr.interval_days, pr.learned_days, pr.learned_pairs
        order by count(distinct oi.order_id) desc limit $1`,
      [Math.min(Math.max(limit, 1), 500)],
    );
    return r.rows.map((x) => ({
      productId: x.id,
      title: x.title,
      productType: x.product_type,
      orders: x.orders,
      ownDays: x.own,
      learnedDays: x.learned,
      learnedPairs: x.pairs ?? 0,
      effective: effectiveInterval({ productDays: x.own, learnedProductDays: x.learned, productType: x.product_type, typeIntervals: s.typeIntervals, defaultDays: s.defaultIntervalDays }),
    }));
  });
}

/** The brand's own interval for a product (null clears it: learned or defaults apply). */
export async function setProductInterval(pool: Pool, actor: Actor, productId: string, days: number | null): Promise<void> {
  assertCan(actor.role, 'journeys.write');
  if (!isUuid(productId)) throw new ReplenishmentError('not_found', 'Product not found.');
  if (days != null && (!Number.isInteger(days) || days < REPLENISH_LIMITS.minDays || days > REPLENISH_LIMITS.maxDays))
    throw new ReplenishmentError('invalid', `Use ${REPLENISH_LIMITS.minDays} to ${REPLENISH_LIMITS.maxDays} days.`);
  await withWorkspace(pool, ctx(actor), async (db) => {
    const p = await db.query(`select 1 from products where id = $1`, [productId]);
    if (!p.rowCount) throw new ReplenishmentError('not_found', 'Product not found.');
    const prev = await db.query<{ interval_days: number | null }>(`select interval_days from product_replenishment where product_id = $1 and variant_id is null`, [productId]);
    await db.query(
      `insert into product_replenishment (workspace_id, product_id, interval_days) values ($1, $2, $3)
       on conflict (workspace_id, product_id, coalesce(variant_id, '00000000-0000-0000-0000-000000000000'::uuid))
       do update set interval_days = excluded.interval_days, updated_at = now()`,
      [actor.workspaceId, productId, days],
    );
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, before, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'replenishment.product_interval_set', 'products', $3, $4, $5)`,
      [actor.workspaceId, actor.userId, productId, { interval_days: prev.rows[0]?.interval_days ?? null }, { interval_days: days }],
    );
  });
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

/** Nightly: learn days-per-unit for products and variants from repeat purchases. */
export async function learnReplenishmentIntervals(pool: Pool, workspaceId: string, now: Date = new Date()): Promise<{ products: number; variants: number }> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const s = await readReplenishmentSettings(db);
    const r = await db.query<{ contact_id: string; product_id: string; variant_id: string | null; at: Date; qty: number }>(
      `select o.contact_id, oi.product_id, oi.variant_id, o.placed_at as at, sum(oi.quantity)::int as qty
         from orders o join order_items oi on oi.order_id = o.id
        where o.contact_id is not null and oi.product_id is not null and o.cancelled_at is null and not o.is_test and oi.unit_price > 0
          and o.placed_at > $1::timestamptz - make_interval(days => 730)
        group by o.id, o.contact_id, oi.product_id, oi.variant_id, o.placed_at`,
      [now],
    );
    const byProduct = new Map<string, { contactId: string; itemId: string; at: Date; quantity: number }>();
    for (const x of r.rows) {
      const k = `${x.contact_id}:${x.product_id}:${x.at.toISOString()}`;
      const cur = byProduct.get(k);
      if (cur) cur.quantity += x.qty;
      else byProduct.set(k, { contactId: x.contact_id, itemId: x.product_id, at: x.at, quantity: x.qty });
    }
    const products = learnIntervals([...byProduct.values()], s.minPairs);
    const variants = learnIntervals(
      r.rows.filter((x) => x.variant_id).map((x) => ({ contactId: x.contact_id, itemId: `${x.product_id}|${x.variant_id}`, at: x.at, quantity: x.qty })),
      s.minPairs,
    );
    // Forget what is no longer learned (too few pairs after cancellations); keep brand values.
    await db.query(`update product_replenishment set learned_days = null, learned_pairs = 0, learned_at = $1 where learned_days is not null`, [now]);
    const rows = [
      ...products.map((p) => ({ product: p.itemId, variant: null as string | null, days: p.days, pairs: p.pairs })),
      ...variants.map((v) => ({ product: v.itemId.split('|')[0]!, variant: v.itemId.split('|')[1]!, days: v.days, pairs: v.pairs })),
    ];
    if (rows.length)
      await db.query(
        `insert into product_replenishment (workspace_id, product_id, variant_id, learned_days, learned_pairs, learned_at)
         select $1, p, v, d, n, $6 from unnest($2::uuid[], $3::uuid[], $4::int[], $5::int[]) as x(p, v, d, n)
         on conflict (workspace_id, product_id, coalesce(variant_id, '00000000-0000-0000-0000-000000000000'::uuid))
         do update set learned_days = excluded.learned_days, learned_pairs = excluded.learned_pairs, learned_at = excluded.learned_at, updated_at = now()`,
        [workspaceId, rows.map((x) => x.product), rows.map((x) => x.variant), rows.map((x) => Math.min(x.days, 730)), rows.map((x) => x.pairs), now],
      );
    return { products: products.length, variants: variants.length };
  });
}

export interface ReorderSweepSummary {
  scheduled: number;
  raised: number;
  skipped: number;
}

/**
 * Hourly: create reminders for order lines from the last few months that have none, then raise
 * the ones that are due. A reminder is raised once (status moves on), so a line is never
 * reminded twice.
 */
export async function runReorderSweep(pool: Pool, workspaceId: string, now: Date = new Date()): Promise<ReorderSweepSummary> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const s = await readReplenishmentSettings(db);
    const sum: ReorderSweepSummary = { scheduled: 0, raised: 0, skipped: 0 };
    if (!s.enabled) return sum;
    sum.scheduled = await scheduleReminders(db, workspaceId, s, now);
    const r = await raiseDue(db, workspaceId, now);
    sum.raised = r.raised;
    sum.skipped = r.skipped;
    return sum;
  });
}

async function scheduleReminders(db: Queryable, workspaceId: string, s: ReplenishmentSettings, now: Date): Promise<number> {
  const lines = await db.query<{
    order_id: string; line_key: string; contact_id: string; product_id: string; variant_id: string | null; quantity: number; placed_at: Date;
    product_type: string | null; own_v: number | null; own_p: number | null; learned_v: number | null; learned_p: number | null;
  }>(
    `select o.id as order_id, coalesce(oi.external_line_id, oi.variant_id::text, oi.product_id::text) as line_key, o.contact_id, oi.product_id,
            oi.variant_id, oi.quantity, o.placed_at, p.product_type,
            rv.interval_days as own_v, rp.interval_days as own_p, rv.learned_days as learned_v, rp.learned_days as learned_p
       from orders o
       join order_items oi on oi.order_id = o.id
       join products p on p.id = oi.product_id
       left join product_replenishment rp on rp.product_id = oi.product_id and rp.variant_id is null
       left join product_replenishment rv on rv.product_id = oi.product_id and rv.variant_id = oi.variant_id
      where o.contact_id is not null and o.cancelled_at is null and not o.is_test and oi.unit_price > 0
        and o.placed_at > $1::timestamptz - make_interval(days => 120)
        and not exists (select 1 from replenishment_reminders r where r.order_id = o.id
                          and r.line_key = coalesce(oi.external_line_id, oi.variant_id::text, oi.product_id::text))
      order by o.placed_at desc limit 2000`,
    [now],
  );
  let n = 0;
  for (const l of lines.rows) {
    const eff = effectiveInterval({
      variantDays: l.own_v, productDays: l.own_p, learnedVariantDays: l.learned_v, learnedProductDays: l.learned_p,
      productType: l.product_type, typeIntervals: s.typeIntervals, defaultDays: s.defaultIntervalDays,
    });
    if (!eff) continue;
    const { runOutOn, remindOn } = reorderDates(l.placed_at, eff.days, l.quantity, s.leadDays);
    if (reminderStale(runOutOn, now)) continue;
    const r = await db.query(
      `insert into replenishment_reminders (workspace_id, order_id, line_key, contact_id, product_id, variant_id, quantity, interval_days, interval_source, run_out_on, remind_on)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) on conflict (workspace_id, order_id, line_key) do nothing`,
      [workspaceId, l.order_id, l.line_key.slice(0, 100), l.contact_id, l.product_id, l.variant_id, Math.min(l.quantity, 1000), eff.days, eff.source, runOutOn, remindOn],
    );
    n += r.rowCount ?? 0;
  }
  return n;
}

async function raiseDue(db: Queryable, workspaceId: string, now: Date): Promise<{ raised: number; skipped: number }> {
  const today = istDate(now);
  const due = await db.query<{
    id: string; order_id: string; contact_id: string; product_id: string; variant_id: string | null; quantity: number; run_out_on: string;
    remind_on: string; placed_at: Date; reordered: boolean; live: boolean; status: string; handle: string | null; title: string;
    image_url: string | null; shop_domain: string; variant_external_id: string | null; in_stock: boolean; order_name: string | null;
  }>(
    `select r.id, r.order_id, r.contact_id, r.product_id, r.variant_id, r.quantity, r.run_out_on::text, r.remind_on::text, o.placed_at,
            exists (select 1 from orders o2 join order_items i2 on i2.order_id = o2.id
                     where o2.contact_id = r.contact_id and o2.placed_at > o.placed_at and o2.cancelled_at is null and not o2.is_test
                       and i2.product_id = r.product_id) as reordered,
            (c.deleted_at is null and c.pseudonymised_at is null) as live,
            p.status, p.handle, p.title, p.image_url, s.shop_domain::text,
            coalesce(v.external_id, (select v2.external_id from product_variants v2 where v2.product_id = p.id
                                      and (v2.inventory_quantity is null or v2.inventory_quantity > 0) order by v2.external_id limit 1)) as variant_external_id,
            (case when v.id is not null then v.inventory_quantity is null or v.inventory_quantity > 0
                  else not exists (select 1 from product_variants v3 where v3.product_id = p.id)
                    or exists (select 1 from product_variants v3 where v3.product_id = p.id and (v3.inventory_quantity is null or v3.inventory_quantity > 0)) end) as in_stock,
            o.order_number as order_name
       from replenishment_reminders r
       join orders o on o.id = r.order_id
       join contacts c on c.id = r.contact_id
       join products p on p.id = r.product_id
       join stores s on s.id = p.store_id
       left join product_variants v on v.id = r.variant_id
      where r.status = 'scheduled' and r.remind_on <= $1::date
      order by r.remind_on limit 500
      for update of r skip locked`,
    [today],
  );
  let raised = 0;
  let skipped = 0;
  for (const r of due.rows) {
    const reason = !r.live
      ? 'contact_gone'
      : r.reordered
        ? 'reordered'
        : r.status !== 'active'
          ? 'product_unavailable'
          : !r.in_stock
            ? 'out_of_stock'
            : reminderStale(r.run_out_on, now)
              ? 'too_late'
              : null;
    if (reason) {
      await db.query(`update replenishment_reminders set status = 'skipped', skip_reason = $2 where id = $1`, [r.id, reason]);
      skipped++;
      continue;
    }
    const handle = r.handle && /^[a-z0-9][a-z0-9-]{0,254}$/i.test(r.handle) ? r.handle : null;
    const payload = {
      reorder_id: r.id,
      product_id: r.product_id,
      product_title: r.title.slice(0, 120),
      product_url: handle ? `https://${r.shop_domain}/products/${handle}` : `https://${r.shop_domain}/`,
      image_url: r.image_url,
      variant_external_id: r.variant_external_id,
      quantity: r.quantity,
      shop_domain: r.shop_domain,
      order_id: r.order_id,
      order_name: r.order_name,
      run_out_on: r.run_out_on,
    };
    await db.query(
      `insert into domain_events (workspace_id, occurred_at, event_type, aggregate_type, aggregate_id, contact_id, payload)
       values ($1, $2, 'product.reorder_due', 'reorder', $3, $4, $5)`,
      [workspaceId, now, r.id, r.contact_id, payload],
    );
    await db.query(`update replenishment_reminders set status = 'raised', raised_at = $2 where id = $1`, [r.id, now]);
    raised++;
  }
  return { raised, skipped };
}

export interface ReorderStats {
  scheduled: number;
  raised30d: number;
  skipped30d: Record<string, number>;
  nextDue: string | null;
}

export async function reorderStats(pool: Pool, actor: Actor): Promise<ReorderStats> {
  assertCan(actor.role, 'journeys.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ scheduled: number; raised: number; next_due: string | null }>(
      `select count(*) filter (where status = 'scheduled')::int as scheduled,
              count(*) filter (where status = 'raised' and raised_at > now() - interval '30 days')::int as raised,
              min(remind_on) filter (where status = 'scheduled')::text as next_due
         from replenishment_reminders`,
    );
    const sk = await db.query<{ reason: string; n: number }>(
      `select skip_reason as reason, count(*)::int as n from replenishment_reminders
        where status = 'skipped' and remind_on > current_date - 30 group by skip_reason`,
    );
    return {
      scheduled: r.rows[0]?.scheduled ?? 0,
      raised30d: r.rows[0]?.raised ?? 0,
      skipped30d: Object.fromEntries(sk.rows.map((x) => [x.reason ?? 'other', x.n])),
      nextDue: r.rows[0]?.next_due ?? null,
    };
  });
}

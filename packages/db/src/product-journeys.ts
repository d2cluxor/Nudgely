import { isBirthdayOn, localDate, parseBirthday, type PriceDrop, type Restock } from '@nudgely/core';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Back in stock, price drop and birthday journeys (BUILD-PLAN B6). A Shopify product update
 * that restocks a variant or cuts its price raises one event per interested customer; a sweep
 * raises a birthday event on the day. Journeys with those triggers do the rest.
 */

/** Most customers told about one product change (the rest are left out, oldest interest first). */
export const PRODUCT_FANOUT_MAX = 2000;
/** How far back a view or an abandoned cart counts as interest. */
export const INTEREST_DAYS = 30;

type Kind = 'back_in_stock' | 'price_drop';
const TRIGGER: Record<Kind, string> = { back_in_stock: 'back_in_stock', price_drop: 'price_drop' };
const EVENT: Record<Kind, string> = { back_in_stock: 'product.back_in_stock', price_drop: 'product.price_dropped' };

export interface Interested {
  contactId: string;
  reason: 'asked' | 'viewed' | 'cart';
  alertId: string | null;
}

/**
 * Who wants to hear about this product: people who asked (product alerts), who viewed it or
 * left it in a cart in the last INTEREST_DAYS days, and who have not bought it since. Asked
 * comes first; each person once.
 */
export async function interestedContacts(db: Queryable, productId: string, productExternalId: string, kind: Kind, limit = PRODUCT_FANOUT_MAX): Promise<Interested[]> {
  const r = await db.query<{ contact_id: string; reason: Interested['reason']; alert_id: string | null }>(
    `with interest as (
       select contact_id, 'asked'::text as reason, id as alert_id, 1 as rank, created_at as at
         from product_alerts where product_id = $1 and kind = $3 and notified_at is null
       union all
       select contact_id, 'viewed', null, 2, occurred_at from domain_events
        where event_type = 'storefront.product_viewed' and aggregate_id = $1 and contact_id is not null
          and occurred_at > now() - make_interval(days => $4)
       union all
       select contact_id, 'cart', null, 2, updated_at from checkouts
        where contact_id is not null and status in ('open', 'abandoned') and updated_at > now() - make_interval(days => $4)
          and line_items @> jsonb_build_array(jsonb_build_object('productExternalId', $2::text))
     ), best as (
       select distinct on (i.contact_id) i.contact_id, i.reason, i.alert_id, i.rank, i.at
         from interest i join contacts c on c.id = i.contact_id
        where c.deleted_at is null and c.pseudonymised_at is null
          -- bought it since: nothing to say (an alert stays open for next time)
          and not exists (select 1 from order_items oi join orders o on o.id = oi.order_id
                           where oi.product_id = $1 and o.contact_id = i.contact_id and o.created_at > i.at and o.cancelled_at is null)
        order by i.contact_id, i.rank, i.at desc
     )
     select contact_id, reason, alert_id from best order by rank, at limit $5`,
    [productId, productExternalId, kind, INTEREST_DAYS, Math.min(Math.max(limit, 1), PRODUCT_FANOUT_MAX)],
  );
  return r.rows.map((x) => ({ contactId: x.contact_id, reason: x.reason, alertId: x.alert_id }));
}

/** Is a journey on this trigger switched on? Nothing is raised otherwise. */
async function journeyOn(db: Queryable, trigger: string): Promise<boolean> {
  return !!(await db.query(`select 1 from journeys where status = 'active' and trigger_type = $1 limit 1`, [trigger])).rowCount;
}

/**
 * Raise back-in-stock and price-drop events for one updated product (inside the Shopify sync
 * transaction). Returns how many customers each one reached.
 */
export async function raiseProductChangeEvents(
  db: Queryable,
  workspaceId: string,
  product: { id: string; externalId: string; status: string },
  changes: { restocked: Restock[]; priceDrops: PriceDrop[] },
): Promise<{ backInStock: number; priceDrop: number }> {
  const out = { backInStock: 0, priceDrop: 0 };
  if (product.status !== 'active') return out;
  const jobs: Array<{ kind: Kind; payload: Record<string, unknown> }> = [];
  const restock = changes.restocked[0];
  if (restock)
    jobs.push({ kind: 'back_in_stock', payload: { variant_external_id: restock.variantExternalId, variant_title: restock.variantTitle, price: restock.price, quantity: restock.quantity } });
  const drop = changes.priceDrops[0];
  if (drop)
    jobs.push({
      kind: 'price_drop',
      payload: { variant_external_id: drop.variantExternalId, variant_title: drop.variantTitle, price: drop.newPrice, old_price: drop.oldPrice, drop_percent: drop.dropPercent },
    });
  for (const job of jobs) {
    if (!(await journeyOn(db, TRIGGER[job.kind]))) continue;
    const people = await interestedContacts(db, product.id, product.externalId, job.kind);
    if (!people.length) continue;
    await db.query(
      `insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload)
       select $1, $2, 'product', $3, x.contact_id, $4::jsonb || jsonb_build_object('reason', x.reason)
         from unnest($5::uuid[], $6::text[]) as x(contact_id, reason)`,
      [workspaceId, EVENT[job.kind], product.id, { ...job.payload, product_id: product.id }, people.map((p) => p.contactId), people.map((p) => p.reason)],
    );
    const alerts = people.map((p) => p.alertId).filter((x): x is string => !!x);
    if (alerts.length) await db.query(`update product_alerts set notified_at = now() where id = any($1::uuid[])`, [alerts]);
    if (job.kind === 'back_in_stock') out.backInStock = people.length;
    else out.priceDrop = people.length;
  }
  return out;
}

// -- product alerts (API) --------------------------------------------------------------------

export class ProductAlertError extends Error {
  constructor(
    readonly code: 'product_not_found' | 'contact_not_found' | 'invalid',
    message: string,
  ) {
    super(message);
    this.name = 'ProductAlertError';
  }
}

/** A customer asks to hear when a product is back (or cheaper). Repeating it is harmless. */
export async function saveProductAlert(
  db: Queryable,
  workspaceId: string,
  input: { contactId: string; productId?: string | null; productExternalId?: string | null; kind: Kind; source: string },
): Promise<{ id: string; productId: string; created: boolean }> {
  const p = await db.query<{ id: string; status: string }>(
    input.productId ? `select id, status from products where id = $1` : `select id, status from products where external_id = $1 order by updated_at desc limit 1`,
    [input.productId ?? input.productExternalId],
  );
  const product = p.rows[0];
  if (!product || product.status === 'deleted') throw new ProductAlertError('product_not_found', 'No synced product with that id.');
  const c = await db.query(`select 1 from contacts where id = $1 and deleted_at is null`, [input.contactId]);
  if (!c.rowCount) throw new ProductAlertError('contact_not_found', 'Contact not found.');
  const r = await db.query<{ id: string }>(
    `insert into product_alerts (workspace_id, contact_id, product_id, kind, source) values ($1, $2, $3, $4, $5)
     on conflict (workspace_id, contact_id, product_id, kind) where notified_at is null do nothing returning id`,
    [workspaceId, input.contactId, product.id, input.kind, input.source.slice(0, 40)],
  );
  if (r.rows[0]) return { id: r.rows[0].id, productId: product.id, created: true };
  const existing = await db.query<{ id: string }>(
    `select id from product_alerts where contact_id = $1 and product_id = $2 and kind = $3 and notified_at is null`,
    [input.contactId, product.id, input.kind],
  );
  return { id: existing.rows[0]!.id, productId: product.id, created: false };
}

// -- birthdays -----------------------------------------------------------------------------

/** Workspaces with a birthday journey switched on, with their time zone. */
export async function workspacesWithBirthdayJourneys(pool: Pool): Promise<Array<{ workspaceId: string; timezone: string }>> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string; out_timezone: string }>(`select * from app.workspaces_with_active_trigger('birthday')`);
    return r.rows.map((x) => ({ workspaceId: x.out_workspace_id, timezone: x.out_timezone }));
  });
}

/**
 * Raise "contact.birthday" for everyone whose birthday is today in the workspace's time zone,
 * once a year. The birthday is the contact attribute "birthday" ("1994-08-21" or "--08-21").
 */
export async function raiseBirthdayEvents(pool: Pool, workspaceId: string, timezone: string, now = new Date(), limit = 5000): Promise<number> {
  const today = localDate(now, timezone);
  const mmdd = (m: number, d: number) => `${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const leap = (today.year % 4 === 0 && today.year % 100 !== 0) || today.year % 400 === 0;
  const days = [mmdd(today.month, today.day)];
  if (!leap && today.month === 2 && today.day === 28) days.push('02-29');
  return withWorkspace(pool, { workspaceId, actorType: 'system' }, async (db) => {
    const r = await db.query<{ id: string; birthday: string }>(
      `select c.id, c.attributes->>'birthday' as birthday from contacts c
        where c.deleted_at is null and c.pseudonymised_at is null
          and right(c.attributes->>'birthday', 5) = any($1::text[])
          and not exists (select 1 from domain_events d where d.event_type = 'contact.birthday' and d.contact_id = c.id
                            and d.payload->>'year' = $2::text and d.occurred_at > now() - interval '2 days')
        limit $3`,
      [days, String(today.year), limit],
    );
    const due = r.rows.filter((x) => {
      const b = parseBirthday(x.birthday);
      return b !== null && isBirthdayOn(b, today);
    });
    if (!due.length) return 0;
    await db.query(
      `insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload)
       select $1, 'contact.birthday', 'contact', x, x, jsonb_build_object('year', $2::int) from unnest($3::uuid[]) x`,
      [workspaceId, today.year, due.map((x) => x.id)],
    );
    return due.length;
  });
}

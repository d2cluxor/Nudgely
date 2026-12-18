import type { Queryable } from './with-workspace';

/**
 * Storefront events (F-11E browse abandonment; spike S-3). The store's pixel posts product
 * views, add-to-cart and checkout starts to ingress (`/storefront/<workspace id>/events`), which
 * drops visitors who declined tracking or cannot be identified and stores the rest as
 * `storefront_pixel` inbound events. Here each one becomes a domain event for the journeys:
 *
 * - Only identified people (F-11E rule 1): a logged-in Shopify customer we already know, or a
 *   visitor carrying the click token of one of our messages from the last 7 days. No
 *   fingerprinting, and an unknown visitor never creates a contact (AC-11E-04).
 * - The product must be one we synced from Shopify and still for sale. Its name and page come
 *   from our copy, never from the event: the pixel is public, so its text is not trusted.
 */
export const STOREFRONT_TOPICS = ['product_viewed', 'product_added_to_cart', 'checkout_started'] as const;
export type StorefrontTopic = (typeof STOREFRONT_TOPICS)[number];

/** How long a message's click token identifies the person who opened it (F-11E edge case). */
export const CLICK_TOKEN_DAYS = 7;

export interface StorefrontPayload {
  id: string;
  name: StorefrontTopic;
  occurred_at: string;
  customer_id?: string | null;
  click_token?: string | null;
  product_id?: string | null;
  consent?: { analytics?: boolean; marketing?: boolean } | null;
}

type Outcome = { status: 'processed' | 'ignored' | 'failed'; note?: string; final?: boolean };

/** "gid://shopify/Customer/123" or "123" → "123"; anything else → null. */
export function shopifyNumericId(raw: unknown, kind: 'Customer' | 'Product'): string | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return String(raw);
  if (typeof raw !== 'string') return null;
  const m = new RegExp(`^(?:gid://shopify/${kind}/)?([1-9][0-9]{0,19})$`).exec(raw.trim());
  return m ? m[1]! : null;
}

async function identify(db: Queryable, p: StorefrontPayload): Promise<string | null> {
  const customer = shopifyNumericId(p.customer_id, 'Customer');
  if (customer) {
    const r = await db.query<{ contact_id: string }>(
      `select i.contact_id from contact_identities i join contacts c on c.id = i.contact_id
        where i.type = 'shopify_customer_id' and i.value = $1 and c.deleted_at is null and c.pseudonymised_at is null limit 1`,
      [customer],
    );
    if (r.rows[0]) return r.rows[0].contact_id;
  }
  if (typeof p.click_token === 'string' && /^[A-Za-z0-9]{10}$/.test(p.click_token)) {
    const r = await db.query<{ contact_id: string }>(
      `select m.contact_id from short_links l
         join messages m on m.id = l.message_id and m.created_at = l.message_created_at
         join contacts c on c.id = m.contact_id
        where l.code = $1 and l.created_at > now() - make_interval(days => $2)
          and c.deleted_at is null and c.pseudonymised_at is null limit 1`,
      [p.click_token, CLICK_TOKEN_DAYS],
    );
    if (r.rows[0]) return r.rows[0].contact_id;
  }
  return null;
}

/** One stored storefront event → a domain event (or a reason it was ignored). */
export async function handleStorefrontEvent(db: Queryable, workspaceId: string, eventId: string, topic: string, payload: unknown): Promise<Outcome> {
  if (!(STOREFRONT_TOPICS as readonly string[]).includes(topic)) return { status: 'ignored', note: 'topic not used' };
  const p = (payload ?? {}) as StorefrontPayload;
  if (p.consent && (p.consent.analytics === false || p.consent.marketing === false)) return { status: 'ignored', note: 'visitor declined tracking' };
  const s = await db.query<{ id: string }>(`select id from stores where uninstalled_at is null order by created_at desc limit 1`);
  const store = s.rows[0];
  if (!store) return { status: 'ignored', note: 'no connected store' };
  const contactId = await identify(db, p);
  if (!contactId) return { status: 'ignored', note: 'unidentified visitor' };
  const at = Number.isNaN(Date.parse(p.occurred_at)) ? new Date() : new Date(Math.min(Date.parse(p.occurred_at), Date.now()));

  let type: string;
  let aggregateType = 'storefront';
  let aggregateId: string | null = null;
  const body: Record<string, unknown> = { storefront_event_id: p.id ?? null };
  if (topic === 'product_viewed') {
    const external = shopifyNumericId(p.product_id, 'Product');
    if (!external) return { status: 'ignored', note: 'no product', final: true };
    const r = await db.query<{ id: string; status: string }>(
      `select id, status from products where store_id = $1 and external_id = $2`,
      [store.id, external],
    );
    const product = r.rows[0];
    if (!product) return { status: 'ignored', note: 'product not synced' };
    if (product.status !== 'active') return { status: 'ignored', note: 'product not for sale' };
    type = 'storefront.product_viewed';
    aggregateType = 'product';
    aggregateId = product.id;
    body.product_id = product.id;
  } else {
    type = topic === 'checkout_started' ? 'storefront.checkout_started' : 'storefront.cart_updated';
  }
  await db.query(
    `insert into domain_events (workspace_id, occurred_at, event_type, aggregate_type, aggregate_id, contact_id, payload, source_event_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [workspaceId, at, type, aggregateType, aggregateId, contactId, body, eventId],
  );
  return { status: 'processed' };
}

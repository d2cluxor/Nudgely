import {
  cartPermalink,
  formatMoney,
  newLinkCode,
  trackedDestination,
  withUtm,
  type EmailProductCard,
  type RecStrategy,
  type Recommendation,
  type SendValues,
} from '@nudgely/core';
import { assignDiscountCode } from './discount-pools';
import { recommendFor } from './recommendations';
import { readReplenishmentSettings } from './replenishment';
import type { Queryable } from './with-workspace';

/**
 * Send-time values from the shop (G2–G4) for one message: the contact's code from a pool, a
 * one-tap reorder link (a Shopify cart permalink behind a tracked short link), and recommended
 * products. Used by campaigns, journeys and email; everything runs in the send's transaction.
 */
export interface CommerceNeeds {
  discount: boolean;
  /** Recommended products wanted (0 = none). */
  recs: number;
  reorder: boolean;
  /** Recommendation links in URL buttons need a short-link code each. */
  recButtons?: boolean;
}

/** A reorder from a journey's context (set by the "Product due for reorder" trigger). */
export interface ReorderContext {
  product_title?: unknown;
  product_url?: unknown;
  variant_external_id?: unknown;
  quantity?: unknown;
  shop_domain?: unknown;
  product_id?: unknown;
}

export interface CommerceInput {
  workspaceId: string;
  contactId: string;
  message: { id: string };
  needs: CommerceNeeds;
  /** Code pool for this send (campaign option, journey step option). */
  poolId?: string | null;
  source: { type: 'campaign' | 'journey'; id: string; nodeId?: string };
  utm: { source: string; medium: string; campaign: string; id: string };
  /** Email tracks every link itself when it renders: links are given raw. */
  channel?: 'whatsapp' | 'email';
  /** https://link domain, for full short links in WhatsApp text (journeys). */
  linkBase?: string | null;
  reorder?: ReorderContext | null;
  recStrategy?: RecStrategy;
  /** Products to seed "bought together" (e.g. the order that started the journey). */
  seedProductIds?: string[];
  excludeProductIds?: string[];
}

export interface CommerceValues {
  values: Pick<SendValues, 'discountCode' | 'reorderUrl' | 'reorderLinkCode' | 'reorderProduct' | 'recs'>;
  recommendations: Recommendation[];
  /** Why something could not be filled (pool empty, no reorder item). */
  problems: string[];
}

const LINK_DAYS = 30;

async function shortLink(db: Queryable, i: CommerceInput, destination: string): Promise<string> {
  const code = newLinkCode();
  await db.query(
    `insert into short_links (workspace_id, code, message_id, message_created_at, destination_url, expires_at, source_type, source_id, node_id)
     select $1, $2, m.id, m.created_at, $3, now() + make_interval(days => $4), $5, $6, $7 from messages m where m.id = $8`,
    [i.workspaceId, code, trackedDestination(destination, i.utm, code), LINK_DAYS, i.source.type, i.source.id, i.source.nodeId ?? null, i.message.id],
  );
  return code;
}

export async function commerceValues(db: Queryable, i: CommerceInput): Promise<CommerceValues> {
  const out: CommerceValues = { values: {}, recommendations: [], problems: [] };
  let code: string | null = null;
  const wantsCode = i.needs.discount || i.needs.reorder;
  let poolId = i.poolId ?? null;
  if (!poolId && i.needs.reorder) poolId = (await readReplenishmentSettings(db)).discountPoolId;
  if (wantsCode && poolId) {
    const a = await assignDiscountCode(db, poolId, i.contactId, { type: i.source.type, id: i.source.id });
    if (a.ok) code = a.code;
    else if (i.needs.discount) out.problems.push(a.reason);
  } else if (i.needs.discount) out.problems.push('no_pool');
  if (code) out.values.discountCode = code;

  if (i.needs.reorder && i.reorder) {
    const r = i.reorder;
    const shop = typeof r.shop_domain === 'string' ? r.shop_domain : '';
    const variant = typeof r.variant_external_id === 'string' ? r.variant_external_id : null;
    const qty = Number(r.quantity) > 0 ? Number(r.quantity) : 1;
    const dest =
      cartPermalink(shop, [{ variantId: variant, quantity: qty }], { discountCode: code }) ??
      (typeof r.product_url === 'string' && /^https:\/\//.test(r.product_url) ? r.product_url : null);
    if (dest && i.channel === 'email') out.values.reorderUrl = dest;
    else if (dest) {
      const linkCode = await shortLink(db, i, dest);
      out.values.reorderLinkCode = linkCode;
      out.values.reorderUrl = i.linkBase ? `${i.linkBase.replace(/\/+$/, '')}/l/${linkCode}` : trackedDestination(dest, i.utm, linkCode);
    } else out.problems.push('no_reorder_item');
    if (typeof r.product_title === 'string') out.values.reorderProduct = r.product_title;
  }

  if (i.needs.recs > 0) {
    const recs = await recommendFor(db, i.contactId, {
      strategy: i.recStrategy ?? 'auto',
      count: i.needs.recs,
      seedProductIds: i.seedProductIds,
      excludeProductIds: [...(i.excludeProductIds ?? []), ...(typeof i.reorder?.product_id === 'string' ? [i.reorder.product_id] : [])],
    });
    out.recommendations = recs;
    const slots: NonNullable<SendValues['recs']> = [];
    for (const [n, r] of recs.entries()) {
      const url = r.url && i.channel === 'email' ? r.url : r.url ? withUtm(r.url, { source: i.utm.source, medium: i.utm.medium, campaign: i.utm.campaign, content: `rec_${n + 1}` }) : null;
      slots.push({ title: r.title, url, linkCode: i.needs.recButtons && r.url ? await shortLink(db, i, r.url) : null });
    }
    out.values.recs = slots;
    if (recs.length < i.needs.recs) out.problems.push('few_recommendations');
  }
  return out;
}

/** Recommendations as email product cards. */
export function emailCards(recs: Recommendation[], currency = 'INR'): EmailProductCard[] {
  return recs.map((r) => ({
    title: r.title,
    url: r.url,
    imageUrl: r.imageUrl,
    price: r.price == null ? null : formatMoney(r.price, currency).replace(/\.00$/, ''),
  }));
}

/** EmailValues from commerce values (rec_N_title/url, discount_code, reorder_url). */
export function emailCommerceFields(v: CommerceValues['values']): Record<string, string | null> {
  const out: Record<string, string | null> = {
    discount_code: v.discountCode ?? null,
    reorder_url: v.reorderUrl ?? null,
    reorder_product: v.reorderProduct ?? null,
  };
  (v.recs ?? []).slice(0, 3).forEach((r, i) => {
    out[`rec_${i + 1}_title`] = r.title;
    out[`rec_${i + 1}_url`] = r.url;
  });
  return out;
}

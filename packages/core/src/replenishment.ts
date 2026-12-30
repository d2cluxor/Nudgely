/**
 * Replenishment reminders (G3). How long one unit of a product lasts: the brand's own number
 * for the product, else learned from repeat purchases (the median gap between two orders of the
 * same product by the same customer, divided by the quantity bought, once there are enough
 * pairs), else the brand's number for the product type, else the brand's default. A reminder
 * goes `leadDays` before the predicted run-out, once per order line, and is skipped when the
 * customer has already reordered. The reorder link is a Shopify cart permalink.
 */

export type IntervalSource = 'product' | 'learned' | 'type' | 'default';

export const REPLENISH_LIMITS = {
  minDays: 3,
  maxDays: 365,
  /** Repeat gaps shorter than this are split orders, not a reorder. */
  minGapDays: 2,
  /** Gaps longer than this say nothing about how long the product lasts. */
  maxGapDays: 400,
  /** Units per line counted at most (bulk orders would push the date out absurdly). */
  maxQuantity: 6,
  /** Reminders are created for orders up to this old. */
  lookbackDays: 400,
} as const;

const DAY = 86_400_000;

export function median(values: number[]): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
}

export interface Purchase {
  contactId: string;
  /** Product or variant id: what is being learned. */
  itemId: string;
  at: Date;
  quantity: number;
}

export interface LearnedInterval {
  itemId: string;
  /** Days one unit lasts (rounded). */
  days: number;
  pairs: number;
}

/**
 * Median days-per-unit between consecutive purchases of the same item by the same customer.
 * Each gap is divided by the quantity of the earlier purchase (two bottles last twice as long).
 * Items with fewer than `minPairs` gaps are left out (they fall back to type or default).
 */
export function learnIntervals(purchases: Purchase[], minPairs: number): LearnedInterval[] {
  const byKey = new Map<string, Purchase[]>();
  for (const p of purchases) {
    const k = `${p.itemId}\u0000${p.contactId}`;
    const list = byKey.get(k);
    if (list) list.push(p);
    else byKey.set(k, [p]);
  }
  const gaps = new Map<string, number[]>();
  for (const list of byKey.values()) {
    list.sort((a, b) => a.at.getTime() - b.at.getTime());
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1]!;
      const days = (list[i]!.at.getTime() - prev.at.getTime()) / DAY;
      if (days < REPLENISH_LIMITS.minGapDays || days > REPLENISH_LIMITS.maxGapDays) continue;
      const qty = Math.min(Math.max(prev.quantity, 1), REPLENISH_LIMITS.maxQuantity);
      const g = gaps.get(prev.itemId);
      if (g) g.push(days / qty);
      else gaps.set(prev.itemId, [days / qty]);
    }
  }
  const out: LearnedInterval[] = [];
  for (const [itemId, g] of gaps) {
    if (g.length < Math.max(minPairs, 1)) continue;
    const m = median(g)!;
    out.push({ itemId, days: Math.max(1, Math.round(m)), pairs: g.length });
  }
  return out.sort((a, b) => a.itemId.localeCompare(b.itemId));
}

export interface IntervalInputs {
  /** The brand's own interval for this variant, then for the product. */
  variantDays?: number | null;
  productDays?: number | null;
  /** Learned for the variant, then for the product. */
  learnedVariantDays?: number | null;
  learnedProductDays?: number | null;
  productType?: string | null;
  typeIntervals?: Record<string, number>;
  defaultDays?: number | null;
}

/** The interval to use and where it came from; null when nothing applies (no reminder). */
export function effectiveInterval(
  i: IntervalInputs,
): { days: number; source: IntervalSource } | null {
  const ok = (n: number | null | undefined): n is number =>
    typeof n === 'number' && Number.isFinite(n) && n >= 1 && n <= 730;
  if (ok(i.variantDays)) return { days: Math.round(i.variantDays), source: 'product' };
  if (ok(i.productDays)) return { days: Math.round(i.productDays), source: 'product' };
  if (ok(i.learnedVariantDays))
    return { days: Math.round(i.learnedVariantDays), source: 'learned' };
  if (ok(i.learnedProductDays))
    return { days: Math.round(i.learnedProductDays), source: 'learned' };
  const type = i.productType?.trim().toLowerCase();
  if (type && i.typeIntervals) {
    for (const [k, v] of Object.entries(i.typeIntervals))
      if (k.trim().toLowerCase() === type && ok(v)) return { days: Math.round(v), source: 'type' };
  }
  if (ok(i.defaultDays)) return { days: Math.round(i.defaultDays), source: 'default' };
  return null;
}

/** "YYYY-MM-DD" in India time. */
export function istDate(d: Date): string {
  return new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

function addDays(ymd: string, days: number): string {
  const t = Date.parse(`${ymd}T00:00:00Z`) + days * DAY;
  return new Date(t).toISOString().slice(0, 10);
}

/**
 * When one order line runs out and when to remind: run-out = order day + interval × quantity
 * (quantity capped), remind = run-out − lead days, never before the day after the order.
 */
export function reorderDates(
  orderedAt: Date,
  intervalDays: number,
  quantity: number,
  leadDays: number,
): { runOutOn: string; remindOn: string } {
  const qty = Math.min(Math.max(Math.trunc(quantity) || 1, 1), REPLENISH_LIMITS.maxQuantity);
  const day = istDate(orderedAt);
  const runOutOn = addDays(day, Math.round(intervalDays * qty));
  const lead = Math.max(0, Math.min(Math.trunc(leadDays), 30));
  let remindOn = addDays(runOutOn, -lead);
  const earliest = addDays(day, 1);
  if (remindOn < earliest) remindOn = earliest;
  return { runOutOn, remindOn };
}

/** Is a scheduled reminder due today (India time)? */
export function reorderReminderDue(remindOn: string, now: Date = new Date()): boolean {
  return remindOn <= istDate(now);
}

/**
 * A reminder that comes up long after its date (store connected late, worker down) is not sent:
 * the customer has most likely bought elsewhere by then.
 */
export const STALE_REMINDER_DAYS = 14;
export function reminderStale(runOutOn: string, now: Date = new Date()): boolean {
  return addDays(runOutOn, STALE_REMINDER_DAYS) < istDate(now);
}

// ---------------------------------------------------------------------------
// One-tap reorder: Shopify cart permalinks
// ---------------------------------------------------------------------------

/** Numeric Shopify id from "123" or a GID. */
export function numericShopifyId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const m = /^(?:gid:\/\/shopify\/[A-Za-z]+\/)?([1-9][0-9]{0,19})$/.exec(raw.trim());
  return m ? m[1]! : null;
}

/**
 * https://{shop}/cart/{variant}:{qty}[,{variant}:{qty}]?discount=CODE — opens checkout with the
 * items in the cart and the code applied. `checkout` false lands on the cart page instead
 * (storefront=true). Null when no item has a usable variant id or the shop domain is bad.
 */
export function cartPermalink(
  shopDomain: string,
  items: Array<{ variantId: string | null; quantity: number }>,
  opts: { discountCode?: string | null; checkout?: boolean } = {},
): string | null {
  const host = shopDomain.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9.-]{1,250}\.[a-z]{2,}$/.test(host)) return null;
  const parts: string[] = [];
  for (const i of items.slice(0, 20)) {
    const id = numericShopifyId(i.variantId);
    const qty = Math.min(Math.max(Math.trunc(i.quantity) || 1, 1), 99);
    if (id) parts.push(`${id}:${qty}`);
  }
  if (!parts.length) return null;
  const q = new URLSearchParams();
  const code = opts.discountCode?.trim();
  if (code && /^[A-Za-z0-9-]{3,40}$/.test(code)) q.set('discount', code);
  if (opts.checkout === false) q.set('storefront', 'true');
  const qs = q.toString();
  return `https://${host}/cart/${parts.join(',')}${qs ? `?${qs}` : ''}`;
}

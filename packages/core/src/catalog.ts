/**
 * WhatsApp catalog (BUILD-PLAN B4): products from the brand's Meta catalog, the carts customers
 * send back, and how they read in the inbox. Limits and shapes follow Meta's catalog docs
 * (share-products, multi-product, single-product and catalog messages; order webhook).
 */

export const CATALOG_LIMITS = {
  /** Products in one multi-product message. */
  listProductsMax: 30,
  listSectionsMax: 10,
  sectionTitleMax: 24,
  headerMax: 60,
  bodyMax: 1024,
  footerMax: 60,
  retailerIdMax: 100,
} as const;

export interface CatalogProduct {
  /** The brand's own SKU id in the catalog (Meta: retailer_id). Sending uses this. */
  retailerId: string;
  name: string;
  /** As Meta formats it, e.g. "₹499.00". */
  priceText: string | null;
  currency: string | null;
  imageUrl: string | null;
  url: string | null;
  availability: string | null;
}

const str = (v: unknown, max = 500): string | null =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
const httpsOrNull = (v: unknown): string | null => {
  const s = str(v, 2000);
  if (!s) return null;
  try {
    return new URL(s).protocol === 'https:' ? s : null;
  } catch {
    return null;
  }
};

/** One product from GET /{catalog-id}/products, or null when it cannot be sent (no retailer id). */
export function parseMetaProduct(raw: unknown): CatalogProduct | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const retailerId = str(o.retailer_id, CATALOG_LIMITS.retailerIdMax);
  if (!retailerId) return null;
  return {
    retailerId,
    name: str(o.name, 200) ?? retailerId,
    priceText: str(o.price, 40),
    currency: str(o.currency, 3)?.toUpperCase() ?? null,
    imageUrl: httpsOrNull(o.image_url),
    url: httpsOrNull(o.url),
    availability: str(o.availability, 40),
  };
}

export interface CartItem {
  retailerId: string;
  quantity: number;
  /** Price of one, in the currency's main unit (Meta sends item_price as a number). */
  itemPrice: number | null;
  currency: string | null;
}
export interface InboundOrder {
  catalogId: string | null;
  /** The note the customer typed with the cart. */
  text: string | null;
  items: CartItem[];
}

/** The `order` object of an inbound WhatsApp message (a cart sent from the catalog). */
export function parseWhatsAppOrder(raw: unknown): InboundOrder | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const list = Array.isArray(o.product_items) ? o.product_items : [];
  const items: CartItem[] = [];
  for (const x of list.slice(0, 100)) {
    if (!x || typeof x !== 'object') continue;
    const i = x as Record<string, unknown>;
    const retailerId = str(i.product_retailer_id, CATALOG_LIMITS.retailerIdMax);
    const quantity = Math.trunc(Number(i.quantity));
    if (!retailerId || !Number.isFinite(quantity) || quantity < 1 || quantity > 10000) continue;
    const price = Number(i.item_price);
    items.push({
      retailerId,
      quantity,
      itemPrice: Number.isFinite(price) && price >= 0 ? price : null,
      currency: str(i.currency, 3)?.toUpperCase() ?? null,
    });
  }
  if (!items.length) return null;
  return { catalogId: str(o.catalog_id, 100), text: str(o.text, 1000), items };
}

/** Item count and total (null when a price is missing or currencies differ). */
export function cartTotal(items: CartItem[]): {
  count: number;
  total: number | null;
  currency: string | null;
} {
  const count = items.reduce((n, i) => n + i.quantity, 0);
  const currencies = new Set(items.map((i) => i.currency));
  if (items.some((i) => i.itemPrice === null) || currencies.size !== 1)
    return { count, total: null, currency: null };
  const total = Math.round(items.reduce((s, i) => s + i.itemPrice! * i.quantity, 0) * 100) / 100;
  return { count, total, currency: [...currencies][0] ?? null };
}

export function formatMoney(amount: number, currency: string | null): string {
  try {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: currency ?? 'INR',
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${currency ?? ''} ${amount.toFixed(2)}`.trim();
  }
}

/** One line for chat lists, AI history and search, e.g. "🛒 Cart: 3 items, ₹1,497". */
export function orderSummary(order: InboundOrder): string {
  const t = cartTotal(order.items);
  const items = `${t.count} ${t.count === 1 ? 'item' : 'items'}`;
  const money = t.total !== null ? `, ${formatMoney(t.total, t.currency)}` : '';
  return `🛒 Cart: ${items}${money}${order.text ? ` · “${order.text.slice(0, 120)}”` : ''}`;
}

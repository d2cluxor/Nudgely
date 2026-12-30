/**
 * Product recommendations (G4). Pure scoring and selection:
 * - bought together: pairs of products in the same order, scored by lift
 *   P(a,b) / (P(a)·P(b)) with a minimum number of shared orders (raw counts would make
 *   bestsellers pair with everything);
 * - browsed: products the person looked at recently (storefront pixel);
 * - top in category: bestsellers of the same product type, then store bestsellers.
 * Out-of-stock, unpublished and already-bought products, and the product just bought, are left
 * out. Free lines (gifts, samples) are dropped before scoring, or they pair with everything.
 */

export const REC_LIMITS = {
  /** Orders older than this are not used for pairs. */
  windowDays: 180,
  /** Shared orders a pair needs. */
  minSupport: 3,
  /** Pairs kept per product. */
  pairsPerProduct: 20,
  /** Products in one recommendation. */
  maxCount: 10,
  /** Products named in template variables ({{rec_1_title}} … {{rec_3_title}}). */
  variableSlots: 3,
  /** Orders with more distinct products than this are skipped (wholesale, test orders). */
  maxProductsPerOrder: 30,
} as const;

export interface ScoredPair {
  a: string;
  b: string;
  coOrders: number;
  lift: number;
}

/**
 * Pairs from orders (each order = the product ids in it). Both directions are returned. Lift is
 * rounded to 3 places; pairs below `minSupport` shared orders are dropped; each product keeps
 * its best `perProduct` partners.
 */
export function scorePairs(
  orders: string[][],
  opts: { minSupport?: number; perProduct?: number } = {},
): ScoredPair[] {
  const minSupport = Math.max(opts.minSupport ?? REC_LIMITS.minSupport, 1);
  const perProduct = Math.max(opts.perProduct ?? REC_LIMITS.pairsPerProduct, 1);
  const single = new Map<string, number>();
  const pair = new Map<string, number>();
  let n = 0;
  for (const raw of orders) {
    const items = [...new Set(raw)].sort();
    if (!items.length || items.length > REC_LIMITS.maxProductsPerOrder) continue;
    n++;
    for (const a of items) single.set(a, (single.get(a) ?? 0) + 1);
    for (let i = 0; i < items.length; i++)
      for (let j = i + 1; j < items.length; j++) {
        const k = `${items[i]}\u0000${items[j]}`;
        pair.set(k, (pair.get(k) ?? 0) + 1);
      }
  }
  const all: ScoredPair[] = [];
  for (const [k, co] of pair) {
    if (co < minSupport) continue;
    const [a, b] = k.split('\u0000') as [string, string];
    const lift = (co * n) / (single.get(a)! * single.get(b)!);
    const l = Math.round(lift * 1000) / 1000;
    all.push({ a, b, coOrders: co, lift: l }, { a: b, b: a, coOrders: co, lift: l });
  }
  all.sort(
    (x, y) =>
      x.a.localeCompare(y.a) ||
      y.lift - x.lift ||
      y.coOrders - x.coOrders ||
      x.b.localeCompare(y.b),
  );
  const out: ScoredPair[] = [];
  let cur = '';
  let kept = 0;
  for (const p of all) {
    if (p.a !== cur) {
      cur = p.a;
      kept = 0;
    }
    if (kept++ < perProduct) out.push(p);
  }
  return out;
}

export type RecSource = 'bought_together' | 'browsed' | 'top_in_category' | 'bestseller';
export const REC_STRATEGIES = ['auto', 'bought_together', 'browsed', 'top_in_category'] as const;
export type RecStrategy = (typeof REC_STRATEGIES)[number];

export const REC_STRATEGY_LABELS: Record<RecStrategy, string> = {
  auto: 'Best match (bought together, then browsed, then bestsellers)',
  bought_together: 'Often bought together',
  browsed: 'They looked at it recently',
  top_in_category: 'Top sellers in the same category',
};

export interface RecProduct {
  id: string;
  title: string;
  url: string | null;
  imageUrl: string | null;
  price: number | null;
  productType: string | null;
  /** Shopify variant id to add to a cart (first variant in stock). */
  variantExternalId: string | null;
  inStock: boolean;
  active: boolean;
}

export interface RecCandidate {
  productId: string;
  source: RecSource;
  score: number;
}

export interface Recommendation extends RecProduct {
  source: RecSource;
}

/**
 * Picks up to `count` products from candidate lists in strategy order. Excluded: products in
 * `exclude` (already bought, just bought), unknown ones, out of stock or not active. A product
 * appears once, with the first source that offered it.
 */
export function pickRecommendations(
  candidates: RecCandidate[],
  products: ReadonlyMap<string, RecProduct>,
  opts: { strategy?: RecStrategy; count?: number; exclude?: Iterable<string> } = {},
): Recommendation[] {
  const count = Math.min(Math.max(opts.count ?? REC_LIMITS.variableSlots, 1), REC_LIMITS.maxCount);
  const exclude = new Set(opts.exclude ?? []);
  const order: Record<RecStrategy, RecSource[]> = {
    auto: ['bought_together', 'browsed', 'top_in_category', 'bestseller'],
    bought_together: ['bought_together', 'top_in_category', 'bestseller'],
    browsed: ['browsed', 'top_in_category', 'bestseller'],
    top_in_category: ['top_in_category', 'bestseller'],
  };
  const sources = order[opts.strategy ?? 'auto'];
  const out: Recommendation[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const list = candidates
      .filter((c) => c.source === source)
      .sort((a, b) => b.score - a.score || a.productId.localeCompare(b.productId));
    for (const c of list) {
      if (out.length >= count) return out;
      if (seen.has(c.productId) || exclude.has(c.productId)) continue;
      const p = products.get(c.productId);
      if (!p || !p.active || !p.inStock) continue;
      seen.add(c.productId);
      out.push({ ...p, source });
    }
  }
  return out;
}

/** Combine pair scores from several seed products (e.g. a basket): best lift per partner. */
export function mergePairCandidates(pairs: Array<{ other: string; lift: number }>): RecCandidate[] {
  const best = new Map<string, number>();
  for (const p of pairs) best.set(p.other, Math.max(best.get(p.other) ?? 0, p.lift));
  return [...best].map(([productId, score]) => ({ productId, source: 'bought_together', score }));
}

/**
 * A product's id in the brand's Meta catalog. Shopify's Facebook channel uses
 * "shopify_<CC>_<product>_<variant>"; other feeds use the variant id or SKU. Returns the first
 * catalog retailer id that matches, or null.
 */
export function catalogRetailerId(
  p: { productExternalId: string | null; variantExternalIds: string[]; skus: string[] },
  catalog: ReadonlySet<string>,
): string | null {
  for (const v of p.variantExternalIds) if (catalog.has(v)) return v;
  for (const s of p.skus) if (s && catalog.has(s)) return s;
  if (p.productExternalId) {
    for (const id of catalog) {
      const m = /^shopify_[A-Z]{2}_(\d+)_(\d+)$/.exec(id);
      if (
        m &&
        m[1] === p.productExternalId &&
        (!p.variantExternalIds.length || p.variantExternalIds.includes(m[2]!))
      )
        return id;
    }
    if (catalog.has(p.productExternalId)) return p.productExternalId;
  }
  return null;
}

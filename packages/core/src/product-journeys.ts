/**
 * B6 journeys: back in stock, price drop and birthday. Pure helpers; the database side is in
 * packages/db/src/product-journeys.ts.
 */

export interface VariantState {
  externalId: string;
  title: string | null;
  price: number | null;
  inventoryQuantity: number | null;
}

export interface Restock {
  variantExternalId: string;
  variantTitle: string | null;
  price: number | null;
  quantity: number;
}

export interface PriceDrop {
  variantExternalId: string;
  variantTitle: string | null;
  oldPrice: number;
  newPrice: number;
  /** Whole percent, rounded down. */
  dropPercent: number;
}

/** Smallest drop worth telling customers about (playbook filters can ask for more). */
export const MIN_PRICE_DROP_PERCENT = 5;

/**
 * Compare a product's variants before and after a Shopify update. A variant is restocked when
 * it had no stock (0 or less) and now has some; untracked stock (null) never counts. A price
 * drop is a fall of at least MIN_PRICE_DROP_PERCENT. New variants count for neither.
 */
export function variantChanges(
  before: VariantState[],
  after: VariantState[],
): { restocked: Restock[]; priceDrops: PriceDrop[] } {
  const old = new Map(before.map((v) => [v.externalId, v]));
  const restocked: Restock[] = [];
  const priceDrops: PriceDrop[] = [];
  for (const v of after) {
    const o = old.get(v.externalId);
    if (!o) continue;
    if (
      o.inventoryQuantity !== null &&
      v.inventoryQuantity !== null &&
      o.inventoryQuantity <= 0 &&
      v.inventoryQuantity > 0
    )
      restocked.push({
        variantExternalId: v.externalId,
        variantTitle: v.title,
        price: v.price,
        quantity: v.inventoryQuantity,
      });
    if (o.price !== null && v.price !== null && o.price > 0 && v.price < o.price) {
      const dropPercent = Math.floor(((o.price - v.price) / o.price) * 100 + 1e-9);
      if (dropPercent >= MIN_PRICE_DROP_PERCENT)
        priceDrops.push({
          variantExternalId: v.externalId,
          variantTitle: v.title,
          oldPrice: o.price,
          newPrice: v.price,
          dropPercent,
        });
    }
  }
  // The biggest drop speaks for the product.
  priceDrops.sort((a, b) => b.dropPercent - a.dropPercent);
  return { restocked, priceDrops };
}

export interface Birthday {
  month: number;
  day: number;
  year: number | null;
}

const DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * A birthday as stored in the contact attribute "birthday": "1994-08-21", "--08-21" or
 * "08-21" (month first, as ISO 8601). Day-first forms like 21/08 are refused: they are
 * ambiguous next to US-style dates.
 */
export function parseBirthday(raw: unknown): Birthday | null {
  if (typeof raw !== 'string') return null;
  const m = /^(?:(\d{4})-|--)?(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const year = m[1] ? Number(m[1]) : null;
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > DAYS[month - 1]!) return null;
  if (year !== null) {
    const now = new Date().getUTCFullYear();
    if (year < 1900 || year > now) return null;
    if (month === 2 && day === 29 && !isLeap(year)) return null;
  }
  return { month, day, year };
}

export const formatBirthday = (b: Birthday): string =>
  `${b.year ? `${b.year}-` : '--'}${String(b.month).padStart(2, '0')}-${String(b.day).padStart(2, '0')}`;

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/** The calendar date in a time zone, e.g. Asia/Kolkata. */
export function localDate(
  at: Date,
  timeZone: string,
): { year: number; month: number; day: number } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(at);
  } catch {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(at);
  }
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { year: get('year'), month: get('month'), day: get('day') };
}

/** Is it their birthday on this date? 29 February is celebrated on 28 February in other years. */
export function isBirthdayOn(
  b: Birthday,
  date: { year: number; month: number; day: number },
): boolean {
  if (b.month === 2 && b.day === 29 && !isLeap(date.year))
    return date.month === 2 && date.day === 28;
  return b.month === date.month && b.day === date.day;
}

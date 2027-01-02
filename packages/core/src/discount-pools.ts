/**
 * Unique discount codes (G2). A "code pool" is one Shopify discount (an amount-off code
 * discount made with discountCodeBasicCreate) holding many single-use codes, added in batches
 * with discountRedeemCodeBulkAdd. Each contact gets one code from the pool at send time; the
 * same contact always gets the same code. Pure helpers: the brand's settings, code generation,
 * when to top up, the GraphQL documents and inputs, and reading codes off an order.
 */

export type DiscountValueType = 'percentage' | 'fixed_amount';

export interface DiscountPoolSpec {
  name: string;
  /** The discount's title in Shopify admin (customers may see it at checkout). */
  title: string;
  /** Codes start with this, e.g. "GLOW" → GLOW-7KQ2M9XA (at most 15 characters in all). */
  prefix: string;
  valueType: DiscountValueType;
  /** Percent (1–100) or rupees off. */
  value: number;
  /** Minimum order subtotal in rupees, or null. */
  minSubtotal: number | null;
  appliesTo: 'all' | 'collections';
  /** Shopify collection GIDs (gid://shopify/Collection/123) when appliesTo = collections. */
  collectionIds: string[];
  oncePerCustomer: boolean;
  startsAt: Date;
  endsAt: Date | null;
  /** Codes to keep ready; topped up when fewer than lowWater are free. */
  targetSize: number;
  lowWater: number;
}

export const POOL_LIMITS = {
  /** Codes per discountRedeemCodeBulkAdd call (Shopify allows 250; we stay at 100). */
  batchSize: 100,
  /** Batches started in one worker pass. */
  batchesPerPass: 5,
  targetMin: 100,
  targetMax: 20_000,
  lowWaterMin: 10,
  lowWaterMax: 5_000,
  /** Random part of each code. */
  codeLength: 8,
} as const;

/** No 0/O, 1/I/L: codes are read aloud and typed from a phone. */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export class DiscountPoolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DiscountPoolInputError';
  }
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[₹,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
};

/** "123", "gid://shopify/Collection/123" → the GID; anything else → null. */
export function collectionGid(raw: string): string | null {
  const m = /^(?:gid:\/\/shopify\/Collection\/)?([1-9][0-9]{0,19})$/.exec(raw.trim());
  return m ? `gid://shopify/Collection/${m[1]}` : null;
}

/** The brand's form → a checked spec. Throws DiscountPoolInputError with a plain-words reason. */
export function parsePoolSpec(
  raw: Record<string, unknown>,
  now: Date = new Date(),
): DiscountPoolSpec {
  const text = (k: string, max: number) =>
    typeof raw[k] === 'string' ? (raw[k] as string).trim().slice(0, max) : '';
  const name = text('name', 80);
  if (!name) throw new DiscountPoolInputError('Give the offer a name.');
  const title = text('title', 255) || name;
  const prefix = text('prefix', 20)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  // WhatsApp copy-code buttons take at most 15 characters: prefix (≤ 6) + "-" + 8.
  if (prefix.length < 2 || prefix.length > 6)
    throw new DiscountPoolInputError('The code prefix needs 2 to 6 letters or numbers.');
  const valueType = raw.valueType === 'fixed_amount' ? 'fixed_amount' : 'percentage';
  const value = num(raw.value);
  if (value === null || value <= 0) throw new DiscountPoolInputError('Enter the discount amount.');
  if (valueType === 'percentage' && (value > 100 || !Number.isInteger(value)))
    throw new DiscountPoolInputError('A percentage discount must be a whole number from 1 to 100.');
  if (valueType === 'fixed_amount' && value > 1_000_000)
    throw new DiscountPoolInputError('That amount is too large.');
  const minSubtotal = num(raw.minSubtotal);
  if (minSubtotal !== null && minSubtotal <= 0)
    throw new DiscountPoolInputError('The minimum order must be more than ₹0, or left empty.');
  const appliesTo = raw.appliesTo === 'collections' ? 'collections' : 'all';
  const rawCollections = Array.isArray(raw.collectionIds)
    ? (raw.collectionIds as unknown[]).map(String)
    : typeof raw.collectionIds === 'string'
      ? raw.collectionIds.split(/[\s,]+/)
      : [];
  const collectionIds: string[] = [];
  for (const c of rawCollections.filter((x) => x.trim())) {
    const gid = collectionGid(c);
    if (!gid)
      throw new DiscountPoolInputError(`"${c.slice(0, 40)}" is not a Shopify collection id.`);
    if (!collectionIds.includes(gid)) collectionIds.push(gid);
  }
  if (appliesTo === 'collections' && !collectionIds.length)
    throw new DiscountPoolInputError(
      'Add at least one collection id, or apply the discount to everything.',
    );
  if (collectionIds.length > 50) throw new DiscountPoolInputError('Use at most 50 collections.');
  const date = (k: string): Date | null => {
    const v = raw[k];
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
    if (typeof v !== 'string' || !v.trim()) return null;
    const d = new Date(v.length === 10 ? `${v}T23:59:59+05:30` : v);
    if (Number.isNaN(d.getTime())) throw new DiscountPoolInputError('Enter a valid date.');
    return d;
  };
  const startsAt = date('startsAt') ?? now;
  const endsAt = date('endsAt');
  if (endsAt && endsAt.getTime() <= Math.max(startsAt.getTime(), now.getTime()))
    throw new DiscountPoolInputError('The end date must be in the future.');
  const targetSize = Math.round(num(raw.targetSize) ?? 500);
  if (targetSize < POOL_LIMITS.targetMin || targetSize > POOL_LIMITS.targetMax)
    throw new DiscountPoolInputError(
      `Keep between ${POOL_LIMITS.targetMin} and ${POOL_LIMITS.targetMax.toLocaleString('en-IN')} codes ready.`,
    );
  const lowWater = Math.round(
    num(raw.lowWater) ?? Math.max(POOL_LIMITS.lowWaterMin, Math.floor(targetSize / 5)),
  );
  if (lowWater < POOL_LIMITS.lowWaterMin || lowWater >= targetSize)
    throw new DiscountPoolInputError('The top-up level must be smaller than the pool size.');
  return {
    name,
    title,
    prefix,
    valueType,
    value,
    minSubtotal,
    appliesTo,
    collectionIds: appliesTo === 'collections' ? collectionIds : [],
    oncePerCustomer: raw.oncePerCustomer !== false && raw.oncePerCustomer !== 'false',
    startsAt,
    endsAt,
    targetSize,
    lowWater,
  };
}

/** "20% off, orders over ₹999, until 31 Jan" — for lists and the campaign picker. */
export function describePool(
  p: Pick<DiscountPoolSpec, 'valueType' | 'value' | 'minSubtotal' | 'appliesTo' | 'endsAt'>,
): string {
  const parts = [
    p.valueType === 'percentage'
      ? `${p.value}% off`
      : `₹${p.value.toLocaleString('en-IN', { maximumFractionDigits: 2 })} off`,
  ];
  if (p.appliesTo === 'collections') parts.push('selected collections');
  if (p.minSubtotal) parts.push(`orders over ₹${p.minSubtotal.toLocaleString('en-IN')}`);
  if (p.endsAt)
    parts.push(
      `until ${p.endsAt.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' })}`,
    );
  return parts.join(', ');
}

/** n distinct codes "PREFIX-XXXXXXXX", none in `taken`. `random` returns bytes (crypto in prod). */
export function generateCodes(
  prefix: string,
  n: number,
  random: (size: number) => Uint8Array,
  taken: ReadonlySet<string> = new Set(),
): string[] {
  const out = new Set<string>();
  const A = CODE_ALPHABET;
  // Rejection sampling keeps the alphabet uniform (248 = 8 × 31).
  const limit = Math.floor(256 / A.length) * A.length;
  let guard = 0;
  while (out.size < n && guard++ < n * 10 + 100) {
    let s = '';
    while (s.length < POOL_LIMITS.codeLength)
      for (const b of random(16))
        if (b < limit && s.length < POOL_LIMITS.codeLength) s += A[b % A.length];
    const code = `${prefix}-${s}`;
    if (!taken.has(code)) out.add(code);
  }
  return [...out];
}

/** Codes to add now: none while free codes are at or above the low-water mark, else up to target. */
export function topUpCount(
  p: { targetSize: number; lowWater: number },
  free: number,
  pending: number,
): number {
  const have = free + pending;
  if (have >= p.lowWater) return 0;
  return Math.max(0, p.targetSize - have);
}

/** Split a top-up into bulk-add calls. */
export function batches<T>(items: T[], size: number = POOL_LIMITS.batchSize): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export type PoolState = 'creating' | 'active' | 'paused' | 'ended' | 'error';

/** Can a code be handed out right now? */
export function poolUsable(
  p: { status: PoolState; startsAt: Date; endsAt: Date | null },
  now: Date = new Date(),
): boolean {
  return (
    p.status === 'active' &&
    p.startsAt.getTime() <= now.getTime() + 60_000 &&
    (!p.endsAt || p.endsAt.getTime() > now.getTime())
  );
}

// ---------------------------------------------------------------------------
// Orders: codes used at checkout
// ---------------------------------------------------------------------------

/** Discount codes on an order (REST webhook `discount_codes[].code`, or a synced `discount_codes`). */
export function orderDiscountCodes(payload: unknown): string[] {
  const o = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const out = new Set<string>();
  const list = Array.isArray(o.discount_codes) ? o.discount_codes : [];
  for (const d of list.slice(0, 20)) {
    const code =
      typeof d === 'string'
        ? d
        : d && typeof d === 'object' && typeof (d as Record<string, unknown>).code === 'string'
          ? ((d as Record<string, unknown>).code as string)
          : '';
    const norm = normaliseCode(code);
    if (norm) out.add(norm);
  }
  return [...out];
}

/** Shopify matches codes case-insensitively; we store them upper case. */
export function normaliseCode(code: string): string | null {
  const c = code.trim().toUpperCase();
  return /^[A-Z0-9-]{6,40}$/.test(c) ? c : null;
}

// ---------------------------------------------------------------------------
// Shopify Admin GraphQL (2026-10; recheck on each API version bump)
// (checked 2 Jan 2027: shopify.dev/docs/api/admin-graphql/2026-10/mutations/discountCodeBasicCreate)
// ---------------------------------------------------------------------------

export const DISCOUNT_CODE_BASIC_CREATE_MUTATION = `mutation DiscountCreate($basicCodeDiscount: DiscountCodeBasicInput!) {
  discountCodeBasicCreate(basicCodeDiscount: $basicCodeDiscount) {
    codeDiscountNode { id }
    userErrors { field code message }
  }
}`;

export const DISCOUNT_REDEEM_CODE_BULK_ADD_MUTATION = `mutation CodesAdd($discountId: ID!, $codes: [DiscountRedeemCodeInput!]!) {
  discountRedeemCodeBulkAdd(discountId: $discountId, codes: $codes) {
    bulkCreation { id }
    userErrors { field code message }
  }
}`;

export const DISCOUNT_BULK_CREATION_QUERY = `query CodesJob($id: ID!) {
  discountRedeemCodeBulkCreation(id: $id) {
    id done codesCount importedCount failedCount
    codes(first: 250) { nodes { code errors { field message } } }
  }
}`;

export const DISCOUNT_CODE_DEACTIVATE_MUTATION = `mutation DiscountOff($id: ID!) {
  discountCodeDeactivate(id: $id) { codeDiscountNode { id } userErrors { field message } }
}`;

/**
 * discountCodeBasicCreate input. The discount is created with its first code; usageLimit 1
 * limits each code to one use (Shopify applies a code discount's usage limit to each of its
 * codes (checked 2 Jan 2027: shopify.dev/docs/api/admin-graphql/2026-10/input-objects/DiscountCodeBasicInput));
 * appliesOncePerCustomer stops one buyer reusing codes from the pool.
 */
export function discountCreateInput(
  p: DiscountPoolSpec,
  firstCode: string,
): Record<string, unknown> {
  return {
    title: p.title.slice(0, 255),
    code: firstCode,
    startsAt: p.startsAt.toISOString(),
    endsAt: p.endsAt ? p.endsAt.toISOString() : null,
    usageLimit: 1,
    appliesOncePerCustomer: p.oncePerCustomer,
    context: { all: 'ALL' },
    combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: true },
    minimumRequirement: p.minSubtotal
      ? { subtotal: { greaterThanOrEqualToSubtotal: p.minSubtotal.toFixed(2) } }
      : null,
    customerGets: {
      value:
        p.valueType === 'percentage'
          ? { percentage: Math.min(p.value, 100) / 100 }
          : { discountAmount: { amount: p.value.toFixed(2), appliesOnEachItem: false } },
      items:
        p.appliesTo === 'collections' ? { collections: { add: p.collectionIds } } : { all: true },
    },
    tags: ['nudgely'],
  };
}

export interface BulkJobStatus {
  done: boolean;
  imported: number;
  failed: number;
  /** Codes Shopify refused (e.g. already used elsewhere in the shop). */
  failedCodes: string[];
}

/** A discountRedeemCodeBulkCreation node → our status. */
export function readBulkJob(v: unknown): BulkJobStatus {
  const n = v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  const codes =
    n.codes && typeof n.codes === 'object'
      ? ((n.codes as Record<string, unknown>).nodes as unknown[] | undefined)
      : undefined;
  const failedCodes: string[] = [];
  for (const c of Array.isArray(codes) ? codes : []) {
    const x = c && typeof c === 'object' ? (c as Record<string, unknown>) : {};
    if (Array.isArray(x.errors) && x.errors.length && typeof x.code === 'string') {
      const norm = normaliseCode(x.code);
      if (norm) failedCodes.push(norm);
    }
  }
  return {
    done: n.done === true,
    imported: typeof n.importedCount === 'number' ? n.importedCount : 0,
    failed: typeof n.failedCount === 'number' ? n.failedCount : failedCodes.length,
    failedCodes,
  };
}

/**
 * What the worker needs from Shopify to fill a pool. The real one wraps the Admin API with the
 * shop's token; the sandbox (test store, local runs) accepts everything at once.
 */
export interface DiscountCodeProvider {
  readonly sandbox: boolean;
  /** Creates the discount with its first code; returns the DiscountCodeNode id. */
  createDiscount(input: Record<string, unknown>): Promise<{ discountId: string }>;
  /** Starts an async bulk add (≤ 250 codes); returns the job id. */
  addCodes(discountId: string, codes: string[]): Promise<{ jobId: string }>;
  jobStatus(jobId: string): Promise<BulkJobStatus>;
  deactivate(discountId: string): Promise<void>;
}

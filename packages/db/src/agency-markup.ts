import {
  MESSAGE_CATEGORIES,
  NO_MARKUP,
  cleanMarkupTerms,
  messageMarkupMinor,
  toMinor,
  type MarkupTerms,
  type MessageCategory,
} from '@nudgely/core';
import { PartnerError } from './partners';
import { withUser, type Pool, type Queryable } from './with-workspace';

/**
 * Agency markup (E6, migration 085). Agency and console calls run as app_user with app.user_id set
 * and go through SECURITY DEFINER functions that check the caller (agency member, agency owner,
 * Nudgely staff). Brand-side billing code reads only its own terms, inside its workspace
 * transaction, and never passes them to the page: brands see marked-up prices only.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const num = (v: unknown): number => Number(v ?? 0);

function mapError(err: unknown): never {
  const { code, message } = err as { code?: string; message?: string };
  if (code === '42501' && message === 'not allowed') throw new PartnerError('forbidden', 'You do not have access to that.');
  if (code === '22023' && message === 'reason required')
    throw new PartnerError('reason_required', 'Enter the payment reference (UTR or note).');
  if (code === '22023') throw new PartnerError('invalid', 'That value is not allowed.');
  throw err;
}

async function call<T>(pool: Pool, userId: string, sql: string, params: unknown[]): Promise<T> {
  if (!UUID_RE.test(userId)) throw new PartnerError('forbidden', 'Sign in again.');
  try {
    return await withUser(pool, userId, async (db) => {
      const r = await db.query<{ v: T }>(`select ${sql} as v`, [userId, ...params]);
      return r.rows[0]!.v;
    });
  } catch (err) {
    mapError(err);
  }
}

interface TermsRow {
  plan: number | string;
  message: number | string;
  fee: number | string;
}
const toTerms = (r: TermsRow | null | undefined): MarkupTerms =>
  r ? { planPercent: num(r.plan), messagePercent: num(r.message), monthlyFeeInr: num(r.fee) } : { ...NO_MARKUP };

// Brand side (inside the brand's workspace transaction) ------------------------------------------

/** The markup to price this brand with (zeros without an agency). Server-side only. */
export async function brandMarkupTerms(db: Queryable, workspaceId: string): Promise<MarkupTerms> {
  const r = await db.query<{ t: TermsRow }>('select app.brand_markup_terms($1) as t', [workspaceId]);
  return toTerms(r.rows[0]?.t);
}

/** Same, for the workspace of the current transaction (withWorkspace). */
export async function currentBrandMarkupTerms(db: Queryable): Promise<MarkupTerms> {
  const r = await db.query<{ t: TermsRow }>('select app.brand_markup_terms(app.current_workspace_id()) as t');
  return toTerms(r.rows[0]?.t);
}

/** Notes the markup part of a payment being opened (direct) or a Shopify charge being created. */
export async function quoteAgencyMarkup(
  db: Queryable,
  source: 'invoice' | 'shopify',
  refId: string,
  baseMinor: number,
  markupMinor: number,
): Promise<void> {
  if (markupMinor <= 0) return;
  await db.query('select app.agency_markup_quote($1, $2, $3, $4)', [
    source,
    refId,
    (baseMinor / 100).toFixed(2),
    (markupMinor / 100).toFixed(2),
  ]);
}

/** A Shopify charge is live for a period ending at `periodEnd`: the agency earns that period's markup. */
export async function noteShopifyMarkupPeriod(db: Queryable, chargeId: string, periodEnd: Date): Promise<void> {
  await db.query('select app.agency_markup_shopify_period($1, $2)', [chargeId, periodEnd]);
}

// Agency side -------------------------------------------------------------------------------------

export interface AgencyPricingBrand {
  id: string;
  name: string;
  planCode: string | null;
  interval: 'month' | 'year' | null;
  override: (MarkupTerms & { updatedAt: string }) | null;
  /** What applies: the override, else the default. */
  effective: MarkupTerms;
}

export interface AgencyPricing {
  canEdit: boolean;
  defaults: MarkupTerms & { updatedAt: string | null };
  brands: AgencyPricingBrand[];
  /** Nudgely's prices (paise, before GST). */
  plans: Array<{ code: string; name: string; monthlyMinor: number | null; annualMinor: number | null }>;
  log: Array<{
    at: string;
    action: string;
    brand: string | null;
    by: string | null;
    before: MarkupTerms | null;
    after: MarkupTerms | Record<string, unknown> | null;
  }>;
}

export async function agencyPricing(pool: Pool, userId: string): Promise<AgencyPricing> {
  const r = await call<{
    can_edit: boolean;
    default: TermsRow & { updated_at: string | null };
    brands: Array<{
      id: string;
      name: string;
      plan_code: string | null;
      interval: 'month' | 'year' | null;
      override: (TermsRow & { updated_at: string }) | null;
    }>;
    plans: Array<{ code: string; name: string; monthly: number | string | null; annual: number | string | null }>;
    log: Array<{
      at: string;
      action: string;
      brand: string | null;
      by: string | null;
      before: TermsRow | null;
      after: (TermsRow & Record<string, unknown>) | null;
    }>;
  }>(pool, userId, 'app.agency_markup_get($1)', []);
  const defaults = toTerms(r.default);
  return {
    canEdit: r.can_edit,
    defaults: { ...defaults, updatedAt: r.default.updated_at },
    brands: r.brands.map((b) => {
      const override = b.override ? { ...toTerms(b.override), updatedAt: b.override.updated_at } : null;
      return {
        id: b.id,
        name: b.name,
        planCode: b.plan_code,
        interval: b.interval,
        override,
        effective: override ? toTerms(b.override) : defaults,
      };
    }),
    plans: r.plans.map((p) => ({
      code: p.code,
      name: p.name,
      monthlyMinor: p.monthly === null ? null : toMinor(num(p.monthly)),
      annualMinor: p.annual === null ? null : toMinor(num(p.annual)),
    })),
    log: r.log.map((l) => ({
      at: l.at,
      action: l.action,
      brand: l.brand,
      by: l.by,
      before: l.before ? toTerms(l.before) : null,
      after: l.after && 'plan' in l.after ? toTerms(l.after) : l.after,
    })),
  };
}

export interface MarkupInput {
  planPercent: unknown;
  messagePercent: unknown;
  monthlyFeeInr: unknown;
}

/** Sets the default markup (brandId null) or one brand's override. Agency owner only. */
export async function setAgencyMarkup(
  pool: Pool,
  userId: string,
  brandId: string | null,
  input: MarkupInput,
): Promise<MarkupTerms> {
  if (brandId !== null && !UUID_RE.test(brandId)) throw new PartnerError('not_found', 'Brand not found.');
  const c = cleanMarkupTerms(input);
  if (!c.ok) throw new PartnerError('invalid', c.reason);
  await call(pool, userId, 'app.agency_markup_set($1, $2, $3, $4, $5, false)', [
    brandId,
    c.terms.planPercent,
    c.terms.messagePercent,
    c.terms.monthlyFeeInr,
  ]);
  return c.terms;
}

/** Drops a brand's override, so the default applies again. Agency owner only. */
export async function clearBrandMarkup(pool: Pool, userId: string, brandId: string): Promise<void> {
  if (!UUID_RE.test(brandId)) throw new PartnerError('not_found', 'Brand not found.');
  await call(pool, userId, 'app.agency_markup_set($1, $2, null, null, null, true)', [brandId]);
}

export interface MarkupLedgerRow {
  id: string;
  brandId: string;
  brand: string;
  source: 'invoice' | 'shopify';
  invoice: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  earnedAt: string;
  /** Rupees, before GST. */
  base: number;
  amount: number;
  status: 'pending' | 'paid';
  paidAt: string | null;
  reference: string | null;
}

export interface MarkupMonth {
  brandId: string;
  brand: string;
  /** "2026-12" (India time). */
  month: string;
  /** Plan markup and fees Nudgely collected for the agency (paise). */
  collectedMinor: number;
  pendingMinor: number;
  paidMinor: number;
  /** Per-message markup on that month's WhatsApp messages, at the current rate: the agency bills it. */
  messageMarkupMinor: number;
  messages: number;
}

export interface AgencyMarkupEarnings {
  pendingMinor: number;
  paidMinor: number;
  rows: MarkupLedgerRow[];
  months: MarkupMonth[];
}

const istMonth = (iso: string) => new Date(new Date(iso).getTime() + 330 * 60_000).toISOString().slice(0, 7);

export async function agencyMarkupEarnings(pool: Pool, userId: string): Promise<AgencyMarkupEarnings> {
  const r = await call<{
    pending: number | string;
    paid: number | string;
    rows: Array<{
      id: string;
      brand_id: string;
      brand: string;
      source: 'invoice' | 'shopify';
      invoice: string | null;
      period_start: string | null;
      period_end: string | null;
      earned_at: string;
      base: number | string;
      amount: number | string;
      status: 'pending' | 'paid';
      paid_at: string | null;
      reference: string | null;
    }>;
    usage: Array<{
      brand_id: string;
      brand: string;
      month: string;
      category: MessageCategory;
      messages: number;
      message_percent: number | string;
    }>;
  }>(pool, userId, 'app.agency_markup_earnings($1)', []);
  const rows: MarkupLedgerRow[] = r.rows.map((x) => ({
    id: x.id,
    brandId: x.brand_id,
    brand: x.brand,
    source: x.source,
    invoice: x.invoice,
    periodStart: x.period_start,
    periodEnd: x.period_end,
    earnedAt: x.earned_at,
    base: num(x.base),
    amount: num(x.amount),
    status: x.status,
    paidAt: x.paid_at,
    reference: x.reference,
  }));
  const months = new Map<string, MarkupMonth>();
  const slot = (brandId: string, brand: string, month: string) => {
    const key = `${brandId}|${month}`;
    let m = months.get(key);
    if (!m) {
      m = { brandId, brand, month, collectedMinor: 0, pendingMinor: 0, paidMinor: 0, messageMarkupMinor: 0, messages: 0 };
      months.set(key, m);
    }
    return m;
  };
  for (const x of rows) {
    const m = slot(x.brandId, x.brand, istMonth(x.earnedAt));
    const a = toMinor(x.amount);
    m.collectedMinor += a;
    if (x.status === 'paid') m.paidMinor += a;
    else m.pendingMinor += a;
  }
  for (const u of r.usage) {
    if (!MESSAGE_CATEGORIES.includes(u.category)) continue;
    const m = slot(u.brand_id, u.brand, u.month);
    m.messages += u.messages;
    m.messageMarkupMinor += messageMarkupMinor({ [u.category]: u.messages }, num(u.message_percent));
  }
  return {
    pendingMinor: toMinor(num(r.pending)),
    paidMinor: toMinor(num(r.paid)),
    rows,
    months: [...months.values()].sort((a, b) => b.month.localeCompare(a.month) || a.brand.localeCompare(b.brand)),
  };
}

// Console -----------------------------------------------------------------------------------------

export interface PartnerMarkupSummary {
  partnerId: string;
  name: string;
  code: string;
  defaults: MarkupTerms;
  overrides: Array<MarkupTerms & { brand: string }>;
  pending: number;
  paid: number;
  rows: Array<{
    brand: string;
    source: 'invoice' | 'shopify';
    invoice: string | null;
    periodStart: string | null;
    earnedAt: string;
    base: number;
    amount: number;
    total: number;
    status: 'pending' | 'paid';
    paidAt: string | null;
    reference: string | null;
  }>;
}

export async function listPartnerMarkups(pool: Pool, userId: string): Promise<PartnerMarkupSummary[]> {
  const rows = await call<
    Array<{
      partner_id: string;
      name: string;
      code: string;
      default: TermsRow;
      overrides: Array<TermsRow & { brand: string }>;
      pending: number | string;
      paid: number | string;
      rows: Array<{
        brand: string;
        source: 'invoice' | 'shopify';
        invoice: string | null;
        period_start: string | null;
        earned_at: string;
        base: number | string;
        amount: number | string;
        status: 'pending' | 'paid';
        paid_at: string | null;
        reference: string | null;
      }>;
    }>
  >(pool, userId, 'app.staff_markups($1)', []);
  return rows.map((p) => ({
    partnerId: p.partner_id,
    name: p.name,
    code: p.code,
    defaults: toTerms(p.default),
    overrides: p.overrides.map((o) => ({ ...toTerms(o), brand: o.brand })),
    pending: num(p.pending),
    paid: num(p.paid),
    rows: p.rows.map((x) => ({
      brand: x.brand,
      source: x.source,
      invoice: x.invoice,
      periodStart: x.period_start,
      earnedAt: x.earned_at,
      base: num(x.base),
      amount: num(x.amount),
      total: Math.round((num(x.base) + num(x.amount)) * 100) / 100,
      status: x.status,
      paidAt: x.paid_at,
      reference: x.reference,
    })),
  }));
}

/** Staff (owner level): marks every owed markup row of an agency paid, with the bank reference. */
export async function markMarkupPaid(
  pool: Pool,
  userId: string,
  partnerId: string,
  reference: string,
): Promise<{ rows: number; amount: number }> {
  if (!UUID_RE.test(partnerId)) throw new PartnerError('not_found', 'Agency not found.');
  const ref = reference.trim();
  if (ref.length < 3) throw new PartnerError('reason_required', 'Enter the payment reference (UTR or note).');
  const r = await call<{ rows: number; amount: number | string }>(pool, userId, 'app.staff_markup_mark_paid($1, $2, $3)', [
    partnerId,
    ref.slice(0, 120),
  ]);
  return { rows: r.rows, amount: num(r.amount) };
}

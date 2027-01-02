import {
  OUTCOME_PAY_DAYS,
  OUTCOME_WALLET_INTERACTION,
  activeDays,
  amountDue,
  assertCan,
  cleanOutcomeTerms,
  describeOutcomeRules,
  disputeCredit,
  financialYear,
  formatInvoiceNumber,
  formatPaise,
  gstSplit,
  isDisputeReason,
  istMonth,
  lineBasisMinor,
  liftReport,
  monthLabel,
  nextIstMonth,
  outcomeBasis,
  outcomeComparison,
  outcomeFallbackInvoiceLines,
  outcomeFee,
  outcomeFinalAt,
  outcomeInvoiceLines,
  outcomeOrderLine,
  outcomePaidThrough,
  previousIstMonth,
  chargeStatus,
  shopifyAmount,
  shopifyOutcomeCharge,
  shopifyOutcomeChargeName,
  shopifyOverlapFees,
  SHOPIFY_MANAGED_OUTCOME_NOTE,
  shopifyUsageTerms,
  unusedPrepaidMinor,
  usageRecordKey,
  type ShopifySubscriptionNode,
  type IstMonth,
  type OutcomeBasis,
  type OutcomeChargePath,
  type OutcomeDisputeReason,
  type OutcomeFallbackReason,
  type OutcomeFallbackState,
  type OutcomeInvoiceLine,
  type OutcomeLiftInput,
  type OutcomeLineStatus,
  type OutcomeMode,
  type OutcomeRules,
  type OutcomeTerms,
  type Supplier,
  type WorkspaceRole,
} from '@nudgely/core';
import type { CheckoutDeps } from './billing';
import type { CredentialVault } from './credentials';
import { outcomeSql } from './cod-risk';
import { liftNumbers } from './holdouts';
import { withRole, withUser, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Outcome-based pricing (H5, migration 108). Pure rules are in core/outcome-pricing.ts.
 *
 * - Brand: sees the offer per plan the owner switched on (with "you'd have paid ₹X last month"),
 *   opts in (agreeing to the rules shown), sees monthly statements listing every attributed
 *   order, flags orders it disagrees with, pays each final statement through the gateway, and
 *   switches back to a flat plan whenever it likes (prorated by day).
 * - Worker (daily): rebuilds draft statements, finalises a month 15 days after it ends (GST
 *   invoice, or a Shopify usage charge for an enrolment billed through Shopify), extends the
 *   subscription's paid-through date while nothing is overdue, and issues credit notes for
 *   disputes staff accepted.
 * - Console: owner sets terms per plan; owner/developer/support see the disputes queue; the
 *   owner decides disputes and sees outcome revenue.
 *
 * Never double-charged with the flat price: opting in credits unused prepaid days with a GST
 * credit note, closes open plan payment links, and the plan checkout refuses while enrolled.
 * Wallet and Meta message charges are separate (OUTCOME_WALLET_INTERACTION).
 */

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = 86_400_000;
/** HYPOTHESIS: a counted order can be disputed for this long after its statement is final. */
export const OUTCOME_DISPUTE_DAYS = 60;

export class OutcomeError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'conflict' | 'not_offered' | 'profile_required' | 'not_configured' | 'provider',
    message: string,
  ) {
    super(message);
    this.name = 'OutcomeError';
  }
}

/** What applyPayment hands over for an outcome statement payment. */
export interface OutcomePaymentIntent {
  kind: 'outcome_fee';
  label: string;
  statementId: string;
  invoiceId: string;
  creditAppliedMinor: number;
  lines: OutcomeInvoiceLine[];
  taxableMinor: number;
  cgstMinor: number;
  sgstMinor: number;
  igstMinor: number;
  totalMinor: number;
  buyerState: string;
  /** An invoice fallback (migration 115): its Shopify dispute credit stays on the statement. */
  fallback?: boolean;
}

/** Shopify usage charges (adapter: ShopifyAdminClient.createUsageRecord); tests pass a fake. */
export interface ShopifyUsageApi {
  createUsageRecord(
    shop: string,
    token: string,
    input: { lineItemId: string; amount: string; currency: string; description: string; key: string },
  ): Promise<{ id: string }>;
}

/** Everything outcome pricing asks of Shopify (adapter: ShopifyAdminClient); tests pass a fake. */
export interface ShopifyOutcomeApi extends ShopifyUsageApi {
  createOutcomeSubscription(
    shop: string,
    token: string,
    input: { name: string; amount: string; cap: string; terms: string; currency: string; returnUrl: string; test: boolean },
  ): Promise<{ id: string; status: string; confirmationUrl: string; usageLineItemId: string }>;
  /** One subscription by id, any status; null when Shopify does not know it. */
  appSubscription(shop: string, token: string, id: string): Promise<ShopifySubscriptionNode | null>;
  cancelAppSubscription(shop: string, token: string, id: string, prorate?: boolean): Promise<{ id: string; status: string }>;
}

export interface OutcomeBillingDeps {
  supplier: Supplier;
  shopify?: { api: ShopifyOutcomeApi; vault: CredentialVault } | null;
}

/** An approval the merchant never acted on is dropped after this long (as for plan charges). */
export const OUTCOME_SHOPIFY_PENDING_MS = 2 * 86_400_000;

// ---------------------------------------------------------------------------
// Reading terms and the brand's state
// ---------------------------------------------------------------------------
interface TermsRow {
  plan_id: string;
  code: string;
  name: string;
  price_inr_monthly: string | null;
  enabled: boolean;
  fixed_fee_minor: string;
  rate_bp: number;
  cap_minor: string;
  minimum_minor: string;
  lift_mode_allowed: boolean;
  window_hours: number;
  channels: string[];
  revenue_measure: 'subtotal' | 'order_total';
  version: number;
}

const TERMS_SQL = `select t.plan_id, p.code, p.name, p.price_inr_monthly::text, t.enabled, t.fixed_fee_minor::text, t.rate_bp,
         t.cap_minor::text, t.minimum_minor::text, t.lift_mode_allowed, t.window_hours, t.channels, t.revenue_measure, t.version
    from outcome_plan_terms t join plans p on p.id = t.plan_id`;

function rowTerms(r: TermsRow): OutcomeTerms {
  const c = cleanOutcomeTerms({
    enabled: r.enabled,
    fixedFeeMinor: Number(r.fixed_fee_minor),
    rateBp: r.rate_bp,
    capMinor: Number(r.cap_minor),
    minimumMinor: Number(r.minimum_minor),
    liftModeAllowed: r.lift_mode_allowed,
    rules: { windowHours: r.window_hours, channels: r.channels, revenueMeasure: r.revenue_measure },
  });
  if (!c.ok) throw new OutcomeError('invalid', c.error);
  return c.terms;
}

/** Terms stored on an enrolment or statement (jsonb of OutcomeTerms). */
function snapTerms(v: unknown): OutcomeTerms {
  const t = (v ?? {}) as Partial<OutcomeTerms>;
  const c = cleanOutcomeTerms({ ...t, rules: { ...(t.rules ?? {}) } } as Parameters<typeof cleanOutcomeTerms>[0]);
  if (!c.ok) throw new OutcomeError('invalid', `Stored outcome terms are not valid: ${c.error}`);
  return c.terms;
}

export interface OutcomeOffer {
  planCode: string;
  planName: string;
  flatMonthlyMinor: number | null;
  terms: OutcomeTerms;
  rules: string[];
  /** "You'd have paid ₹X on this plan last month". */
  comparison: { wouldPayMinor: number; countedMinor: number; orders: number; sentence: string; flatMinor: number | null };
}

export interface OutcomeEnrolmentView {
  id: string;
  status: 'pending' | 'active' | 'ended';
  planCode: string;
  planName: string;
  mode: OutcomeMode;
  liftFallbackAgreed: boolean;
  terms: OutcomeTerms;
  rules: string[];
  channel: 'direct' | 'shopify';
  startedAt: Date;
  endedAt: Date | null;
  /** Shopify-billed enrolments: Shopify's state and, while pending, the approval page. */
  shopify: { status: string | null; confirmationUrl: string | null; test: boolean; cappedMinor: number | null } | null;
}

export interface OutcomeStatementSummary {
  id: string;
  month: string;
  label: string;
  status: 'draft' | 'final' | 'paid' | 'void';
  planName: string;
  activeDays: number;
  monthDays: number;
  ordersCounted: number;
  countedMinor: number;
  adjustmentsMinor: number;
  basis: OutcomeBasis;
  basisNote: string | null;
  feeMinor: number;
  invoiceId: string | null;
  invoiceTotalMinor: number | null;
  creditAppliedMinor: number;
  dueAt: Date | null;
  paidAt: Date | null;
  finalAt: Date;
  channel: 'direct' | 'shopify';
  /** Shopify usage record: what it charged, any note (cap, credit) and the last error. */
  shopifyChargedMinor: number | null;
  chargeNote: string | null;
  chargeError: string | null;
  /** How the fee is collected (migration 115); null while a draft or before charging. */
  chargePath: OutcomeChargePath | null;
  /** Shopify could not charge it: billed on a Nudgely GST invoice instead (migration 115). */
  fallback: { state: OutcomeFallbackState; reason: OutcomeFallbackReason | null; at: Date } | null;
  /** A fixed fee Shopify billed after switching back, taken off this statement's charge. */
  overlapCreditMinor: number;
}

export interface OutcomeOverview {
  offers: OutcomeOffer[];
  enrolment: OutcomeEnrolmentView | null;
  current: { planCode: string; planName: string; status: string; channel: 'direct' | 'shopify' };
  holdout: { exists: boolean; ready: boolean; note: string };
  statements: OutcomeStatementSummary[];
  creditAvailableMinor: number;
  hasProfile: boolean;
  walletNote: string;
  lastMonthLabel: string;
}

interface EnrolRow {
  id: string;
  status: 'pending' | 'active' | 'ended';
  plan_id: string;
  plan_code: string;
  plan_name: string;
  mode: OutcomeMode;
  lift_fallback_agreed: boolean;
  terms: unknown;
  channel: 'direct' | 'shopify';
  started_at: Date;
  ended_at: Date | null;
  shopify_usage_line_item_gid: string | null;
  shopify_subscription_gid: string | null;
  shopify_status: string | null;
  shopify_confirmation_url: string | null;
  shopify_capped_minor: string | null;
  shopify_test: boolean | null;
  activated_at: Date | null;
  agreed_by: string | null;
}
const ENROL_SQL = `select e.id, e.status, e.plan_id, p.code as plan_code, p.name as plan_name, e.mode, e.lift_fallback_agreed, e.terms,
         e.channel, e.started_at, e.ended_at, e.shopify_usage_line_item_gid, e.shopify_subscription_gid, e.shopify_status,
         e.shopify_confirmation_url, e.shopify_capped_minor::text, e.shopify_test, e.activated_at, e.agreed_by
    from outcome_enrolments e join plans p on p.id = e.plan_id`;

const enrolView = (e: EnrolRow): OutcomeEnrolmentView => {
  const terms = snapTerms(e.terms);
  return {
    id: e.id,
    status: e.status,
    planCode: e.plan_code,
    planName: e.plan_name,
    mode: e.mode,
    liftFallbackAgreed: e.lift_fallback_agreed,
    terms,
    rules: describeOutcomeRules(terms.rules, e.mode),
    channel: e.channel,
    startedAt: e.started_at,
    endedAt: e.ended_at,
    shopify:
      e.channel === 'shopify'
        ? {
            status: e.shopify_status,
            confirmationUrl: e.status === 'pending' ? e.shopify_confirmation_url : null,
            test: e.shopify_test === true,
            cappedMinor: e.shopify_capped_minor === null ? null : Number(e.shopify_capped_minor),
          }
        : null,
  };
};

async function liveEnrolment(db: Queryable, lock = false): Promise<EnrolRow | null> {
  const r = await db.query<EnrolRow>(`${ENROL_SQL} where e.status in ('pending', 'active') order by e.started_at desc limit 1${lock ? ' for update of e' : ''}`);
  return r.rows[0] ?? null;
}

/** True while a brand is on an outcome plan (the flat-plan checkout refuses then). */
export async function hasActiveOutcomeEnrolment(db: Queryable): Promise<boolean> {
  return (await db.query(`select 1 from outcome_enrolments where status in ('pending', 'active') limit 1`)).rowCount !== 0;
}

// ---------------------------------------------------------------------------
// Orders of a month under the rules
// ---------------------------------------------------------------------------
interface OrderFactsRow {
  order_id: string;
  order_number: string | null;
  placed_at: Date;
  channel: string | null;
  campaign_id: string | null;
  journey_id: string | null;
  click_at: Date | null;
  match_method: string | null;
  measure_minor: string;
  total_minor: string;
  refunded_minor: string;
  cancelled: boolean;
  returned: boolean;
  cod: boolean;
  paid: boolean;
  delivered: boolean;
}

/** SQL columns shared by month lines, late COD and adjustments ($1 = measure, $2 = RTO tags). */
const FACTS_COLS = `o.id as order_id, o.order_number, o.placed_at,
       round(100 * case when $1 = 'order_total' then o.total else coalesce(o.subtotal, o.total) end)::bigint::text as measure_minor,
       round(100 * o.total)::bigint::text as total_minor, round(100 * coalesce(o.refunded_total, 0))::bigint::text as refunded_minor,
       (o.cancelled_at is not null or o.is_test) as cancelled,
       (${outcomeSql('o', '$2')} is not distinct from 'rto' or o.financial_status = 'voided') as returned,
       (o.payment_method = 'cod') as cod,
       (o.financial_status in ('paid', 'partially_refunded', 'refunded')) as paid,
       exists (select 1 from fulfillments f where f.order_id = o.id and f.shipment_status = 'delivered') as delivered`;

async function rtoTags(db: Queryable): Promise<string[]> {
  const r = await db.query<{ t: string[] | null }>(`select cod_rto_tags as t from workspace_settings limit 1`);
  return (r.rows[0]?.t ?? ['RTO']).map((x) => x.trim().toLowerCase()).filter(Boolean);
}

/** Attributed orders placed in [from, to), with what the rules make of each. */
async function monthOrders(db: Queryable, rules: OutcomeRules, from: Date, to: Date, tags: string[]) {
  const r = await db.query<OrderFactsRow>(
    `select ${FACTS_COLS}, c.channel::text as channel, c.campaign_id, c.journey_id, t.occurred_at as click_at, c.match_method
       from conversions c
       join orders o on o.id = c.order_id
       join attribution_touches t on t.id = c.attributed_touch_id
      where c.model = 'last_click' and o.placed_at >= $3 and o.placed_at < $4 and not o.is_test
      order by o.placed_at`,
    [rules.revenueMeasure, tags, from, to],
  );
  return r.rows.map((o) => ({
    row: o,
    line: outcomeOrderLine(
      {
        measureMinor: Number(o.measure_minor),
        totalMinor: Number(o.total_minor),
        refundedMinor: Number(o.refunded_minor),
        cancelled: o.cancelled,
        returned: o.returned,
        cod: o.cod,
        paid: o.paid,
        delivered: o.delivered,
        channel: o.channel,
        clickHoursBefore: o.click_at ? (o.placed_at.getTime() - o.click_at.getTime()) / 3_600_000 : Infinity,
      },
      rules,
    ),
  }));
}

/** What an already-attributed order is worth now (the window and channel were checked before). */
function worthNow(o: OrderFactsRow, rules: OutcomeRules) {
  return outcomeOrderLine(
    {
      measureMinor: Number(o.measure_minor),
      totalMinor: Number(o.total_minor),
      refundedMinor: Number(o.refunded_minor),
      cancelled: o.cancelled,
      returned: o.returned,
      cod: o.cod,
      paid: o.paid,
      delivered: o.delivered,
      channel: rules.channels[0] ?? 'whatsapp',
      clickHoursBefore: 0,
    },
    rules,
  );
}

async function insertLine(
  db: Queryable,
  workspaceId: string,
  statementId: string,
  o: OrderFactsRow,
  status: OutcomeLineStatus,
  countedMinor: number,
  refLineId: string | null = null,
) {
  await db.query(
    `insert into outcome_statement_lines (workspace_id, statement_id, order_id, order_number, placed_at, channel, campaign_id,
                                          journey_id, click_at, match_method, measure_minor, refunded_minor, counted_minor, status, ref_line_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [workspaceId, statementId, o.order_id, o.order_number?.slice(0, 40) ?? null, o.placed_at, o.channel, o.campaign_id, o.journey_id,
     o.click_at, o.match_method, Number(o.measure_minor), Number(o.refunded_minor), countedMinor, status, refLineId],
  );
}

// ---------------------------------------------------------------------------
// Lift from the account holdout
// ---------------------------------------------------------------------------
async function accountLift(db: Queryable): Promise<OutcomeLiftInput | null> {
  const h = await db.query<{ id: string }>(`select id from holdouts where scope = 'account' limit 1`);
  if (!h.rows[0]) return null;
  const n = await liftNumbers(db, h.rows[0].id, 30);
  const rep = liftReport({ treatment: n.treatment, holdout: n.holdout, expectedHoldoutShare: n.expectedHoldoutShare, windowDays: 30, maturing: n.maturing });
  return {
    state: rep.state,
    meanTreatment: rep.revenuePerContact.meanTreatment,
    meanHoldout: rep.revenuePerContact.meanHoldout,
    srmMismatch: rep.srm.mismatch,
  };
}

// ---------------------------------------------------------------------------
// Building a statement
// ---------------------------------------------------------------------------
interface StatementRow {
  id: string;
  enrolment_id: string;
  month: string;
  status: 'draft' | 'final' | 'paid' | 'void';
  active_days: number;
  month_days: number;
  basis: OutcomeBasis;
  lift_share: string | null;
  basis_minor: string;
  fee_minor: string;
  terms: unknown;
  invoice_id: string | null;
  shopify_usage_record_gid: string | null;
  finalised_at: Date | null;
}

const monthDate = (m: IstMonth) => m.key + '-01';

/** (Re)computes one draft statement. Returns its id, or null when the enrolment had no days that month. */
async function buildStatement(db: Queryable, workspaceId: string, e: EnrolRow, m: IstMonth, earliestDraft: boolean): Promise<string | null> {
  const terms = snapTerms(e.terms);
  const days = activeDays(m, e.started_at, e.ended_at);
  const existing = await db.query<StatementRow>(
    `select id, status from outcome_statements where enrolment_id = $1 and month = $2::date for update`,
    [e.id, monthDate(m)],
  );
  const ex = existing.rows[0];
  if (ex && ex.status !== 'draft') return ex.id;
  if (days === 0 && !ex) return null;
  const from = new Date(Math.max(m.start.getTime(), e.started_at.getTime()));
  const to = new Date(Math.min(m.end.getTime(), (e.ended_at ?? m.end).getTime()));
  let id = ex?.id;
  if (!id) {
    const r = await db.query<{ id: string }>(
      `insert into outcome_statements (workspace_id, enrolment_id, month, period_start, period_end, active_days, month_days, mode, basis, terms)
       values ($1, $2, $3::date, $4, $5, $6, $7, $8, $9, $10) returning id`,
      [workspaceId, e.id, monthDate(m), from, to > from ? to : new Date(from.getTime() + 1000), days, m.days, e.mode, e.mode === 'lift' ? 'lift_waiting' : 'attributed', terms],
    );
    id = r.rows[0]!.id;
  }
  await db.query(`delete from outcome_statement_lines where statement_id = $1`, [id]);
  const tags = await rtoTags(db);

  let counted = 0;
  let deducted = 0;
  let orders = 0;
  if (to > from)
    for (const { row, line } of await monthOrders(db, terms.rules, from, to, tags)) {
      await insertLine(db, workspaceId, id, row, line.status, line.countedMinor);
      if (line.status === 'counted') {
        counted += line.countedMinor;
        orders++;
      }
      deducted += line.deductedMinor;
    }

  let adjustments = 0;
  if (earliestDraft) {
    // COD orders left out of an earlier final statement and since delivered or paid.
    const late = await db.query<OrderFactsRow & { line_id: string; l_channel: string | null; l_click: Date | null; l_mm: string | null; l_campaign: string | null; l_journey: string | null }>(
      `select ${FACTS_COLS}, l.id as line_id, l.channel as l_channel, l.click_at as l_click, l.match_method as l_mm,
              l.campaign_id as l_campaign, l.journey_id as l_journey
         from outcome_statement_lines l
         join outcome_statements s on s.id = l.statement_id and s.status in ('final', 'paid')
         join orders o on o.id = l.order_id
        where l.status = 'excluded_cod_pending'
          and not exists (select 1 from outcome_statement_lines l2 join outcome_statements s2 on s2.id = l2.statement_id
                           where l2.order_id = l.order_id and l2.status in ('counted', 'counted_late') and s2.status in ('final', 'paid'))`,
      [terms.rules.revenueMeasure, tags],
    );
    for (const o of late.rows) {
      const w = worthNow(o, terms.rules);
      if (w.status !== 'counted') continue;
      const row = { ...o, channel: o.l_channel, click_at: o.l_click, match_method: o.l_mm, campaign_id: o.l_campaign, journey_id: o.l_journey };
      await insertLine(db, workspaceId, id, row, 'counted_late', w.countedMinor, o.line_id);
      counted += w.countedMinor;
      orders++;
    }
    // Orders counted on earlier final statements that have since been refunded, cancelled or returned.
    const prior = await db.query<OrderFactsRow & { line_id: string; already: string; l_channel: string | null }>(
      `select ${FACTS_COLS}, max(l.id::text) filter (where l.status in ('counted', 'counted_late')) as line_id,
              sum(l.counted_minor)::text as already, max(l.channel) as l_channel
         from outcome_statement_lines l
         join outcome_statements s on s.id = l.statement_id and s.status in ('final', 'paid')
         join orders o on o.id = l.order_id
        where l.status in ('counted', 'counted_late', 'adjustment')
        group by o.id
       having sum(l.counted_minor) > 0`,
      [terms.rules.revenueMeasure, tags],
    );
    for (const o of prior.rows) {
      const nowWorth = worthNow(o, terms.rules).countedMinor;
      const diff = nowWorth - Number(o.already);
      if (diff >= 0) continue;
      await insertLine(db, workspaceId, id, { ...o, channel: o.l_channel, campaign_id: null, journey_id: null, click_at: null, match_method: null }, 'adjustment', diff, o.line_id);
      adjustments += diff;
    }
  }

  const net = Math.max(0, counted + adjustments);
  const lift = e.mode === 'lift' ? await accountLift(db) : null;
  const b = outcomeBasis({ mode: e.mode, countedMinor: net, lift, fallbackAgreed: e.lift_fallback_agreed });
  const fee = outcomeFee({ terms, basisMinor: b.basisMinor, activeDays: days, monthDays: m.days });
  await db.query(
    `update outcome_statements set active_days = $2, month_days = $3, period_start = $4, period_end = $5, basis = $6, lift_share = $7,
            basis_note = $8, orders_counted = $9, counted_minor = $10, deducted_minor = $11, adjustments_minor = $12, basis_minor = $13,
            fixed_minor = $14, variable_minor = $15, cap_minor = $16, minimum_minor = $17, adjustment_minor = $18, fee_minor = $19,
            terms = $20, computed_at = now()
      where id = $1`,
    [id, days, m.days, from, to > from ? to : new Date(from.getTime() + 1000), b.basis, b.share, b.note, orders, counted, deducted,
     adjustments, b.basisMinor, fee.fixedMinor, fee.variableMinor, fee.capMinor, fee.minimumMinor, fee.adjustmentMinor, fee.feeMinor, terms],
  );
  return id;
}

// ---------------------------------------------------------------------------
// GST documents (same series and columns as the plan invoices, migration 050)
// ---------------------------------------------------------------------------
interface BuyerRow {
  legal_name: string;
  gstin: string | null;
  state_code: string;
  address_line1: string;
  address_line2: string | null;
  city: string;
  pincode: string;
  billing_emails: string[];
}

async function buyer(db: Queryable) {
  const r = await db.query<BuyerRow>(
    `select legal_name, gstin, state_code, address_line1, address_line2, city, pincode, billing_emails
       from billing_profiles where valid_to is null order by valid_from desc limit 1`,
  );
  const b = r.rows[0];
  return b
    ? { legalName: b.legal_name, gstin: b.gstin, addressLine1: b.address_line1, addressLine2: b.address_line2, city: b.city, stateCode: b.state_code, pincode: b.pincode, emails: b.billing_emails ?? [] }
    : null;
}

export interface IssuedDoc {
  id: string;
  number: string;
  taxableMinor: number;
  cgstMinor: number;
  sgstMinor: number;
  igstMinor: number;
  totalMinor: number;
  buyerState: string;
}

/**
 * A GST tax invoice or credit note (SAC from the supplier settings, 18 %, CGST+SGST inside the
 * supplier's state, IGST across states; place of supply = buyer's state). `placeOfSupply`
 * forces the state (a credit note follows its invoice).
 */
async function issueDoc(
  db: Queryable,
  workspaceId: string,
  supplier: Supplier,
  d: {
    type: 'tax_invoice' | 'credit_note';
    purpose: 'outcome_fee' | 'outcome_credit' | 'outcome_switch_credit';
    lines: OutcomeInvoiceLine[];
    status: 'open' | 'paid';
    dueAt?: Date | null;
    periodStart?: Date | null;
    periodEnd?: Date | null;
    placeOfSupply?: string | null;
    subscriptionId?: string | null;
  },
  now: Date,
): Promise<IssuedDoc> {
  const b = await buyer(db);
  const state = d.placeOfSupply ?? b?.stateCode ?? supplier.stateCode;
  const taxable = d.lines.reduce((a, l) => a + l.taxableMinor, 0);
  const tax = gstSplit(taxable, supplier.stateCode, state);
  const fy = financialYear(now);
  const seq = await db.query<{ n: number }>(`select app.next_invoice_seq($1) as n`, [fy]);
  const number = formatInvoiceNumber(supplier.invoicePrefix, fy, seq.rows[0]!.n);
  const r2 = (m: number) => (m / 100).toFixed(2);
  const inv = await db.query<{ id: string }>(
    `insert into invoices (workspace_id, invoice_number, billing_channel, status, currency, subtotal, tax_total, total, buyer_gstin,
                           place_of_supply, period_start, period_end, issued_at, due_at, paid_at, supplier, buyer, sac, cgst, sgst, igst,
                           purpose, invoice_type, subscription_id)
     values ($1, $2, 'direct', $3, 'INR', $4, $5, $6, $7, $8, $9::timestamptz::date, $10::timestamptz::date, now(), $11,
             case when $3 = 'paid' then now() end, $12, $13, $14, $15, $16, $17, $18, $19,
             coalesce($20, (select id from subscriptions where workspace_id = $1 and status in ('trialing', 'active', 'past_due', 'paused') order by created_at desc limit 1)))
     returning id`,
    [workspaceId, number, d.status, r2(taxable), r2(tax.taxMinor), r2(tax.totalMinor), b?.gstin ?? null, state,
     d.periodStart ?? null, d.periodEnd ?? null, d.dueAt ?? null, supplier, b, supplier.sac, r2(tax.cgstMinor), r2(tax.sgstMinor),
     r2(tax.igstMinor), d.purpose, d.type, d.subscriptionId ?? null],
  );
  let n = 1;
  for (const l of d.lines)
    await db.query(
      `insert into invoice_lines (workspace_id, invoice_id, line_no, description, sac, quantity, unit_price_minor, taxable_minor, tax_rate_bp)
       values ($1, $2, $3, $4, $5, 1, $6, $6, 1800)`,
      [workspaceId, inv.rows[0]!.id, n++, l.description.slice(0, 300), supplier.sac, l.taxableMinor],
    );
  return { id: inv.rows[0]!.id, number, taxableMinor: taxable, cgstMinor: tax.cgstMinor, sgstMinor: tax.sgstMinor, igstMinor: tax.igstMinor, totalMinor: tax.totalMinor, buyerState: state };
}

/**
 * Credit still to net off a payment, with GST. Direct: outcome credit notes minus what earlier
 * payments used. Shopify: accepted dispute credits (taxable; Shopify invoices) minus what earlier
 * usage charges used.
 */
async function creditAvailable(db: Queryable, channel: 'direct' | 'shopify'): Promise<number> {
  const r = await db.query<{ v: string }>(
    channel === 'direct'
      ? `select (coalesce((select sum(round(total * 100)) from invoices where invoice_type = 'credit_note'
                            and purpose in ('outcome_credit', 'outcome_switch_credit')), 0)
               - coalesce((select sum(s.credit_applied_minor) from outcome_statements s join outcome_enrolments e on e.id = s.enrolment_id
                            where e.channel = 'direct'), 0))::text as v`
      : `select (coalesce((select sum(d.credit_minor) from outcome_disputes d join outcome_statements s on s.id = d.statement_id
                            join outcome_enrolments e on e.id = s.enrolment_id
                           where e.channel = 'shopify' and d.status = 'credited' and d.credit_note_id is null), 0)
               - coalesce((select sum(s.credit_applied_minor) from outcome_statements s join outcome_enrolments e on e.id = s.enrolment_id
                            where e.channel = 'shopify'), 0))::text as v`,
  );
  return Math.max(0, Number(r.rows[0]?.v ?? 0));
}

async function notify(db: Queryable, workspaceId: string, type: string, payload: Record<string, unknown>) {
  await db.query(
    `insert into notifications (workspace_id, user_id, type, payload)
     select $1, m.user_id, $2, $3 from workspace_members m
      where m.status = 'active' and m.role::text in ('owner', 'admin') and not m.platform_staff`,
    [workspaceId, type, payload],
  );
}

async function audit(db: Queryable, workspaceId: string, userId: string | null, action: string, targetType: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, $2::actor_type, $3, coalesce((select email::text from users where id = $3), 'Nudgely billing'), $4, $5, $6, $7)`,
    [workspaceId, userId ? 'user' : 'system', userId, action, targetType, id, after],
  );
}

// ---------------------------------------------------------------------------
// Finalising
// ---------------------------------------------------------------------------
export interface OutcomeNotice {
  type: 'billing_outcome_statement' | 'billing_outcome_dispute' | 'billing_outcome_fallback';
  payload: Record<string, unknown>;
}

async function finalise(db: Queryable, workspaceId: string, statementId: string, e: EnrolRow, m: IstMonth, supplier: Supplier, now: Date): Promise<OutcomeNotice> {
  const s = (
    await db.query<{ fee_minor: string; basis_minor: string; basis: OutcomeBasis; orders_counted: number; active_days: number; month_days: number; period_start: Date; period_end: Date; terms: unknown }>(
      `select fee_minor::text, basis_minor::text, basis, orders_counted, active_days, month_days, period_start, period_end, terms
         from outcome_statements where id = $1 for update`,
      [statementId],
    )
  ).rows[0]!;
  const terms = snapTerms(s.terms);
  const fee = outcomeFee({ terms, basisMinor: Number(s.basis_minor), activeDays: s.active_days, monthDays: s.month_days });
  const label = monthLabel(m);
  const payload: Record<string, unknown> = { statement_id: statementId, month: label, fee_minor: fee.feeMinor };
  if (fee.feeMinor === 0) {
    await db.query(`update outcome_statements set status = 'paid', finalised_at = $2, paid_at = $2 where id = $1`, [statementId, now]);
  } else if (e.channel === 'shopify') {
    // Charged as a Shopify usage record after this transaction (chargeShopifyStatements), or, when
    // Shopify can no longer charge it, on a Nudgely GST invoice (invoiceFallbacks, migration 115).
    await db.query(`update outcome_statements set status = 'final', finalised_at = $2 where id = $1`, [statementId, now]);
    payload.shopify = true;
    if (e.shopify_status === 'uninstalled' || e.shopify_status === 'cancelled') payload.shopify_ended = true;
  } else {
    const lines = outcomeInvoiceLines({
      planName: e.plan_name, monthLabel: label, fee, rateBp: terms.rateBp, basisMinor: Number(s.basis_minor), basis: s.basis,
      orders: s.orders_counted, activeDays: s.active_days, monthDays: s.month_days,
    });
    const due = new Date(now.getTime() + OUTCOME_PAY_DAYS * DAY);
    const doc = await issueDoc(db, workspaceId, supplier, { type: 'tax_invoice', purpose: 'outcome_fee', lines, status: 'open', dueAt: due, periodStart: s.period_start, periodEnd: new Date(s.period_end.getTime() - 1) }, now);
    const credit = amountDue(doc.totalMinor, await creditAvailable(db, 'direct'));
    if (credit.dueMinor === 0) {
      await db.query(`update invoices set status = 'paid', paid_at = now() where id = $1`, [doc.id]);
      await db.query(`update outcome_statements set status = 'paid', finalised_at = $2, paid_at = $2, invoice_id = $3, credit_applied_minor = $4, charge_path = 'invoice' where id = $1`, [statementId, now, doc.id, credit.appliedMinor]);
    } else {
      await db.query(`update outcome_statements set status = 'final', finalised_at = $2, invoice_id = $3, due_at = $4, charge_path = 'invoice' where id = $1`, [statementId, now, doc.id, due]);
    }
    Object.assign(payload, { total_minor: doc.totalMinor, due_minor: credit.dueMinor, due_at: due.toISOString(), invoice: doc.number });
  }
  await notify(db, workspaceId, 'billing_outcome_statement', payload);
  await audit(db, workspaceId, null, 'billing.outcome_statement_final', 'outcome_statements', statementId, payload);
  return { type: 'billing_outcome_statement', payload };
}

// ---------------------------------------------------------------------------
// The daily run (worker)
// ---------------------------------------------------------------------------
export function outcomeWorkspaces(pool: Pool, limit = 500): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => (await db.query<{ id: string }>(`select app.op_work_workspaces($1) as id`, [limit])).rows.map((r) => r.id));
}

export interface OutcomeRunResult {
  built: number;
  finalised: number;
  credited: number;
  charged: number;
  /** Months Shopify could not charge, moved to a Nudgely GST invoice (or waiting for billing details). */
  fallbacks: number;
  extended: boolean;
  notices: OutcomeNotice[];
}

/** Rebuild drafts, finalise settled months, extend the paid-through date, credit accepted disputes. */
export async function runOutcomeBilling(pool: Pool, workspaceId: string, deps: OutcomeBillingDeps, now = new Date()): Promise<OutcomeRunResult> {
  if (!UUID_RE.test(workspaceId)) throw new OutcomeError('not_found', 'Not found.');
  const out: OutcomeRunResult = { built: 0, finalised: 0, credited: 0, charged: 0, fallbacks: 0, extended: false, notices: [] };
  // Shopify-billed: confirm approvals still pending and notice subscriptions Shopify ended.
  if (deps.shopify) await syncShopifyOutcome(pool, workspaceId, deps.shopify, now);
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    const enrolments = (
      await db.query<EnrolRow>(
        `${ENROL_SQL} where e.activated_at is not null and (e.status = 'active' or (e.status = 'ended' and e.ended_at > $1)) order by e.started_at`,
        [new Date(now.getTime() - 75 * DAY)],
      )
    ).rows;
    // Months still open: up to three back, oldest first, so late COD and refunds land on the oldest draft.
    const months: IstMonth[] = [];
    for (let m = istMonth(new Date(now.getTime() - 92 * DAY)); m.start <= now; m = nextIstMonth(m.start)) months.push(m);
    let firstDraftTaken = false;
    for (const m of months)
      for (const e of enrolments) {
        if (activeDays(m, e.started_at, e.ended_at) === 0) {
          const has = await db.query(`select 1 from outcome_statements where enrolment_id = $1 and month = $2::date`, [e.id, monthDate(m)]);
          if (!has.rowCount) continue;
        }
        const st = await db.query<{ status: string }>(`select status from outcome_statements where enrolment_id = $1 and month = $2::date`, [e.id, monthDate(m)]);
        if (st.rows[0] && st.rows[0].status !== 'draft') continue;
        const earliest = !firstDraftTaken;
        const id = await buildStatement(db, workspaceId, e, m, earliest);
        if (!id) continue;
        firstDraftTaken = true;
        out.built++;
        if (now >= outcomeFinalAt(m)) {
          out.notices.push(await finalise(db, workspaceId, id, e, m, deps.supplier, now));
          out.finalised++;
          // The next draft takes later COD deliveries and refunds.
          firstDraftTaken = false;
        }
      }
    // Paid through the end of next month while no outcome invoice is overdue (billed in arrears).
    const live = enrolments.find((e) => e.status === 'active');
    if (live) {
      const overdue = await db.query(`select 1 from outcome_statements where status = 'final' and due_at < $1 limit 1`, [now]);
      if (!overdue.rowCount) {
        const r = await db.query(
          `update subscriptions set current_period_end = $1, billing_hold = 'none', billing_hold_since = null
            where status in ('active', 'past_due') and (current_period_end is null or current_period_end < $1)`,
          [outcomePaidThrough(now)],
        );
        out.extended = (r.rowCount ?? 0) > 0;
      }
    }
    // Shopify can no longer charge a final month: bill it on a Nudgely GST invoice (migration 115).
    const fallbacks = await invoiceFallbacks(db, workspaceId, deps.supplier, now);
    out.fallbacks = fallbacks.length;
    out.notices.push(...fallbacks);
    const credited = await creditDisputes(db, workspaceId, deps.supplier, now);
    out.credited = credited.length;
    out.notices.push(...credited);
  });
  if (deps.shopify) {
    out.charged = await chargeShopifyStatements(pool, workspaceId, deps.shopify);
    await cancelSettledShopifyOutcome(pool, workspaceId, deps.shopify, now);
  }
  return out;
}

/** The live Shopify store and its offline token (null when unlinked or uninstalled). */
async function shopifyAccount(db: Queryable, vault: CredentialVault, workspaceId: string): Promise<{ storeId: string; shop: string; token: string } | null> {
  const store = (
    await db.query<{ id: string; shop: string; credential_id: string | null }>(
      `select id, shop_domain::text as shop, credential_id from stores
        where platform = 'shopify' and uninstalled_at is null and status in ('active', 'error') order by created_at desc limit 1`,
    )
  ).rows[0];
  if (!store?.credential_id) return null;
  const token = await vault.use(db, workspaceId, store.credential_id, async (secret) => secret.toString('utf8'));
  return { storeId: store.id, shop: store.shop, token };
}

const errText = (err: unknown) => String((err as Error)?.message ?? err).slice(0, 300);

/**
 * Shopify-billed enrolments: one usage record per final statement, keyed by the statement (a
 * retry never charges twice). Shopify bills the fixed fee on the recurring line, so the record is
 * the rest of the fee less dispute credit, never above the usage cap; when the cap cuts it, the
 * statement says so. When this 30-day cycle has no room left under the cap, the charge waits for
 * the next cycle (charge_error says so) rather than being dropped.
 */
async function chargeShopifyStatements(pool: Pool, workspaceId: string, shopify: NonNullable<OutcomeBillingDeps['shopify']>): Promise<number> {
  const work = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{
      id: string; fee_minor: string; fixed_minor: string; month: string; line: string | null; gid: string | null;
      capped: string | null; shopify_status: string | null; cap_minor: string; overlap: OverlapInput;
    }>(
      `select s.id, s.fee_minor::text, s.fixed_minor::text, to_char(s.month, 'YYYY-MM') as month, e.shopify_usage_line_item_gid as line,
              e.shopify_subscription_gid as gid, e.shopify_capped_minor::text as capped, e.shopify_status, (e.terms ->> 'capMinor') as cap_minor,
              ${OVERLAP_JSON} as overlap
         from outcome_statements s join outcome_enrolments e on e.id = s.enrolment_id
        where s.status = 'final' and e.channel = 'shopify' and s.shopify_usage_record_gid is null and s.charge_path is null
        order by s.month`,
    );
    if (!r.rows.length) return null;
    const acct = await shopifyAccount(db, shopify.vault, workspaceId);
    return { rows: r.rows, acct, credit: await creditAvailable(db, 'shopify') };
  });
  if (!work) return 0;
  const setError = (id: string, msg: string) =>
    withWorkspace(pool, sys(workspaceId), (db) => db.query(`update outcome_statements set charge_error = $2 where id = $1`, [id, msg.slice(0, 300)]));
  let charged = 0;
  let credit = work.credit;
  for (const s of work.rows) {
    if (s.shopify_status === 'uninstalled' || s.shopify_status === 'cancelled') {
      await setError(s.id, 'The Shopify charge ended before this month could be charged (app uninstalled or charge cancelled). Nudgely support will contact you about this statement.');
      continue;
    }
    if (!s.line || !work.acct) {
      await setError(s.id, 'Shopify store or usage line missing');
      continue;
    }
    const capped = Number(s.capped ?? s.cap_minor ?? 0);
    const overlapMinor = overlapFor(s.overlap, s.month, new Date());
    const c = shopifyOutcomeCharge({ feeMinor: Number(s.fee_minor), fixedMinor: Number(s.fixed_minor), creditMinor: credit, cappedMinor: capped, overlapMinor });
    try {
      let gid = 'none';
      if (c.chargeMinor > 0) {
        // Room left under the cap this 30-day cycle (another statement may have used some).
        const node = s.gid ? await shopify.api.appSubscription(work.acct.shop, work.acct.token, s.gid).catch(() => null) : null;
        if (node?.usage && node.usage.cappedMinor - node.usage.balanceUsedMinor < c.chargeMinor) {
          await setError(s.id, 'Shopify’s usage cap for the current 30-day cycle is already used; we will charge this when the next cycle starts.');
          continue;
        }
        const rec = await shopify.api.createUsageRecord(work.acct.shop, work.acct.token, {
          lineItemId: s.line,
          amount: (c.chargeMinor / 100).toFixed(2),
          currency: 'INR',
          description: `Nudgely outcome fee for ${s.month}`,
          key: usageRecordKey(s.id),
        });
        gid = rec.id;
      }
      credit -= c.creditAppliedMinor;
      await withWorkspace(pool, sys(workspaceId), async (db) => {
        await db.query(
          `update outcome_statements set shopify_usage_record_gid = $2, status = 'paid', paid_at = now(), credit_applied_minor = $3,
                  shopify_charged_minor = $4, charge_note = $5, charge_error = null, charge_path = 'shopify_usage', overlap_credit_minor = $6
            where id = $1 and status = 'final'`,
          [s.id, gid.slice(0, 200), c.creditAppliedMinor, c.chargeMinor, c.note?.slice(0, 500) ?? null, c.overlapAppliedMinor],
        );
        await audit(db, workspaceId, null, 'billing.outcome_shopify_charged', 'outcome_statements', s.id, {
          month: s.month, charged_minor: c.chargeMinor, credit_minor: c.creditAppliedMinor, capped_off_minor: c.cappedOffMinor, usage_record: gid,
          overlap_credit_minor: c.overlapAppliedMinor, overlap_left_minor: c.overlapLeftMinor,
        });
      });
      charged++;
    } catch (err) {
      await setError(s.id, errText(err));
    }
  }
  return charged;
}

// ---------------------------------------------------------------------------
// Invoice fallback and overlap credit (migration 115)
// ---------------------------------------------------------------------------

/** What shopifyOverlapFees needs about a statement's enrolment (null fields when not applicable). */
interface OverlapInput {
  status: string;
  activated_at: string | null;
  ended_at: string | null;
  shopify_ended_at: string | null;
  shopify_period_end: string | null;
  fixed_fee_minor: number | null;
}
const OVERLAP_JSON = `jsonb_build_object('status', e.status, 'activated_at', e.activated_at, 'ended_at', e.ended_at,
                                         'shopify_ended_at', e.shopify_ended_at, 'shopify_period_end', e.shopify_period_end, 'fixed_fee_minor', (e.terms ->> 'fixedFeeMinor')::bigint)`;

/**
 * Fixed fees Shopify billed after the brand switched back, to take off the enrolment's last
 * statement (the month it ended in). Zero for any other statement and for live enrolments.
 */
function overlapFor(o: OverlapInput | null, month: string, now: Date): number {
  if (!o || o.status !== 'ended' || !o.activated_at || !o.ended_at || !o.fixed_fee_minor) return 0;
  const ended = new Date(o.ended_at);
  if (istMonth(ended).key !== month) return 0;
  return shopifyOverlapFees({
    activatedAt: new Date(o.activated_at),
    endedAt: ended,
    stoppedAt: o.shopify_ended_at ? new Date(o.shopify_ended_at) : now,
    fixedFeeMinor: Number(o.fixed_fee_minor),
    periodEnd: o.shopify_period_end ? new Date(o.shopify_period_end) : null,
  }).minor;
}

/** Issues a fallback statement's GST invoice (the billing profile exists). */
async function issueFallbackInvoice(
  db: Queryable,
  workspaceId: string,
  supplier: Supplier,
  st: { id: string; month: string; plan_name: string; period_start: Date; period_end: Date; reason: OutcomeFallbackReason; lines: OutcomeInvoiceLine[] },
  now: Date,
): Promise<IssuedDoc> {
  const due = new Date(now.getTime() + OUTCOME_PAY_DAYS * DAY);
  const doc = await issueDoc(
    db,
    workspaceId,
    supplier,
    { type: 'tax_invoice', purpose: 'outcome_fee', lines: st.lines, status: 'open', dueAt: due, periodStart: st.period_start, periodEnd: new Date(st.period_end.getTime() - 1) },
    now,
  );
  await db.query(`update outcome_statements set invoice_id = $2, due_at = $3, fallback_state = 'invoiced', charge_error = null where id = $1`, [st.id, doc.id, due]);
  return doc;
}

/**
 * Shopify-billed final statements Shopify can no longer charge (app uninstalled, or the charge
 * cancelled, before the usage record was made) move to a Nudgely GST invoice for the uncharged
 * part, paid through the gateway like a direct statement. Without a billing profile the statement
 * waits as "awaiting billing details" (no invoice number is used yet) and the owner is told to add
 * them; once they exist (here, daily, or right after saving them) the invoice is issued.
 */
async function invoiceFallbacks(db: Queryable, workspaceId: string, supplier: Supplier, now: Date): Promise<OutcomeNotice[]> {
  const notices: OutcomeNotice[] = [];
  const rows = (
    await db.query<{
      id: string; fee_minor: string; fixed_minor: string; month: string; capped: string | null; cap_minor: string; shopify_status: string;
      plan_name: string; period_start: Date; period_end: Date; overlap: OverlapInput;
    }>(
      `select s.id, s.fee_minor::text, s.fixed_minor::text, to_char(s.month, 'YYYY-MM') as month, e.shopify_capped_minor::text as capped,
              (e.terms ->> 'capMinor') as cap_minor, e.shopify_status, p.name as plan_name, s.period_start, s.period_end, ${OVERLAP_JSON} as overlap
         from outcome_statements s join outcome_enrolments e on e.id = s.enrolment_id join plans p on p.id = e.plan_id
        where s.status = 'final' and e.channel = 'shopify' and s.shopify_usage_record_gid is null and s.charge_path is null
          and e.shopify_status in ('uninstalled', 'cancelled')
        order by s.month
        for update of s`,
    )
  ).rows;
  let credit = rows.length ? await creditAvailable(db, 'shopify') : 0;
  const profile = rows.length ? await buyer(db) : null;
  for (const s of rows) {
    const reason: OutcomeFallbackReason = s.shopify_status === 'uninstalled' ? 'uninstalled' : 'cancelled';
    const m = istMonth(new Date(`${s.month}-15T00:00:00+05:30`));
    const c = shopifyOutcomeCharge({
      feeMinor: Number(s.fee_minor),
      fixedMinor: Number(s.fixed_minor),
      creditMinor: credit,
      cappedMinor: Number(s.capped ?? s.cap_minor ?? 0),
      overlapMinor: overlapFor(s.overlap, s.month, now),
    });
    credit -= c.creditAppliedMinor;
    const lines = outcomeFallbackInvoiceLines({ planName: s.plan_name, monthLabel: monthLabel(m), reason, charge: c });
    const state: OutcomeFallbackState = c.chargeMinor === 0 ? 'nothing_due' : profile ? 'invoiced' : 'awaiting_billing_details';
    await db.query(
      `update outcome_statements set charge_path = 'invoice_fallback', fallback_state = $2, fallback_reason = $3, fallback_at = $4,
              credit_applied_minor = $5, overlap_credit_minor = $6, charge_note = $7, charge_error = null,
              status = case when $2 = 'nothing_due' then 'paid' else status end,
              paid_at = case when $2 = 'nothing_due' then $4 else paid_at end
        where id = $1`,
      [s.id, state === 'invoiced' ? 'awaiting_billing_details' : state, reason, now, c.creditAppliedMinor, c.overlapAppliedMinor, c.note?.slice(0, 500) ?? null],
    );
    const payload: Record<string, unknown> = { statement_id: s.id, month: monthLabel(m), reason, state, taxable_minor: c.chargeMinor };
    if (state === 'invoiced') {
      const doc = await issueFallbackInvoice(db, workspaceId, supplier, { ...s, reason, lines }, now);
      Object.assign(payload, { total_minor: doc.totalMinor, invoice: doc.number, due_at: new Date(now.getTime() + OUTCOME_PAY_DAYS * DAY).toISOString() });
    }
    await notify(db, workspaceId, 'billing_outcome_fallback', payload);
    await audit(db, workspaceId, null, 'billing.outcome_invoice_fallback', 'outcome_statements', s.id, {
      ...payload, credit_minor: c.creditAppliedMinor, overlap_credit_minor: c.overlapAppliedMinor,
    });
    notices.push({ type: 'billing_outcome_fallback', payload });
  }
  notices.push(...(await issueAwaiting(db, workspaceId, supplier, now)));
  return notices;
}

/** Fallback statements waiting for billing details get their invoice once the details exist. */
async function issueAwaiting(db: Queryable, workspaceId: string, supplier: Supplier, now: Date): Promise<OutcomeNotice[]> {
  const waiting = (
    await db.query<{ id: string; month: string; plan_name: string; period_start: Date; period_end: Date; reason: OutcomeFallbackReason; fee_minor: string; fixed_minor: string; credit: string; overlap: string; capped: string | null; cap_minor: string }>(
      `select s.id, to_char(s.month, 'YYYY-MM') as month, p.name as plan_name, s.period_start, s.period_end, s.fallback_reason as reason,
              s.fee_minor::text, s.fixed_minor::text, s.credit_applied_minor::text as credit, s.overlap_credit_minor::text as overlap,
              e.shopify_capped_minor::text as capped, (e.terms ->> 'capMinor') as cap_minor
         from outcome_statements s join outcome_enrolments e on e.id = s.enrolment_id join plans p on p.id = e.plan_id
        where s.charge_path = 'invoice_fallback' and s.fallback_state = 'awaiting_billing_details' and s.status = 'final'
        order by s.month
        for update of s`,
    )
  ).rows;
  if (!waiting.length || !(await buyer(db))) return [];
  const notices: OutcomeNotice[] = [];
  for (const s of waiting) {
    const m = istMonth(new Date(`${s.month}-15T00:00:00+05:30`));
    // The credit and overlap were fixed when the statement moved to the fallback.
    const c = shopifyOutcomeCharge({
      feeMinor: Number(s.fee_minor),
      fixedMinor: Number(s.fixed_minor),
      creditMinor: Number(s.credit),
      cappedMinor: Number(s.capped ?? s.cap_minor ?? 0),
      overlapMinor: Number(s.overlap),
    });
    const reason = s.reason ?? 'uninstalled';
    const lines = outcomeFallbackInvoiceLines({ planName: s.plan_name, monthLabel: monthLabel(m), reason, charge: c });
    const doc = await issueFallbackInvoice(db, workspaceId, supplier, { ...s, reason, lines }, now);
    const payload = {
      statement_id: s.id, month: monthLabel(m), reason, state: 'invoiced', taxable_minor: c.chargeMinor, total_minor: doc.totalMinor,
      invoice: doc.number, due_at: new Date(now.getTime() + OUTCOME_PAY_DAYS * DAY).toISOString(),
    };
    await notify(db, workspaceId, 'billing_outcome_fallback', payload);
    await audit(db, workspaceId, null, 'billing.outcome_invoice_fallback_issued', 'outcome_statements', s.id, payload);
    notices.push({ type: 'billing_outcome_fallback', payload });
  }
  return notices;
}

/**
 * Right after a brand saves its billing details: issue any outcome invoice that was waiting for
 * them (the worker would also do it on its next run). Returns the notices to email.
 */
export async function issueAwaitingOutcomeInvoices(pool: Pool, workspaceId: string, supplier: Supplier, now = new Date()): Promise<OutcomeNotice[]> {
  if (!UUID_RE.test(workspaceId)) return [];
  return withWorkspace(pool, sys(workspaceId), (db) => issueAwaiting(db, workspaceId, supplier, now));
}

// ---------------------------------------------------------------------------
// Opting in through Shopify (migration 111)
// ---------------------------------------------------------------------------
export interface StartShopifyOutcomeDeps {
  api: ShopifyOutcomeApi;
  vault: CredentialVault;
  /** Where Shopify sends the merchant back (Shopify adds ?charge_id=). */
  returnUrl(enrolmentId: string): string;
  /** Test charges cost nothing (shopifyBillingTestMode). */
  test: boolean;
  /** SHOPIFY_PRICING_MODE: outcome pricing needs 'billing_api'. */
  mode: 'billing_api' | 'managed';
}

/**
 * A Shopify-billed brand opts in: we ask Shopify for one app subscription (recurring fixed fee
 * every 30 days + usage line capped at the plan's monthly cap) and return Shopify's approval page.
 * The enrolment stays 'pending' until confirmShopifyOutcome sees the subscription ACTIVE.
 * No Nudgely GST invoice: Shopify bills these charges, as for E2 plan charges [VERIFY with CA]
 * — not in public docs as of 2 Jan 2027; a CA would settle it.
 */
export async function startShopifyOutcome(
  pool: Pool,
  actor: Actor,
  input: OptInInput,
  deps: StartShopifyOutcomeDeps,
  now = new Date(),
): Promise<{ url: string; enrolmentId: string }> {
  assertCan(actor.role, 'subscription.manage');
  if (deps.mode !== 'billing_api') throw new OutcomeError('not_offered', SHOPIFY_MANAGED_OUTCOME_NOTE);
  if (!input.acceptRules) throw new OutcomeError('invalid', 'Please confirm you have read how orders are counted.');
  const mode: OutcomeMode = input.mode === 'lift' ? 'lift' : 'attributed';
  const prepared = await withWorkspace(pool, ctx(actor), async (db) => {
    const t = (await db.query<TermsRow>(`${TERMS_SQL} where p.code = $1`, [input.planCode])).rows[0];
    if (!t || !t.enabled) throw new OutcomeError('not_offered', 'Outcome pricing is not offered on this plan.');
    const terms = rowTerms(t);
    if (mode === 'lift' && !terms.liftModeAllowed) throw new OutcomeError('invalid', '"Pay only for lift" is not offered on this plan.');
    // Shopify does allow a usage-only subscription (checked 2 Jan 2027:
    // shopify.dev/docs/api/admin-graphql/2026-10/mutations/appSubscriptionCreate), but our Shopify
    // outcome charge always has a fixed-fee line, so plans without a fixed fee are not offered here yet.
    if (terms.fixedFeeMinor <= 0)
      throw new OutcomeError('not_offered', 'This plan has no fixed fee, which outcome pricing through Shopify does not support yet. Pay Nudgely directly to use it, or contact support.');
    // A request the merchant never approved is replaced by this one.
    await db.query(
      `update outcome_enrolments set status = 'ended', ended_at = $1, shopify_status = 'expired'
        where status = 'pending' and channel = 'shopify'`,
      [now],
    );
    if (await liveEnrolment(db, true)) throw new OutcomeError('conflict', 'You are already on an outcome plan. Switch back to a flat plan first.');
    if (await shopifyTailOpen(db)) throw new OutcomeError('conflict', 'Your last outcome month is still being settled through Shopify. You can opt in again once it has been charged.');
    const s = await sub(db, true);
    if (s.billing_channel !== 'shopify') throw new OutcomeError('conflict', 'Your plan is paid directly, not through Shopify. Use the regular opt-in.');
    if (s.status !== 'trialing' && s.status !== 'active') throw new OutcomeError('conflict', 'Please clear your unpaid plan first.');
    const acct = await shopifyAccount(db, deps.vault, actor.workspaceId);
    if (!acct) throw new OutcomeError('not_configured', 'Reconnect your Shopify store first.');
    const replaced = (
      await db.query<{ gid: string }>(
        `select subscription_gid as gid from shopify_billing_charges where status in ('active', 'frozen') and subscription_gid is not null
          order by activated_at desc nulls last limit 1`,
      )
    ).rows[0]?.gid ?? null;
    const e = await db.query<{ id: string }>(
      `insert into outcome_enrolments (workspace_id, plan_id, status, mode, lift_fallback_agreed, terms, terms_version, channel, started_at,
                                       agreed_by, agreed_at, shopify_status, shopify_capped_minor, shopify_test, shopify_replaced_gid)
       values ($1, $2, 'pending', $3, $4, $5, $6, 'shopify', $7, $8, $7, 'pending', $9, $10, $11) returning id`,
      [actor.workspaceId, t.plan_id, mode, mode === 'lift' && input.liftFallbackAgreed, terms, t.version, now, actor.userId,
       terms.capMinor, deps.test, replaced],
    );
    return { id: e.rows[0]!.id, terms, planName: t.name, planCode: t.code, version: t.version, ...acct };
  });

  let created: { id: string; confirmationUrl: string; usageLineItemId: string };
  try {
    created = await deps.api.createOutcomeSubscription(prepared.shop, prepared.token, {
      name: shopifyOutcomeChargeName(prepared.planName),
      amount: shopifyAmount(prepared.terms.fixedFeeMinor / 100),
      cap: shopifyAmount(prepared.terms.capMinor / 100),
      terms: shopifyUsageTerms(prepared.terms),
      currency: 'INR',
      returnUrl: deps.returnUrl(prepared.id),
      test: deps.test,
    });
  } catch (err) {
    await withWorkspace(pool, ctx(actor), (db) =>
      db.query(`update outcome_enrolments set status = 'ended', ended_at = $2, shopify_status = 'failed' where id = $1`, [prepared.id, now]),
    );
    const why = err instanceof Error && 'providerCode' in err ? String((err as { providerCode?: string }).providerCode ?? '') : '';
    throw new OutcomeError('provider', `Shopify did not create the charge${why ? ` (${why})` : ''}. Try again.`);
  }
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `update outcome_enrolments set shopify_subscription_gid = $2, shopify_usage_line_item_gid = $3, shopify_confirmation_url = $4 where id = $1`,
      [prepared.id, created.id, created.usageLineItemId, created.confirmationUrl],
    );
    await audit(db, actor.workspaceId, actor.userId, 'billing.outcome_shopify_requested', 'outcome_enrolments', prepared.id, {
      plan: prepared.planCode, mode, terms_version: prepared.version, test: deps.test, subscription: created.id,
    });
  });
  return { url: created.confirmationUrl, enrolmentId: prepared.id };
}

/** An ended Shopify enrolment whose last statement is not charged yet (its usage line must stay). */
async function shopifyTailOpen(db: Queryable): Promise<boolean> {
  const r = await db.query(
    `select 1 from outcome_enrolments e
      where e.channel = 'shopify' and e.status = 'ended' and e.activated_at is not null
        and e.shopify_status in ('active', 'frozen') and e.shopify_cancelled_at is null limit 1`,
  );
  return (r.rowCount ?? 0) > 0;
}

/** For shopify-billing: true while an outcome plan (or its last month) still uses Shopify billing. */
export async function shopifyOutcomeBlocksPlanCharge(db: Queryable): Promise<boolean> {
  return (await hasActiveOutcomeEnrolment(db)) || (await shopifyTailOpen(db));
}

export type ShopifyOutcomeState = 'active' | 'pending' | 'ended' | 'none';

/**
 * Ask Shopify about this workspace's pending outcome approval (on the merchant's return, and
 * daily). ACTIVE: the enrolment starts now, the plan moves to the outcome subscription and the old
 * flat Shopify charge is cancelled. DECLINED / EXPIRED (or unapproved for two days): the request
 * ends and the brand stays on its flat plan. Nothing in the return URL is trusted.
 */
export async function confirmShopifyOutcome(
  pool: Pool,
  vault: CredentialVault,
  workspaceId: string,
  api: ShopifyOutcomeApi,
  opts: { enrolmentId?: string; now?: Date } = {},
): Promise<ShopifyOutcomeState> {
  if (!UUID_RE.test(workspaceId)) return 'none';
  const now = opts.now ?? new Date();
  const found = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const e = (await db.query<EnrolRow>(`${ENROL_SQL} where e.channel = 'shopify' and e.status = 'pending' order by e.created_at desc limit 1`)).rows[0];
    if (!e) return null;
    return { e, acct: await shopifyAccount(db, vault, workspaceId) };
  });
  if (!found) {
    if (!opts.enrolmentId || !UUID_RE.test(opts.enrolmentId)) return 'none';
    const st = await withWorkspace(pool, sys(workspaceId), (db) =>
      db.query<{ status: string }>(`select status from outcome_enrolments where id = $1`, [opts.enrolmentId]),
    );
    const v = st.rows[0]?.status;
    return v === 'active' ? 'active' : v === 'ended' ? 'ended' : 'none';
  }
  const { e, acct } = found;
  let node: ShopifySubscriptionNode | null = null;
  if (acct && e.shopify_subscription_gid) {
    try {
      node = await api.appSubscription(acct.shop, acct.token, e.shopify_subscription_gid);
    } catch {
      return 'pending';
    }
  }
  const status = node ? chargeStatus(node.status) : 'pending';
  const stale = now.getTime() - e.started_at.getTime() > OUTCOME_SHOPIFY_PENDING_MS;
  if (status === 'active' && node && acct) {
    const old = await withWorkspace(pool, sys(workspaceId), (db) => activateShopifyOutcome(db, workspaceId, e, node, now));
    // Shopify replaces the earlier plan charge on approval; cancel it too in case it did not.
    for (const gid of old)
      await api.cancelAppSubscription(acct.shop, acct.token, gid, false).catch(() => undefined);
    return 'active';
  }
  if (status === 'pending' && !stale && acct) return 'pending';
  const ended = status === 'pending' || status === 'active' ? 'expired' : status;
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    await db.query(`update outcome_enrolments set status = 'ended', ended_at = $2, shopify_status = $3 where id = $1 and status = 'pending'`, [e.id, now, ended]);
    await audit(db, workspaceId, null, 'billing.outcome_shopify_not_approved', 'outcome_enrolments', e.id, { status: ended });
  });
  return 'ended';
}

/** Returns the flat Shopify charges to cancel at Shopify. */
async function activateShopifyOutcome(db: Queryable, workspaceId: string, e: EnrolRow, node: ShopifySubscriptionNode, now: Date): Promise<string[]> {
  const r = await db.query(
    `update outcome_enrolments set status = 'active', shopify_status = 'active', started_at = $2, activated_at = $2, shopify_test = $3,
            shopify_confirmation_url = null,
            shopify_usage_line_item_gid = coalesce($4, shopify_usage_line_item_gid)
      where id = $1 and status = 'pending'`,
    [e.id, now, node.test, node.usage?.lineItemId ?? null],
  );
  if (!r.rowCount) return [];
  // While enrolled, the outcome fee replaces the flat price (no plan payment links stay open).
  await db.query(`update payment_transactions set status = 'failed', raw = coalesce(raw, '{}') || '{"closed":"outcome_opt_in"}' where status = 'created'`);
  const old = await db.query<{ gid: string }>(
    `select subscription_gid as gid from shopify_billing_charges
      where status in ('active', 'frozen', 'pending') and subscription_gid is not null and subscription_gid <> $1`,
    [e.shopify_subscription_gid],
  );
  await db.query(
    `update shopify_billing_charges set status = case when status = 'pending' then 'expired' else 'cancelled' end, ended_at = $1, next_check_at = null
      where status in ('active', 'frozen', 'pending')`,
    [now],
  );
  await db.query(
    `update subscriptions set plan_id = $1, interval = 'month', status = 'active', billing_channel = 'shopify', external_subscription_id = $2,
            current_period_start = $3, current_period_end = $4, scheduled_plan_id = null, scheduled_interval = null,
            cancel_at_period_end = false, billing_hold = 'none', billing_hold_since = null, reminded_at = null
      where id = (select id from subscriptions where status in ('trialing', 'active', 'past_due', 'paused') order by created_at desc limit 1)`,
    [e.plan_id, e.shopify_subscription_gid, now, outcomePaidThrough(now)],
  );
  await db.query(
    `update workspaces set billing_channel = 'shopify', status = case when status in ('trialing', 'past_due') then 'active'::workspace_status else status end
      where id = $1`,
    [workspaceId],
  );
  const terms = snapTerms(e.terms);
  await notify(db, workspaceId, 'billing_paid', { label: `${e.plan_name} outcome plan through Shopify`, total_minor: terms.fixedFeeMinor });
  await audit(db, workspaceId, e.agreed_by, 'billing.outcome_opt_in', 'outcome_enrolments', e.id, {
    plan: e.plan_code, mode: e.mode, channel: 'shopify', subscription: e.shopify_subscription_gid, replaced: old.rows.map((x) => x.gid),
  });
  return old.rows.map((x) => x.gid);
}

/**
 * Daily: pending approvals are confirmed (or dropped), and an active Shopify enrolment whose
 * subscription Shopify cancelled (merchant removed it, store closed) ends today.
 */
async function syncShopifyOutcome(pool: Pool, workspaceId: string, shopify: NonNullable<OutcomeBillingDeps['shopify']>, now: Date): Promise<void> {
  await confirmShopifyOutcome(pool, shopify.vault, workspaceId, shopify.api, { now }).catch(() => undefined);
  await syncShopifyTail(pool, workspaceId, shopify, now).catch(() => undefined);
  const found = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const e = (await db.query<EnrolRow>(`${ENROL_SQL} where e.channel = 'shopify' and e.status = 'active' limit 1`)).rows[0];
    if (!e?.shopify_subscription_gid) return null;
    return { e, acct: await shopifyAccount(db, shopify.vault, workspaceId) };
  });
  if (!found?.acct) return;
  const node = await shopify.api.appSubscription(found.acct.shop, found.acct.token, found.e.shopify_subscription_gid!).catch(() => undefined);
  if (!node) return; // unknown or unreachable: change nothing
  const st = chargeStatus(node.status);
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    if (st === 'active' || st === 'frozen') {
      await db.query(
        `update outcome_enrolments set shopify_status = $2, shopify_period_end = coalesce($3::timestamptz, shopify_period_end)
          where id = $1 and (shopify_status is distinct from $2 or shopify_period_end is distinct from coalesce($3::timestamptz, shopify_period_end))`,
        [found.e.id, st, node.currentPeriodEnd],
      );
      return;
    }
    if (st === 'pending') return;
    await endShopifyEnrolment(db, workspaceId, found.e.id, 'cancelled', now);
  });
}

/**
 * After switching back, the Shopify charge stays open until the last month is charged. If the
 * merchant cancels it on Shopify in the meantime, that month can no longer be charged there: it
 * is marked 'cancelled' so the month moves to a Nudgely invoice (invoiceFallbacks).
 */
async function syncShopifyTail(pool: Pool, workspaceId: string, shopify: NonNullable<OutcomeBillingDeps['shopify']>, now: Date): Promise<void> {
  const found = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const rows = (
      await db.query<{ id: string; gid: string }>(
        `select e.id, e.shopify_subscription_gid as gid from outcome_enrolments e
          where e.channel = 'shopify' and e.status = 'ended' and e.activated_at is not null and e.shopify_status in ('active', 'frozen')
            and e.shopify_cancelled_at is null and e.shopify_subscription_gid is not null`,
      )
    ).rows;
    if (!rows.length) return null;
    return { rows, acct: await shopifyAccount(db, shopify.vault, workspaceId) };
  });
  if (!found?.acct) return;
  for (const r of found.rows) {
    const node = await shopify.api.appSubscription(found.acct.shop, found.acct.token, r.gid).catch(() => undefined);
    if (!node) continue;
    const st = chargeStatus(node.status);
    if (node.currentPeriodEnd)
      await withWorkspace(pool, sys(workspaceId), (db) =>
        db.query(`update outcome_enrolments set shopify_period_end = $2 where id = $1 and shopify_period_end is distinct from $2`, [r.id, node.currentPeriodEnd]),
      );
    if (st === 'active' || st === 'frozen' || st === 'pending') continue;
    await withWorkspace(pool, sys(workspaceId), async (db) => {
      const u = await db.query(
        `update outcome_enrolments set shopify_status = 'cancelled', shopify_ended_at = coalesce(shopify_ended_at, $2)
          where id = $1 and shopify_status in ('active', 'frozen') and shopify_cancelled_at is null`,
        [r.id, now],
      );
      if (u.rowCount) await audit(db, workspaceId, null, 'billing.outcome_shopify_ended', 'outcome_enrolments', r.id, { reason: 'cancelled', after_opt_out: true });
    });
  }
}

/** Ends a live Shopify enrolment now (Shopify ended the charge, or the app was uninstalled). */
async function endShopifyEnrolment(db: Queryable, workspaceId: string, id: string, why: 'cancelled' | 'uninstalled', now: Date): Promise<void> {
  const r = await db.query<{ status: string }>(
    `update outcome_enrolments x set status = 'ended', ended_at = $2, shopify_status = $3, shopify_ended_at = $2
       from (select id, status from outcome_enrolments where id = $1 for update) old
      where x.id = old.id and x.status in ('pending', 'active') returning old.status`,
    [id, now, why],
  );
  if (r.rows[0]?.status !== 'active') return;
  // As when switching back: the plan's paid-through date ends now and the brand pays directly next.
  await db.query(
    `update subscriptions set current_period_end = least(coalesce(current_period_end, $1), $1), cancel_at_period_end = true, billing_channel = 'direct'
      where status in ('active', 'past_due', 'paused')`,
    [now],
  );
  await db.query(`update workspaces set billing_channel = 'direct' where id = $1`, [workspaceId]);
  await audit(db, workspaceId, null, 'billing.outcome_shopify_ended', 'outcome_enrolments', id, { reason: why });
}

/** app/uninstalled: Shopify cancels the app's charges, so the outcome plan ends now. */
export async function endShopifyOutcomeOnUninstall(db: Queryable, workspaceId: string, now = new Date()): Promise<void> {
  const rows = await db.query<{ id: string }>(`select id from outcome_enrolments where channel = 'shopify' and status in ('pending', 'active')`);
  for (const r of rows.rows) await endShopifyEnrolment(db, workspaceId, r.id, 'uninstalled', now);
  // A last month still to charge can no longer go through Shopify.
  await db.query(
    `update outcome_enrolments set shopify_status = 'uninstalled', shopify_ended_at = coalesce(shopify_ended_at, $1)
      where channel = 'shopify' and status = 'ended' and shopify_status in ('active', 'frozen') and shopify_cancelled_at is null`,
    [now],
  );
}

/**
 * After switching back to a flat plan, the Shopify subscription stays until the last month's
 * statement is charged (Shopify has no way to charge usage on a cancelled subscription); then we
 * cancel it so the recurring fixed fee stops.
 */
async function cancelSettledShopifyOutcome(pool: Pool, workspaceId: string, shopify: NonNullable<OutcomeBillingDeps['shopify']>, now: Date): Promise<void> {
  const found = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const rows = (
      await db.query<{ id: string; gid: string; ended_at: Date }>(
        `select e.id, e.shopify_subscription_gid as gid, e.ended_at from outcome_enrolments e
          where e.channel = 'shopify' and e.status = 'ended' and e.activated_at is not null and e.shopify_status in ('active', 'frozen')
            and e.shopify_cancelled_at is null and e.shopify_subscription_gid is not null
            and not exists (select 1 from outcome_statements s where s.enrolment_id = e.id and s.status in ('draft', 'final'))`,
      )
    ).rows.filter((r) => now >= outcomeFinalAt(istMonth(r.ended_at)));
    if (!rows.length) return null;
    return { rows, acct: await shopifyAccount(db, shopify.vault, workspaceId) };
  });
  if (!found?.acct) return;
  for (const r of found.rows) {
    try {
      await shopify.api.cancelAppSubscription(found.acct.shop, found.acct.token, r.gid, false);
    } catch {
      continue; // try again tomorrow
    }
    await withWorkspace(pool, sys(workspaceId), async (db) => {
      await db.query(`update outcome_enrolments set shopify_status = 'cancelled', shopify_cancelled_at = $2, shopify_ended_at = coalesce(shopify_ended_at, $2) where id = $1`, [r.id, now]);
      await audit(db, workspaceId, null, 'billing.outcome_shopify_cancelled', 'outcome_enrolments', r.id, { subscription: r.gid });
    });
  }
}

// ---------------------------------------------------------------------------
// Disputes
// ---------------------------------------------------------------------------
async function creditDisputes(db: Queryable, workspaceId: string, supplier: Supplier, now: Date): Promise<OutcomeNotice[]> {
  const rows = (
    await db.query<{ id: string; statement_id: string; line_counted: string; order_number: string | null; invoice_id: string | null; channel: string; charge_path: string | null; place: string | null; month: string }>(
      `select d.id, d.statement_id, l.counted_minor::text as line_counted, l.order_number, s.invoice_id, e.channel, s.charge_path,
              (select place_of_supply from invoices i where i.id = s.invoice_id) as place, to_char(s.month, 'YYYY-MM') as month
         from outcome_disputes d
         join outcome_statement_lines l on l.id = d.line_id
         join outcome_statements s on s.id = d.statement_id
         join outcome_enrolments e on e.id = s.enrolment_id
        where d.status = 'accepted'
        order by d.decided_at
        for update of d`,
    )
  ).rows;
  const notices: OutcomeNotice[] = [];
  for (const d of rows) {
    const s = (
      await db.query<{ basis_minor: string; basis: OutcomeBasis; lift_share: string | null; active_days: number; month_days: number; terms: unknown }>(
        `select basis_minor::text, basis, lift_share::text, active_days, month_days, terms from outcome_statements where id = $1`,
        [d.statement_id],
      )
    ).rows[0]!;
    const share = s.lift_share === null ? null : Number(s.lift_share);
    // Basis already taken off by earlier credited disputes on this statement.
    const prev = await db.query<{ v: string }>(
      `select coalesce(sum(l.counted_minor), 0)::text as v from outcome_disputes d join outcome_statement_lines l on l.id = d.line_id
        where d.statement_id = $1 and d.status = 'credited'`,
      [d.statement_id],
    );
    const removedBefore = lineBasisMinor(Number(prev.rows[0]!.v), share, s.basis);
    const thisBasis = lineBasisMinor(Number(d.line_counted), share, s.basis);
    const terms = snapTerms(s.terms);
    const credit = disputeCredit(
      { terms, basisMinor: Math.max(0, Number(s.basis_minor) - removedBefore), activeDays: s.active_days, monthDays: s.month_days },
      thisBasis,
    );
    let noteId: string | null = null;
    // A GST credit note follows a Nudgely invoice: direct statements and invoice fallbacks (115).
    if (credit > 0 && (d.channel === 'direct' || d.charge_path === 'invoice_fallback') && d.invoice_id) {
      const doc = await issueDoc(
        db,
        workspaceId,
        supplier,
        {
          type: 'credit_note',
          purpose: 'outcome_credit',
          lines: [{ description: `Credit note: order ${d.order_number ?? ''} removed from the ${d.month} outcome statement`.replace('  ', ' '), taxableMinor: credit }],
          status: 'paid',
          placeOfSupply: d.place,
        },
        now,
      );
      noteId = doc.id;
    }
    await db.query(`update outcome_disputes set status = 'credited', credit_minor = $2, credit_note_id = $3 where id = $1`, [d.id, credit, noteId]);
    const payload = { status: 'accepted', order_number: d.order_number, credit_minor: credit, statement_id: d.statement_id };
    await notify(db, workspaceId, 'billing_outcome_dispute', payload);
    await audit(db, workspaceId, null, 'billing.outcome_dispute_credited', 'outcome_disputes', d.id, payload);
    notices.push({ type: 'billing_outcome_dispute', payload });
  }
  return notices;
}

/** Right after staff accept a dispute (the worker would also do it on its next run). */
export async function creditOutcomeDisputes(pool: Pool, workspaceId: string, supplier: Supplier, now = new Date()): Promise<OutcomeNotice[]> {
  if (!UUID_RE.test(workspaceId)) return [];
  return withWorkspace(pool, sys(workspaceId), (db) => creditDisputes(db, workspaceId, supplier, now));
}

/** A brand flags one counted order on a final statement. */
export async function raiseOutcomeDispute(
  pool: Pool,
  actor: Actor,
  input: { lineId: string; reason: OutcomeDisputeReason | string; note?: string | null },
  now = new Date(),
): Promise<{ id: string }> {
  assertCan(actor.role, 'subscription.read');
  if (!UUID_RE.test(input.lineId)) throw new OutcomeError('not_found', 'Order not found on your statements.');
  if (!isDisputeReason(input.reason)) throw new OutcomeError('invalid', 'Choose why this order should not count.');
  const note = (input.note ?? '').trim().slice(0, 1000) || null;
  if (input.reason === 'other' && !note) throw new OutcomeError('invalid', 'Tell us briefly what is wrong with this order.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const l = await db.query<{ statement_id: string; status: string; s_status: string; finalised_at: Date | null; order_number: string | null }>(
      `select l.statement_id, l.status, s.status as s_status, s.finalised_at, l.order_number
         from outcome_statement_lines l join outcome_statements s on s.id = l.statement_id where l.id = $1`,
      [input.lineId],
    );
    const x = l.rows[0];
    if (!x) throw new OutcomeError('not_found', 'Order not found on your statements.');
    if (x.status !== 'counted' && x.status !== 'counted_late') throw new OutcomeError('invalid', 'Only orders that counted towards the fee can be flagged.');
    if (x.s_status === 'draft') throw new OutcomeError('conflict', 'This statement is still a draft and changes every day. You can flag orders once it is final.');
    if (x.finalised_at && now.getTime() - x.finalised_at.getTime() > OUTCOME_DISPUTE_DAYS * DAY)
      throw new OutcomeError('conflict', `Orders can be flagged for ${OUTCOME_DISPUTE_DAYS} days after the statement is final. Contact support for older ones.`);
    try {
      const r = await db.query<{ id: string }>(
        `insert into outcome_disputes (workspace_id, statement_id, line_id, reason, note, raised_by) values ($1, $2, $3, $4, $5, $6) returning id`,
        [actor.workspaceId, x.statement_id, input.lineId, input.reason, note, actor.userId],
      );
      await audit(db, actor.workspaceId, actor.userId, 'billing.outcome_dispute_raised', 'outcome_disputes', r.rows[0]!.id, { reason: input.reason, order: x.order_number });
      return { id: r.rows[0]!.id };
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new OutcomeError('conflict', 'This order is already flagged.');
      throw err;
    }
  });
}

// ---------------------------------------------------------------------------
// Brand pages
// ---------------------------------------------------------------------------
interface SubLite {
  id: string;
  status: string;
  billing_channel: 'direct' | 'shopify';
  plan_code: string;
  plan_name: string;
  price_inr_monthly: string | null;
  price_inr_annual: string | null;
  interval: 'month' | 'year';
  current_period_start: Date | null;
  current_period_end: Date | null;
  created_at: Date;
  price_locked_minor: string | null;
  price_locked_interval: 'month' | 'year' | null;
  locked_plan_code: string | null;
}
async function sub(db: Queryable, lock = false): Promise<SubLite> {
  const r = await db.query<SubLite>(
    `select s.id, s.status, s.billing_channel::text as billing_channel, p.code as plan_code, p.name as plan_name, p.price_inr_monthly::text,
            p.price_inr_annual::text, s.interval, s.current_period_start, s.current_period_end, s.created_at, s.price_locked_minor::text,
            s.price_locked_interval, lp.code as locked_plan_code
       from subscriptions s join plans p on p.id = s.plan_id left join plans lp on lp.id = s.price_locked_plan_id
      where s.status in ('trialing', 'active', 'past_due', 'paused') order by s.created_at desc limit 1${lock ? ' for update of s' : ''}`,
  );
  if (!r.rows[0]) throw new OutcomeError('not_found', 'This workspace has no subscription.');
  return r.rows[0];
}

const STMT_SQL = `select s.id, to_char(s.month, 'YYYY-MM') as month, s.status, p.name as plan_name, s.active_days, s.month_days, s.orders_counted,
         s.counted_minor::text, s.adjustments_minor::text, s.basis, s.basis_note, s.fee_minor::text, s.invoice_id,
         (select round(i.total * 100)::bigint::text from invoices i where i.id = s.invoice_id) as invoice_total,
         s.credit_applied_minor::text, s.due_at, s.paid_at, e.channel, s.shopify_charged_minor::text, s.charge_note, s.charge_error,
         s.charge_path, s.fallback_state, s.fallback_reason, s.fallback_at, s.overlap_credit_minor::text
    from outcome_statements s join outcome_enrolments e on e.id = s.enrolment_id join plans p on p.id = e.plan_id`;

interface StmtRow {
  id: string;
  month: string;
  status: OutcomeStatementSummary['status'];
  plan_name: string;
  active_days: number;
  month_days: number;
  orders_counted: number;
  counted_minor: string;
  adjustments_minor: string;
  basis: OutcomeBasis;
  basis_note: string | null;
  fee_minor: string;
  invoice_id: string | null;
  invoice_total: string | null;
  credit_applied_minor: string;
  due_at: Date | null;
  paid_at: Date | null;
  channel: 'direct' | 'shopify';
  shopify_charged_minor: string | null;
  charge_note: string | null;
  charge_error: string | null;
  charge_path: OutcomeChargePath | null;
  fallback_state: OutcomeFallbackState | null;
  fallback_reason: OutcomeFallbackReason | null;
  fallback_at: Date | null;
  overlap_credit_minor: string;
}

const stmtView = (s: StmtRow): OutcomeStatementSummary => {
  const m = istMonth(new Date(`${s.month}-15T00:00:00+05:30`));
  return {
    id: s.id,
    month: s.month,
    label: monthLabel(m),
    status: s.status,
    planName: s.plan_name,
    activeDays: s.active_days,
    monthDays: s.month_days,
    ordersCounted: s.orders_counted,
    countedMinor: Number(s.counted_minor),
    adjustmentsMinor: Number(s.adjustments_minor),
    basis: s.basis,
    basisNote: s.basis_note,
    feeMinor: Number(s.fee_minor),
    invoiceId: s.invoice_id,
    invoiceTotalMinor: s.invoice_total === null ? null : Number(s.invoice_total),
    creditAppliedMinor: Number(s.credit_applied_minor),
    dueAt: s.due_at,
    paidAt: s.paid_at,
    finalAt: outcomeFinalAt(m),
    channel: s.channel,
    shopifyChargedMinor: s.shopify_charged_minor === null ? null : Number(s.shopify_charged_minor),
    chargeNote: s.charge_note,
    chargeError: s.charge_error,
    chargePath: s.charge_path,
    fallback: s.fallback_state && s.fallback_at ? { state: s.fallback_state, reason: s.fallback_reason, at: s.fallback_at } : null,
    overlapCreditMinor: Number(s.overlap_credit_minor),
  };
};

/** Counted orders and revenue last month under a plan's rules (for the comparison). */
async function lastMonthCounted(db: Queryable, rules: OutcomeRules, now: Date, tags: string[]) {
  const m = previousIstMonth(now);
  let counted = 0;
  let orders = 0;
  for (const { line } of await monthOrders(db, rules, m.start, m.end, tags))
    if (line.status === 'counted') {
      counted += line.countedMinor;
      orders++;
    }
  return { counted, orders };
}

export async function outcomeOverview(pool: Pool, actor: Actor, now = new Date()): Promise<OutcomeOverview> {
  assertCan(actor.role, 'subscription.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const s = await sub(db);
    const enrol = await liveEnrolment(db);
    const termsRows = (await db.query<TermsRow>(`${TERMS_SQL} where t.enabled and p.code in ('starter', 'growth', 'scale') order by p.sort_order`)).rows;
    const tags = await rtoTags(db);
    const offers: OutcomeOffer[] = [];
    for (const r of termsRows) {
      const terms = rowTerms(r);
      const last = await lastMonthCounted(db, terms.rules, now, tags);
      const flat = r.price_inr_monthly === null ? null : Math.round(Number(r.price_inr_monthly) * 100);
      const c = outcomeComparison({ terms, countedMinor: last.counted, orders: last.orders, flatPlanMinor: flat });
      offers.push({
        planCode: r.code,
        planName: r.name,
        flatMonthlyMinor: flat,
        terms,
        rules: describeOutcomeRules(terms.rules, 'attributed'),
        comparison: { wouldPayMinor: c.wouldPayMinor, countedMinor: last.counted, orders: last.orders, sentence: c.sentence, flatMinor: flat },
      });
    }
    const lift = await accountLift(db);
    const statements = (await db.query<StmtRow>(`${STMT_SQL} order by s.month desc, s.created_at desc limit 24`)).rows.map(stmtView);
    const profile = await buyer(db);
    return {
      offers,
      enrolment: enrol ? enrolView(enrol) : null,
      current: { planCode: s.plan_code, planName: s.plan_name, status: s.status, channel: s.billing_channel === 'shopify' ? 'shopify' : 'direct' },
      holdout: {
        exists: lift !== null,
        ready: lift?.state === 'ready' && !lift.srmMismatch,
        note:
          lift === null
            ? 'No holdout yet. Turn one on in Analytics to use "pay only for lift".'
            : lift.state === 'ready' && !lift.srmMismatch
              ? 'Your holdout has enough data to measure lift.'
              : lift.srmMismatch
                ? 'Your holdout groups are not the expected size, so lift cannot be used for billing right now.'
                : 'Your holdout does not have enough data yet.',
      },
      statements,
      creditAvailableMinor: await creditAvailable(db, enrol?.channel ?? 'direct'),
      hasProfile: profile !== null,
      walletNote: OUTCOME_WALLET_INTERACTION,
      lastMonthLabel: monthLabel(previousIstMonth(now)),
    };
  });
}

/** Cheap check for the Billing page: is outcome pricing offered, and is the brand on it? */
export async function outcomeTeaser(pool: Pool, actor: Actor): Promise<{ offered: string[]; enrolledPlan: string | null; unpaid: number }> {
  assertCan(actor.role, 'subscription.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ offered: string[] | null; enrolled: string | null; unpaid: number }>(
      `select (select array_agg(p.name order by p.sort_order) from outcome_plan_terms t join plans p on p.id = t.plan_id
                where t.enabled and p.code in ('starter', 'growth', 'scale')) as offered,
              (select p.name from outcome_enrolments e join plans p on p.id = e.plan_id where e.status in ('pending', 'active') limit 1) as enrolled,
              (select count(*)::int from outcome_statements where status = 'final') as unpaid`,
    );
    const x = r.rows[0]!;
    return { offered: x.offered ?? [], enrolledPlan: x.enrolled, unpaid: x.unpaid };
  });
}

export interface OutcomeStatementLineView {
  id: string;
  orderNumber: string | null;
  placedAt: Date;
  channel: string | null;
  clickAt: Date | null;
  matchMethod: string | null;
  measureMinor: number;
  refundedMinor: number;
  countedMinor: number;
  status: OutcomeLineStatus;
  dispute: { id: string; status: string; reason: string; decisionNote: string | null; creditMinor: number | null } | null;
}

export interface OutcomeStatementView extends OutcomeStatementSummary {
  periodStart: Date;
  periodEnd: Date;
  terms: OutcomeTerms;
  rules: string[];
  mode: OutcomeMode;
  liftShare: number | null;
  deductedMinor: number;
  basisMinor: number;
  fixedMinor: number;
  variableMinor: number;
  capMinor: number;
  minimumMinor: number;
  adjustmentMinor: number;
  canDispute: boolean;
  lines: OutcomeStatementLineView[];
}

export async function outcomeStatement(pool: Pool, actor: Actor, id: string, now = new Date()): Promise<OutcomeStatementView | null> {
  assertCan(actor.role, 'subscription.read');
  if (!UUID_RE.test(id)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<StmtRow & { period_start: Date; period_end: Date; terms: unknown; mode: OutcomeMode; lift_share: string | null; deducted_minor: string; basis_minor: string; fixed_minor: string; variable_minor: string; cap_minor: string; minimum_minor: string; adjustment_minor: string; finalised_at: Date | null }>(
      `select x.*, s.period_start, s.period_end, s.terms, s.mode, s.lift_share::text, s.deducted_minor::text, s.basis_minor::text, s.fixed_minor::text,
              s.variable_minor::text, s.cap_minor::text, s.minimum_minor::text, s.adjustment_minor::text, s.finalised_at
         from (${STMT_SQL} where s.id = $1) x join outcome_statements s on s.id = x.id`,
      [id],
    );
    const s = r.rows[0];
    if (!s) return null;
    const lines = await db.query<{ id: string; order_number: string | null; placed_at: Date; channel: string | null; click_at: Date | null; match_method: string | null; measure_minor: string; refunded_minor: string; counted_minor: string; status: OutcomeLineStatus; d_id: string | null; d_status: string | null; d_reason: string | null; d_note: string | null; d_credit: string | null }>(
      `select l.id, l.order_number, l.placed_at, l.channel, l.click_at, l.match_method, l.measure_minor::text, l.refunded_minor::text,
              l.counted_minor::text, l.status, d.id as d_id, d.status as d_status, d.reason as d_reason, d.decision_note as d_note, d.credit_minor::text as d_credit
         from outcome_statement_lines l
         left join lateral (select * from outcome_disputes d where d.line_id = l.id order by d.raised_at desc limit 1) d on true
        where l.statement_id = $1 order by l.placed_at, l.created_at`,
      [id],
    );
    const terms = snapTerms(s.terms);
    return {
      ...stmtView(s),
      periodStart: s.period_start,
      periodEnd: s.period_end,
      terms,
      rules: describeOutcomeRules(terms.rules, s.mode),
      mode: s.mode,
      liftShare: s.lift_share === null ? null : Number(s.lift_share),
      deductedMinor: Number(s.deducted_minor),
      basisMinor: Number(s.basis_minor),
      fixedMinor: Number(s.fixed_minor),
      variableMinor: Number(s.variable_minor),
      capMinor: Number(s.cap_minor),
      minimumMinor: Number(s.minimum_minor),
      adjustmentMinor: Number(s.adjustment_minor),
      canDispute: s.status !== 'draft' && !!s.finalised_at && now.getTime() - s.finalised_at.getTime() <= OUTCOME_DISPUTE_DAYS * DAY,
      lines: lines.rows.map((l) => ({
        id: l.id,
        orderNumber: l.order_number,
        placedAt: l.placed_at,
        channel: l.channel,
        clickAt: l.click_at,
        matchMethod: l.match_method,
        measureMinor: Number(l.measure_minor),
        refundedMinor: Number(l.refunded_minor),
        countedMinor: Number(l.counted_minor),
        status: l.status,
        dispute: l.d_id ? { id: l.d_id, status: l.d_status!, reason: l.d_reason!, decisionNote: l.d_note, creditMinor: l.d_credit === null ? null : Number(l.d_credit) } : null,
      })),
    };
  });
}

// ---------------------------------------------------------------------------
// Opting in and out
// ---------------------------------------------------------------------------
export interface OptInInput {
  planCode: string;
  mode: OutcomeMode;
  liftFallbackAgreed: boolean;
  /** The brand ticked "I have read how orders are counted". */
  acceptRules: boolean;
}

/**
 * Opt in from today. Unused days of a prepaid flat plan get a GST credit note, netted off the
 * first outcome payment; open plan payment links are closed so the flat price is never paid too.
 */
export async function optInOutcome(pool: Pool, actor: Actor, input: OptInInput, deps: { supplier: Supplier }, now = new Date()): Promise<OutcomeEnrolmentView> {
  assertCan(actor.role, 'subscription.manage');
  if (!input.acceptRules) throw new OutcomeError('invalid', 'Please confirm you have read how orders are counted.');
  const mode: OutcomeMode = input.mode === 'lift' ? 'lift' : 'attributed';
  return withWorkspace(pool, ctx(actor), async (db) => {
    const t = (await db.query<TermsRow>(`${TERMS_SQL} where p.code = $1`, [input.planCode])).rows[0];
    if (!t || !t.enabled) throw new OutcomeError('not_offered', 'Outcome pricing is not offered on this plan.');
    const terms = rowTerms(t);
    if (mode === 'lift' && !terms.liftModeAllowed) throw new OutcomeError('invalid', '"Pay only for lift" is not offered on this plan.');
    if (await liveEnrolment(db, true)) throw new OutcomeError('conflict', 'You are already on an outcome plan. Switch back to a flat plan first.');
    const s = await sub(db, true);
    if (s.billing_channel === 'shopify')
      throw new OutcomeError('conflict', 'Your plan is paid through Shopify, so outcome pricing is approved on Shopify too. Use "Approve on Shopify".');
    if (await shopifyTailOpen(db))
      throw new OutcomeError('conflict', 'Your last outcome month is still being settled through Shopify. You can opt in again once it has been charged.');
    if (s.status !== 'trialing' && s.status !== 'active') throw new OutcomeError('conflict', 'Please clear your unpaid plan first.');
    if (!(await buyer(db))) throw new OutcomeError('profile_required', 'Add your billing details first: they go on the GST invoice.');

    // Unused prepaid flat-plan days (direct payments only).
    let creditNoteId: string | null = null;
    let creditMinor = 0;
    if (s.status === 'active' && s.plan_code !== 'trial' && s.current_period_start && s.current_period_end && s.current_period_end > now) {
      const list = Math.round(Number((s.interval === 'year' ? s.price_inr_annual : s.price_inr_monthly) ?? 0) * 100);
      const locked = s.price_locked_minor !== null && s.locked_plan_code === s.plan_code && s.price_locked_interval === s.interval ? Number(s.price_locked_minor) : null;
      creditMinor = unusedPrepaidMinor(locked ?? list, s.current_period_start, s.current_period_end, now);
      if (creditMinor > 0) {
        const doc = await issueDoc(
          db,
          actor.workspaceId,
          deps.supplier,
          {
            type: 'credit_note',
            purpose: 'outcome_switch_credit',
            lines: [{ description: `Credit note: unused days of the ${s.plan_name} plan after switching to outcome pricing`, taxableMinor: creditMinor }],
            status: 'paid',
            subscriptionId: s.id,
          },
          now,
        );
        creditNoteId = doc.id;
      }
    }
    await db.query(`update payment_transactions set status = 'failed', raw = coalesce(raw, '{}') || '{"closed":"outcome_opt_in"}' where status = 'created'`);
    await db.query(
      `update subscriptions set plan_id = $2, interval = 'month', status = 'active', current_period_start = $3, current_period_end = $4,
              scheduled_plan_id = null, scheduled_interval = null, cancel_at_period_end = false, billing_hold = 'none',
              billing_hold_since = null, reminded_at = null
        where id = $1`,
      [s.id, t.plan_id, now, outcomePaidThrough(now)],
    );
    await db.query(`update workspaces set status = 'active' where id = $1 and status in ('trialing', 'past_due')`, [actor.workspaceId]);
    const e = await db.query<{ id: string }>(
      `insert into outcome_enrolments (workspace_id, plan_id, status, mode, lift_fallback_agreed, terms, terms_version, channel, started_at,
                                       agreed_by, agreed_at, switch_credit_note_id, activated_at)
       values ($1, $2, 'active', $3, $4, $5, $6, 'direct', $7, $8, $7, $9, $7) returning id`,
      [actor.workspaceId, t.plan_id, mode, mode === 'lift' && input.liftFallbackAgreed, terms, t.version, now, actor.userId, creditNoteId],
    );
    await audit(db, actor.workspaceId, actor.userId, 'billing.outcome_opt_in', 'outcome_enrolments', e.rows[0]!.id, {
      plan: t.code, mode, lift_fallback_agreed: mode === 'lift' && input.liftFallbackAgreed, terms_version: t.version, unused_credit_minor: creditMinor,
    });
    const row = (await db.query<EnrolRow>(`${ENROL_SQL} where e.id = $1`, [e.rows[0]!.id])).rows[0]!;
    return enrolView(row);
  });
}

/**
 * Back to a flat plan from now. This month's statement covers the days up to now (fixed fee,
 * cap and minimum prorated); the flat plan's new period starts now and is paid at checkout.
 */
export async function optOutOutcome(pool: Pool, actor: Actor, now = new Date()): Promise<{ planCode: string }> {
  assertCan(actor.role, 'subscription.manage');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const e = await liveEnrolment(db, true);
    if (!e) throw new OutcomeError('not_found', 'You are not on an outcome plan.');
    if (e.status === 'pending') {
      // A Shopify approval not given yet: just drop the request (the flat plan never changed).
      await db.query(`update outcome_enrolments set status = 'ended', ended_at = $2, ended_by = $3, shopify_status = 'cancelled' where id = $1`, [e.id, now, actor.userId]);
      await audit(db, actor.workspaceId, actor.userId, 'billing.outcome_shopify_request_cancelled', 'outcome_enrolments', e.id, { plan: e.plan_code });
      return { planCode: e.plan_code };
    }
    // Shopify: the subscription stays until the last month is charged, then the worker cancels it.
    await db.query(`update outcome_enrolments set status = 'ended', ended_at = $2, ended_by = $3 where id = $1`, [e.id, now, actor.userId]);
    const s = await sub(db, true);
    await db.query(
      `update subscriptions set current_period_end = $2, reminded_at = null, billing_channel = case when $3 then 'direct' else billing_channel end where id = $1`,
      [s.id, now, e.channel === 'shopify'],
    );
    if (e.channel === 'shopify') await db.query(`update workspaces set billing_channel = 'direct' where id = $1`, [actor.workspaceId]);
    await audit(db, actor.workspaceId, actor.userId, 'billing.outcome_opt_out', 'outcome_enrolments', e.id, { plan: e.plan_code });
    return { planCode: e.plan_code };
  });
}

// ---------------------------------------------------------------------------
// Paying a final statement (direct)
// ---------------------------------------------------------------------------
export type PayOutcomeResult = { kind: 'redirect'; url: string; paymentId: string } | { kind: 'settled_by_credit' };

export async function payOutcomeStatement(pool: Pool, actor: Actor, statementId: string, deps: CheckoutDeps, now = new Date()): Promise<PayOutcomeResult> {
  assertCan(actor.role, 'subscription.manage');
  if (!UUID_RE.test(statementId)) throw new OutcomeError('not_found', 'Statement not found.');
  if (!deps.gateway && !deps.sandbox) throw new OutcomeError('not_configured', 'Payments are not set up on this server yet. Contact Nudgely support.');
  const prepared = await withWorkspace(pool, ctx(actor), async (db) => {
    const s = (
      await db.query<{ id: string; status: string; invoice_id: string | null; month: string; channel: string; charge_path: string | null }>(
        `select s.id, s.status, s.invoice_id, to_char(s.month, 'YYYY-MM') as month, e.channel, s.charge_path
           from outcome_statements s join outcome_enrolments e on e.id = s.enrolment_id where s.id = $1 for update of s`,
        [statementId],
      )
    ).rows[0];
    if (!s) throw new OutcomeError('not_found', 'Statement not found.');
    // Invoice fallbacks (115) are paid like direct statements; their dispute credit is already on the invoice.
    const fallback = s.charge_path === 'invoice_fallback';
    if (s.status !== 'final' || !s.invoice_id || (s.channel !== 'direct' && !fallback)) throw new OutcomeError('conflict', 'Nothing to pay on this statement.');
    const inv = (
      await db.query<{ subtotal: string; cgst: string; sgst: string; igst: string; total: string; place_of_supply: string | null; invoice_number: string }>(
        `select subtotal::text, cgst::text, sgst::text, igst::text, total::text, place_of_supply, invoice_number from invoices where id = $1`,
        [s.invoice_id],
      )
    ).rows[0]!;
    const lines = (await db.query<{ description: string; taxable_minor: string }>(`select description, taxable_minor::text from invoice_lines where invoice_id = $1 order by line_no`, [s.invoice_id])).rows.map(
      (l) => ({ description: l.description, taxableMinor: Number(l.taxable_minor) }),
    );
    const total = Math.round(Number(inv.total) * 100);
    const credit = fallback ? { appliedMinor: 0, dueMinor: total } : amountDue(total, await creditAvailable(db, 'direct'));
    if (credit.dueMinor === 0) {
      await db.query(`update invoices set status = 'paid', paid_at = now() where id = $1`, [s.invoice_id]);
      await db.query(`update outcome_statements set status = 'paid', paid_at = $2, credit_applied_minor = $3 where id = $1`, [s.id, now, credit.appliedMinor]);
      await audit(db, actor.workspaceId, actor.userId, 'billing.outcome_paid_by_credit', 'outcome_statements', s.id, { credit_minor: credit.appliedMinor });
      return null;
    }
    const label = `Outcome fee for ${monthLabel(istMonth(new Date(`${s.month}-15T00:00:00+05:30`)))} (invoice ${inv.invoice_number})`;
    const intent: OutcomePaymentIntent = {
      kind: 'outcome_fee',
      label,
      statementId: s.id,
      invoiceId: s.invoice_id,
      creditAppliedMinor: credit.appliedMinor,
      ...(fallback ? { fallback: true } : {}),
      lines: credit.appliedMinor
        ? [...lines, { description: `Credit applied from earlier credit notes (incl. GST): −${formatPaise(credit.appliedMinor)}`, taxableMinor: 0 }]
        : lines,
      taxableMinor: Math.round(Number(inv.subtotal) * 100),
      cgstMinor: Math.round(Number(inv.cgst) * 100),
      sgstMinor: Math.round(Number(inv.sgst) * 100),
      igstMinor: Math.round(Number(inv.igst) * 100),
      totalMinor: credit.dueMinor,
      buyerState: inv.place_of_supply ?? deps.supplier.stateCode,
    };
    await db.query(`update payment_transactions set status = 'failed', raw = coalesce(raw, '{}') || '{"closed":"replaced"}' where status = 'created'`);
    const p = await db.query<{ id: string }>(
      `insert into payment_transactions (workspace_id, provider, purpose, amount, tax_amount, currency, status, intent, expires_at, created_by, invoice_id)
       values ($1, $2, 'invoice', $3, $4, 'INR', 'created', $5, now() + interval '2 days', $6, $7) returning id`,
      [actor.workspaceId, deps.gateway ? deps.gateway.provider.provider : 'sandbox', (credit.dueMinor / 100).toFixed(2),
       ((intent.cgstMinor + intent.sgstMinor + intent.igstMinor) / 100).toFixed(2), intent, actor.userId, s.invoice_id],
    );
    const b = await buyer(db);
    return { id: p.rows[0]!.id, intent, customer: { name: b?.legalName ?? 'Customer', email: b?.emails[0] ?? null } };
  });
  if (!prepared) return { kind: 'settled_by_credit' };
  let url: string;
  let linkId: string | null = null;
  if (deps.gateway) {
    try {
      const link = await deps.gateway.provider.createLink(deps.gateway.keys, {
        referenceId: prepared.id,
        amount: prepared.intent.totalMinor / 100,
        currency: 'INR',
        description: `${prepared.intent.label} (incl. GST)`,
        expiresAt: new Date(now.getTime() + 2 * DAY),
        callbackUrl: deps.returnUrl(prepared.id),
        customer: prepared.customer,
      });
      url = link.url;
      linkId = link.id;
    } catch (err) {
      await withWorkspace(pool, ctx(actor), (db) => db.query(`update payment_transactions set status = 'failed' where id = $1`, [prepared.id]));
      throw new OutcomeError('provider', `The payment page could not be created${err instanceof Error && err.message ? ` (${err.message})` : ''}. Try again.`);
    }
  } else {
    url = deps.returnUrl(prepared.id).replace(/\/return\?.*$/, `/pay/${prepared.id}`);
  }
  await withWorkspace(pool, ctx(actor), (db) => db.query(`update payment_transactions set link_id = $2, link_url = $3 where id = $1`, [prepared.id, linkId, url]));
  return { kind: 'redirect', url, paymentId: prepared.id };
}

/** Called by billing.applyPayment once the gateway says an outcome payment is paid. */
export async function applyOutcomePayment(db: Queryable, workspaceId: string, paymentId: string, createdBy: string | null, intent: OutcomePaymentIntent): Promise<void> {
  await db.query(`update invoices set status = 'paid', paid_at = now(), payment_transaction_id = $2 where id = $1`, [intent.invoiceId, paymentId]);
  await db.query(
    `update outcome_statements set status = 'paid', paid_at = now(), payment_transaction_id = $2,
            credit_applied_minor = case when $4 then credit_applied_minor else $3 end
      where id = $1 and status = 'final'`,
    [intent.statementId, paymentId, intent.creditAppliedMinor, intent.fallback === true],
  );
  await notify(db, workspaceId, 'billing_paid', { label: intent.label, total_minor: intent.totalMinor });
  await audit(db, workspaceId, createdBy, 'billing.outcome_paid', 'payment_transactions', paymentId, { statement_id: intent.statementId, total_minor: intent.totalMinor });
}

// ---------------------------------------------------------------------------
// Console
// ---------------------------------------------------------------------------
async function staffCall<T>(pool: Pool, userId: string, sql: string, params: unknown[]): Promise<T> {
  try {
    return await withUser(pool, userId, async (db) => (await db.query<{ v: T }>(`select ${sql} as v`, [userId, ...params])).rows[0]!.v);
  } catch (err) {
    const { code, message } = err as { code?: string; message?: string };
    if (code === '42501' && message === 'not allowed') throw new OutcomeError('invalid', 'You do not have access to that.');
    if (code === 'P0002') throw new OutcomeError('not_found', 'Not found.');
    if (code === '55000') throw new OutcomeError('conflict', 'This was already decided.');
    if (code === '22023') throw new OutcomeError('invalid', 'Add a short note for the brand.');
    if (code === '23514') throw new OutcomeError('invalid', 'Those numbers do not fit together (check the cap, minimum and fixed fee).');
    throw err;
  }
}

export interface ConsoleOutcomePlan {
  planCode: string;
  planName: string;
  flatMonthlyMinor: number;
  terms: OutcomeTerms | null;
  version: number | null;
  updatedAt: string | null;
  enrolled: number;
}

export function listOutcomeTerms(pool: Pool, userId: string): Promise<ConsoleOutcomePlan[]> {
  return staffCall(pool, userId, 'app.op_terms_console($1)', []);
}

/** Owner only. Terms are checked here (core) and again by table constraints. */
export async function saveOutcomeTerms(pool: Pool, userId: string, planCode: string, raw: Parameters<typeof cleanOutcomeTerms>[0], reason: string | null): Promise<ConsoleOutcomePlan> {
  const c = cleanOutcomeTerms(raw);
  if (!c.ok) throw new OutcomeError('invalid', c.error);
  return staffCall(pool, userId, 'app.op_terms_save($1, $2, $3, $4)', [planCode, c.terms, reason ?? 'Outcome pricing terms saved']);
}

export interface ConsoleOutcomeRevenue {
  activeBrands: number;
  openDisputes: number;
  unpaid: number;
  months: Array<{ month: string; brands: number; statements: number; final: number; paid: number; countedMinor: number; feeMinor: number; creditMinor: number }>;
}

export function outcomeRevenue(pool: Pool, userId: string): Promise<ConsoleOutcomeRevenue> {
  return staffCall(pool, userId, 'app.op_revenue_console($1)', []);
}

export type OutcomeDisputeStatus = 'open' | 'accepted' | 'rejected' | 'credited';
export interface ConsoleOutcomeDispute {
  id: string;
  workspaceId: string;
  statementId: string;
  lineId: string;
  reason: OutcomeDisputeReason;
  note: string | null;
  status: OutcomeDisputeStatus;
  raisedAt: string;
  raisedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  decidedBy: string | null;
  creditMinor: number | null;
  brand: { id: string; name: string; slug: string } | null;
  month: string | null;
  line: {
    orderNumber: string | null;
    placedAt: string;
    channel: string | null;
    countedMinor: number;
    refundedMinor: number;
    matchMethod: string | null;
    clickAt: string | null;
    status: OutcomeLineStatus;
    orderNow: { financialStatus: string | null; cancelled: boolean; returned: boolean; refundedTotal: string; paymentMethod: string } | null;
  } | null;
}

export function listOutcomeDisputes(pool: Pool, userId: string, status: OutcomeDisputeStatus | null = null): Promise<ConsoleOutcomeDispute[]> {
  return staffCall(pool, userId, 'app.op_disputes_console($1, $2)', [status]);
}

/** Owner only. After an accept, call creditOutcomeDisputes for the brand (or let the worker do it). */
export async function decideOutcomeDispute(pool: Pool, userId: string, id: string, accept: boolean, note: string | null): Promise<ConsoleOutcomeDispute> {
  if (!UUID_RE.test(id)) throw new OutcomeError('not_found', 'Not found.');
  return staffCall(pool, userId, 'app.op_dispute_decide($1, $2, $3, $4)', [id, accept, note]);
}

/** Console (migration 115): months Shopify could not charge, billed on a Nudgely invoice instead. */
export interface ConsoleOutcomeFallback {
  statementId: string;
  month: string;
  status: OutcomeStatementSummary['status'];
  state: OutcomeFallbackState;
  reason: OutcomeFallbackReason | null;
  at: string;
  feeMinor: number;
  overlapCreditMinor: number;
  invoiceNumber: string | null;
  invoiceTotalMinor: number | null;
  dueAt: string | null;
  paidAt: string | null;
  brand: { id: string; name: string; slug: string };
}

export function listOutcomeFallbacks(pool: Pool, userId: string): Promise<ConsoleOutcomeFallback[]> {
  return staffCall(pool, userId, 'app.op_fallback_console($1)', []);
}

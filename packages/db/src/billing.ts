import {
  META_PLANNING_RATE_INR,
  PAID_PLANS,
  WALLET_MAX_TOPUP_INR,
  WALLET_MIN_TOPUP_INR,
  addInterval,
  assertCan,
  billingHold,
  effectivePlanPrice,
  priceLockUntil,
  reminderDue,
  financialYear,
  formatPaise,
  formatInvoiceNumber,
  gstSplit,
  GST_STATES,
  hasMarkup,
  markedUpPlanMinor,
  messagesCostMinor,
  NO_MARKUP,
  parseGstin,
  planPriceMinor,
  prorate,
  toMinor,
  walletEntryLabel,
  GST_RATE_BP,
  type BillingHold,
  type BillingInterval,
  type BillingNoticeType,
  type GstSplit,
  type MarkupTerms,
  type Supplier,
  type WorkspaceRole,
} from '@nudgely/core';
import type { GatewayKeys, PaymentGatewayProvider } from '@nudgely/core/ports';
export type { Supplier } from '@nudgely/core';
import { groupSpendSince } from './wa-group-billing';
import { brandMarkupTerms, quoteAgencyMarkup } from './agency-markup';
import { applyOutcomePayment, hasActiveOutcomeEnrolment, type OutcomePaymentIntent } from './outcome-pricing';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Billing (BUILD-PLAN A8, doc 13), direct channel: each plan period is paid up front through a
 * payment link on Nudgely's own Cashfree or Razorpay account (Cashfree when its keys are set),
 * then a GST invoice is issued. Wallet top-ups use the same path. A payment only counts once the
 * gateway's API says the link is paid (checked when the merchant comes back and by the worker),
 * never from anything in a URL.
 *
 * Without Nudgely's gateway keys, a server with ENABLE_SANDBOX_CHANNEL=1 offers a test payment
 * page instead; nothing else differs.
 */

export class BillingError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'not_configured' | 'provider' | 'profile_required' | 'conflict',
    message: string,
  ) {
    super(message);
    this.name = 'BillingError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Nudgely's own Cashfree or Razorpay account, or a test payment page. */
export interface PlatformGateway {
  provider: PaymentGatewayProvider;
  keys: GatewayKeys;
}
export interface CheckoutDeps {
  gateway: PlatformGateway | null;
  sandbox: boolean;
  supplier: Supplier;
  /** Where the gateway sends the merchant back to, for this payment. */
  returnUrl(paymentId: string): string;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export interface PlanOption {
  code: string;
  name: string;
  monthlyMinor: number | null;
  annualMinor: number | null;
  limits: { contacts: number | null; mmh: number | null; seats: number | null };
}

export interface BillingProfile {
  legalName: string;
  gstin: string | null;
  addressLine1: string;
  addressLine2: string | null;
  city: string;
  stateCode: string;
  pincode: string;
  emails: string[];
}

export interface LedgerEntry {
  at: Date;
  type: string;
  amountMinor: number;
  description: string | null;
  /** Plain words for the statement ("AI voice agent minutes · 2.5 min"). */
  label: string;
}

export interface InvoiceSummary {
  id: string;
  number: string;
  issuedAt: Date;
  purpose: string | null;
  description: string;
  totalMinor: number;
}

export interface OpenPayment {
  id: string;
  provider: string;
  url: string | null;
  totalMinor: number;
  label: string;
  createdAt: Date;
}

export interface BillingOverview {
  status: 'trialing' | 'active' | 'past_due' | 'paused' | 'cancelled';
  /** How the live plan is paid: Razorpay/test page ('direct') or the brand's Shopify bill. */
  channel: 'direct' | 'shopify';
  workspaceStatus: string;
  plan: { code: string; name: string };
  interval: BillingInterval;
  periodStart: Date | null;
  periodEnd: Date | null;
  trialEndsAt: Date | null;
  scheduled: { code: string; name: string; interval: BillingInterval } | null;
  cancelAtPeriodEnd: boolean;
  hold: BillingHold;
  holdSince: Date | null;
  usage: { contacts: number; mmh: number; seats: number };
  limits: { contacts: number | null; mmh: number | null; seats: number | null };
  plans: PlanOption[];
  profile: BillingProfile | null;
  wallet: { balanceMinor: number; entries: LedgerEntry[] };
  invoices: InvoiceSummary[];
  openPayment: OpenPayment | null;
  /**
   * F4 price lock: the Nudgely price this brand keeps (before GST and any agency markup), until
   * when, and a higher price it was told about (applies from `pendingChange.appliesAt`).
   */
  priceLock: {
    planCode: string;
    planName: string;
    interval: BillingInterval;
    priceMinor: number;
    until: Date;
    pendingChange: { newMinor: number; appliesAt: Date } | null;
  } | null;
  cancelReason: string | null;
  /** This calendar month (India time): what Nudgely billed, and Meta's estimate (Meta bills directly). */
  spend: {
    nudgelyTaxableMinor: number;
    nudgelyGstMinor: number;
    metaEstimateMinor: number;
    metaMessages: Record<'marketing' | 'utility' | 'authentication', number>;
    /** The estimate includes the agency's messaging service (billed by the agency, not Meta). */
    messagingIncludesAgency: boolean;
    /**
     * AI voice agent minutes taken from the wallet this month (wallet_ledger 'voice_minutes', net of
     * corrections). Wallet usage is taxable value: its GST was invoiced on the top-ups that paid it,
     * so it is shown here and never added to the Nudgely invoices line again.
     */
    voice: { minutes: number; calls: number; amountMinor: number; gstMinor: number };
    /**
     * WhatsApp group posts this month (114): Meta charges once per member reached, at the 1:1
     * rates; Meta bills these directly like 1:1 messages, so they are included in
     * metaEstimateMinor and never taken from the wallet.
     */
    groups: { posts: number; deliveries: number; amountMinor: number };
  };
}

interface SubRow {
  id: string;
  status: BillingOverview['status'];
  plan_id: string;
  plan_code: string;
  plan_name: string;
  price_inr_monthly: string | null;
  price_inr_annual: string | null;
  limits: Record<string, number | null>;
  interval: BillingInterval;
  current_period_start: Date | null;
  current_period_end: Date | null;
  trial_ends_at: Date | null;
  scheduled_plan_id: string | null;
  scheduled_interval: BillingInterval | null;
  cancel_at_period_end: boolean;
  billing_hold: BillingHold;
  billing_hold_since: Date | null;
  reminded_at: Date | null;
  created_at: Date;
  billing_channel: 'direct' | 'shopify';
  price_locked_minor: string | null;
  price_locked_interval: BillingInterval | null;
  price_locked_until: Date | null;
  price_notice_at: Date | null;
  price_notice_minor: string | null;
  price_applies_at: Date | null;
  locked_plan_code: string | null;
  locked_plan_name: string | null;
  cancel_reason: string | null;
}

const SUB_SQL = `select s.id, s.status, s.plan_id, p.code as plan_code, p.name as plan_name,
         p.price_inr_monthly, p.price_inr_annual, p.limits, s.interval, s.current_period_start,
         s.current_period_end, s.trial_ends_at, s.scheduled_plan_id, s.scheduled_interval,
         s.cancel_at_period_end, s.billing_hold, s.billing_hold_since, s.reminded_at, s.created_at,
         s.billing_channel::text as billing_channel, s.price_locked_minor::text, s.price_locked_interval,
         s.price_locked_until, s.price_notice_at, s.price_notice_minor::text, s.price_applies_at,
         lp.code as locked_plan_code, lp.name as locked_plan_name, s.cancel_reason
    from subscriptions s join plans p on p.id = s.plan_id left join plans lp on lp.id = s.price_locked_plan_id
   where s.status in ('trialing', 'active', 'past_due', 'paused')
   order by s.created_at desc limit 1`;

async function liveSub(db: Queryable, lock = false): Promise<SubRow> {
  const r = await db.query<SubRow>(lock ? `${SUB_SQL} for update of s` : SUB_SQL);
  if (!r.rows[0]) throw new BillingError('not_found', 'This workspace has no subscription.');
  return r.rows[0];
}

function toPlan(r: { code: string; name: string; price_inr_monthly: string | null; price_inr_annual: string | null; limits: Record<string, number | null> }): PlanOption {
  const p = { code: r.code, priceInrMonthly: r.price_inr_monthly === null ? null : Number(r.price_inr_monthly), priceInrAnnual: r.price_inr_annual === null ? null : Number(r.price_inr_annual) };
  return {
    code: r.code,
    name: r.name,
    monthlyMinor: planPriceMinor(p, 'month'),
    annualMinor: planPriceMinor(p, 'year'),
    limits: { contacts: r.limits.contacts ?? null, mmh: r.limits.mmh ?? null, seats: r.limits.seats ?? null },
  };
}

/** A brand managed by an agency pays the agency's marked-up price (E6, migration 085). */
function withMarkup(p: PlanOption, t: MarkupTerms): PlanOption {
  if (!hasMarkup(t)) return p;
  return { ...p, monthlyMinor: markedUpPlanMinor(p.monthlyMinor, 'month', t), annualMinor: markedUpPlanMinor(p.annualMinor, 'year', t) };
}

/** Plans at the prices this brand pays: Nudgely's, or with its agency's markup when `terms` is given. */
async function plansFor(db: Queryable, terms: MarkupTerms = NO_MARKUP): Promise<PlanOption[]> {
  const r = await db.query<Parameters<typeof toPlan>[0]>(
    `select code, name, price_inr_monthly::text, price_inr_annual::text, limits from plans
      where code = any($1::text[]) order by sort_order`,
    [[...PAID_PLANS]],
  );
  return r.rows.map((row) => withMarkup(toPlan(row), terms));
}

/**
 * F4 price lock: the brand's locked plan at the price it keeps for a period starting `at` (a
 * higher list price waits for the lock to end and 30 days' notice; a lower one applies at once).
 */
function lockedPlans(plans: PlanOption[], s: SubRow, at: Date): PlanOption[] {
  if (s.price_locked_minor === null || !s.locked_plan_code || !s.price_locked_interval || !s.price_locked_until) return plans;
  const lock = { lockedMinor: Number(s.price_locked_minor), until: s.price_locked_until, noticeAt: s.price_notice_at };
  const key = s.price_locked_interval === 'year' ? 'annualMinor' : 'monthlyMinor';
  return plans.map((p) => {
    if (p.code !== s.locked_plan_code || p[key] === null) return p;
    return { ...p, [key]: effectivePlanPrice(p[key]!, lock, at).priceMinor };
  });
}

/** When a quote's period starts, for the lock: the renewal date if still ahead, else now. */
const lockAt = (s: SubRow, now: Date) => (s.current_period_end && s.current_period_end > now ? s.current_period_end : now);

async function profileFor(db: Queryable): Promise<BillingProfile | null> {
  const r = await db.query<{
    legal_name: string; gstin: string | null; address_line1: string; address_line2: string | null;
    city: string; state_code: string; pincode: string; billing_emails: string[];
  }>(`select legal_name, gstin, address_line1, address_line2, city, state_code, pincode, billing_emails
        from billing_profiles where valid_to is null order by valid_from desc limit 1`);
  const p = r.rows[0];
  return p
    ? { legalName: p.legal_name, gstin: p.gstin, addressLine1: p.address_line1, addressLine2: p.address_line2, city: p.city, stateCode: p.state_code, pincode: p.pincode, emails: p.billing_emails ?? [] }
    : null;
}

/** The period usage counts from: the paid period, or the trial (workspace creation). */
function usageStart(s: SubRow): Date {
  return s.status !== 'trialing' && s.current_period_start ? s.current_period_start : s.created_at;
}

function monthStartIst(now: Date): Date {
  const ist = new Date(now.getTime() + 330 * 60_000);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - 330 * 60_000);
}

const PURPOSE_LABEL: Record<string, string> = { subscription: 'Plan', wallet_topup: 'Wallet top-up', wallet_refund: 'Credit note: wallet refund' };

export async function billingOverview(pool: Pool, actor: Actor, now = new Date()): Promise<BillingOverview> {
  assertCan(actor.role, 'subscription.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const s = await liveSub(db);
    const terms = await brandMarkupTerms(db, actor.workspaceId);
    const plans = lockedPlans(await plansFor(db), s, lockAt(s, now)).map((p) => withMarkup(p, terms));
    const profile = await profileFor(db);
    const usage = await db.query<{ contacts: number; mmh: number; seats: number; ws_status: string }>(
      `select (select count(*)::int from contacts) as contacts,
              (select count(*)::int from messages where sent_at >= $1 and status in ('sent', 'delivered', 'read') and idempotency_key not like 'app:%') as mmh,
              (select count(*)::int from workspace_members where status = 'active' and not platform_staff and not partner_seat) as seats,
              (select status::text from workspaces limit 1) as ws_status`,
      [usageStart(s)],
    );
    const scheduled = s.scheduled_plan_id
      ? (await db.query<{ code: string; name: string }>(`select code, name from plans where id = $1`, [s.scheduled_plan_id])).rows[0]
      : undefined;
    const wallet = await db.query<{ balance: string | null }>(`select coalesce(sum(amount), 0)::text as balance from wallet_ledger`);
    const entries = await db.query<{ created_at: Date; entry_type: string; amount: string; description: string | null }>(
      `select created_at, entry_type, amount::text, description from wallet_ledger order by created_at desc limit 20`,
    );
    const invoices = await db.query<{ id: string; invoice_number: string; issued_at: Date; purpose: string | null; total: string; first_line: string | null }>(
      `select i.id, i.invoice_number, i.issued_at, i.purpose, i.total::text,
              (select description from invoice_lines l where l.invoice_id = i.id order by line_no limit 1) as first_line
         from invoices i where i.status = 'paid' order by i.issued_at desc limit 24`,
    );
    const open = await db.query<{ id: string; provider: string; link_url: string | null; amount: string; purpose: string; intent: { label?: string }; created_at: Date }>(
      `select id, provider, link_url, amount::text, purpose, intent, created_at from payment_transactions
        where status = 'created' and (expires_at is null or expires_at > now()) order by created_at desc limit 1`,
    );
    const from = monthStartIst(now);
    const billed = await db.query<{ taxable: string; gst: string }>(
      `select coalesce(sum(case when invoice_type = 'credit_note' then -subtotal else subtotal end), 0)::text as taxable,
              coalesce(sum(case when invoice_type = 'credit_note' then -tax_total else tax_total end), 0)::text as gst
         from invoices where status = 'paid' and issued_at >= $1`,
      [from],
    );
    const meta = await db.query<{ category: string; n: number }>(
      `select pricing_category as category, count(*)::int as n from messages
        where channel = 'whatsapp' and billable is not false and sent_at >= $1
          and status in ('sent', 'delivered', 'read') and pricing_category in ('marketing', 'utility', 'authentication')
        group by 1`,
      [from],
    );
    const metaMessages = { marketing: 0, utility: 0, authentication: 0 };
    for (const m of meta.rows) metaMessages[m.category as keyof typeof metaMessages] = m.n;
    const groups = await groupSpendSince(db, from);
    const metaEstimateMinor =
      (Object.keys(metaMessages) as Array<keyof typeof metaMessages>).reduce(
        (sum, k) => sum + messagesCostMinor(META_PLANNING_RATE_INR[k], metaMessages[k], terms.messagePercent),
        0,
      ) + groups.amountMinor;
    // Group posts count toward monthly messages once per member reached (114).
    const groupDeliveries = (await groupSpendSince(db, usageStart(s))).deliveries;
    // AI voice agent minutes (111): debits and any corrections of them, this month.
    const voice = await db.query<{ amount: string; minutes: string; calls: number }>(
      `select (select -coalesce(sum(l.amount), 0) from wallet_ledger l
                where l.created_at >= $1
                  and (l.entry_type = 'voice_minutes'
                       or (l.entry_type = 'reversal' and exists (select 1 from wallet_ledger o where o.id = l.reverses_entry_id and o.entry_type = 'voice_minutes'))))::text as amount,
              (select coalesce(sum(billed_seconds), 0) / 60.0 from voice_sessions where finalized_at >= $1 and charge_inr > 0)::text as minutes,
              (select count(*)::int from voice_sessions where finalized_at >= $1 and charge_inr > 0) as calls`,
      [from],
    );
    const voiceMinor = Math.max(0, toMinor(Number(voice.rows[0]?.amount ?? 0)));
    const o = open.rows[0];
    const u = usage.rows[0]!;
    return {
      status: s.status,
      channel: s.billing_channel === 'shopify' ? 'shopify' : 'direct',
      workspaceStatus: u.ws_status,
      plan: { code: s.plan_code, name: s.plan_name },
      interval: s.interval,
      periodStart: s.current_period_start,
      periodEnd: s.current_period_end,
      trialEndsAt: s.trial_ends_at,
      scheduled: scheduled ? { ...scheduled, interval: s.scheduled_interval ?? s.interval } : null,
      cancelAtPeriodEnd: s.cancel_at_period_end,
      hold: s.billing_hold,
      holdSince: s.billing_hold_since,
      usage: { contacts: u.contacts, mmh: u.mmh + groupDeliveries, seats: u.seats },
      limits: { contacts: s.limits.contacts ?? null, mmh: s.limits.mmh ?? null, seats: s.limits.seats ?? null },
      plans,
      profile,
      wallet: {
        balanceMinor: toMinor(Number(wallet.rows[0]?.balance ?? 0)),
        entries: entries.rows.map((e) => ({
          at: e.created_at,
          type: e.entry_type,
          amountMinor: toMinor(Number(e.amount)),
          description: e.description,
          label: walletEntryLabel(e.entry_type, e.description),
        })),
      },
      invoices: invoices.rows.map((i) => ({
        id: i.id, number: i.invoice_number, issuedAt: i.issued_at, purpose: i.purpose,
        description: i.first_line ?? PURPOSE_LABEL[i.purpose ?? ''] ?? 'Invoice', totalMinor: toMinor(Number(i.total)),
      })),
      openPayment: o
        ? { id: o.id, provider: o.provider, url: o.link_url, totalMinor: toMinor(Number(o.amount)), label: o.intent.label ?? PURPOSE_LABEL[o.purpose] ?? 'Payment', createdAt: o.created_at }
        : null,
      priceLock:
        s.price_locked_minor !== null && s.price_locked_until && s.locked_plan_code && s.price_locked_interval && s.billing_channel === 'direct'
          ? {
              planCode: s.locked_plan_code,
              planName: s.locked_plan_name ?? s.locked_plan_code,
              interval: s.price_locked_interval,
              priceMinor: Number(s.price_locked_minor),
              until: s.price_locked_until,
              pendingChange:
                s.price_notice_at && s.price_notice_minor !== null && s.price_applies_at
                  ? { newMinor: Number(s.price_notice_minor), appliesAt: s.price_applies_at }
                  : null,
            }
          : null,
      cancelReason: s.cancel_reason,
      spend: {
        nudgelyTaxableMinor: toMinor(Number(billed.rows[0]?.taxable ?? 0)),
        nudgelyGstMinor: toMinor(Number(billed.rows[0]?.gst ?? 0)),
        metaEstimateMinor,
        metaMessages,
        messagingIncludesAgency: terms.messagePercent > 0,
        voice: {
          minutes: Math.round(Number(voice.rows[0]?.minutes ?? 0) * 10) / 10,
          calls: voice.rows[0]?.calls ?? 0,
          amountMinor: voiceMinor,
          gstMinor: Math.round((voiceMinor * GST_RATE_BP) / 10_000),
        },
        groups,
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Billing details (GSTIN, address)
// ---------------------------------------------------------------------------

export interface BillingProfileInput {
  legalName: string;
  gstin?: string;
  addressLine1: string;
  addressLine2?: string;
  city: string;
  stateCode: string;
  pincode: string;
  emails?: string;
}

export async function saveBillingProfile(pool: Pool, actor: Actor, input: BillingProfileInput): Promise<BillingProfile> {
  assertCan(actor.role, 'subscription.manage');
  const legalName = input.legalName.trim();
  const address1 = input.addressLine1.trim();
  const city = input.city.trim();
  const pincode = input.pincode.trim();
  let stateCode = input.stateCode.trim();
  if (legalName.length < 2 || legalName.length > 200) throw new BillingError('invalid', 'Enter the legal name to put on invoices.');
  if (address1.length < 3 || address1.length > 200) throw new BillingError('invalid', 'Enter the billing address.');
  if (city.length < 2 || city.length > 100) throw new BillingError('invalid', 'Enter the city.');
  if (!/^[1-9][0-9]{5}$/.test(pincode)) throw new BillingError('invalid', 'A PIN code has 6 digits.');
  let gstin: string | null = null;
  if (input.gstin?.trim()) {
    const g = parseGstin(input.gstin);
    if (!g.ok) throw new BillingError('invalid', g.reason);
    gstin = g.gstin;
    // The GSTIN's state decides the place of supply.
    stateCode = g.stateCode;
  }
  if (!GST_STATES[stateCode]) throw new BillingError('invalid', 'Choose the state.');
  const emails = (input.emails ?? '')
    .split(/[\s,;]+/)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (emails.length > 5 || emails.some((e) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) || e.length > 254))
    throw new BillingError('invalid', 'Enter up to 5 valid email addresses for invoices.');
  const address2 = input.addressLine2?.trim() || null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(`update billing_profiles set valid_to = now() where valid_to is null`);
    await db.query(
      `insert into billing_profiles (workspace_id, legal_name, gstin, address_line1, address_line2, city, state_code, pincode, billing_emails, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [actor.workspaceId, legalName, gstin, address1, address2, city, stateCode, pincode, emails, actor.userId],
    );
    await db.query(`update workspaces set legal_name = $1, gstin = $2 where id = $3`, [legalName, gstin, actor.workspaceId]);
    await audit(db, actor.workspaceId, actor.userId, 'billing.profile_saved', 'billing_profiles', actor.workspaceId, { gstin, state_code: stateCode });
    return { legalName, gstin, addressLine1: address1, addressLine2: address2, city, stateCode, pincode, emails };
  });
}

// ---------------------------------------------------------------------------
// Quotes
// ---------------------------------------------------------------------------

export type QuoteKind = 'new' | 'renewal' | 'upgrade' | 'downgrade';
export interface QuoteLine {
  description: string;
  taxableMinor: number;
}
export interface PlanQuote {
  kind: QuoteKind;
  plan: PlanOption;
  interval: BillingInterval;
  lines: QuoteLine[];
  tax: GstSplit;
  /** When the paid period starts and ends if paid now (downgrades: from the next renewal). */
  periodStart: Date;
  periodEnd: Date;
  note: string;
}

const fmtDay = (d: Date) => d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });

function quoteFor(s: SubRow, plans: PlanOption[], code: string, interval: BillingInterval, profile: BillingProfile | null, supplier: Supplier, now: Date): PlanQuote {
  const plan = plans.find((p) => p.code === code);
  if (!plan) throw new BillingError('invalid', 'Choose a plan.');
  const price = interval === 'year' ? plan.annualMinor : plan.monthlyMinor;
  if (!price) throw new BillingError('invalid', 'This plan has custom pricing. Contact us.');
  const label = `Nudgely ${plan.name} plan (${interval === 'year' ? 'yearly' : 'monthly'})`;
  const paidAndCurrent = s.status !== 'trialing' && s.current_period_end !== null && s.current_period_end > now && s.plan_code !== 'trial';
  const tax = (lines: QuoteLine[]) => gstSplit(lines.reduce((a, l) => a + l.taxableMinor, 0), supplier.stateCode, profile?.stateCode);

  if (!paidAndCurrent) {
    // Trial, or the paid period has run out: a new period starts now.
    const end = addInterval(now, interval);
    const lines = [{ description: `${label}, ${fmtDay(now)} – ${fmtDay(end)}`, taxableMinor: price }];
    return { kind: 'new', plan, interval, lines, tax: tax(lines), periodStart: now, periodEnd: end, note: `Your plan starts now and runs to ${fmtDay(end)}.` };
  }
  const current = plans.find((p) => p.code === s.plan_code);
  const periodEnd = s.current_period_end!;
  const periodStart = s.current_period_start ?? s.created_at;
  if (current && current.code === code && s.interval === interval) {
    const end = addInterval(periodEnd, interval);
    const lines = [{ description: `${label}, ${fmtDay(periodEnd)} – ${fmtDay(end)}`, taxableMinor: price }];
    return { kind: 'renewal', plan, interval, lines, tax: tax(lines), periodStart: periodEnd, periodEnd: end, note: `Adds another ${interval} after ${fmtDay(periodEnd)}.` };
  }
  const oldPrice = current ? (s.interval === 'year' ? current.annualMinor : current.monthlyMinor) ?? 0 : 0;
  // Plans rank by their monthly price; yearly to monthly on the same plan also waits for the renewal.
  const smaller = current
    ? (plan.monthlyMinor ?? 0) < (current.monthlyMinor ?? 0) ||
      ((plan.monthlyMinor ?? 0) === (current.monthlyMinor ?? 0) && interval === 'month' && s.interval === 'year')
    : false;
  if (current && smaller) {
    const end = addInterval(periodEnd, interval);
    const lines = [{ description: `${label}, ${fmtDay(periodEnd)} – ${fmtDay(end)}`, taxableMinor: price }];
    return { kind: 'downgrade', plan, interval, lines, tax: tax(lines), periodStart: periodEnd, periodEnd: end, note: `You keep ${current.name} until ${fmtDay(periodEnd)}; ${plan.name} starts at your next renewal.` };
  }
  if (s.interval === interval) {
    // Upgrade inside the period: pay the difference for the days left (doc 13 §9.2).
    const p = prorate(oldPrice, price, periodStart, periodEnd, now);
    const lines = [{ description: `Upgrade to ${plan.name}, ${p.daysRemaining} of ${p.daysInPeriod} days left (to ${fmtDay(periodEnd)}): ${formatPaise(p.chargeMinor)} less ${formatPaise(p.creditMinor)} unused ${current?.name ?? ''}`.replace(/ +/g, ' '), taxableMinor: p.dueMinor }];
    return { kind: 'upgrade', plan, interval, lines, tax: tax(lines), periodStart, periodEnd, note: `${plan.name} starts now; your renewal date stays ${fmtDay(periodEnd)}.` };
  }
  // Changing to yearly (or to a bigger monthly plan from yearly): a new period starts now, with
  // credit for the unused part of the old one.
  const p = prorate(oldPrice, 0, periodStart, periodEnd, now);
  const end = addInterval(now, interval);
  const lines = [
    { description: `${label}, ${fmtDay(now)} – ${fmtDay(end)}`, taxableMinor: price },
    ...(p.creditMinor ? [{ description: `Credit for ${p.daysRemaining} unused days of ${current?.name ?? 'your plan'}`, taxableMinor: -Math.min(p.creditMinor, price) }] : []),
  ];
  return { kind: 'upgrade', plan, interval, lines, tax: tax(lines), periodStart: now, periodEnd: end, note: `Your new plan starts now and runs to ${fmtDay(end)}.` };
}

export async function quotePlan(pool: Pool, actor: Actor, code: string, interval: BillingInterval, supplier: Supplier, now = new Date()): Promise<PlanQuote> {
  assertCan(actor.role, 'subscription.read');
  return withWorkspace(pool, ctx(actor), async (db) =>
    withWorkspaceQuote(db, actor.workspaceId, code, interval, supplier, now),
  );
}

async function withWorkspaceQuote(db: Queryable, workspaceId: string, code: string, interval: BillingInterval, supplier: Supplier, now: Date): Promise<PlanQuote> {
  const s = await liveSub(db);
  const terms = await brandMarkupTerms(db, workspaceId);
  const plans = lockedPlans(await plansFor(db), s, lockAt(s, now)).map((p) => withMarkup(p, terms));
  return quoteFor(s, plans, code, interval, await profileFor(db), supplier, now);
}

// ---------------------------------------------------------------------------
// Checkout
// ---------------------------------------------------------------------------

export type CheckoutInput = { kind: 'plan'; plan: string; interval: BillingInterval } | { kind: 'topup'; amountInr: number };
export type CheckoutResult = { kind: 'redirect'; url: string; paymentId: string } | { kind: 'scheduled'; note: string };

interface Intent {
  /** 'outcome_fee': H5 outcome statement payment (handled by outcome-pricing.ts). */
  kind: 'plan' | 'topup' | 'outcome_fee';
  label: string;
  plan?: string;
  interval?: BillingInterval;
  quoteKind?: QuoteKind;
  periodStart?: string;
  periodEnd?: string;
  lines: QuoteLine[];
  taxableMinor: number;
  cgstMinor: number;
  sgstMinor: number;
  igstMinor: number;
  totalMinor: number;
  buyerState: string;
  /** F4: Nudgely's own price for the plan and interval (before markup and GST), kept as the lock. */
  basePriceMinor?: number;
}

export async function startCheckout(pool: Pool, actor: Actor, input: CheckoutInput, deps: CheckoutDeps, now = new Date()): Promise<CheckoutResult> {
  assertCan(actor.role, input.kind === 'plan' ? 'subscription.manage' : 'wallet.topup');
  if (!deps.gateway && !deps.sandbox)
    throw new BillingError('not_configured', 'Payments are not set up on this server yet. Contact Nudgely support.');
  const prepared = await withWorkspace(pool, ctx(actor), async (db) => {
    const profile = await profileFor(db);
    if (!profile) throw new BillingError('profile_required', 'Add your billing details first: they go on the GST invoice.');
    const s = await liveSub(db, true);
    if (input.kind === 'plan' && s.billing_channel === 'shopify' && !s.cancel_at_period_end)
      throw new BillingError('conflict', 'Your plan is paid through Shopify. Change it from the Shopify section, or cancel it there first.');
    // H5: on an outcome plan the monthly statement replaces the flat price (never both).
    if (input.kind === 'plan' && (await hasActiveOutcomeEnrolment(db)))
      throw new BillingError('conflict', 'You are on outcome pricing. Switch back to a flat plan from the outcome pricing page first.');
    let intent: Intent;
    // The agency's markup inside a plan payment (taxable paise), recorded for its payout.
    let markup: { baseMinor: number; markupMinor: number } | null = null;
    if (input.kind === 'plan') {
      const terms = await brandMarkupTerms(db, actor.workspaceId);
      const basePlans = lockedPlans(await plansFor(db), s, lockAt(s, now));
      const q = quoteFor(s, basePlans.map((p) => withMarkup(p, terms)), input.plan, input.interval, profile, deps.supplier, now);
      if (hasMarkup(terms) && q.kind !== 'downgrade') {
        const base = quoteFor(s, basePlans, input.plan, input.interval, profile, deps.supplier, now);
        markup = { baseMinor: base.tax.taxableMinor, markupMinor: q.tax.taxableMinor - base.tax.taxableMinor };
      }
      if (q.kind === 'downgrade') {
        const plan = await db.query<{ id: string }>(`select id from plans where code = $1`, [q.plan.code]);
        await db.query(`update subscriptions set scheduled_plan_id = $2, scheduled_interval = $3, cancel_at_period_end = false where id = $1`, [s.id, plan.rows[0]!.id, input.interval]);
        await audit(db, actor.workspaceId, actor.userId, 'billing.downgrade_scheduled', 'subscriptions', s.id, { plan: q.plan.code, interval: input.interval });
        return { scheduled: q.note } as const;
      }
      if (q.tax.totalMinor <= 0) throw new BillingError('invalid', 'Nothing to pay for this change.');
      intent = {
        kind: 'plan', label: q.lines[0]!.description, plan: q.plan.code, interval: input.interval, quoteKind: q.kind,
        periodStart: q.periodStart.toISOString(), periodEnd: q.periodEnd.toISOString(), lines: q.lines,
        taxableMinor: q.tax.taxableMinor, cgstMinor: q.tax.cgstMinor, sgstMinor: q.tax.sgstMinor, igstMinor: q.tax.igstMinor,
        totalMinor: q.tax.totalMinor, buyerState: profile.stateCode,
        basePriceMinor: (() => {
          const bp = basePlans.find((p) => p.code === q.plan.code);
          return (input.interval === 'year' ? bp?.annualMinor : bp?.monthlyMinor) ?? undefined;
        })(),
      };
    } else {
      const amount = Math.round(Number(input.amountInr));
      if (!Number.isFinite(amount) || amount < WALLET_MIN_TOPUP_INR || amount > WALLET_MAX_TOPUP_INR)
        throw new BillingError('invalid', `Top up between ${formatPaise(WALLET_MIN_TOPUP_INR * 100)} and ${formatPaise(WALLET_MAX_TOPUP_INR * 100)}.`);
      const tax = gstSplit(amount * 100, deps.supplier.stateCode, profile.stateCode);
      const lines = [{ description: `Nudgely wallet balance`, taxableMinor: amount * 100 }];
      intent = {
        kind: 'topup', label: `Wallet top-up of ${formatPaise(amount * 100)}`, lines,
        taxableMinor: tax.taxableMinor, cgstMinor: tax.cgstMinor, sgstMinor: tax.sgstMinor, igstMinor: tax.igstMinor,
        totalMinor: tax.totalMinor, buyerState: profile.stateCode,
      };
    }
    // One open payment at a time: an earlier unpaid link is replaced.
    await db.query(`update payment_transactions set status = 'failed', raw = coalesce(raw, '{}') || '{"closed":"replaced"}' where status = 'created'`);
    const r = await db.query<{ id: string }>(
      `insert into payment_transactions (workspace_id, provider, purpose, amount, tax_amount, currency, status, intent, expires_at, created_by)
       values ($1, $2, $3, $4, $5, 'INR', 'created', $6, now() + interval '2 days', $7) returning id`,
      [actor.workspaceId, deps.gateway ? deps.gateway.provider.provider : 'sandbox', intent.kind === 'plan' ? 'subscription' : 'wallet_topup',
       (intent.totalMinor / 100).toFixed(2), ((intent.cgstMinor + intent.sgstMinor + intent.igstMinor) / 100).toFixed(2), intent, actor.userId],
    );
    if (markup) await quoteAgencyMarkup(db, 'invoice', r.rows[0]!.id, markup.baseMinor, markup.markupMinor);
    // Prefills the gateway's page (Cashfree needs a customer on every link).
    const customer = { name: profile.legalName, email: profile.emails[0] ?? null };
    return { id: r.rows[0]!.id, intent, customer } as const;
  });
  if ('scheduled' in prepared) return { kind: 'scheduled', note: prepared.scheduled ?? '' };

  const { id, intent, customer } = prepared;
  let url: string;
  let linkId: string | null = null;
  if (deps.gateway) {
    try {
      const link = await deps.gateway.provider.createLink(deps.gateway.keys, {
        referenceId: id,
        amount: intent.totalMinor / 100,
        currency: 'INR',
        description: `${intent.label} (incl. GST)`,
        expiresAt: new Date(now.getTime() + 2 * 86_400_000),
        callbackUrl: deps.returnUrl(id),
        customer,
      });
      url = link.url;
      linkId = link.id;
    } catch (err) {
      await withWorkspace(pool, ctx(actor), (db) => db.query(`update payment_transactions set status = 'failed' where id = $1`, [id]));
      const gwName = deps.gateway.provider.provider === 'cashfree' ? 'Cashfree' : 'Razorpay';
      throw new BillingError('provider', `${gwName} did not create the payment page${err instanceof Error && err.message ? ` (${err.message})` : ''}. Try again.`);
    }
  } else {
    url = deps.returnUrl(id).replace(/\/return\?.*$/, `/pay/${id}`);
  }
  await withWorkspace(pool, ctx(actor), (db) =>
    db.query(`update payment_transactions set link_id = $2, link_url = $3 where id = $1`, [id, linkId, url]),
  );
  return { kind: 'redirect', url, paymentId: id };
}

/** Undo a scheduled downgrade or cancellation. */
export async function keepCurrentPlan(pool: Pool, actor: Actor): Promise<void> {
  assertCan(actor.role, 'subscription.manage');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const s = await liveSub(db, true);
    await db.query(`update subscriptions set scheduled_plan_id = null, scheduled_interval = null, cancel_at_period_end = false where id = $1`, [s.id]);
    await audit(db, actor.workspaceId, actor.userId, 'billing.change_cancelled', 'subscriptions', s.id, {});
  });
}

/** Stop at the end of the paid period (doc 13 §9.4): no renewal reminders, sending pauses then. */
export async function cancelAtPeriodEnd(pool: Pool, actor: Actor, reason?: string | null): Promise<void> {
  assertCan(actor.role, 'subscription.manage');
  // F4: one click, reason optional (no call or email needed).
  const why = (reason ?? '').trim().slice(0, 500) || null;
  await withWorkspace(pool, ctx(actor), async (db) => {
    const s = await liveSub(db, true);
    if (s.status === 'trialing') throw new BillingError('conflict', 'Trials end by themselves; there is nothing to cancel.');
    await db.query(
      `update subscriptions set cancel_at_period_end = true, scheduled_plan_id = null, scheduled_interval = null,
              cancel_reason = $2, cancel_requested_at = now() where id = $1`,
      [s.id, why],
    );
    await audit(db, actor.workspaceId, actor.userId, 'billing.cancel_scheduled', 'subscriptions', s.id, { reason: why });
  });
}

// ---------------------------------------------------------------------------
// Settling payments
// ---------------------------------------------------------------------------

export type SettleResult = 'paid' | 'already_paid' | 'pending' | 'failed' | 'not_found';

interface PaymentRow {
  id: string;
  provider: string;
  purpose: string;
  status: string;
  link_id: string | null;
  intent: Intent;
  created_by: string | null;
}

async function applyPayment(db: Queryable, workspaceId: string, pt: PaymentRow, supplier: Supplier, method: string, now: Date): Promise<void> {
  await db.query(`update payment_transactions set status = 'captured', captured_at = now(), method = $2 where id = $1`, [pt.id, method]);
  const i = pt.intent;
  // H5: an outcome statement's invoice was issued when the statement became final; mark it paid.
  if (i.kind === 'outcome_fee') return applyOutcomePayment(db, workspaceId, pt.id, pt.created_by, i as unknown as OutcomePaymentIntent);
  if (i.kind === 'plan') {
    const s = await liveSub(db, true);
    const plan = await db.query<{ id: string }>(`select id from plans where code = $1`, [i.plan]);
    const renewal = i.quoteKind === 'renewal';
    await db.query(
      `update subscriptions set plan_id = $2, interval = $3, status = 'active',
              current_period_start = case when $6 then coalesce(current_period_start, $4) else $4 end,
              current_period_end = $5, scheduled_plan_id = null, scheduled_interval = null,
              cancel_at_period_end = false, billing_hold = 'none', billing_hold_since = null, reminded_at = null
        where id = $1`,
      [s.id, plan.rows[0]!.id, i.interval, i.periodStart, i.periodEnd, renewal && s.status === 'active'],
    );
    await keepPriceLock(db, s, plan.rows[0]!.id, i, now);
    await db.query(`update workspaces set status = 'active' where id = $1 and status in ('trialing', 'past_due')`, [workspaceId]);
  } else {
    let w = await db.query<{ id: string }>(`select id from wallets limit 1`);
    if (!w.rows[0]) w = await db.query<{ id: string }>(`insert into wallets (workspace_id) values ($1) returning id`, [workspaceId]);
    await db.query(
      `insert into wallet_ledger (workspace_id, wallet_id, entry_type, amount, payment_transaction_id, idempotency_key, description)
       values ($1, $2, 'topup', $3, $4, $5, $6)`,
      [workspaceId, w.rows[0]!.id, (i.taxableMinor / 100).toFixed(2), pt.id, `topup:${pt.id}`, i.label],
    );
    await db.query(
      `update wallets set balance_cached = (select coalesce(sum(amount), 0) from wallet_ledger where wallet_id = $1), balance_cached_at = now() where id = $1`,
      [w.rows[0]!.id],
    );
  }
  await issueInvoice(db, workspaceId, pt, supplier, now);
  await db.query(
    `insert into notifications (workspace_id, user_id, type, payload)
     select $1, m.user_id, 'billing_paid', $2 from workspace_members m
      where m.status = 'active' and m.role::text in ('owner', 'admin') and not m.platform_staff`,
    [workspaceId, { label: i.label, total_minor: i.totalMinor }],
  );
  await audit(db, workspaceId, pt.created_by, i.kind === 'plan' ? 'billing.plan_paid' : 'billing.wallet_topup', 'payment_transactions', pt.id, {
    label: i.label, total_minor: i.totalMinor, plan: i.plan ?? null, interval: i.interval ?? null,
  });
}

/**
 * F4 price lock after a plan payment. The same plan and interval at (or below) the locked price
 * keeps the lock; anything else (a new plan, or the new price once the lock has run out) starts
 * a fresh 12-month lock at the price just paid.
 */
async function keepPriceLock(db: Queryable, s: SubRow, planId: string, i: Intent, now: Date): Promise<void> {
  if (i.basePriceMinor === undefined || !i.interval) return;
  const same = s.locked_plan_code === i.plan && s.price_locked_interval === i.interval && s.price_locked_minor !== null;
  if (same && i.basePriceMinor <= Number(s.price_locked_minor)) {
    await db.query(`update subscriptions set price_locked_minor = least(price_locked_minor, $2) where id = $1`, [s.id, i.basePriceMinor]);
    return;
  }
  await db.query(
    `update subscriptions set price_locked_minor = $2, price_locked_plan_id = $3, price_locked_interval = $4,
            price_locked_until = $5, price_notice_at = null, price_notice_minor = null, price_applies_at = null
      where id = $1`,
    [s.id, i.basePriceMinor, planId, i.interval, priceLockUntil(i.periodStart ? new Date(i.periodStart) : now)],
  );
}

async function issueInvoice(db: Queryable, workspaceId: string, pt: PaymentRow, supplier: Supplier, now: Date): Promise<void> {
  const i = pt.intent;
  const fy = financialYear(now);
  const seq = await db.query<{ n: number }>(`select app.next_invoice_seq($1) as n`, [fy]);
  const number = formatInvoiceNumber(supplier.invoicePrefix, fy, seq.rows[0]!.n);
  const buyer = await profileFor(db);
  const tax = (i.cgstMinor + i.sgstMinor + i.igstMinor) / 100;
  const inv = await db.query<{ id: string }>(
    `insert into invoices (workspace_id, invoice_number, billing_channel, status, currency, subtotal, tax_total, total,
                           buyer_gstin, place_of_supply, period_start, period_end, issued_at, paid_at, supplier, buyer,
                           sac, cgst, sgst, igst, payment_transaction_id, purpose, invoice_type,
                           subscription_id)
     values ($1, $2, 'direct', 'paid', 'INR', $3, $4, $5, $6, $7, $8::timestamptz::date, $9::timestamptz::date, now(), now(), $10, $11,
             $12, $13, $14, $15, $16, $17, 'tax_invoice',
             (select id from subscriptions where workspace_id = $1 and status in ('trialing', 'active', 'past_due', 'paused') order by created_at desc limit 1))
     returning id`,
    [workspaceId, number, (i.taxableMinor / 100).toFixed(2), tax.toFixed(2), (i.totalMinor / 100).toFixed(2),
     buyer?.gstin ?? null, i.buyerState, i.periodStart ?? null, i.periodEnd ?? null, supplier, buyer,
     supplier.sac, (i.cgstMinor / 100).toFixed(2), (i.sgstMinor / 100).toFixed(2), (i.igstMinor / 100).toFixed(2),
     pt.id, pt.purpose],
  );
  let n = 1;
  for (const l of i.lines)
    await db.query(
      `insert into invoice_lines (workspace_id, invoice_id, line_no, description, sac, quantity, unit_price_minor, taxable_minor, tax_rate_bp)
       values ($1, $2, $3, $4, $5, 1, $6, $6, 1800)`,
      [workspaceId, inv.rows[0]!.id, n++, l.description.slice(0, 300), supplier.sac, l.taxableMinor],
    );
  await db.query(`update payment_transactions set invoice_id = $2 where id = $1`, [pt.id, inv.rows[0]!.id]);
}

async function lockPayment(db: Queryable, id: string): Promise<PaymentRow | null> {
  const r = await db.query<PaymentRow>(
    `select id, provider, purpose, status, link_id, intent, created_by from payment_transactions where id = $1 for update`,
    [id],
  );
  return r.rows[0] ?? null;
}

/** Asks the gateway whether a payment link is paid, and applies it once (merchant return and worker). */
export async function settlePayment(pool: Pool, workspaceId: string, paymentId: string, deps: { gateway: PlatformGateway | null; supplier: Supplier }, now = new Date()): Promise<SettleResult> {
  if (!UUID_RE.test(paymentId)) return 'not_found';
  const pt = await withWorkspace(pool, sys(workspaceId), (db) => lockPayment(db, paymentId));
  if (!pt) return 'not_found';
  if (pt.status === 'captured') return 'already_paid';
  if (pt.status !== 'created') return 'failed';
  // A link made on the other gateway (the server's keys changed) waits until it expires.
  if (!deps.gateway || pt.provider !== deps.gateway.provider.provider || !pt.link_id) return 'pending';
  let status: string;
  try {
    status = (await deps.gateway.provider.fetchLink(deps.gateway.keys, pt.link_id)).status;
  } catch {
    return 'pending';
  }
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const fresh = await lockPayment(db, paymentId);
    if (!fresh) return 'not_found';
    if (fresh.status === 'captured') return 'already_paid';
    if (fresh.status !== 'created') return 'failed';
    if (status === 'paid') {
      await applyPayment(db, workspaceId, fresh, deps.supplier, fresh.provider, now);
      return 'paid';
    }
    if (status === 'expired' || status === 'cancelled') {
      await db.query(`update payment_transactions set status = 'failed' where id = $1`, [paymentId]);
      return 'failed';
    }
    return 'pending';
  });
}

/** The test payment page (sandbox only): marks the payment paid without any money moving. */
export async function paySandboxPayment(pool: Pool, actor: Actor, paymentId: string, supplier: Supplier, now = new Date()): Promise<SettleResult> {
  assertCan(actor.role, 'subscription.read');
  if (!UUID_RE.test(paymentId)) return 'not_found';
  return withWorkspace(pool, ctx(actor), async (db) => {
    const pt = await lockPayment(db, paymentId);
    if (!pt) return 'not_found';
    if (pt.provider !== 'sandbox') return 'failed';
    if (pt.status === 'captured') return 'already_paid';
    if (pt.status !== 'created') return 'failed';
    await applyPayment(db, actor.workspaceId, pt, supplier, 'test', now);
    return 'paid';
  });
}

export interface PaymentView {
  id: string;
  provider: string;
  status: string;
  label: string;
  lines: QuoteLine[];
  taxableMinor: number;
  cgstMinor: number;
  sgstMinor: number;
  igstMinor: number;
  totalMinor: number;
  invoiceId: string | null;
}

export async function getPayment(pool: Pool, actor: Actor, paymentId: string): Promise<PaymentView | null> {
  assertCan(actor.role, 'subscription.read');
  if (!UUID_RE.test(paymentId)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; provider: string; status: string; intent: Intent; invoice_id: string | null }>(
      `select id, provider, status, intent, invoice_id from payment_transactions where id = $1`,
      [paymentId],
    );
    const p = r.rows[0];
    if (!p) return null;
    const i = p.intent;
    return { id: p.id, provider: p.provider, status: p.status, label: i.label, lines: i.lines, taxableMinor: i.taxableMinor, cgstMinor: i.cgstMinor, sgstMinor: i.sgstMinor, igstMinor: i.igstMinor, totalMinor: i.totalMinor, invoiceId: p.invoice_id };
  });
}

export function workspacesWithOpenPayments(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => (await db.query<{ id: string }>(`select app.workspaces_with_open_payments($1) as id`, [limit])).rows.map((r) => r.id));
}

/** Worker: check every open gateway link of one workspace; expire old ones. */
export async function checkOpenPayments(pool: Pool, workspaceId: string, deps: { gateway: PlatformGateway | null; supplier: Supplier }, now = new Date()): Promise<{ paid: number; failed: number }> {
  const open = await withWorkspace(pool, sys(workspaceId), async (db) => {
    await db.query(`update payment_transactions set status = 'failed', raw = coalesce(raw, '{}') || '{"closed":"expired"}'
                     where status = 'created' and expires_at < now() - interval '1 hour'`);
    return (await db.query<{ id: string }>(`select id from payment_transactions where status = 'created' and provider in ('razorpay', 'cashfree')`)).rows;
  });
  let paid = 0;
  let failed = 0;
  for (const p of open) {
    const r = await settlePayment(pool, workspaceId, p.id, deps, now);
    if (r === 'paid') paid++;
    if (r === 'failed') failed++;
  }
  return { paid, failed };
}

// ---------------------------------------------------------------------------
// Invoices
// ---------------------------------------------------------------------------

export interface InvoiceView {
  id: string;
  number: string;
  issuedAt: Date;
  supplier: Supplier;
  buyer: BillingProfile | null;
  placeOfSupply: string;
  sac: string | null;
  lines: Array<{ no: number; description: string; taxableMinor: number }>;
  taxableMinor: number;
  cgstMinor: number;
  sgstMinor: number;
  igstMinor: number;
  totalMinor: number;
  paidAt: Date | null;
  periodStart: string | null;
  periodEnd: string | null;
}

export async function getInvoice(pool: Pool, actor: Actor, id: string): Promise<InvoiceView | null> {
  assertCan(actor.role, 'invoices.read');
  if (!UUID_RE.test(id)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string; invoice_number: string; issued_at: Date; supplier: Supplier; buyer: BillingProfile | null; place_of_supply: string;
      sac: string | null; subtotal: string; cgst: string; sgst: string; igst: string; total: string; paid_at: Date | null;
      period_start: string | null; period_end: string | null;
    }>(
      `select id, invoice_number, issued_at, supplier, buyer, place_of_supply, sac, subtotal::text, cgst::text, sgst::text, igst::text,
              total::text, paid_at, period_start::text, period_end::text
         from invoices where id = $1`,
      [id],
    );
    const i = r.rows[0];
    if (!i) return null;
    const lines = await db.query<{ line_no: number; description: string; taxable_minor: string }>(
      `select line_no, description, taxable_minor::text from invoice_lines where invoice_id = $1 order by line_no`,
      [id],
    );
    return {
      id: i.id, number: i.invoice_number, issuedAt: i.issued_at, supplier: i.supplier, buyer: i.buyer, placeOfSupply: i.place_of_supply,
      sac: i.sac, lines: lines.rows.map((l) => ({ no: l.line_no, description: l.description, taxableMinor: Number(l.taxable_minor) })),
      taxableMinor: toMinor(Number(i.subtotal)), cgstMinor: toMinor(Number(i.cgst)), sgstMinor: toMinor(Number(i.sgst)),
      igstMinor: toMinor(Number(i.igst)), totalMinor: toMinor(Number(i.total)), paidAt: i.paid_at, periodStart: i.period_start, periodEnd: i.period_end,
    };
  });
}

// ---------------------------------------------------------------------------
// Lifecycle: trial end, renewal reminders, unpaid holds (worker, hourly)
// ---------------------------------------------------------------------------

export function workspacesForBilling(pool: Pool, limit = 500): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => (await db.query<{ id: string }>(`select app.workspaces_for_billing($1) as id`, [limit])).rows.map((r) => r.id));
}

const HOLD_RANK: Record<BillingHold, number> = { none: 0, marketing: 1, all: 2 };

export interface LifecycleResult {
  hold: BillingHold;
  changed: boolean;
  reminded: boolean;
  status: string;
  /** F4: what the brand was told in-app, for the worker to email too. */
  notices: Array<{ type: BillingNoticeType; payload: Record<string, unknown> }>;
}

export async function runBillingLifecycle(pool: Pool, workspaceId: string, now = new Date()): Promise<LifecycleResult> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const s = await liveSub(db, true);
    const trial = s.status === 'trialing';
    const end = trial ? s.trial_ends_at : s.current_period_end;
    const notices: LifecycleResult['notices'] = [];
    if (!end) return { hold: s.billing_hold, changed: false, reminded: false, status: s.status, notices };
    let hold: BillingHold;
    let status = s.status;
    if (!trial && s.cancel_at_period_end && end <= now) {
      hold = 'all';
      status = 'paused';
    } else {
      hold = billingHold(trial ? 'trial' : 'paid', end, now).hold;
      if (!trial && end <= now) status = 'past_due';
    }
    const changed = hold !== s.billing_hold || status !== s.status;
    if (changed) {
      await db.query(
        `update subscriptions set billing_hold = $2, status = $3,
                billing_hold_since = case when $2 = 'none' then null when billing_hold = 'none' then $4 else billing_hold_since end
          where id = $1`,
        [s.id, hold, status, now],
      );
      if (status === 'past_due') await db.query(`update workspaces set status = 'past_due' where id = $1 and status = 'active'`, [workspaceId]);
      if (HOLD_RANK[hold] > HOLD_RANK[s.billing_hold]) {
        await notifyBilling(db, workspaceId, trial ? 'billing_trial_hold' : 'billing_hold', { hold, cancelled: s.cancel_at_period_end });
        if (trial) notices.push({ type: 'billing_trial_hold', payload: { hold } });
      }
      await audit(db, workspaceId, null, 'billing.hold_changed', 'subscriptions', s.id, { from: s.billing_hold, to: hold, status });
    }
    // F4 reminders, once each and never after a cancellation: trials 3 days and 1 day before
    // they end; paid plans 7 days and 1 day before every renewal. Shopify renews by itself, so
    // its brands are told it will charge them (and how to stop it) instead of "renew now".
    let reminded = false;
    const stage = s.cancel_at_period_end ? null : reminderDue(trial ? 'trial' : 'paid', end, now, s.reminded_at);
    if (stage !== null) {
      const daysLeft = (end.getTime() - now.getTime()) / 86_400_000;
      const type: BillingNoticeType = trial ? 'billing_trial_ending' : s.billing_channel === 'shopify' ? 'billing_auto_renewal' : 'billing_renewal_due';
      const payload: Record<string, unknown> = { days: Math.ceil(daysLeft), ends_at: end.toISOString(), stage };
      if (type === 'billing_renewal_due') {
        const terms = await brandMarkupTerms(db, workspaceId);
        const renewal = lockedPlans(await plansFor(db), s, end).map((p) => withMarkup(p, terms)).find((p) => p.code === s.plan_code);
        payload.plan = s.plan_name;
        const price = s.interval === 'year' ? renewal?.annualMinor : renewal?.monthlyMinor;
        if (price) payload.price_minor = price;
      }
      await db.query(`update subscriptions set reminded_at = $2 where id = $1`, [s.id, now]);
      await notifyBilling(db, workspaceId, type, payload);
      notices.push({ type, payload });
      reminded = true;
    }
    return { hold, changed, reminded, status, notices };
  });
}

async function notifyBilling(db: Queryable, workspaceId: string, type: string, payload: Record<string, unknown>) {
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
// Sending gate
// ---------------------------------------------------------------------------

export type SendStanding = 'ok' | 'marketing_paused' | 'paused';

/** What the worker may send for this workspace now (console suspension and unpaid holds). */
export async function workspaceSendStanding(pool: Pool, workspaceId: string): Promise<SendStanding> {
  if (!UUID_RE.test(workspaceId)) return 'paused';
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ s: SendStanding }>('select app.workspace_send_standing($1) as s', [workspaceId]);
    return r.rows[0]?.s ?? 'paused';
  });
}

/** Whether one message is marketing (paused first when a brand has not paid). */
export async function messageIsMarketing(pool: Pool, workspaceId: string, messageId: string): Promise<boolean> {
  if (!UUID_RE.test(messageId)) return false;
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ purpose: string }>(`select purpose::text from messages where id = $1`, [messageId]);
    return r.rows[0]?.purpose === 'marketing';
  });
}

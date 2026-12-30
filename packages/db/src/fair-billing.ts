import {
  allocateWalletRefund,
  assertCan,
  financialYear,
  formatInvoiceNumber,
  formatPaise,
  priceChangeAppliesAt,
  toMinor,
  type BillingInterval,
  type BillingNoticeType,
  type RefundableTopup,
  type Supplier,
  type WorkspaceRole,
} from '@nudgely/core';
import { ProviderError } from '@nudgely/core/ports';
import type { PlatformGateway } from './billing';
import { BillingError } from './billing';
import { withRole, withUser, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Fair billing (F4, migration 092): price-change notices for locked prices, the people a billing
 * notice is emailed to, and refundable wallets (owner asks, an owner-level staff member approves
 * in the console, the money goes back through the gateway that took each top-up, with a GST
 * credit note per refund line). Gateway calls happen outside any transaction.
 */

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_REFUND_ATTEMPTS = 6;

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

// ---------------------------------------------------------------------------------------------
// Billing notice emails: who gets them
// ---------------------------------------------------------------------------------------------

export interface BillingNotice {
  type: BillingNoticeType;
  payload: Record<string, unknown>;
}

export interface NoticeRecipients {
  brandName: string;
  slug: string;
  /** Owners and admins with a verified email, plus the invoice emails on the billing profile. */
  emails: string[];
}

export async function billingNoticeRecipients(pool: Pool, workspaceId: string): Promise<NoticeRecipients | null> {
  if (!UUID_RE.test(workspaceId)) return null;
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const w = await db.query<{ name: string; slug: string }>(`select name, slug from workspaces where id = $1`, [workspaceId]);
    if (!w.rows[0]) return null;
    const people = await db.query<{ email: string }>(
      `select distinct u.email::text as email from workspace_members m join users u on u.id = m.user_id
        where m.status = 'active' and m.role::text in ('owner', 'admin') and not m.platform_staff
          and u.disabled_at is null and u.email_verified`,
    );
    const profile = await db.query<{ billing_emails: string[] | null }>(
      `select billing_emails from billing_profiles where valid_to is null order by valid_from desc limit 1`,
    );
    const emails = [...new Set([...people.rows.map((r) => r.email.toLowerCase()), ...(profile.rows[0]?.billing_emails ?? [])])].slice(0, 10);
    return { brandName: w.rows[0].name, slug: w.rows[0].slug, emails };
  });
}

// ---------------------------------------------------------------------------------------------
// Price change notices
// ---------------------------------------------------------------------------------------------

/** Brands on a locked price whose plan's list price went up and who were not told yet. */
export function workspacesNeedingPriceNotice(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) =>
    (await db.query<{ id: string }>(`select app.fb_price_notice_due($1) as id`, [limit])).rows.map((r) => r.id),
  );
}

/**
 * Tells one brand about a higher price (in-app now; the worker emails the returned notice).
 * The new price applies from the later of the lock's end and 30 days from now.
 */
export async function sendPriceNotice(pool: Pool, workspaceId: string, now = new Date()): Promise<BillingNotice | null> {
  if (!UUID_RE.test(workspaceId)) return null;
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{
      id: string; locked: string; until: Date; interval: BillingInterval; plan: string; list: string | null;
    }>(
      `select s.id, s.price_locked_minor::text as locked, s.price_locked_until as until, s.price_locked_interval as interval,
              p.name as plan,
              (round(100 * case s.price_locked_interval when 'year' then p.price_inr_annual else p.price_inr_monthly end))::text as list
         from subscriptions s join plans p on p.id = s.price_locked_plan_id
        where s.status in ('active', 'past_due') and s.billing_channel = 'direct'
          and s.price_locked_minor is not null and s.price_notice_at is null
        order by s.created_at desc limit 1 for update of s`,
    );
    const s = r.rows[0];
    if (!s || s.list === null || Number(s.list) <= Number(s.locked)) return null;
    const appliesAt = priceChangeAppliesAt(s.until, now);
    await db.query(
      `update subscriptions set price_notice_at = $2, price_notice_minor = $3, price_applies_at = $4 where id = $1`,
      [s.id, now, Number(s.list), appliesAt],
    );
    const payload = {
      plan: s.plan,
      interval: s.interval,
      old_minor: Number(s.locked),
      new_minor: Number(s.list),
      applies_at: appliesAt.toISOString(),
    };
    await notify(db, workspaceId, 'billing_price_change', payload);
    await audit(db, workspaceId, null, 'billing.price_change_notice', 'subscriptions', s.id, payload);
    return { type: 'billing_price_change', payload };
  });
}

// ---------------------------------------------------------------------------------------------
// Wallet refunds: brand side
// ---------------------------------------------------------------------------------------------

export type RefundStatus = 'requested' | 'approved' | 'rejected' | 'cancelled' | 'refunding' | 'refunded' | 'failed';

export interface WalletRefundView {
  id: string;
  amountMinor: number;
  grossMinor: number | null;
  status: RefundStatus;
  reason: string | null;
  requestedAt: Date;
  decidedAt: Date | null;
  decisionNote: string | null;
  completedAt: Date | null;
}

const REFUND_SQL = `select id, amount_minor::text, gross_minor::text, status, reason, requested_at, decided_at, decision_note, completed_at
                      from wallet_refund_requests`;
type RefundRow = {
  id: string; amount_minor: string; gross_minor: string | null; status: RefundStatus; reason: string | null;
  requested_at: Date; decided_at: Date | null; decision_note: string | null; completed_at: Date | null;
};
const toRefund = (r: RefundRow): WalletRefundView => ({
  id: r.id, amountMinor: Number(r.amount_minor), grossMinor: r.gross_minor === null ? null : Number(r.gross_minor),
  status: r.status, reason: r.reason, requestedAt: r.requested_at, decidedAt: r.decided_at, decisionNote: r.decision_note,
  completedAt: r.completed_at,
});

/** This brand's refund requests, newest first. */
export async function walletRefunds(pool: Pool, actor: Actor): Promise<WalletRefundView[]> {
  assertCan(actor.role, 'subscription.read');
  return withWorkspace(pool, ctx(actor), async (db) =>
    (await db.query<RefundRow>(`${REFUND_SQL} order by requested_at desc limit 20`)).rows.map(toRefund),
  );
}

/**
 * The owner asks for unused wallet balance back (all of it when `amountInr` is empty). Staff
 * approve it in the console; nothing leaves the wallet until then.
 */
export async function requestWalletRefund(
  pool: Pool,
  actor: Actor,
  input: { amountInr?: number | null; reason?: string | null },
): Promise<WalletRefundView> {
  assertCan(actor.role, 'wallet.topup');
  const reason = (input.reason ?? '').trim().slice(0, 1000) || null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const w = await db.query<{ id: string }>(`select id from wallets limit 1 for update`);
    if (!w.rows[0]) throw new BillingError('invalid', 'Your wallet is empty: there is nothing to refund.');
    const bal = await db.query<{ b: string }>(`select coalesce(sum(amount), 0)::text as b from wallet_ledger where wallet_id = $1`, [w.rows[0].id]);
    const balanceMinor = toMinor(Number(bal.rows[0]!.b));
    if (balanceMinor <= 0) throw new BillingError('invalid', 'Your wallet is empty: there is nothing to refund.');
    const want = input.amountInr === null || input.amountInr === undefined || Number.isNaN(Number(input.amountInr)) ? balanceMinor : toMinor(Number(input.amountInr));
    if (want <= 0) throw new BillingError('invalid', 'Enter the amount to refund, or leave it empty for the whole balance.');
    if (want > balanceMinor) throw new BillingError('invalid', `You can ask for up to ${formatPaise(balanceMinor)}, your unused balance.`);
    const open = await db.query(`select 1 from wallet_refund_requests where status in ('requested', 'approved', 'refunding')`);
    if (open.rowCount) throw new BillingError('conflict', 'You already have a refund request in progress.');
    const r = await db.query<RefundRow>(
      `insert into wallet_refund_requests (workspace_id, wallet_id, amount_minor, reason, requested_by)
       values ($1, $2, $3, $4, $5)
       returning id, amount_minor::text, gross_minor::text, status, reason, requested_at, decided_at, decision_note, completed_at`,
      [actor.workspaceId, w.rows[0].id, want, reason, actor.userId],
    );
    await audit(db, actor.workspaceId, actor.userId, 'billing.refund_requested', 'wallet_refund_requests', r.rows[0]!.id, { amount_minor: want });
    return toRefund(r.rows[0]!);
  });
}

/** Withdraw a request staff have not decided yet. */
export async function cancelWalletRefund(pool: Pool, actor: Actor, id: string): Promise<boolean> {
  assertCan(actor.role, 'wallet.topup');
  if (!UUID_RE.test(id)) return false;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query(`update wallet_refund_requests set status = 'cancelled', completed_at = now(), updated_at = now()
                               where id = $1 and status = 'requested'`, [id]);
    if (r.rowCount) await audit(db, actor.workspaceId, actor.userId, 'billing.refund_cancelled', 'wallet_refund_requests', id, {});
    return Boolean(r.rowCount);
  });
}

// ---------------------------------------------------------------------------------------------
// Wallet refunds: console
// ---------------------------------------------------------------------------------------------

export interface ConsoleRefund {
  id: string;
  workspaceId: string;
  amountMinor: number;
  grossMinor: number | null;
  status: RefundStatus;
  reason: string | null;
  requestedAt: string;
  requestedBy: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  completedAt: string | null;
  brand: { id: string; name: string; slug: string } | null;
  balanceMinor: number;
  lines: Array<{
    id: string; provider: string; method: 'gateway' | 'manual'; taxableMinor: number; gstMinor: number; grossMinor: number;
    status: 'pending' | 'sent' | 'processed' | 'failed'; providerRefundId: string | null; lastError: string | null; processedAt: string | null;
  }>;
}

async function staffCall<T>(pool: Pool, userId: string, sql: string, params: unknown[]): Promise<T> {
  try {
    return await withUser(pool, userId, async (db) => (await db.query<{ v: T }>(`select ${sql} as v`, [userId, ...params])).rows[0]!.v);
  } catch (err) {
    const { code, message } = err as { code?: string; message?: string };
    if (code === '42501' && message === 'not allowed') throw new BillingError('invalid', 'You do not have access to that.');
    if (code === 'P0002') throw new BillingError('not_found', 'Not found.');
    if (code === '55000') throw new BillingError('conflict', 'This was already decided or cannot change now.');
    if (code === '22023') throw new BillingError('invalid', 'Add a short note.');
    throw err;
  }
}

/** Refund requests for the console (owner, developer and support staff read). */
export function listWalletRefunds(pool: Pool, userId: string, status: RefundStatus | null = null): Promise<ConsoleRefund[]> {
  return staffCall(pool, userId, 'app.fb_refunds_console($1, $2)', [status]);
}

/** Owner-level staff approve (then call prepare + process) or reject with a note for the brand. */
export async function decideWalletRefund(pool: Pool, userId: string, id: string, approve: boolean, note: string | null): Promise<ConsoleRefund> {
  if (!UUID_RE.test(id)) throw new BillingError('not_found', 'Not found.');
  const r = await staffCall<ConsoleRefund>(pool, userId, 'app.fb_refund_decide($1, $2, $3, $4)', [id, approve, note]);
  if (!approve)
    await withWorkspace(pool, sys(r.workspaceId), (db) =>
      notify(db, r.workspaceId, 'billing_refund_update', { status: 'rejected', note: r.decisionNote, request_id: id }),
    );
  return r;
}

/** Owner-level staff record a line paid back by hand (bank transfer reference). */
export async function markRefundLinePaid(pool: Pool, userId: string, lineId: string, reference: string): Promise<string> {
  if (!UUID_RE.test(lineId)) throw new BillingError('not_found', 'Not found.');
  return staffCall(pool, userId, 'app.fb_refund_line_manual($1, $2, $3)', [lineId, reference]);
}

// ---------------------------------------------------------------------------------------------
// Wallet refunds: doing them (console action right after approval, and the worker)
// ---------------------------------------------------------------------------------------------

export function workspacesWithRefundWork(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) =>
    (await db.query<{ id: string }>(`select app.fb_refund_work($1) as id`, [limit])).rows.map((r) => r.id),
  );
}

interface TopupIntent {
  taxableMinor: number;
  totalMinor: number;
  igstMinor: number;
}

/**
 * Splits approved requests over the top-ups that paid for them and takes the amount out of the
 * wallet (one ledger row per request, so it never happens twice).
 */
async function prepareRefunds(db: Queryable, workspaceId: string, now: Date): Promise<void> {
  const reqs = await db.query<{ id: string; wallet_id: string; amount_minor: string }>(
    `select r.id, r.wallet_id, r.amount_minor::text from wallet_refund_requests r
      where r.status = 'approved' and not exists (select 1 from wallet_refund_lines l where l.request_id = r.id)
      for update of r`,
  );
  for (const r of reqs.rows) {
    const bal = await db.query<{ b: string }>(`select coalesce(sum(amount), 0)::text as b from wallet_ledger where wallet_id = $1`, [r.wallet_id]);
    const amount = Math.min(Number(r.amount_minor), toMinor(Number(bal.rows[0]!.b)));
    const t = await db.query<{ id: string; provider: string; captured_at: Date; intent: TopupIntent; refunded: string }>(
      `select p.id, p.provider, p.captured_at, p.intent,
              coalesce((select sum(l.taxable_minor) from wallet_refund_lines l where l.payment_transaction_id = p.id and l.status <> 'failed'), 0)::text as refunded
         from payment_transactions p where p.purpose = 'wallet_topup' and p.status = 'captured' and p.captured_at is not null`,
    );
    const topups: RefundableTopup[] = t.rows
      .filter((x) => x.intent && x.intent.taxableMinor > 0)
      .map((x) => ({ paymentId: x.id, provider: x.provider, capturedAt: x.captured_at, taxableMinor: x.intent.taxableMinor, totalMinor: x.intent.totalMinor, refundedTaxableMinor: Number(x.refunded) }));
    const { lines } = allocateWalletRefund(amount, topups, now);
    const taxable = lines.reduce((a, l) => a + l.taxableMinor, 0);
    if (taxable <= 0) {
      await db.query(`update wallet_refund_requests set status = 'failed', completed_at = now(), updated_at = now(),
                             decision_note = coalesce(decision_note, 'No paid top-up left to refund against.') where id = $1`, [r.id]);
      continue;
    }
    for (const l of lines)
      await db.query(
        `insert into wallet_refund_lines (workspace_id, request_id, payment_transaction_id, provider, method, taxable_minor, gst_minor, gross_minor)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [workspaceId, r.id, l.paymentId, l.provider, l.method, l.taxableMinor, l.gstMinor, l.grossMinor],
      );
    await db.query(
      `insert into wallet_ledger (workspace_id, wallet_id, entry_type, amount, idempotency_key, description)
       values ($1, $2, 'adjustment', $3, $4, 'Refund of unused balance to your payment method')`,
      [workspaceId, r.wallet_id, (-taxable / 100).toFixed(2), `refund:${r.id}`],
    );
    await db.query(
      `update wallets set balance_cached = (select coalesce(sum(amount), 0) from wallet_ledger where wallet_id = $1), balance_cached_at = now() where id = $1`,
      [r.wallet_id],
    );
    const gross = lines.reduce((a, l) => a + l.grossMinor, 0);
    await db.query(`update wallet_refund_requests set status = 'refunding', amount_minor = $2, gross_minor = $3, updated_at = now() where id = $1`, [r.id, taxable, gross]);
    await notify(db, workspaceId, 'billing_refund_update', { status: 'approved', gross_minor: gross, request_id: r.id });
    await audit(db, workspaceId, null, 'billing.refund_started', 'wallet_refund_requests', r.id, { taxable_minor: taxable, gross_minor: gross, lines: lines.length });
  }
}

/** A GST credit note for one refunded line (same series as invoices). */
async function issueCreditNote(db: Queryable, workspaceId: string, line: LineRow, supplier: Supplier, now: Date): Promise<void> {
  const fy = financialYear(now);
  const seq = await db.query<{ n: number }>(`select app.next_invoice_seq($1) as n`, [fy]);
  const number = formatInvoiceNumber(supplier.invoicePrefix, fy, seq.rows[0]!.n);
  const buyer = (await db.query<{ legal_name: string; gstin: string | null; state_code: string; address_line1: string; address_line2: string | null; city: string; pincode: string; billing_emails: string[] }>(
    `select legal_name, gstin, state_code, address_line1, address_line2, city, pincode, billing_emails from billing_profiles where valid_to is null order by valid_from desc limit 1`,
  )).rows[0];
  const buyerJson = buyer
    ? { legalName: buyer.legal_name, gstin: buyer.gstin, addressLine1: buyer.address_line1, addressLine2: buyer.address_line2, city: buyer.city, stateCode: buyer.state_code, pincode: buyer.pincode, emails: buyer.billing_emails ?? [] }
    : null;
  const igst = (line.intent?.igstMinor ?? 0) > 0 ? line.gst_minor : 0;
  const cgst = igst ? 0 : Math.floor(line.gst_minor / 2);
  const sgst = igst ? 0 : line.gst_minor - cgst;
  const inv = await db.query<{ id: string }>(
    `insert into invoices (workspace_id, invoice_number, billing_channel, status, currency, subtotal, tax_total, total,
                           buyer_gstin, place_of_supply, issued_at, paid_at, supplier, buyer, sac, cgst, sgst, igst,
                           payment_transaction_id, purpose, invoice_type)
     values ($1, $2, 'direct', 'paid', 'INR', $3, $4, $5, $6, $7, now(), now(), $8, $9, $10, $11, $12, $13, $14, 'wallet_refund', 'credit_note')
     returning id`,
    [workspaceId, number, (line.taxable_minor / 100).toFixed(2), (line.gst_minor / 100).toFixed(2), (line.gross_minor / 100).toFixed(2),
     buyer?.gstin ?? null, buyer?.state_code ?? supplier.stateCode, supplier, buyerJson, supplier.sac,
     (cgst / 100).toFixed(2), (sgst / 100).toFixed(2), (igst / 100).toFixed(2), line.payment_transaction_id],
  );
  await db.query(
    `insert into invoice_lines (workspace_id, invoice_id, line_no, description, sac, quantity, unit_price_minor, taxable_minor, tax_rate_bp)
     values ($1, $2, 1, $3, $4, 1, $5, $5, 1800)`,
    [workspaceId, inv.rows[0]!.id, 'Credit note: refund of unused Nudgely wallet balance', supplier.sac, line.taxable_minor],
  );
  await db.query(`update wallet_refund_lines set credit_note_id = $2 where id = $1`, [line.id, inv.rows[0]!.id]);
}

interface LineRow {
  id: string;
  request_id: string;
  payment_transaction_id: string;
  provider: string;
  method: 'gateway' | 'manual';
  status: 'pending' | 'sent' | 'processed' | 'failed';
  taxable_minor: number;
  gst_minor: number;
  gross_minor: number;
  attempts: number;
  provider_refund_id: string | null;
  credit_note_id: string | null;
  link_id: string | null;
  payment_ref: string | null;
  intent: TopupIntent | null;
}

const LINE_SQL = `select l.id, l.request_id, l.payment_transaction_id, l.provider, l.method, l.status,
                         l.taxable_minor::int, l.gst_minor::int, l.gross_minor::int, l.attempts, l.provider_refund_id, l.credit_note_id,
                         p.link_id, p.external_payment_id as payment_ref, p.intent
                    from wallet_refund_lines l join payment_transactions p on p.id = l.payment_transaction_id`;

export interface RefundRunResult {
  processed: number;
  failed: number;
  pending: number;
  /** Requests that finished in this run, for the email notice. */
  notices: BillingNotice[];
}

/**
 * Moves one brand's refunds along: allocates approved requests, sends gateway lines (or asks
 * about ones already sent), restores the balance of lines that failed, issues credit notes, and
 * closes requests whose lines are all done.
 */
export async function processWalletRefunds(
  pool: Pool,
  workspaceId: string,
  deps: { gateway: PlatformGateway | null; supplier: Supplier },
  now = new Date(),
): Promise<RefundRunResult> {
  const out: RefundRunResult = { processed: 0, failed: 0, pending: 0, notices: [] };
  if (!UUID_RE.test(workspaceId)) return out;
  const work = await withWorkspace(pool, sys(workspaceId), async (db) => {
    await prepareRefunds(db, workspaceId, now);
    return (await db.query<LineRow>(`${LINE_SQL} where l.status in ('pending', 'sent') and l.method = 'gateway' order by l.created_at`)).rows;
  });

  for (const l of work) {
    const gw = deps.gateway;
    if (!gw || gw.provider.provider !== l.provider || !gw.provider.createRefund || !gw.provider.fetchRefund) {
      // Paid through a gateway this server has no keys for: pay it back by hand.
      if (l.status === 'pending')
        await withWorkspace(pool, sys(workspaceId), (db) =>
          db.query(`update wallet_refund_lines set method = 'manual', last_error = $2, updated_at = now() where id = $1 and status = 'pending'`, [
            l.id, `No ${l.provider} keys on this server: refund it by hand and record the reference.`,
          ]),
        );
      out.pending++;
      continue;
    }
    try {
      let ref = l.payment_ref;
      if (!ref && l.link_id) {
        ref = (await gw.provider.fetchLink(gw.keys, l.link_id)).paymentRef ?? null;
        if (ref)
          await withWorkspace(pool, sys(workspaceId), (db) =>
            db.query(
              `update payment_transactions p set external_payment_id = $2 where p.id = $1 and p.external_payment_id is null
                  and not exists (select 1 from payment_transactions o where o.provider = p.provider and o.external_payment_id = $2)`,
              [l.payment_transaction_id, ref],
            ),
          );
      }
      if (!ref) throw new ProviderError('bad_request', false, 'The gateway has no payment for this top-up to refund.');
      const g = l.provider_refund_id
        ? await gw.provider.fetchRefund(gw.keys, { paymentRef: ref, refundId: l.id, providerRefundId: l.provider_refund_id })
        : await gw.provider.createRefund(gw.keys, { paymentRef: ref, refundId: l.id, amount: l.gross_minor / 100, note: 'Nudgely wallet refund' });
      const status = g.status === 'processed' ? 'processed' : g.status === 'failed' ? 'failed' : 'sent';
      await withWorkspace(pool, sys(workspaceId), async (db) => {
        await db.query(
          `update wallet_refund_lines set provider_refund_id = $2, status = $3, provider_status = $4, last_error = null,
                  attempts = attempts + $5, updated_at = now(),
                  processed_at = case when $3 = 'processed' then coalesce(processed_at, now()) else processed_at end
            where id = $1 and status in ('pending', 'sent')`,
          [l.id, g.id, status, g.providerStatus?.slice(0, 60) ?? null, l.provider_refund_id ? 0 : 1],
        );
      });
      if (status === 'processed') out.processed++;
      else if (status === 'failed') out.failed++;
      else out.pending++;
    } catch (err) {
      const pe = err instanceof ProviderError ? err : null;
      const attempts = l.attempts + 1;
      // A refusal before the gateway has the refund is final; an outage is retried.
      const final = !l.provider_refund_id && (pe?.kind === 'bad_request' || attempts >= MAX_REFUND_ATTEMPTS);
      const message = pe?.kind === 'bad_request' ? (pe.providerCode ?? 'The gateway refused the refund.') : 'The gateway could not be reached; retrying.';
      await withWorkspace(pool, sys(workspaceId), (db) =>
        db.query(
          `update wallet_refund_lines set attempts = attempts + $4, last_error = $2, updated_at = now(),
                  status = case when $3 then 'failed' else status end
            where id = $1 and status in ('pending', 'sent')`,
          [l.id, String(message).slice(0, 300), final, l.provider_refund_id ? 0 : 1],
        ),
      );
      if (final) out.failed++;
      else out.pending++;
    }
  }

  // Credit notes, balance back for failed lines, and requests that are done.
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    const done = (await db.query<LineRow>(`${LINE_SQL} where l.status = 'processed' and l.credit_note_id is null`)).rows;
    for (const l of done) await issueCreditNote(db, workspaceId, l, deps.supplier, now);
    const failed = (await db.query<LineRow & { wallet_id: string }>(
      `${LINE_SQL.replace('from wallet_refund_lines l', ', r.wallet_id from wallet_refund_lines l join wallet_refund_requests r on r.id = l.request_id')}
        where l.status = 'failed' and not exists (select 1 from wallet_ledger x where x.idempotency_key = 'refund-restore:' || l.id::text)`,
    )).rows;
    for (const l of failed) {
      await db.query(
        `insert into wallet_ledger (workspace_id, wallet_id, entry_type, amount, idempotency_key, description)
         values ($1, $2, 'adjustment', $3, $4, 'Refund did not go through: balance restored')`,
        [workspaceId, l.wallet_id, (l.taxable_minor / 100).toFixed(2), `refund-restore:${l.id}`],
      );
      await db.query(
        `update wallets set balance_cached = (select coalesce(sum(amount), 0) from wallet_ledger where wallet_id = $1), balance_cached_at = now() where id = $1`,
        [l.wallet_id],
      );
    }
    const finished = await db.query<{ id: string; gross: string; any_processed: boolean }>(
      `select r.id, coalesce(sum(l.gross_minor) filter (where l.status = 'processed'), 0)::text as gross,
              bool_or(l.status = 'processed') as any_processed
         from wallet_refund_requests r join wallet_refund_lines l on l.request_id = r.id
        where r.status = 'refunding'
        group by r.id
       having bool_and(l.status in ('processed', 'failed'))`,
    );
    for (const f of finished.rows) {
      const status = f.any_processed ? 'refunded' : 'failed';
      await db.query(`update wallet_refund_requests set status = $2, gross_minor = case when $2 = 'refunded' then $3 else gross_minor end,
                             completed_at = now(), updated_at = now() where id = $1`, [f.id, status, Number(f.gross)]);
      const payload = { status, gross_minor: Number(f.gross), request_id: f.id };
      await notify(db, workspaceId, 'billing_refund_update', payload);
      await audit(db, workspaceId, null, `billing.refund_${status}`, 'wallet_refund_requests', f.id, payload);
      out.notices.push({ type: 'billing_refund_update', payload });
    }
  });
  return out;
}

import {
  PAID_PLANS,
  assertCan,
  chargeStatus,
  markedUpPlanMinor,
  nudgelyPlanForShopify,
  shopifyManagedPricingUrl,
  toMinor,
  shopifyAmount,
  shopifyChargeName,
  type ShopifyAppSubscription,
  type ShopifyChargeStatus,
  type ShopifyPlanMap,
  type ShopifyPricingMode,
  type WorkspaceRole,
} from '@nudgely/core';
import { brandMarkupTerms, noteShopifyMarkupPeriod, quoteAgencyMarkup } from './agency-markup';
import { BillingError } from './billing';
import type { CredentialVault } from './credentials';
import { endShopifyOutcomeOnUninstall, shopifyOutcomeBlocksPlanCharge } from './outcome-pricing';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Shopify Billing (E2). A brand whose workspace is linked to a Shopify store may pay for its plan
 * through Shopify instead of Razorpay. Each attempt is one row in shopify_billing_charges (one
 * Shopify AppSubscription, every 30 days at the plan's monthly INR price):
 *
 *   start   → appSubscriptionCreate, the merchant approves on Shopify's confirmationUrl
 *   confirm → currentAppInstallation.activeSubscriptions says ACTIVE (on the return URL, after an
 *             app_subscriptions/update webhook, and by the worker before each 30-day roll-over)
 *             → the live subscription moves to billing_channel 'shopify' with that plan and
 *             period, so limits, meters and holds work as for Razorpay
 *   cancel  → appSubscriptionCancel; the plan works until the paid period ends.
 *
 * Nothing in a URL is trusted: only Shopify's API (with the store's offline token) activates a
 * plan. Shopify sends the invoice, so no Nudgely GST invoice is issued for these charges.
 */

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What the adapter (ShopifyAdminClient) offers; tests pass a fake. */
export interface ShopifyBillingApi {
  createAppSubscription(
    shop: string,
    token: string,
    input: { name: string; amount: string; currency: string; returnUrl: string; test: boolean },
  ): Promise<{ id: string; status: string; confirmationUrl: string }>;
  cancelAppSubscription(shop: string, token: string, id: string, prorate?: boolean): Promise<{ id: string; status: string }>;
  activeAppSubscriptions(shop: string, token: string): Promise<ShopifyAppSubscription[]>;
}

/** Pending charges the merchant never approved are dropped after this long. */
export const SHOPIFY_PENDING_TTL_MS = 2 * 86_400_000;
const PERIOD_MS = 30 * 86_400_000;

export interface ShopifyChargeView {
  id: string;
  planCode: string;
  planName: string;
  amountMinor: number;
  currency: string;
  test: boolean;
  status: ShopifyChargeStatus;
  confirmationUrl: string | null;
  currentPeriodEnd: Date | null;
  createdAt: Date;
}

export interface ShopifyBillingState {
  /** The linked Shopify store (null: Shopify billing is not offered). */
  shop: string | null;
  /** How the live plan is paid now. */
  channel: 'direct' | 'shopify';
  active: ShopifyChargeView | null;
  pending: ShopifyChargeView | null;
  /** Monthly INR prices Shopify would charge, by plan code. */
  prices: Record<string, number>;
}

interface ChargeRow {
  id: string;
  plan_id: string;
  plan_code: string;
  plan_name: string;
  amount: string;
  currency: string;
  test: boolean;
  status: ShopifyChargeStatus;
  confirmation_url: string | null;
  current_period_end: Date | null;
  created_at: Date;
  subscription_gid: string | null;
  created_by: string | null;
}

const CHARGE_SQL = `select c.id, c.plan_id, p.code as plan_code, p.name as plan_name, c.amount::text, c.currency, c.test, c.status,
         c.confirmation_url, c.current_period_end, c.created_at, c.subscription_gid, c.created_by
    from shopify_billing_charges c join plans p on p.id = c.plan_id`;

const toView = (r: ChargeRow): ShopifyChargeView => ({
  id: r.id,
  planCode: r.plan_code,
  planName: r.plan_name,
  amountMinor: Math.round(Number(r.amount) * 100),
  currency: r.currency,
  test: r.test,
  status: r.status,
  confirmationUrl: r.confirmation_url,
  currentPeriodEnd: r.current_period_end,
  createdAt: r.created_at,
});

interface LiveStore {
  id: string;
  shop_domain: string;
  credential_id: string | null;
}

async function liveStore(db: Queryable): Promise<LiveStore | null> {
  const r = await db.query<LiveStore>(
    `select id, shop_domain::text, credential_id from stores
      where platform = 'shopify' and uninstalled_at is null and external_shop_id not like 'test:%' and status in ('active', 'error')
      order by created_at desc limit 1`,
  );
  return r.rows[0] ?? null;
}

async function storeToken(db: Queryable, vault: CredentialVault, workspaceId: string, s: LiveStore): Promise<string> {
  if (!s.credential_id) throw new BillingError('not_configured', 'Reconnect your Shopify store first.');
  return vault.use(db, workspaceId, s.credential_id, async (secret) => secret.toString('utf8'));
}

export async function shopifyBillingState(pool: Pool, actor: Actor): Promise<ShopifyBillingState> {
  assertCan(actor.role, 'subscription.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const store = await liveStore(db);
    const ch = await db.query<{ billing_channel: string }>(
      `select billing_channel::text from subscriptions where status in ('trialing', 'active', 'past_due', 'paused') order by created_at desc limit 1`,
    );
    const active = await db.query<ChargeRow>(`${CHARGE_SQL} where c.status in ('active', 'frozen') order by c.activated_at desc nulls last limit 1`);
    const pending = await db.query<ChargeRow>(
      `${CHARGE_SQL} where c.status = 'pending' and c.confirmation_url is not null and c.created_at > now() - interval '2 days'
        order by c.created_at desc limit 1`,
    );
    const plans = await db.query<{ code: string; price: string | null }>(
      `select code, price_inr_monthly::text as price from plans where code = any($1::text[])`,
      [[...PAID_PLANS]],
    );
    // A brand managed by an agency sees and pays the agency's marked-up price (E6).
    const terms = await brandMarkupTerms(db, actor.workspaceId);
    return {
      shop: store?.shop_domain ?? null,
      channel: ch.rows[0]?.billing_channel === 'shopify' ? 'shopify' : 'direct',
      active: active.rows[0] ? toView(active.rows[0]) : null,
      pending: pending.rows[0] ? toView(pending.rows[0]) : null,
      prices: Object.fromEntries(
        plans.rows.filter((p) => p.price !== null).map((p) => [p.code, markedUpPlanMinor(toMinor(Number(p.price)), 'month', terms)! / 100]),
      ),
    };
  });
}

export interface StartShopifyBillingDeps {
  api: ShopifyBillingApi;
  /** Where Shopify sends the merchant back after approving (Shopify adds ?charge_id=). */
  returnUrl(chargeId: string): string;
  test: boolean;
}

/** Ask Shopify for a plan charge; returns Shopify's approval page. Owner/admin only. */
export async function startShopifyBilling(
  pool: Pool,
  vault: CredentialVault,
  actor: Actor,
  input: { plan: string },
  deps: StartShopifyBillingDeps,
): Promise<{ url: string; chargeId: string }> {
  assertCan(actor.role, 'subscription.manage');
  if (!(PAID_PLANS as readonly string[]).includes(input.plan)) throw new BillingError('invalid', 'Choose a plan.');
  const prepared = await withWorkspace(pool, ctx(actor), async (db) => {
    const store = await liveStore(db);
    if (!store) throw new BillingError('invalid', 'Connect your Shopify store first: Shopify billing is for brands that use the Shopify app.');
    const plan = await db.query<{ id: string; name: string; price: string | null }>(
      `select id, name, price_inr_monthly::text as price from plans where code = $1`,
      [input.plan],
    );
    const p = plan.rows[0];
    if (!p?.price) throw new BillingError('invalid', 'This plan has custom pricing. Contact us.');
    // Outcome pricing through Shopify (111) uses the app's one subscription until its last month is charged.
    if (await shopifyOutcomeBlocksPlanCharge(db))
      throw new BillingError('conflict', 'You are on outcome pricing through Shopify, or its last month is still being charged. Switch back on the Outcome pricing page, or pay directly until the last charge is posted.');
    const current = await db.query<{ plan_id: string }>(`select plan_id from shopify_billing_charges where status = 'active' limit 1`);
    if (current.rows[0]?.plan_id === p.id) throw new BillingError('conflict', `You already pay for ${p.name} through Shopify.`);
    const token = await storeToken(db, vault, actor.workspaceId, store);
    const baseMinor = toMinor(Number(p.price));
    const amountMinor = markedUpPlanMinor(baseMinor, 'month', await brandMarkupTerms(db, actor.workspaceId))!;
    // One open approval at a time: an earlier unapproved one is dropped.
    await db.query(`update shopify_billing_charges set status = 'expired', ended_at = now(), next_check_at = null where status = 'pending'`);
    const r = await db.query<{ id: string }>(
      `insert into shopify_billing_charges (workspace_id, store_id, shop_domain, plan_id, amount, currency, test, status, created_by)
       values ($1, $2, $3, $4, $5, 'INR', $6, 'pending', $7) returning id`,
      [actor.workspaceId, store.id, store.shop_domain, p.id, (amountMinor / 100).toFixed(2), deps.test, actor.userId],
    );
    await quoteAgencyMarkup(db, 'shopify', r.rows[0]!.id, baseMinor, amountMinor - baseMinor);
    return { id: r.rows[0]!.id, shop: store.shop_domain, token, planName: p.name, amount: amountMinor / 100 };
  });

  let created: { id: string; confirmationUrl: string };
  try {
    created = await deps.api.createAppSubscription(prepared.shop, prepared.token, {
      name: shopifyChargeName(prepared.planName),
      amount: shopifyAmount(prepared.amount),
      currency: 'INR',
      returnUrl: deps.returnUrl(prepared.id),
      test: deps.test,
    });
  } catch (err) {
    await withWorkspace(pool, ctx(actor), (db) =>
      db.query(`update shopify_billing_charges set status = 'declined', ended_at = now() where id = $1`, [prepared.id]),
    );
    const why = err instanceof Error && 'providerCode' in err ? String((err as { providerCode?: string }).providerCode ?? '') : '';
    throw new BillingError('provider', `Shopify did not create the charge${why ? ` (${why})` : ''}. Try again.`);
  }
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `update shopify_billing_charges set subscription_gid = $2, confirmation_url = $3, next_check_at = now() + interval '10 minutes' where id = $1`,
      [prepared.id, created.id, created.confirmationUrl],
    );
    await audit(db, actor.workspaceId, actor.userId, 'billing.shopify_charge_created', prepared.id, {
      plan: input.plan,
      amount: prepared.amount,
      test: deps.test,
    });
  });
  return { url: created.confirmationUrl, chargeId: prepared.id };
}

// ---------------------------------------------------------------------------
// Shopify App Pricing ("managed pricing", SHOPIFY_PRICING_MODE=managed)
// ---------------------------------------------------------------------------
// The merchant picks a plan on Shopify's hosted page; we never create the charge. A plan
// Shopify reports (app_subscriptions/update webhook, or activeSubscriptions when we check) is
// recorded here as a shopify_billing_charges row, so confirm/activate/end work exactly as for a
// charge we created. Only Shopify's API activates a plan: the webhook just creates a pending row
// to check. Usage charges, if ever needed, stay on the Billing API / App Events API.

export interface ManagedPricingOptions {
  /** Shopify plan name (or handle) → Nudgely plan code. */
  planMap: ShopifyPlanMap;
}

/** Owner/admin: Shopify's hosted plan page for the linked store (managed pricing). */
export async function shopifyManagedPricingTarget(pool: Pool, actor: Actor, appHandle: string): Promise<string> {
  assertCan(actor.role, 'subscription.manage');
  const store = await withWorkspace(pool, ctx(actor), (db) => liveStore(db));
  if (!store) throw new BillingError('invalid', 'Connect your Shopify store first: Shopify billing is for brands that use the Shopify app.');
  const url = shopifyManagedPricingUrl(store.shop_domain, appHandle);
  if (!url) throw new BillingError('not_configured', 'Shopify billing is not set up on this server.');
  return url;
}

/**
 * Record a Shopify subscription we did not create (managed pricing) as a pending charge to check.
 * Returns false when the plan name maps to no Nudgely plan, there is no live store, or the
 * subscription is already known.
 */
async function recordManagedSubscription(
  db: Queryable,
  workspaceId: string,
  sub: { gid: string; name: string; price?: { amount: number; currency: string } | undefined; test: boolean },
  planMap: ShopifyPlanMap,
): Promise<boolean> {
  if (!SHOPIFY_GID_RE.test(sub.gid)) return false;
  const code = nudgelyPlanForShopify(sub.name, planMap, PAID_PLANS);
  if (!code) return false;
  const store = await liveStore(db);
  if (!store) return false;
  const plan = await db.query<{ id: string; price: string | null }>(
    `select id, price_inr_monthly::text as price from plans where code = $1`,
    [code],
  );
  const p = plan.rows[0];
  if (!p) return false;
  // Shopify's price when it sent one (App Pricing plans are in USD), else our INR list price.
  const amount = sub.price?.amount ?? Number(p.price ?? 0);
  const currency = sub.price?.currency ?? 'INR';
  if (!(amount > 0)) return false;
  const r = await db.query<{ id: string }>(
    `insert into shopify_billing_charges (workspace_id, store_id, shop_domain, subscription_gid, plan_id, amount, currency, test, status, next_check_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', now())
     on conflict (subscription_gid) where subscription_gid is not null do nothing
     returning id`,
    [workspaceId, store.id, store.shop_domain, sub.gid, p.id, amount.toFixed(2), currency, sub.test],
  );
  const id = r.rows[0]?.id;
  if (id) await audit(db, workspaceId, null, 'billing.shopify_managed_plan_seen', id, { plan: code, name: sub.name.slice(0, 100), gid: sub.gid });
  return Boolean(id);
}

const SHOPIFY_GID_RE = /^gid:\/\/shopify\/AppSubscription\/\d{1,20}$/;

export type ConfirmResult = 'active' | 'pending' | 'ended' | 'none';

/**
 * Ask Shopify which of this workspace's charges are live and bring our records in line.
 * Called on the merchant's return (with the charge id), after a webhook and by the worker.
 * Returns the state of `chargeId` when given, otherwise of the newest charge.
 */
export async function confirmShopifyBilling(
  pool: Pool,
  vault: CredentialVault,
  workspaceId: string,
  api: ShopifyBillingApi,
  opts: { chargeId?: string; now?: Date; managed?: ManagedPricingOptions } = {},
): Promise<ConfirmResult> {
  const now = opts.now ?? new Date();
  if (!UUID_RE.test(workspaceId)) return 'none';
  const acct = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const store = await liveStore(db);
    if (!store?.credential_id) return null;
    return { shop: store.shop_domain, token: await storeToken(db, vault, workspaceId, store) };
  });
  if (!acct) return 'none';
  let live: ShopifyAppSubscription[];
  try {
    live = await api.activeAppSubscriptions(acct.shop, acct.token);
  } catch {
    // Try again later; nothing changes on a failed call.
    await withWorkspace(pool, sys(workspaceId), (db) =>
      db.query(
        `update shopify_billing_charges set next_check_at = $1 where next_check_at is not null and next_check_at <= $1`,
        [new Date(now.getTime() + 15 * 60_000)],
      ),
    );
    return 'pending';
  }
  const byGid = new Map(live.map((s) => [s.id, s]));

  return withWorkspace(pool, sys(workspaceId), async (db) => {
    // Managed pricing: a live plan the merchant chose on Shopify's page that we have not seen yet.
    if (opts.managed) {
      const known = await db.query<{ subscription_gid: string }>(
        `select subscription_gid from shopify_billing_charges where subscription_gid = any($1::text[])`,
        [live.map((x) => x.id)],
      );
      const seen = new Set(known.rows.map((x) => x.subscription_gid));
      for (const x of live)
        if (!seen.has(x.id) && chargeStatus(x.status) === 'active')
          await recordManagedSubscription(db, workspaceId, { gid: x.id, name: x.name, price: x.price, test: x.test }, opts.managed.planMap);
    }
    const rows = await db.query<ChargeRow>(
      `${CHARGE_SQL} where c.status in ('pending', 'active', 'frozen') and c.subscription_gid is not null order by c.created_at for update of c`,
    );
    let result: ConfirmResult = 'none';
    let newest: { id: string; state: ConfirmResult } | null = null;
    for (const c of rows.rows) {
      const s = byGid.get(c.subscription_gid!);
      let next: ShopifyChargeStatus = s ? chargeStatus(s.status) : c.status === 'pending' ? 'pending' : 'cancelled';
      if (next === 'pending' && now.getTime() - c.created_at.getTime() > SHOPIFY_PENDING_TTL_MS) next = 'expired';
      if (s && s.test !== c.test) await db.query(`update shopify_billing_charges set test = $2 where id = $1`, [c.id, s.test]);
      const periodEnd = s?.currentPeriodEnd ? new Date(s.currentPeriodEnd) : null;
      if (next === 'active') {
        const until = periodEnd && Number.isFinite(periodEnd.getTime()) ? periodEnd : (c.current_period_end ?? new Date(now.getTime() + PERIOD_MS));
        await activate(db, workspaceId, c, until, now);
      } else if (next === 'pending' || next === 'frozen') {
        await db.query(
          `update shopify_billing_charges set status = $2, last_checked_at = $3, next_check_at = $4 where id = $1`,
          [c.id, next, now, new Date(now.getTime() + (next === 'pending' ? 10 : 360) * 60_000)],
        );
      } else {
        await end(db, workspaceId, c, next, now);
      }
      const state: ConfirmResult = next === 'active' || next === 'frozen' ? 'active' : next === 'pending' ? 'pending' : 'ended';
      if (opts.chargeId === c.id) result = state;
      newest = { id: c.id, state };
    }
    if (!opts.chargeId && newest) result = newest.state;
    if (opts.chargeId && result === 'none') {
      const done = await db.query<{ status: string }>(`select status from shopify_billing_charges where id = $1`, [UUID_RE.test(opts.chargeId) ? opts.chargeId : null]);
      const st = done.rows[0]?.status;
      if (st) result = st === 'active' ? 'active' : st === 'pending' ? 'pending' : 'ended';
    }
    return result;
  });
}

async function activate(db: Queryable, workspaceId: string, c: ChargeRow, periodEnd: Date, now: Date) {
  const first = c.status !== 'active';
  await db.query(
    `update shopify_billing_charges set status = 'active', activated_at = coalesce(activated_at, $2), current_period_end = $3,
            last_checked_at = $2::timestamptz,
            next_check_at = greatest($2::timestamptz + interval '1 hour', least($3::timestamptz + interval '30 minutes', $2::timestamptz + interval '1 day'))
      where id = $1`,
    [c.id, now, periodEnd],
  );
  // Each paid 30-day period earns the agency its markup on this charge, if any (once per period).
  await noteShopifyMarkupPeriod(db, c.id, periodEnd);
  // Shopify replaces an earlier plan charge when a new one is approved.
  await db.query(
    `update shopify_billing_charges set status = 'cancelled', ended_at = $2, next_check_at = null
      where status in ('active', 'frozen') and id <> $1`,
    [c.id, now],
  );
  const sub = await db.query<{ id: string; external_subscription_id: string | null; current_period_end: Date | null }>(
    `select id, external_subscription_id, current_period_end from subscriptions
      where status in ('trialing', 'active', 'past_due', 'paused') order by created_at desc limit 1 for update`,
  );
  const s = sub.rows[0];
  if (!s) return;
  const same = s.external_subscription_id === c.subscription_gid;
  // The usage meter restarts with each new 30-day period.
  const periodStart = !same ? now : s.current_period_end && s.current_period_end < periodEnd ? s.current_period_end : null;
  await db.query(
    `update subscriptions set plan_id = $2, interval = 'month', status = 'active', billing_channel = 'shopify',
            external_subscription_id = $3, current_period_start = coalesce($4, current_period_start, $6), current_period_end = $5,
            scheduled_plan_id = null, scheduled_interval = null, cancel_at_period_end = false,
            billing_hold = 'none', billing_hold_since = null, reminded_at = null
      where id = $1`,
    [s.id, c.plan_id, c.subscription_gid, periodStart, periodEnd, now],
  );
  await db.query(
    `update workspaces set billing_channel = 'shopify', status = case when status in ('trialing', 'past_due') then 'active'::workspace_status else status end
      where id = $1`,
    [workspaceId],
  );
  if (first) {
    const label = `${c.plan_name} plan through Shopify`;
    await db.query(
      `insert into notifications (workspace_id, user_id, type, payload)
       select $1, m.user_id, 'billing_paid', $2 from workspace_members m
        where m.status = 'active' and m.role::text in ('owner', 'admin') and not m.platform_staff`,
      [workspaceId, { label, total_minor: Math.round(Number(c.amount) * 100) }],
    );
    await audit(db, workspaceId, c.created_by, 'billing.shopify_plan_active', c.id, { plan: c.plan_code, period_end: periodEnd.toISOString(), test: c.test });
  }
}

/** A charge stopped (cancelled, declined, expired). The plan works until the paid period ends. */
async function end(db: Queryable, workspaceId: string, c: { id: string; subscription_gid: string | null; status: string; plan_code: string }, status: ShopifyChargeStatus, now: Date) {
  await db.query(
    `update shopify_billing_charges set status = $2, ended_at = $3, last_checked_at = $3, next_check_at = null where id = $1`,
    [c.id, status, now],
  );
  if (c.status !== 'active' && c.status !== 'frozen') return;
  const r = await db.query(
    `update subscriptions set cancel_at_period_end = true, scheduled_plan_id = null, scheduled_interval = null
      where external_subscription_id = $1 and status in ('active', 'past_due', 'paused')`,
    [c.subscription_gid],
  );
  // Back to the direct channel, so the brand can renew with Razorpay from Billing.
  await db.query(`update workspaces set billing_channel = 'direct' where id = $1`, [workspaceId]);
  if (r.rowCount) await audit(db, workspaceId, null, 'billing.shopify_plan_ended', c.id, { plan: c.plan_code, status });
}

/** Stop paying through Shopify. The plan keeps working until the paid period ends. */
export async function cancelShopifyBilling(pool: Pool, vault: CredentialVault, actor: Actor, api: ShopifyBillingApi, now = new Date()): Promise<void> {
  assertCan(actor.role, 'subscription.manage');
  const found = await withWorkspace(pool, ctx(actor), async (db) => {
    const c = await db.query<ChargeRow>(`${CHARGE_SQL} where c.status in ('active', 'frozen') order by c.activated_at desc nulls last limit 1`);
    const charge = c.rows[0];
    if (!charge?.subscription_gid) throw new BillingError('not_found', 'You do not pay through Shopify.');
    const store = await liveStore(db);
    if (!store) throw new BillingError('not_configured', 'Reconnect your Shopify store first.');
    return { charge, shop: store.shop_domain, token: await storeToken(db, vault, actor.workspaceId, store) };
  });
  try {
    await api.cancelAppSubscription(found.shop, found.token, found.charge.subscription_gid!, false);
  } catch {
    throw new BillingError('provider', 'Shopify did not cancel the charge. Try again.');
  }
  await withWorkspace(pool, ctx(actor), async (db) => {
    await end(db, actor.workspaceId, found.charge, 'cancelled', now);
    await audit(db, actor.workspaceId, actor.userId, 'billing.shopify_cancelled', found.charge.id, { plan: found.charge.plan_code });
  });
}

/**
 * app_subscriptions/update webhook (already signature-checked): check the charge with Shopify soon.
 * With managed pricing, a subscription we have not seen (the merchant chose a plan on Shopify's
 * page) becomes a pending charge to check, if its plan name maps to a Nudgely plan. Nothing in the
 * payload activates a plan; the worker asks Shopify's API.
 */
export async function noteShopifySubscriptionUpdate(
  db: Queryable,
  payload: unknown,
  opts: { mode?: ShopifyPricingMode; workspaceId?: string; planMap?: ShopifyPlanMap } = {},
): Promise<boolean> {
  const p = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const sub = p.app_subscription && typeof p.app_subscription === 'object' ? (p.app_subscription as Record<string, unknown>) : {};
  const gid = typeof sub.admin_graphql_api_id === 'string' ? sub.admin_graphql_api_id : '';
  if (!gid) return false;
  const r = await db.query(
    `update shopify_billing_charges set next_check_at = now() where subscription_gid = $1 and status in ('pending', 'active', 'frozen')`,
    [gid],
  );
  if (r.rowCount) return true;
  if (opts.mode !== 'managed' || !opts.workspaceId || !UUID_RE.test(opts.workspaceId)) return false;
  if (String(sub.status ?? '').toUpperCase() !== 'ACTIVE') return false;
  const known = await db.query(`select 1 from shopify_billing_charges where subscription_gid = $1`, [gid]);
  if (known.rowCount) return false;
  const amount = Number(sub.price);
  const currency = typeof sub.currency === 'string' && /^[A-Z]{3}$/.test(sub.currency) ? sub.currency : '';
  const names = [sub.name, sub.plan_handle].filter((v): v is string => typeof v === 'string' && v.length > 0);
  for (const name of names) {
    const ok = await recordManagedSubscription(
      db,
      opts.workspaceId,
      { gid, name, test: false, ...(Number.isFinite(amount) && amount > 0 && currency ? { price: { amount, currency } } : {}) },
      opts.planMap ?? {},
    );
    if (ok) return true;
  }
  return false;
}

/** app/uninstalled: Shopify cancels the app's charges; the plan works until the paid period ends. */
export async function endShopifyBillingOnUninstall(db: Queryable, workspaceId: string): Promise<void> {
  const rows = await db.query<{ id: string; subscription_gid: string | null; status: string; plan_code: string }>(
    `select c.id, c.subscription_gid, c.status, p.code as plan_code from shopify_billing_charges c join plans p on p.id = c.plan_id
      where c.status in ('pending', 'active', 'frozen')`,
  );
  for (const c of rows.rows) await end(db, workspaceId, c, c.status === 'pending' ? 'expired' : 'cancelled', new Date());
  // An outcome plan billed through Shopify ends too (111).
  await endShopifyOutcomeOnUninstall(db, workspaceId);
}

/** Worker sweep: workspaces with a Shopify charge to check now. */
export function workspacesWithShopifyBillingDue(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) =>
    (await db.query<{ id: string }>(`select app.workspaces_with_shopify_billing_due($1) as id`, [limit])).rows.map((r) => r.id),
  );
}

// ---------------------------------------------------------------------------
// Embedded app (Shopify admin)
// ---------------------------------------------------------------------------

export interface ShopifyShopLink {
  workspaceId: string;
  name: string;
  slug: string;
  storeId: string;
  storeStatus: string;
  billingChannel: 'direct' | 'shopify';
}

export interface EmbeddedSummary extends ShopifyShopLink {
  plan: { name: string; status: string; periodEnd: Date | null; trialEndsAt: Date | null };
  /** Last 30 days. Same definitions as Home and Analytics. */
  stats: { messagesSent: number; revenue: number; ordersCredited: number; codConfirmed: number };
  lastSyncedAt: Date | null;
}

/** The brand a shop is linked to (from a verified Shopify session token), or null. */
export async function shopifyShopLink(pool: Pool, shop: string): Promise<ShopifyShopLink | null> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{
      out_workspace_id: string; out_workspace_name: string; out_workspace_slug: string; out_store_id: string;
      out_store_status: string; out_billing_channel: string;
    }>(`select * from app.shopify_shop_link($1)`, [shop.toLowerCase()]);
    const x = r.rows[0];
    return x
      ? {
          workspaceId: x.out_workspace_id,
          name: x.out_workspace_name,
          slug: x.out_workspace_slug,
          storeId: x.out_store_id,
          storeStatus: x.out_store_status,
          billingChannel: x.out_billing_channel === 'shopify' ? 'shopify' : 'direct',
        }
      : null;
  });
}

/** The embedded home: link, plan and the last 30 days' key numbers. */
export async function shopifyEmbeddedSummary(pool: Pool, shop: string): Promise<EmbeddedSummary | null> {
  const link = await shopifyShopLink(pool, shop);
  if (!link) return null;
  return withWorkspace(pool, sys(link.workspaceId), async (db) => {
    const r = await db.query<{
      sent: number; revenue: string; orders: number; cod: number; plan_name: string | null; status: string | null;
      period_end: Date | null; trial_ends_at: Date | null; last_synced_at: Date | null;
    }>(
      `with since as (select now() - interval '30 days' as t)
       select (select count(*)::int from messages, since where sent_at >= since.t and status in ('sent', 'delivered', 'read')) as sent,
              (select coalesce(sum(revenue), 0)::text from conversions, since where converted_at >= since.t) as revenue,
              (select count(*)::int from conversions, since where converted_at >= since.t) as orders,
              (select count(*)::int from cod_confirmations, since where state in ('confirmed', 'manually_confirmed') and state_changed_at >= since.t) as cod,
              p.name as plan_name, s.status, s.current_period_end as period_end, s.trial_ends_at,
              (select last_synced_at from stores where id = $1) as last_synced_at
         from (select 1) one
         left join lateral (select plan_id, status, current_period_end, trial_ends_at from subscriptions
                             where status in ('trialing', 'active', 'past_due', 'paused') order by created_at desc limit 1) s on true
         left join plans p on p.id = s.plan_id`,
      [link.storeId],
    );
    const x = r.rows[0]!;
    return {
      ...link,
      plan: { name: x.status === 'trialing' ? 'Free trial' : (x.plan_name ?? 'No plan'), status: x.status ?? 'none', periodEnd: x.period_end, trialEndsAt: x.trial_ends_at },
      stats: { messagesSent: x.sent, revenue: Number(x.revenue), ordersCredited: x.orders, codConfirmed: x.cod },
      lastSyncedAt: x.last_synced_at,
    };
  });
}

async function audit(db: Queryable, workspaceId: string, userId: string | null, action: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, $2::actor_type, $3, coalesce((select email::text from users where id = $3), 'Shopify billing'), $4, 'shopify_billing_charges', $5, $6)`,
    [workspaceId, userId ? 'user' : 'system', userId, action, id, after],
  );
}

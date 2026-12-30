import { createHash, randomBytes } from 'node:crypto';
import {
  CASHFREE_RETRY_DAYS,
  LIVE_SUBSCRIPTION_STATUSES,
  MAX_PAUSE_CYCLES,
  REMINDER_LEAD_HOURS,
  addSubscriptionInterval,
  applyPause,
  applySkip,
  assertCan,
  can,
  canResume,
  cashfreeRaisePlan,
  cashfreeStatus,
  chargeAmount,
  describeInterval,
  dunningText,
  formatChargeDate,
  interactivePreview,
  parseSubActionPayload,
  parseSubscribeText,
  pauseSourceFor,
  planProblems,
  razorpayStatus,
  reminderText,
  subActionFromText,
  subActionPayload,
  subscriptionOrderInput,
  subscriptionRevenue,
  swapCheck,
  upcomingCharges,
  type InteractiveMessage,
  type PlanInput,
  type SubAction,
  type SubState,
  type SubscriptionGateway,
  type SubscriptionIntervalUnit,
  type SubscriptionStatus,
  type WorkspaceRole,
} from '@nudgely/core';
import {
  ProviderError,
  type GatewayKeys,
  type SubscriptionGatewayProvider,
  type SubscriptionWebhookEvent,
} from '@nudgely/core/ports';
import { windowFor } from './conversations';
import type { CredentialVault } from './credentials';
import { queueTemplateMessage } from './reviews';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Subscriptions on WhatsApp with UPI Autopay (BUILD-PLAN G10, migration 097: product_subscription*
 * tables; `subscriptions` is Nudgely's own billing). Rules in core/subscriptions.ts.
 *
 * - A customer sends "SUBSCRIBE <code>" (from a wa.me link or a journey message). We make a
 *   pending subscription at the brand's connected gateway (Razorpay or Cashfree; with no gateway
 *   a test subscription in the sandbox) and send the /sub/<token> link to approve the UPI mandate.
 * - Before each charge (48h ahead) a WhatsApp reminder with Skip, Swap, Pause and Cancel. A tap is
 *   recorded as a pending action inside the inbound transaction; the worker calls the gateway and
 *   confirms in the chat (gateway calls never run inside a transaction).
 * - Razorpay charges on its own schedule; Cashfree and sandbox charges are raised by us 26h ahead.
 * - A paid charge becomes a Shopify order (worker task, `orderCreate`, tagged); a failed one gets
 *   dunning messages and, for Cashfree, our own retries.
 * - Webhooks (stored by the ingress as provider 'razorpay', routed by workspace id) are verified
 *   here with the brand's secret and applied once per gateway event id.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const H = 3_600_000;

export type SubscriptionGateways = Partial<Record<SubscriptionGateway, SubscriptionGatewayProvider>>;

export class SubscriptionError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'conflict' | 'rejected',
    message: string,
  ) {
    super(message);
    this.name = 'SubscriptionError';
  }
}

async function audit(db: Queryable, actor: Actor, action: string, targetType: string, id: string | null, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, $4, $5, $6)`,
    [actor.workspaceId, actor.userId, action, targetType, id, after],
  );
}

export function subscriptionMac(subId: string, shortId: string, action: string): string {
  return createHash('sha256').update(`sub|${subId}|${shortId}|${action}`).digest('hex').slice(0, 6);
}

// ---------------------------------------------------------------------------
// Plans (web)
// ---------------------------------------------------------------------------
export interface PlanRow {
  id: string;
  name: string;
  code: string;
  productId: string;
  productTitle: string;
  variantId: string | null;
  allowedVariantIds: string[];
  intervalUnit: SubscriptionIntervalUnit;
  intervalCount: number;
  price: number;
  discountPercent: number;
  mandateMaxAmount: number;
  status: 'active' | 'archived';
  liveCount: number;
}

export async function listSubscriptionPlans(pool: Pool, actor: Actor): Promise<PlanRow[]> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string; name: string; code: string; product_id: string; product_title: string; variant_id: string | null; allowed_variant_ids: string[];
      interval_unit: SubscriptionIntervalUnit; interval_count: number; price: string; discount_percent: string; mandate_max_amount: string;
      status: 'active' | 'archived'; live: number;
    }>(
      `select p.id, p.name, p.code, p.product_id, pr.title as product_title, p.variant_id, p.allowed_variant_ids, p.interval_unit, p.interval_count,
              p.price::text, p.discount_percent::text, p.mandate_max_amount::text, p.status,
              (select count(*)::int from product_subscriptions s where s.plan_id = p.id and s.status = any($1::text[])) as live
         from product_subscription_plans p join products pr on pr.id = p.product_id
        order by p.status, p.created_at desc`,
      [LIVE_SUBSCRIPTION_STATUSES],
    );
    return r.rows.map((x) => ({
      id: x.id, name: x.name, code: x.code, productId: x.product_id, productTitle: x.product_title, variantId: x.variant_id, allowedVariantIds: x.allowed_variant_ids,
      intervalUnit: x.interval_unit, intervalCount: x.interval_count, price: Number(x.price), discountPercent: Number(x.discount_percent),
      mandateMaxAmount: Number(x.mandate_max_amount), status: x.status, liveCount: x.live,
    }));
  });
}

export async function planProductOptions(pool: Pool, actor: Actor): Promise<Array<{ id: string; title: string; variants: Array<{ id: string; title: string; price: number | null }> }>> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; title: string; variants: Array<{ id: string; title: string | null; price: string | null }> | null }>(
      `select p.id, p.title,
              (select jsonb_agg(jsonb_build_object('id', v.id, 'title', v.title, 'price', v.price) order by v.price nulls last)
                 from product_variants v where v.product_id = p.id) as variants
         from products p where p.status = 'active' order by p.title limit 300`,
    );
    return r.rows.map((x) => ({
      id: x.id, title: x.title,
      variants: (x.variants ?? []).slice(0, 30).map((v) => ({ id: v.id, title: v.title ?? 'Default', price: v.price === null ? null : Number(v.price) })),
    }));
  });
}

export interface PlanSaveInput extends PlanInput {
  id?: string | null;
  productId: string;
  variantId?: string | null;
  allowedVariantIds?: string[];
}

export async function saveSubscriptionPlan(pool: Pool, actor: Actor, input: PlanSaveInput): Promise<{ id: string | null; problems: string[] }> {
  assertCan(actor.role, 'workspace.settings.edit');
  const p: PlanSaveInput = { ...input, name: input.name.trim(), code: input.code.trim().toUpperCase() };
  const problems = planProblems(p);
  if (!isUuid(p.productId)) problems.push('Choose the product.');
  const allowed = [...new Set((p.allowedVariantIds ?? []).filter(isUuid))];
  if (allowed.length > 9) problems.push('Allow at most 9 variants to swap between.');
  if (problems.length) return { id: null, problems };
  return withWorkspace(pool, ctx(actor), async (db) => {
    const vars = await db.query<{ id: string }>(`select id from product_variants where product_id = $1`, [p.productId]);
    const ok = new Set(vars.rows.map((v) => v.id));
    if (p.variantId && !ok.has(p.variantId)) return { id: null, problems: ['The variant is not part of this product.'] };
    if (allowed.some((v) => !ok.has(v))) return { id: null, problems: ['A swap variant is not part of this product.'] };
    const dup = await db.query(`select 1 from product_subscription_plans where code = $1 and status = 'active' and id <> coalesce($2::uuid, '00000000-0000-0000-0000-000000000000')`, [p.code, p.id ?? null]);
    if (dup.rowCount) return { id: null, problems: ['Another plan already uses this code.'] };
    const values = [p.name, p.code, p.productId, p.variantId ?? null, allowed, p.intervalUnit, p.intervalCount, p.price, p.discountPercent, p.mandateMaxAmount];
    let id: string;
    if (p.id) {
      if (!isUuid(p.id)) return { id: null, problems: ['Plan not found.'] };
      // Price changes apply to new subscribers; live mandates keep their amount (UPI limits).
      const r = await db.query<{ id: string }>(
        `update product_subscription_plans set name = $2, code = $3, product_id = $4, variant_id = $5, allowed_variant_ids = $6, interval_unit = $7,
                interval_count = $8, price = $9, discount_percent = $10, mandate_max_amount = $11, updated_at = now()
          where id = $1 and status = 'active' returning id`,
        [p.id, ...values],
      );
      if (!r.rows[0]) return { id: null, problems: ['Plan not found.'] };
      id = r.rows[0].id;
    } else {
      const r = await db.query<{ id: string }>(
        `insert into product_subscription_plans (workspace_id, name, code, product_id, variant_id, allowed_variant_ids, interval_unit, interval_count,
                                                 price, discount_percent, mandate_max_amount, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
        [actor.workspaceId, ...values, actor.userId],
      );
      id = r.rows[0]!.id;
    }
    await audit(db, actor, p.id ? 'subscription_plan.updated' : 'subscription_plan.created', 'product_subscription_plans', id, { ...p, allowedVariantIds: allowed });
    return { id, problems: [] };
  });
}

export async function archiveSubscriptionPlan(pool: Pool, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, 'workspace.settings.edit');
  if (!isUuid(id)) throw new SubscriptionError('not_found', 'Plan not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query(`update product_subscription_plans set status = 'archived', updated_at = now() where id = $1 and status = 'active'`, [id]);
    if (!r.rowCount) throw new SubscriptionError('not_found', 'Plan not found.');
    await audit(db, actor, 'subscription_plan.archived', 'product_subscription_plans', id, {});
  });
}

// ---------------------------------------------------------------------------
// Settings (web)
// ---------------------------------------------------------------------------
async function activeGateway(db: Queryable): Promise<{ id: string; provider: string; mode: 'test' | 'live' } | null> {
  const r = await db.query<{ id: string; provider: string; mode: 'test' | 'live' }>(
    `select id, provider, mode from payment_gateways where status = 'active' order by connected_at desc limit 1`,
  );
  return r.rows[0] ?? null;
}

export interface SubscriptionSetup {
  gateway: { provider: string; mode: 'test' | 'live'; supported: boolean } | null;
  reminderTemplateId: string | null;
  hasWebhookSecret: boolean;
  webhookSecretHint: string | null;
  lastWebhookAt: Date | null;
  templates: Array<{ id: string; name: string; category: string }>;
  whatsappNumber: string | null;
}

export async function getSubscriptionSetup(pool: Pool, actor: Actor): Promise<SubscriptionSetup> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const g = await activeGateway(db);
    const s = await db.query<{ reminder_template_id: string | null; webhook_credential_id: string | null; webhook_secret_hint: string | null; last_webhook_at: Date | null }>(
      `select reminder_template_id, webhook_credential_id, webhook_secret_hint, last_webhook_at from product_subscription_settings limit 1`,
    );
    const t = await db.query<{ id: string; name: string; category: string }>(
      `select t.id, t.name, t.category::text from templates t
        where t.channel = 'whatsapp' and t.status in ('approved', 'submitted') and t.category = 'utility'
          and exists (select 1 from template_versions v where v.template_id = t.id and v.status = 'approved')
        order by t.name limit 200`,
    );
    const n = await db.query<{ phone: string | null }>(
      `select phone_e164 as phone from channel_accounts where channel = 'whatsapp' and status = 'active' order by created_at limit 1`,
    );
    const row = s.rows[0];
    return {
      gateway: g ? { provider: g.provider, mode: g.mode, supported: g.provider === 'razorpay' || g.provider === 'cashfree' } : null,
      reminderTemplateId: row?.reminder_template_id ?? null,
      hasWebhookSecret: !!row?.webhook_credential_id,
      webhookSecretHint: row?.webhook_secret_hint ?? null,
      lastWebhookAt: row?.last_webhook_at ?? null,
      templates: t.rows,
      whatsappNumber: n.rows[0]?.phone ?? null,
    };
  });
}

export async function saveSubscriptionSettings(pool: Pool, actor: Actor, input: { reminderTemplateId: string | null }): Promise<void> {
  assertCan(actor.role, 'workspace.settings.edit');
  const tpl = input.reminderTemplateId && isUuid(input.reminderTemplateId) ? input.reminderTemplateId : null;
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `insert into product_subscription_settings (workspace_id, reminder_template_id, updated_by, updated_at) values ($1, $2, $3, now())
       on conflict (workspace_id) do update set reminder_template_id = excluded.reminder_template_id, updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, tpl, actor.userId],
    );
    await audit(db, actor, 'subscriptions.settings_updated', 'product_subscription_settings', null, { reminder_template_id: tpl });
  });
}

/** A new webhook secret for the brand's Razorpay dashboard. Shown once; the old one stops working. */
export async function rotateSubscriptionWebhookSecret(pool: Pool, vault: CredentialVault, actor: Actor): Promise<string> {
  assertCan(actor.role, 'channels.manage');
  const secret = `nwh_${randomBytes(24).toString('hex')}`;
  await withWorkspace(pool, ctx(actor), async (db) => {
    const old = await db.query<{ webhook_credential_id: string | null }>(`select webhook_credential_id from product_subscription_settings limit 1 for update`);
    const cred = await vault.store(db, actor.workspaceId, { provider: 'subscriptions', purpose: 'webhook_secret', secret });
    await db.query(
      `insert into product_subscription_settings (workspace_id, webhook_credential_id, webhook_secret_hint, updated_by, updated_at) values ($1, $2, $3, $4, now())
       on conflict (workspace_id) do update set webhook_credential_id = excluded.webhook_credential_id, webhook_secret_hint = excluded.webhook_secret_hint,
         updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, cred.id, `…${secret.slice(-4)}`, actor.userId],
    );
    if (old.rows[0]?.webhook_credential_id) await vault.revoke(db, old.rows[0].webhook_credential_id);
    await audit(db, actor, 'subscriptions.webhook_secret_rotated', 'product_subscription_settings', null, {});
  });
  return secret;
}

// ---------------------------------------------------------------------------
// Customers, upcoming charges, revenue (web)
// ---------------------------------------------------------------------------
export interface SubscriptionRow {
  id: string;
  shortId: string;
  contactId: string | null;
  contactName: string | null;
  planName: string;
  interval: string;
  provider: SubscriptionGateway;
  status: SubscriptionStatus;
  pauseSource: 'merchant' | 'customer' | null;
  amount: number;
  nextChargeAt: Date | null;
  cycle: number;
  lastCharge: { status: string; amount: number; at: Date; orderStatus: string } | null;
  lastError: string | null;
  pendingAction: string | null;
  createdAt: Date;
}

export async function listProductSubscriptions(pool: Pool, actor: Actor, opts: { status?: string | null; limit?: number } = {}): Promise<SubscriptionRow[]> {
  assertCan(actor.role, 'analytics.read');
  const pii = can(actor.role, 'contacts.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string; short_id: string; contact_id: string; contact_name: string | null; plan_name: string; interval_unit: SubscriptionIntervalUnit; interval_count: number;
      provider: SubscriptionGateway; status: SubscriptionStatus; pause_source: 'merchant' | 'customer' | null; amount: string; next_charge_at: Date | null;
      cycle: number; last_charge: { status: string; amount: number; at: string; order_status: string } | null; last_error: string | null;
      pending_action: string | null; created_at: Date;
    }>(
      `select s.id, s.short_id, s.contact_id, nullif(trim(concat_ws(' ', c.first_name, c.last_name)), '') as contact_name, p.name as plan_name,
              p.interval_unit, p.interval_count, s.provider, s.status, s.pause_source, s.amount::text, s.next_charge_at, s.cycle,
              (select jsonb_build_object('status', ch.status, 'amount', ch.amount, 'at', coalesce(ch.paid_at, ch.failed_at, ch.scheduled_at), 'order_status', ch.order_status)
                 from product_subscription_charges ch where ch.subscription_id = s.id order by ch.cycle desc limit 1) as last_charge,
              s.last_error, s.pending_action, s.created_at
         from product_subscriptions s join product_subscription_plans p on p.id = s.plan_id left join contacts c on c.id = s.contact_id
        where ($1::text is null or s.status = $1) order by s.created_at desc limit $2`,
      [opts.status ?? null, Math.min(Math.max(opts.limit ?? 100, 1), 500)],
    );
    return r.rows.map((x) => ({
      id: x.id, shortId: x.short_id, contactId: pii ? x.contact_id : null, contactName: pii ? x.contact_name : null, planName: x.plan_name,
      interval: describeInterval(x.interval_unit, x.interval_count), provider: x.provider, status: x.status, pauseSource: x.pause_source,
      amount: Number(x.amount), nextChargeAt: x.next_charge_at, cycle: x.cycle,
      lastCharge: x.last_charge ? { status: x.last_charge.status, amount: Number(x.last_charge.amount), at: new Date(x.last_charge.at), orderStatus: x.last_charge.order_status } : null,
      lastError: x.last_error, pendingAction: x.pending_action, createdAt: x.created_at,
    }));
  });
}

export interface SubscriptionOverview {
  counts: Record<SubscriptionStatus, number>;
  upcoming: Array<{ subscriptionId: string; planName: string; at: Date; amount: number }>;
  revenue: { last30: number; allTime: number; paidCount: number; failedCount: number };
  ordersFailed: number;
}

export async function subscriptionOverview(pool: Pool, actor: Actor, now = new Date()): Promise<SubscriptionOverview> {
  assertCan(actor.role, 'analytics.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const c = await db.query<{ status: SubscriptionStatus; n: number }>(`select status, count(*)::int as n from product_subscriptions group by status`);
    const counts = { pending_mandate: 0, active: 0, paused: 0, halted: 0, cancelled: 0, completed: 0, failed: 0 } as Record<SubscriptionStatus, number>;
    for (const x of c.rows) counts[x.status] = x.n;
    const due = await db.query<{ id: string; plan_name: string; next_charge_at: Date; amount: string; interval_unit: SubscriptionIntervalUnit; interval_count: number; anchor_day: number | null }>(
      `select s.id, p.name as plan_name, s.next_charge_at, s.amount::text, p.interval_unit, p.interval_count, s.anchor_day
         from product_subscriptions s join product_subscription_plans p on p.id = s.plan_id
        where s.status = 'active' and s.next_charge_at is not null and s.next_charge_at < now() + interval '30 days'
        order by s.next_charge_at limit 200`,
    );
    const upcoming: SubscriptionOverview['upcoming'] = [];
    const horizon = now.getTime() + 30 * 24 * H;
    for (const s of due.rows)
      for (const at of upcomingCharges(s.next_charge_at, { unit: s.interval_unit, count: s.interval_count, anchorDay: s.anchor_day ?? undefined }, 5))
        if (at.getTime() <= horizon) upcoming.push({ subscriptionId: s.id, planName: s.plan_name, at, amount: Number(s.amount) });
    upcoming.sort((a, b) => a.at.getTime() - b.at.getTime());
    const ch = await db.query<{ status: string; amount: string; paid_at: Date | null; order_status: string }>(
      `select status, amount::text, paid_at, order_status from product_subscription_charges where created_at > now() - interval '400 days'`,
    );
    return {
      counts,
      upcoming: upcoming.slice(0, 50),
      revenue: subscriptionRevenue(ch.rows.map((x) => ({ status: x.status, amount: Number(x.amount), paidAt: x.paid_at })), now),
      ordersFailed: ch.rows.filter((x) => x.order_status === 'failed').length,
    };
  });
}

/** Staff cancel or resume a subscription; the worker calls the gateway. */
export async function requestSubscriptionAction(pool: Pool, actor: Actor, id: string, action: 'cancel' | 'resume'): Promise<void> {
  assertCan(actor.role, 'workspace.settings.edit');
  if (!isUuid(id)) throw new SubscriptionError('not_found', 'Subscription not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ status: SubscriptionStatus; pause_source: 'merchant' | 'customer' | null }>(
      `select status, pause_source from product_subscriptions where id = $1 for update`,
      [id],
    );
    const s = r.rows[0];
    if (!s) throw new SubscriptionError('not_found', 'Subscription not found.');
    if (action === 'resume') {
      const why = canResume({ status: s.status, pauseSource: s.pause_source, nextChargeAt: new Date(), schedule: { unit: 'month', count: 1 } });
      if (why) throw new SubscriptionError('conflict', why);
    } else if (!['active', 'paused', 'halted', 'pending_mandate'].includes(s.status)) throw new SubscriptionError('conflict', 'This subscription has ended.');
    await db.query(`update product_subscriptions set pending_action = $2, pending_arg = '{}', pending_by = 'staff', updated_at = now() where id = $1`, [id, action]);
    await audit(db, actor, `subscription.${action}_requested`, 'product_subscriptions', id, {});
  });
}

// ---------------------------------------------------------------------------
// Inbound (inside processInboundMessage's transaction)
// ---------------------------------------------------------------------------
interface SubRow {
  id: string;
  short_id: string;
  status: SubscriptionStatus;
  provider: SubscriptionGateway;
  contact_id: string;
  plan_id: string;
  variant_id: string | null;
  amount: string;
  mandate_max_amount: string;
  next_charge_at: Date | null;
  pause_source: 'merchant' | 'customer' | null;
  reminder_message_id: string | null;
}
const SUB_COLS = 's.id, s.short_id, s.status, s.provider, s.contact_id, s.plan_id, s.variant_id, s.amount::text, s.mandate_max_amount::text, s.next_charge_at, s.pause_source, s.reminder_message_id';

async function queueText(
  db: Queryable,
  workspaceId: string,
  m: { channelAccountId: string; contactId: string; to: string; key: string; text: string; interactive?: InteractiveMessage },
): Promise<string | null> {
  const r = await db.query<{ id: string }>(
    `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, pricing_category, rendered)
     select $1, 'whatsapp', $2, $3, $4, 'service', $5, 'queued', 'service', $6
      where not exists (select 1 from messages where idempotency_key = $5)
     returning id`,
    [workspaceId, m.channelAccountId, m.contactId, m.to, `auto:${m.key}`, { kind: 'agent_reply', text: m.interactive ? interactivePreview(m.interactive) : m.text, ...(m.interactive ? { interactive: m.interactive } : {}), by: null }],
  );
  return r.rows[0]?.id ?? null;
}

const nonce = () => randomBytes(4).toString('hex');

function menuList(sub: { id: string; short_id: string }, body: string): InteractiveMessage {
  const row = (action: SubAction, title: string, description: string) => ({ id: subActionPayload(sub.short_id, action, subscriptionMac(sub.id, sub.short_id, action)), title, description });
  return {
    kind: 'list',
    body: body.slice(0, 1024),
    button: 'Change it',
    sections: [{ title: 'Your subscription', rows: [
      row('skip', 'Skip next', 'Skip the next delivery'),
      row('swap', 'Swap product', 'Choose another variant'),
      row('pause', 'Pause', `Pause 1 to ${MAX_PAUSE_CYCLES} deliveries`),
      row('cancel', 'Cancel', 'Stop the subscription'),
    ] }],
  };
}

export type SubscriptionInboundOutcome = 'subscribe' | 'menu' | 'action' | null;

export async function handleSubscriptionInbound(
  db: Queryable,
  workspaceId: string,
  m: { contactId: string; channelAccountId: string; to: string | null; type: string; text: string | null; payload: string | null; contextProviderMessageId: string | null },
): Promise<SubscriptionInboundOutcome> {
  if (!m.to) return null;
  const to = m.to;
  const say = (key: string, text: string, interactive?: InteractiveMessage) =>
    queueText(db, workspaceId, { channelAccountId: m.channelAccountId, contactId: m.contactId, to, key: `sub:${key}`, text, ...(interactive ? { interactive } : {}) });

  // "SUBSCRIBE CODE": start a plan.
  const code = !m.payload ? parseSubscribeText(m.text) : null;
  if (code) {
    const plan = (await db.query<{ id: string; name: string; price: string; discount_percent: string; mandate_max_amount: string; variant_id: string | null; interval_unit: SubscriptionIntervalUnit }>(
      `select id, name, price::text, discount_percent::text, mandate_max_amount::text, variant_id, interval_unit from product_subscription_plans where code = $1 and status = 'active'`,
      [code],
    )).rows[0];
    if (!plan) return null; // Not one of our codes: let the other routers (or the team) see it.
    const live = await db.query(`select 1 from product_subscriptions where contact_id = $1 and plan_id = $2 and status in ('pending_mandate', 'active', 'paused', 'halted')`, [m.contactId, plan.id]);
    if (live.rowCount) {
      await say(`dup:${m.contactId}:${nonce()}`, `You're already subscribed to ${plan.name}. You'll get a message before each delivery to skip, swap, pause or cancel.`);
      return 'subscribe';
    }
    const g = await activeGateway(db);
    if (g && g.provider !== 'razorpay' && g.provider !== 'cashfree') {
      await say(`nogw:${m.contactId}:${nonce()}`, `Sorry, subscriptions are not available yet. Our team will get back to you here.`);
      return 'subscribe';
    }
    const provider: SubscriptionGateway = g ? (g.provider as SubscriptionGateway) : 'sandbox';
    if (provider === 'cashfree') {
      const e = await db.query<{ email: string | null }>(`select email::text from contacts where id = $1`, [m.contactId]);
      if (!e.rows[0]?.email) {
        await say(`noemail:${m.contactId}:${nonce()}`, `To set up UPI Autopay we need your email address. Please share it with our team here and we'll send your link.`);
        return 'subscribe';
      }
    }
    const amount = chargeAmount(Number(plan.price), Number(plan.discount_percent), 1);
    const ist = new Date(Date.now() + 330 * 60_000);
    await db.query(
      `insert into product_subscriptions (workspace_id, plan_id, contact_id, channel_account_id, short_id, page_token, provider, gateway_id, variant_id,
                                          unit_price, amount, mandate_max_amount, anchor_day)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [workspaceId, plan.id, m.contactId, m.channelAccountId, randomBytes(5).toString('hex'), randomBytes(18).toString('base64').replace(/[^A-Za-z0-9]/g, '').padEnd(24, 'x').slice(0, 24),
       provider, g?.id ?? null, plan.variant_id, Number(plan.price), amount,
       provider === 'razorpay' ? amount : Math.max(Number(plan.mandate_max_amount), amount), plan.interval_unit === 'month' ? ist.getUTCDate() : null],
    );
    await say(`start:${m.contactId}:${nonce()}`, `Great choice! We're preparing your ${plan.name} subscription. You'll get a link in a moment to approve UPI Autopay in your UPI app.`);
    return 'subscribe';
  }

  // Our buttons.
  const p = parseSubActionPayload(m.payload);
  let sub: SubRow | undefined;
  let action: SubAction | null = null;
  if (p) {
    sub = (await db.query<SubRow>(`select ${SUB_COLS} from product_subscriptions s where s.short_id = $1 for update`, [p.shortId])).rows[0];
    if (!sub || sub.contact_id !== m.contactId || subscriptionMac(sub.id, sub.short_id, p.action) !== p.mac) return null;
    action = p.action;
  } else if (m.contextProviderMessageId && (m.type === 'button' || m.type === 'interactive')) {
    // A quick reply on the reminder template.
    sub = (await db.query<SubRow>(
      `select ${SUB_COLS} from product_subscriptions s join messages msg on msg.id = s.reminder_message_id and msg.provider_message_id = $1
        where s.contact_id = $2 for update of s`,
      [m.contextProviderMessageId, m.contactId],
    )).rows[0];
    if (!sub) return null;
    action = subActionFromText(m.text) ?? 'keep';
  }
  if (!sub || !action) return null;
  const k = `${sub.id}:${action}:${nonce()}`;
  const ended = ['cancelled', 'completed', 'failed'].includes(sub.status);
  if (ended) {
    await say(k, 'This subscription has ended. Send SUBSCRIBE and the plan code to start again.');
    return 'action';
  }
  const btn = (a: SubAction) => subActionPayload(sub.short_id, a, subscriptionMac(sub.id, sub.short_id, a));
  switch (action) {
    case 'keep':
      await say(k, '', menuList(sub, 'Nothing changes. Want to change something?'));
      return 'menu';
    case 'pause':
      await say(k, '', {
        kind: 'list', body: 'Pause for how many deliveries? It starts again by itself after that.', button: 'Pause for',
        sections: [{ rows: [1, 2, 3].map((n) => ({ id: btn(`pause${n}` as SubAction), title: `${n} ${n === 1 ? 'delivery' : 'deliveries'}` })) }],
      });
      return 'menu';
    case 'cancel':
      await say(k, '', {
        kind: 'buttons', body: 'Cancel your subscription? Your UPI Autopay mandate is cancelled too.',
        buttons: [{ id: btn('cancelyes'), title: 'Yes, cancel' }, { id: btn('keep'), title: 'Keep it' }],
      });
      return 'menu';
    case 'swap': {
      const v = await db.query<{ id: string; title: string | null; price: string | null }>(
        `select v.id, v.title, v.price::text from product_subscription_plans p join product_variants v on v.id = any(p.allowed_variant_ids)
          where p.id = $1 order by array_position(p.allowed_variant_ids, v.id)`,
        [sub.plan_id],
      );
      if (!v.rows.length) {
        await say(k, 'There is nothing to swap to for this plan. Reply here if you need help.');
        return 'menu';
      }
      await say(k, '', {
        kind: 'list', body: 'Choose what you want from your next delivery on.', button: 'Choose',
        sections: [{ rows: v.rows.slice(0, 9).map((x, i) => ({
          id: btn(`v${i}` as SubAction), title: (x.title ?? 'Option').slice(0, 24),
          ...(x.price ? { description: `₹${Number(x.price).toLocaleString('en-IN')}` } : {}),
        })) }],
      });
      return 'menu';
    }
    default: {
      let pending: 'skip' | 'pause' | 'resume' | 'cancel' | 'swap';
      let arg: Record<string, unknown> = {};
      if (action === 'skip') pending = 'skip';
      else if (action === 'cancelyes') pending = 'cancel';
      else if (action === 'resume') pending = 'resume';
      else if (/^pause[123]$/.test(action)) {
        pending = 'pause';
        arg = { cycles: Number(action.slice(5)) };
      } else if (/^v\d$/.test(action)) {
        const v = await db.query<{ id: string }>(`select allowed_variant_ids[$2]::uuid as id from product_subscription_plans where id = $1`, [sub.plan_id, Number(action.slice(1)) + 1]);
        if (!v.rows[0]?.id) return null;
        pending = 'swap';
        arg = { variant_id: v.rows[0].id };
      } else return null;
      await db.query(`update product_subscriptions set pending_action = $2, pending_arg = $3, pending_by = 'customer', updated_at = now() where id = $1`, [sub.id, pending, arg]);
      return 'action';
    }
  }
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------
interface WorkSub {
  id: string;
  short_id: string;
  page_token: string;
  status: SubscriptionStatus;
  provider: SubscriptionGateway;
  gateway_id: string | null;
  provider_subscription_id: string | null;
  contact_id: string;
  channel_account_id: string | null;
  plan_id: string;
  plan_name: string;
  product_title: string;
  interval_unit: SubscriptionIntervalUnit;
  interval_count: number;
  anchor_day: number | null;
  variant_id: string | null;
  variant_title: string | null;
  amount: string;
  unit_price: string;
  discount_percent: string;
  mandate_max_amount: string;
  next_charge_at: Date | null;
  cycle: number;
  reminded_for: Date | null;
  pause_source: 'merchant' | 'customer' | null;
  resume_at: Date | null;
  our_pause_at: Date | null;
  pending_action: 'skip' | 'pause' | 'resume' | 'cancel' | 'swap' | null;
  pending_arg: Record<string, unknown> | null;
  pending_by: 'customer' | 'staff' | null;
  link_sent_at: Date | null;
  create_attempts: number;
  first_name: string | null;
  email: string | null;
  phone: string | null;
  shop: string;
}
const WORK_SELECT = `select s.id, s.short_id, s.page_token, s.status, s.provider, s.gateway_id, s.provider_subscription_id, s.contact_id, s.channel_account_id,
        s.plan_id, p.name as plan_name, pr.title as product_title, p.interval_unit, p.interval_count, s.anchor_day, s.variant_id, v.title as variant_title,
        s.amount::text, s.unit_price::text, p.discount_percent::text, s.mandate_max_amount::text, s.next_charge_at, s.cycle, s.reminded_for, s.pause_source,
        s.resume_at, s.our_pause_at, s.pending_action, s.pending_arg, s.pending_by, s.link_sent_at, s.create_attempts,
        c.first_name, c.email::text as email, c.phone_e164 as phone, w.name as shop
   from product_subscriptions s
   join product_subscription_plans p on p.id = s.plan_id
   join products pr on pr.id = p.product_id
   left join product_variants v on v.id = s.variant_id
   join contacts c on c.id = s.contact_id
   join workspaces w on w.id = s.workspace_id`;

export interface SubscriptionWorkSummary {
  webhooks: number;
  rejected: number;
  mandates: number;
  reminders: number;
  charged: number;
  failed: number;
  actions: number;
  resumed: number;
}

interface GatewayUse {
  keys: GatewayKeys;
  provider: SubscriptionGateway;
}
const SANDBOX_KEYS: GatewayKeys = { keyId: 'sandbox', keySecret: 'sandbox', mode: 'test' };

async function keysFor(db: Queryable, vault: CredentialVault, workspaceId: string, sub: { provider: SubscriptionGateway; gateway_id: string | null }): Promise<GatewayUse | null> {
  if (sub.provider === 'sandbox') return { keys: SANDBOX_KEYS, provider: 'sandbox' };
  if (!sub.gateway_id) return null;
  const g = await db.query<{ key_id: string; credential_id: string; mode: 'test' | 'live'; status: string }>(
    `select key_id, credential_id, mode, status from payment_gateways where id = $1`,
    [sub.gateway_id],
  );
  const row = g.rows[0];
  if (!row || row.status !== 'active') return null;
  const secret = await vault.use(db, workspaceId, row.credential_id, async (b) => b.toString('utf8')).catch(() => null);
  return secret ? { keys: { keyId: row.key_id, keySecret: secret, mode: row.mode }, provider: sub.provider } : null;
}

const linkFor = (base: string, token: string) => `${base.replace(/\/+$/, '')}/sub/${token}`;

async function load(db: Queryable, where: string, params: unknown[], limit: number): Promise<WorkSub[]> {
  return (await db.query<WorkSub>(`${WORK_SELECT} where ${where} order by s.next_charge_at nulls first limit ${limit}`, params)).rows;
}

async function contactTo(db: Queryable, sub: WorkSub): Promise<{ open: boolean; to: string | null; accountId: string | null; optedOut: boolean }> {
  const w = await windowFor(db, sub.contact_id);
  return { open: w.open, to: w.to ?? sub.phone, accountId: w.channelAccountId ?? sub.channel_account_id, optedOut: w.reason === 'opted_out' };
}

async function tell(db: Queryable, workspaceId: string, sub: WorkSub, key: string, text: string, interactive?: InteractiveMessage): Promise<string | null> {
  const t = await contactTo(db, sub);
  if (!t.to || !t.accountId || t.optedOut || !t.open) return null;
  return queueText(db, workspaceId, { channelAccountId: t.accountId, contactId: sub.contact_id, to: t.to, key: `sub:${key}`, text, ...(interactive ? { interactive } : {}) });
}

const schedOf = (s: WorkSub) => ({ unit: s.interval_unit, count: s.interval_count, anchorDay: s.anchor_day ?? undefined });

/**
 * One pass for a brand: verify and apply webhooks, create mandates and send approval links,
 * apply customer/staff actions, send pre-debit reminders, raise due charges (Cashfree/sandbox),
 * retry failed ones and resume finished pauses.
 */
export async function runSubscriptionWork(
  pool: Pool,
  vault: CredentialVault,
  gateways: SubscriptionGateways,
  workspaceId: string,
  opts: { linkBase: string; now?: Date; deadlineMs?: number },
): Promise<SubscriptionWorkSummary> {
  const started = Date.now();
  const deadline = opts.deadlineMs ?? 45_000;
  const late = () => Date.now() - started > deadline;
  const sum: SubscriptionWorkSummary = { webhooks: 0, rejected: 0, mandates: 0, reminders: 0, charged: 0, failed: 0, actions: 0, resumed: 0 };
  const w = await processSubscriptionWebhooks(pool, vault, gateways, workspaceId);
  sum.webhooks = w.applied;
  sum.rejected = w.rejected;

  // 1. Mandates to create (gateway calls outside the transaction).
  const toCreate = await withWorkspace(pool, sys(workspaceId), (db) =>
    load(db, `s.status = 'pending_mandate' and s.provider_subscription_id is null and s.create_attempts < 5`, [], 20));
  for (const s of toCreate) {
    if (late()) break;
    const gw = gateways[s.provider];
    const use = await withWorkspace(pool, sys(workspaceId), (db) => keysFor(db, vault, workspaceId, s));
    if (!gw || !use) {
      await withWorkspace(pool, sys(workspaceId), (db) =>
        db.query(`update product_subscriptions set status = 'failed', last_error = 'The payment gateway is not connected.', updated_at = now() where id = $1`, [s.id]));
      continue;
    }
    const now = opts.now ?? new Date();
    try {
      const mandate = await gw.createMandate(use.keys, {
        referenceId: s.id,
        planName: `${s.plan_name}`.slice(0, 40),
        amount: Number(s.amount),
        maxAmount: Number(s.mandate_max_amount),
        intervalUnit: s.interval_unit,
        intervalCount: s.interval_count,
        totalCount: s.interval_unit === 'month' ? Math.ceil(60 / s.interval_count) : 52,
        firstChargeAt: now,
        returnUrl: `${linkFor(opts.linkBase, s.page_token)}?returned=1`,
        customer: { name: s.first_name, phone: s.phone, email: s.email },
      });
      await withWorkspace(pool, sys(workspaceId), (db) =>
        db.query(
          `update product_subscriptions set provider_subscription_id = $2, provider_plan_id = $3, auth_url = $4, auth_links = $5, provider_status = $6,
                  create_attempts = create_attempts + 1, last_error = null, updated_at = now() where id = $1`,
          [s.id, mandate.id, mandate.planId ?? null, mandate.authUrl ?? null, mandate.authLinks ?? null, mandate.status],
        ));
      s.provider_subscription_id = mandate.id;
      sum.mandates++;
    } catch (err) {
      const pe = err instanceof ProviderError ? err : null;
      const final = pe?.kind === 'bad_request' || pe?.kind === 'auth_expired' || s.create_attempts + 1 >= 5;
      const msg = pe?.kind === 'bad_request' ? (pe.providerCode ?? 'The gateway refused the mandate.') : pe?.kind === 'auth_expired' ? 'The gateway refused the API keys.' : 'The gateway could not be reached; retrying.';
      await withWorkspace(pool, sys(workspaceId), async (db) => {
        await db.query(
          `update product_subscriptions set create_attempts = create_attempts + 1, last_error = $2, status = case when $3 then 'failed' else status end, updated_at = now() where id = $1`,
          [s.id, msg.slice(0, 300), final],
        );
        if (final) await tell(db, workspaceId, s, `${s.id}:setupfail`, 'Sorry, we could not set up your subscription just now. Our team will get back to you here.');
      });
    }
  }

  // 2. Everything else that only needs the database first.
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    // Approval links (once the mandate exists).
    for (const s of await load(db, `s.status = 'pending_mandate' and s.provider_subscription_id is not null and s.link_sent_at is null`, [], 50)) {
      const url = linkFor(opts.linkBase, s.page_token);
      const id = await tell(db, workspaceId, s, `${s.id}:link`, '', {
        kind: 'cta_url', body: `Approve UPI Autopay for ${s.plan_name}: ₹${Number(s.amount).toLocaleString('en-IN')} ${describeInterval(s.interval_unit, s.interval_count)}. You can skip, swap, pause or cancel any time from this chat.`,
        displayText: 'Approve in UPI app', url,
      });
      // Window closed: the link still works when they ask again; mark it so we don't loop.
      await db.query(`update product_subscriptions set link_sent_at = now(), last_error = case when $2 then last_error else 'Approval link not sent: the chat window closed.' end where id = $1`, [s.id, !!id]);
    }
    // Newly active, merchant-scheduled: the first charge a little over a day out (pre-debit notice).
    const now = opts.now ?? new Date();
    for (const s of await load(db, `s.status = 'active' and s.next_charge_at is null`, [], 100)) {
      const gw = gateways[s.provider];
      if (gw?.schedule === 'gateway') continue; // Razorpay tells us its charge_at.
      const first = new Date(now.getTime() + (REMINDER_LEAD_HOURS + 1) * H);
      await db.query(`update product_subscriptions set next_charge_at = $2, updated_at = now() where id = $1`, [s.id, first]);
      await tell(db, workspaceId, s, `${s.id}:active`, `Your ${s.plan_name} subscription is active. First delivery: ${formatChargeDate(first)}. We'll message you before every charge.`);
    }
  });

  // 3. Pending actions (gateway calls outside the transaction).
  const actions = await withWorkspace(pool, sys(workspaceId), (db) => load(db, `s.pending_action is not null`, [], 50));
  for (const s of actions) {
    if (late()) break;
    await applyPendingAction(pool, vault, gateways, workspaceId, s, opts);
    sum.actions++;
  }

  // 4. Resume merchant pauses that are over.
  const resumes = await withWorkspace(pool, sys(workspaceId), (db) =>
    load(db, `s.status = 'paused' and s.pause_source = 'merchant' and s.resume_at is not null and s.resume_at <= now()`, [], 50));
  for (const s of resumes) {
    if (late()) break;
    const gw = gateways[s.provider];
    const use = await withWorkspace(pool, sys(workspaceId), (db) => keysFor(db, vault, workspaceId, s));
    if (!gw || !use || !s.provider_subscription_id) continue;
    try {
      if (gw.schedule === 'gateway') await gw.resume(use.keys, s.provider_subscription_id);
      await withWorkspace(pool, sys(workspaceId), (db) =>
        db.query(`update product_subscriptions set status = 'active', pause_source = null, resume_at = null, updated_at = now() where id = $1`, [s.id]));
      sum.resumed++;
    } catch (err) {
      await withWorkspace(pool, sys(workspaceId), (db) =>
        db.query(`update product_subscriptions set last_error = $2, resume_at = now() + interval '30 minutes' where id = $1`, [s.id, String((err as Error).message).slice(0, 300)]));
    }
  }

  // 5. Reminders (pre-debit notice).
  sum.reminders = await withWorkspace(pool, sys(workspaceId), async (db) => {
    let n = 0;
    const tpl = (await db.query<{ reminder_template_id: string | null }>(`select reminder_template_id from product_subscription_settings limit 1`)).rows[0]?.reminder_template_id ?? null;
    for (const s of await load(db, `s.status = 'active' and s.next_charge_at is not null and s.next_charge_at <= now() + make_interval(hours => $1)
                                    and s.next_charge_at > now() and (s.reminded_for is null or s.reminded_for <> s.next_charge_at)`, [REMINDER_LEAD_HOURS], 100)) {
      const at = s.next_charge_at!;
      const text = reminderText({ shopName: s.shop, productTitle: s.variant_title ? `${s.product_title} (${s.variant_title})` : s.product_title, amount: Number(s.amount), chargeAt: at, gateway: s.provider });
      const t = await contactTo(db, s);
      let id: string | null = null;
      let err: string | null = null;
      if (!t.to || !t.accountId || t.optedOut) err = 'Reminder not sent: no WhatsApp number or they opted out.';
      else if (t.open)
        id = await queueText(db, workspaceId, { channelAccountId: t.accountId, contactId: s.contact_id, to: t.to, key: `sub:${s.id}:remind:${at.getTime()}`, text, interactive: menuList(s, text) });
      else if (tpl) {
        const q = await queueTemplateMessage(db, workspaceId, {
          templateId: tpl, channelAccountId: t.accountId, contactId: s.contact_id, to: t.to, key: `sub:${s.id}:remind:${at.getTime()}`, purpose: 'transactional',
          values: { firstName: s.first_name, shopName: s.shop, productTitle: s.product_title, orderTotal: `₹${Number(s.amount).toLocaleString('en-IN')}`, overrides: {} } as never,
          extra: { subscription_id: s.id }, preview: text,
        });
        if ('id' in q) id = q.id;
        else err = `Reminder template not sent (${q.reason}). The gateway still sends its own notice.`;
      } else err = 'Reminder not sent: choose a reminder template for chats older than 24 hours. The gateway still sends its own notice.';
      await db.query(
        `update product_subscriptions set reminded_for = next_charge_at, reminder_message_id = coalesce($2, reminder_message_id), last_error = $3, updated_at = now() where id = $1`,
        [s.id, id, err],
      );
      if (id) n++;
    }
    return n;
  });

  // 6. Raise due charges (merchant-scheduled gateways).
  const now = opts.now ?? new Date();
  const due = await withWorkspace(pool, sys(workspaceId), (db) =>
    load(db, `s.status = 'active' and s.next_charge_at is not null and s.next_charge_at <= now() + interval '26 hours' and s.pending_action is null`, [], 50));
  for (const s of due) {
    if (late()) break;
    const gw = gateways[s.provider];
    if (!gw || gw.schedule !== 'merchant' || !gw.charge || !s.provider_subscription_id) continue;
    const plan = cashfreeRaisePlan(s.next_charge_at!, s.reminded_for && s.reminded_for.getTime() === s.next_charge_at!.getTime() ? new Date(Math.min(now.getTime(), s.next_charge_at!.getTime() - REMINDER_LEAD_HOURS * H)) : null, now);
    if (plan.chargeAt.getTime() !== s.next_charge_at!.getTime() && s.provider !== 'sandbox') {
      // The notice could not go out a day ahead: move the charge.
      await withWorkspace(pool, sys(workspaceId), (db) =>
        db.query(`update product_subscriptions set next_charge_at = $2, updated_at = now() where id = $1`, [s.id, plan.chargeAt]));
      continue;
    }
    if (plan.raiseAt > now && s.provider !== 'sandbox') continue;
    const use = await withWorkspace(pool, sys(workspaceId), (db) => keysFor(db, vault, workspaceId, s));
    if (!use) continue;
    const cycle = s.cycle + 1;
    const chargeId = await withWorkspace(pool, sys(workspaceId), async (db) => {
      const r = await db.query<{ id: string }>(
        `insert into product_subscription_charges (workspace_id, subscription_id, cycle, scheduled_at, amount, variant_id, status)
         values ($1, $2, $3, $4, $5, $6, 'raised') on conflict (workspace_id, subscription_id, cycle) do nothing returning id`,
        [workspaceId, s.id, cycle, s.next_charge_at, Number(s.amount), s.variant_id],
      );
      if (!r.rows[0]) return null;
      await db.query(
        `update product_subscriptions set cycle = $2, next_charge_at = $3, updated_at = now() where id = $1`,
        [s.id, cycle, addSubscriptionInterval(s.next_charge_at!, s.interval_unit, s.interval_count, s.anchor_day ?? undefined)],
      );
      return r.rows[0].id;
    });
    if (!chargeId) continue;
    const res = await raise(pool, workspaceId, gw, use.keys, s, chargeId, 1);
    if (res === 'paid') sum.charged++;
    if (res === 'failed') sum.failed++;
  }

  // 7. Retries of failed charges we raise ourselves.
  const retries = await withWorkspace(pool, sys(workspaceId), async (db) =>
    (await db.query<{ id: string; subscription_id: string; attempts: number }>(
      `select id, subscription_id, attempts from product_subscription_charges where status = 'failed' and retry_at is not null and retry_at <= now() limit 50`,
    )).rows);
  for (const c of retries) {
    if (late()) break;
    const s = (await withWorkspace(pool, sys(workspaceId), (db) => load(db, `s.id = $1`, [c.subscription_id], 1)))[0];
    const gw = s ? gateways[s.provider] : undefined;
    if (!s || !gw?.charge || !s.provider_subscription_id || s.status === 'cancelled') {
      await withWorkspace(pool, sys(workspaceId), (db) => db.query(`update product_subscription_charges set retry_at = null where id = $1`, [c.id]));
      continue;
    }
    const use = await withWorkspace(pool, sys(workspaceId), (db) => keysFor(db, vault, workspaceId, s));
    if (!use) continue;
    const res = await raise(pool, workspaceId, gw, use.keys, s, c.id, c.attempts + 1);
    if (res === 'paid') sum.charged++;
    if (res === 'failed') sum.failed++;
  }
  return sum;
}

async function raise(
  pool: Pool,
  workspaceId: string,
  gw: SubscriptionGatewayProvider,
  keys: GatewayKeys,
  s: WorkSub,
  chargeId: string,
  attempt: number,
): Promise<'paid' | 'pending' | 'failed'> {
  const ref = attempt > 1 ? `${chargeId}-r${attempt}` : chargeId;
  try {
    const c = await gw.charge!(keys, {
      mandateId: s.provider_subscription_id!, referenceId: ref, amount: Number(s.amount),
      chargeAt: new Date(Math.max(Date.now(), (s.next_charge_at ?? new Date()).getTime())), remarks: `${s.shop} ${s.plan_name}`.slice(0, 100),
    });
    return await withWorkspace(pool, sys(workspaceId), async (db) => {
      await db.query(`update product_subscription_charges set attempts = $2, retry_at = null, provider_payment_id = coalesce(provider_payment_id, $3), updated_at = now() where id = $1`, [chargeId, attempt, ref]);
      if (c.status === 'paid') {
        await markChargePaid(db, workspaceId, chargeId, c.id);
        return 'paid';
      }
      if (c.status === 'failed') {
        await markChargeFailed(db, workspaceId, chargeId, s.provider, 'declined');
        return 'failed';
      }
      return 'pending';
    });
  } catch (err) {
    const pe = err instanceof ProviderError ? err : null;
    await withWorkspace(pool, sys(workspaceId), (db) =>
      db.query(
        `update product_subscription_charges set attempts = $2, failure_reason = $3, retry_at = case when $4 then now() + interval '30 minutes' else null end,
                status = case when $4 then status else 'failed' end, failed_at = case when $4 then failed_at else now() end, updated_at = now() where id = $1`,
        [chargeId, attempt, (pe?.providerCode ?? pe?.kind ?? 'error').slice(0, 200), pe?.retryable === true && attempt < 4],
      ));
    return pe?.retryable ? 'pending' : 'failed';
  }
}

async function markChargePaid(db: Queryable, workspaceId: string, chargeId: string, paymentId: string | null) {
  await db.query(
    `update product_subscription_charges set status = 'paid', paid_at = now(), retry_at = null, failure_reason = null,
            provider_payment_id = coalesce($2, provider_payment_id), updated_at = now() where id = $1 and status <> 'paid'`,
    [chargeId, paymentId],
  );
  await db.query(
    `update product_subscriptions s set status = case when s.status = 'halted' then 'active' else s.status end, updated_at = now()
       from product_subscription_charges c where c.id = $1 and s.id = c.subscription_id`,
    [chargeId],
  );
  await db.query(
    `insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload)
     select $1, 'subscription.charged', 'subscription', s.id, s.contact_id, jsonb_build_object('charge_id', c.id, 'amount', c.amount, 'cycle', c.cycle)
       from product_subscription_charges c join product_subscriptions s on s.id = c.subscription_id where c.id = $2`,
    [workspaceId, chargeId],
  );
}

async function markChargeFailed(db: Queryable, workspaceId: string, chargeId: string, provider: SubscriptionGateway, reason: string | null) {
  const r = await db.query<{ subscription_id: string; dunning_sent: number; amount: string; attempts: number }>(
    `update product_subscription_charges set status = 'failed', failed_at = now(), failure_reason = coalesce($2, failure_reason), updated_at = now()
      where id = $1 returning subscription_id, dunning_sent, amount::text, attempts`,
    [chargeId, reason?.slice(0, 200) ?? null],
  );
  const c = r.rows[0];
  if (!c) return;
  const attempt = c.dunning_sent + 1;
  // Our own retries for gateways where we raise charges; Razorpay retries by itself.
  const retryDays = provider === 'razorpay' ? null : CASHFREE_RETRY_DAYS[c.dunning_sent] ?? null;
  await db.query(
    `update product_subscription_charges set dunning_sent = dunning_sent + 1, retry_at = $2 where id = $1`,
    [chargeId, retryDays ? new Date(Date.now() + retryDays * 24 * H) : null],
  );
  if (!retryDays && provider !== 'razorpay') await db.query(`update product_subscriptions set status = 'halted', updated_at = now() where id = $1 and status = 'active'`, [c.subscription_id]);
  const s = (await load(db, `s.id = $1`, [c.subscription_id], 1))[0];
  if (s) await tell(db, workspaceId, s, `${s.id}:dunning:${chargeId}:${attempt}`, dunningText(retryDays || provider === 'razorpay' ? Math.min(attempt, 2) : 3, Number(c.amount), s.shop));
}

async function applyPendingAction(
  pool: Pool,
  vault: CredentialVault,
  gateways: SubscriptionGateways,
  workspaceId: string,
  s: WorkSub,
  opts: { linkBase: string; now?: Date },
) {
  const now = opts.now ?? new Date();
  const gw = gateways[s.provider];
  const use = await withWorkspace(pool, sys(workspaceId), (db) => keysFor(db, vault, workspaceId, s));
  const state: SubState = { status: s.status, nextChargeAt: s.next_charge_at ?? now, schedule: schedOf(s), pauseSource: s.pause_source, resumeAt: s.resume_at };
  const done = async (sql: string, params: unknown[], reply: string | null) =>
    withWorkspace(pool, sys(workspaceId), async (db) => {
      await db.query(sql, params);
      await db.query(`update product_subscriptions set pending_action = null, pending_arg = null, pending_by = null, updated_at = now() where id = $1`, [s.id]);
      if (reply) await tell(db, workspaceId, s, `${s.id}:done:${s.pending_action}:${Date.now()}`, reply);
    });
  const fail = (reason: string) => done('select 1', [], reason || null);
  const gatewayCall = async (fn: () => Promise<void>): Promise<string | null> => {
    try {
      await fn();
      return null;
    } catch (err) {
      const pe = err instanceof ProviderError ? err : null;
      return pe?.kind === 'bad_request' ? (pe.providerCode ?? 'refused') : 'unavailable';
    }
  };
  if (!gw || !use) return fail('Sorry, we could not change your subscription just now. Our team will help you here.');
  const mandate = s.provider_subscription_id;
  switch (s.pending_action) {
    case 'skip': {
      const r = applySkip(state, now);
      if (!r.ok) return fail(r.reason);
      if (gw.schedule === 'gateway' && mandate && r.appliesFrom === 'this') {
        // Razorpay: pause now, resume after the skipped charge date.
        const e = await gatewayCall(() => gw.pause(use.keys, mandate));
        if (e) return fail('Sorry, we could not skip it just now. Please try again in a while.');
        return done(
          `update product_subscriptions set status = 'paused', pause_source = 'merchant', our_pause_at = now(), resume_at = $2, next_charge_at = $3 where id = $1`,
          [s.id, new Date(state.nextChargeAt.getTime() + H), r.nextChargeAt],
          `Done. Your next delivery is skipped. The one after that is on ${formatChargeDate(r.nextChargeAt)}.`,
        );
      }
      if (r.appliesFrom === 'next')
        return fail(`Your coming delivery is already being prepared and will be charged as planned. Tap Skip again after it is charged to skip the one after.`);
      return done(`update product_subscriptions set next_charge_at = $2, reminded_for = null where id = $1`, [s.id, r.nextChargeAt],
        `Done. Your next delivery is skipped. The next charge is on ${formatChargeDate(r.nextChargeAt)}.`);
    }
    case 'pause': {
      const cycles = Number((s.pending_arg ?? {}).cycles ?? 1);
      const r = applyPause(state, cycles, now);
      if (!r.ok) return fail(r.reason);
      if (gw.schedule === 'gateway' && mandate) {
        const e = await gatewayCall(() => gw.pause(use.keys, mandate));
        if (e) return fail('Sorry, we could not pause it just now. Please try again in a while.');
      }
      return done(
        `update product_subscriptions set status = 'paused', pause_source = 'merchant', our_pause_at = now(), resume_at = $2, next_charge_at = $3, reminded_for = null where id = $1`,
        [s.id, r.resumeAt, r.nextChargeAt],
        `Paused for ${cycles} ${cycles === 1 ? 'delivery' : 'deliveries'}. It starts again by itself; next charge on ${formatChargeDate(r.nextChargeAt)}.`,
      );
    }
    case 'resume': {
      const why = canResume(state);
      if (why) return fail(why);
      if (gw.schedule === 'gateway' && mandate) {
        const e = await gatewayCall(() => gw.resume(use.keys, mandate));
        if (e) return fail('Sorry, we could not resume it just now.');
      }
      return done(`update product_subscriptions set status = 'active', pause_source = null, resume_at = null where id = $1`, [s.id], 'Your subscription is active again.');
    }
    case 'cancel': {
      if (mandate && s.status !== 'pending_mandate') {
        const e = await gatewayCall(() => gw.cancel(use.keys, mandate));
        if (e && e !== 'refused') return fail('Sorry, we could not cancel it just now. Please try again in a while.');
      }
      // Cancel a charge already raised and not yet paid.
      if (gw.cancelCharge && mandate) {
        const raised = await withWorkspace(pool, sys(workspaceId), async (db) =>
          (await db.query<{ id: string; provider_payment_id: string | null }>(`select id, provider_payment_id from product_subscription_charges where subscription_id = $1 and status = 'raised'`, [s.id])).rows);
        for (const c of raised) {
          await gatewayCall(() => gw.cancelCharge!(use.keys, { mandateId: mandate, referenceId: c.provider_payment_id ?? c.id }));
          await withWorkspace(pool, sys(workspaceId), (db) => db.query(`update product_subscription_charges set status = 'cancelled', retry_at = null where id = $1`, [c.id]));
        }
      }
      return done(
        `update product_subscriptions set status = 'cancelled', cancelled_at = now(), cancel_reason = $2, next_charge_at = null where id = $1`,
        [s.id, s.pending_by === 'staff' ? 'cancelled_by_staff' : 'cancelled_by_customer'],
        'Your subscription is cancelled and the UPI Autopay mandate is revoked. Thank you for being with us!',
      );
    }
    case 'swap': {
      const variantId = String((s.pending_arg ?? {}).variant_id ?? '');
      const v = await withWorkspace(pool, sys(workspaceId), async (db) =>
        (await db.query<{ id: string; title: string | null; price: string | null }>(`select id, title, price::text from product_variants where id = $1`, [variantId])).rows[0]);
      if (!v) return fail('That option is not available any more.');
      const unit = v.price ? Number(v.price) : Number(s.unit_price);
      const amount = chargeAmount(unit, Number(s.discount_percent), 1);
      const check = swapCheck({ gateway: s.provider, currentAmount: Number(s.amount), newAmount: amount, mandateMaxAmount: Number(s.mandate_max_amount) });
      if (check === 'same_mandate')
        return done(`update product_subscriptions set variant_id = $2, unit_price = $3, amount = $4 where id = $1`, [s.id, v.id, unit, amount],
          `Done. From your next delivery you'll get ${v.title ?? 'the new option'} (₹${amount.toLocaleString('en-IN')}).`);
      // Above what the mandate allows (or any price change on Razorpay): a new mandate replaces this one.
      return done(
        `insert into product_subscriptions (workspace_id, plan_id, contact_id, channel_account_id, short_id, page_token, provider, gateway_id, variant_id,
                                            unit_price, amount, mandate_max_amount, anchor_day, replaces_subscription_id)
         select workspace_id, plan_id, contact_id, channel_account_id, $2, $3, provider, gateway_id, $4, $5, $6, greatest(mandate_max_amount, $6), anchor_day, id
           from product_subscriptions where id = $1`,
        [s.id, randomBytes(5).toString('hex'), randomBytes(18).toString('base64').replace(/[^A-Za-z0-9]/g, '').padEnd(24, 'x').slice(0, 24), v.id, unit, amount],
        `${v.title ?? 'That option'} costs ₹${amount.toLocaleString('en-IN')}, more than your current UPI mandate allows, so it needs a new approval. We'll send the link now; your current subscription continues until you approve.`,
      );
    }
    default:
      return fail('');
  }
}

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------
interface StoredWebhook {
  kind?: string;
  gateway?: string;
  raw?: string;
  headers?: Record<string, string>;
}

async function secretFor(db: Queryable, vault: CredentialVault, workspaceId: string, gateway: SubscriptionGateway): Promise<string | null> {
  if (gateway === 'cashfree') {
    const g = await db.query<{ credential_id: string }>(`select credential_id from payment_gateways where provider = 'cashfree' and status <> 'disconnected' order by connected_at desc limit 1`);
    const id = g.rows[0]?.credential_id;
    return id ? vault.use(db, workspaceId, id, async (b) => b.toString('utf8')).catch(() => null) : null;
  }
  const s = await db.query<{ webhook_credential_id: string | null }>(`select webhook_credential_id from product_subscription_settings limit 1`);
  const id = s.rows[0]?.webhook_credential_id;
  return id ? vault.use(db, workspaceId, id, async (b) => b.toString('utf8')).catch(() => null) : null;
}

export async function processSubscriptionWebhooks(
  pool: Pool,
  vault: CredentialVault,
  gateways: SubscriptionGateways,
  workspaceId: string,
  limit = 100,
): Promise<{ applied: number; duplicate: number; rejected: number; noMatch: number }> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const out = { applied: 0, duplicate: 0, rejected: 0, noMatch: 0 };
    const r = await db.query<{ id: string; payload: StoredWebhook }>(
      `select id, payload from inbound_events
        where provider = 'razorpay' and topic = 'subscription' and (status = 'received' or (status = 'failed' and attempts < 5))
        order by received_at limit $1 for update skip locked`,
      [limit],
    );
    for (const ev of r.rows) {
      const p = ev.payload ?? {};
      const gateway = (['razorpay', 'cashfree', 'sandbox'] as const).find((g) => g === p.gateway);
      const gw = gateway ? gateways[gateway] : undefined;
      const secret = gateway ? await secretFor(db, vault, workspaceId, gateway) : null;
      const events = gw && secret && typeof p.raw === 'string' ? gw.verifyWebhook(p.raw, p.headers ?? {}, secret) : null;
      if (!events || !gateway) {
        await db.query(`update inbound_events set status = 'ignored', attempts = attempts + 1, processed_at = now(), last_error = 'bad_signature' where id = $1`, [ev.id]);
        await db.query(
          `insert into product_subscription_events (workspace_id, provider, event_id, event_type, outcome, note)
           values ($1, $2, $3, 'unknown', 'rejected', $4) on conflict do nothing`,
          [workspaceId, gateway ?? 'razorpay', `rejected:${ev.id}`, secret ? 'Signature did not match.' : 'No webhook secret set up.'],
        );
        out.rejected++;
        continue;
      }
      try {
        for (const e of events) {
          const res = await applyWebhookEvent(db, workspaceId, gateway, e);
          out[res]++;
        }
        await db.query(`update inbound_events set status = 'processed', attempts = attempts + 1, processed_at = now(), last_error = null where id = $1`, [ev.id]);
        await db.query(`update product_subscription_settings set last_webhook_at = now()`);
      } catch (err) {
        await db.query(`update inbound_events set status = 'failed', attempts = attempts + 1, processed_at = now(), last_error = $2 where id = $1`, [ev.id, String(err).slice(0, 200)]);
      }
    }
    return out;
  });
}

/** Apply one verified event once (product_subscription_events is unique per gateway event id). */
export async function applyWebhookEvent(
  db: Queryable,
  workspaceId: string,
  gateway: SubscriptionGateway,
  e: SubscriptionWebhookEvent,
): Promise<'applied' | 'duplicate' | 'noMatch'> {
  const sub = (await db.query<WorkSub>(
    `${WORK_SELECT} where s.provider = $1 and (s.provider_subscription_id = $2 or ($3::text ~* '^[0-9a-f-]{36}$' and s.id::text = $3)) limit 1`,
    [gateway, e.subscriptionId, e.referenceId ?? ''],
  )).rows[0];
  const ins = await db.query<{ id: string }>(
    `insert into product_subscription_events (workspace_id, subscription_id, provider, event_id, event_type, outcome)
     values ($1, $2, $3, $4, $5, $6) on conflict (workspace_id, provider, event_id) do nothing returning id`,
    [workspaceId, sub?.id ?? null, gateway, e.eventId, e.type.slice(0, 80), sub ? 'applied' : 'no_match'],
  );
  if (!ins.rows[0]) return 'duplicate';
  if (!sub) return 'noMatch';
  const mapped = e.status ? (gateway === 'cashfree' ? cashfreeStatus(e.status) : razorpayStatus(e.status)) : null;
  if (mapped && mapped !== sub.status) {
    const pauseSource = mapped === 'paused' ? pauseSourceFor(sub.our_pause_at, e.occurredAt) : null;
    // Our own pause (skip/pause) already set paused; a pause from the UPI app is the customer's.
    if (!(mapped === 'paused' && sub.status === 'paused')) {
      await db.query(
        `update product_subscriptions set status = $2, provider_status = $3, pause_source = $4,
                activated_at = case when $2 = 'active' then coalesce(activated_at, now()) else activated_at end,
                cancelled_at = case when $2 = 'cancelled' then coalesce(cancelled_at, now()) else cancelled_at end,
                cancel_reason = case when $2 = 'cancelled' and cancel_reason is null then 'cancelled_at_gateway' else cancel_reason end,
                next_charge_at = case when $2 = 'cancelled' then null else coalesce($5, next_charge_at) end, updated_at = now()
          where id = $1`,
        [sub.id, mapped, e.status, pauseSource, e.chargeAt ?? null],
      );
      if (mapped === 'active' && sub.status === 'pending_mandate') {
        await tell(db, workspaceId, sub, `${sub.id}:approved`, `UPI Autopay approved. Your ${sub.plan_name} subscription is active!`);
        // A new mandate that replaces an older one (a pricier swap): end the old one.
        await db.query(`update product_subscriptions set pending_action = 'cancel', pending_by = 'staff' where id = (select replaces_subscription_id from product_subscriptions where id = $1) and status in ('active', 'paused', 'halted')`, [sub.id]);
      }
      if (mapped === 'paused' && pauseSource === 'customer')
        await tell(db, workspaceId, sub, `${sub.id}:custpause:${e.eventId}`, 'Your subscription is paused from your UPI app. To start it again, resume the mandate in your UPI app.');
      if (mapped === 'cancelled' && sub.status !== 'cancelled')
        await tell(db, workspaceId, sub, `${sub.id}:gwcancel`, 'Your subscription has been cancelled. Send SUBSCRIBE and the plan code if you want to start again.');
    }
  } else if (e.chargeAt && sub.status !== 'cancelled') {
    await db.query(`update product_subscriptions set next_charge_at = $2, updated_at = now() where id = $1`, [sub.id, e.chargeAt]);
  }
  if (e.payment) {
    // Our charge (Cashfree/sandbox echo our id), else a gateway-scheduled charge (Razorpay).
    let chargeId = (await db.query<{ id: string }>(
      `select id from product_subscription_charges where subscription_id = $1 and (provider_payment_id = $2 or provider_payment_id = $3 or id::text = $3) limit 1`,
      [sub.id, e.payment.id, e.payment.referenceId ?? ''],
    )).rows[0]?.id;
    if (!chargeId && e.payment.status !== 'pending') {
      const cycle = sub.cycle + 1;
      const c = await db.query<{ id: string }>(
        `insert into product_subscription_charges (workspace_id, subscription_id, cycle, scheduled_at, amount, variant_id, status, provider_payment_id)
         values ($1, $2, $3, now(), $4, $5, 'raised', $6) on conflict do nothing returning id`,
        [workspaceId, sub.id, cycle, e.payment.amount > 0 ? e.payment.amount : Number(sub.amount), sub.variant_id, e.payment.id],
      );
      chargeId = c.rows[0]?.id;
      if (chargeId)
        await db.query(`update product_subscriptions set cycle = $2, next_charge_at = coalesce($3, next_charge_at) where id = $1`, [sub.id, cycle, e.chargeAt ?? null]);
    }
    if (chargeId) {
      if (e.payment.status === 'paid') await markChargePaid(db, workspaceId, chargeId, e.payment.id);
      else if (e.payment.status === 'failed') await markChargeFailed(db, workspaceId, chargeId, gateway, e.payment.failureReason ?? null);
    }
  }
  return 'applied';
}

export async function recentSubscriptionEvents(pool: Pool, actor: Actor, limit = 20): Promise<Array<{ provider: string; type: string; outcome: string; note: string | null; at: Date }>> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), async (db) =>
    (await db.query<{ provider: string; event_type: string; outcome: string; note: string | null; received_at: Date }>(
      `select provider, event_type, outcome, note, received_at from product_subscription_events order by received_at desc limit $1`,
      [Math.min(Math.max(limit, 1), 100)],
    )).rows.map((x) => ({ provider: x.provider, type: x.event_type, outcome: x.outcome, note: x.note, at: x.received_at })));
}

// ---------------------------------------------------------------------------
// Shopify orders for paid charges (the jobs task calls Shopify)
// ---------------------------------------------------------------------------
export interface PendingSubscriptionOrder {
  chargeId: string;
  input: Record<string, unknown>;
}

/** Paid charges still without a Shopify order, with the store's token (null: no real store). */
export async function pendingSubscriptionOrders(
  pool: Pool,
  vault: CredentialVault,
  workspaceId: string,
  limit = 20,
): Promise<{ shop: string; token: string; orders: PendingSubscriptionOrder[] } | null> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const rows = await db.query<{
      id: string; cycle: number; amount: string; provider_payment_id: string | null; variant_external_id: string | null; title: string; unit_price: string;
      short_id: string; provider: SubscriptionGateway; email: string | null; phone: string | null; first_name: string | null; last_name: string | null; currency: string | null;
    }>(
      `select c.id, c.cycle, c.amount::text, c.provider_payment_id, v.external_id as variant_external_id,
              concat_ws(' – ', pr.title, v.title) as title, s.unit_price::text, s.short_id, s.provider,
              ct.email::text as email, ct.phone_e164 as phone, ct.first_name, ct.last_name, pr.currency
         from product_subscription_charges c
         join product_subscriptions s on s.id = c.subscription_id
         join product_subscription_plans p on p.id = s.plan_id
         join products pr on pr.id = p.product_id
         left join product_variants v on v.id = coalesce(c.variant_id, s.variant_id)
         join contacts ct on ct.id = s.contact_id
        where c.status = 'paid' and c.order_status = 'pending' and c.order_attempts < 5
        order by c.paid_at limit $1`,
      [limit],
    );
    if (!rows.rows.length) return null;
    const store = await db.query<{ shop_domain: string; credential_id: string | null; test: boolean }>(
      `select shop_domain::text, credential_id, external_shop_id like 'test:%' as test from stores
        where platform = 'shopify' and uninstalled_at is null order by (external_shop_id like 'test:%'), created_at desc limit 1`,
    );
    const st = store.rows[0];
    if (!st || st.test || !st.credential_id) {
      await db.query(
        `update product_subscription_charges set order_status = 'not_applicable', order_error = 'No live Shopify store connected (test store): no order created.' where id = any($1::uuid[])`,
        [rows.rows.map((x) => x.id)],
      );
      return null;
    }
    const token = await vault.use(db, workspaceId, st.credential_id, async (b) => b.toString('utf8'));
    return {
      shop: st.shop_domain,
      token,
      orders: rows.rows.map((x) => ({
        chargeId: x.id,
        input: subscriptionOrderInput({
          variantExternalId: x.variant_external_id, title: x.title, quantity: 1, unitPrice: Number(x.unit_price), amount: Number(x.amount),
          currency: (x.currency ?? 'INR').trim() || 'INR', email: x.email, phone: x.phone, firstName: x.first_name, lastName: x.last_name,
          shortId: x.short_id, cycle: x.cycle, gateway: x.provider, paymentRef: x.provider_payment_id ?? x.id,
        }),
      })),
    };
  });
}

export async function recordSubscriptionOrder(
  pool: Pool,
  workspaceId: string,
  chargeId: string,
  result: { orderId: string } | { error: string; final: boolean },
): Promise<void> {
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    if ('orderId' in result)
      await db.query(`update product_subscription_charges set order_status = 'created', shopify_order_id = $2, order_error = null, order_attempts = order_attempts + 1 where id = $1`, [chargeId, result.orderId]);
    else
      await db.query(
        `update product_subscription_charges set order_attempts = order_attempts + 1, order_error = $2,
                order_status = case when $3 or order_attempts + 1 >= 5 then 'failed' else 'pending' end where id = $1`,
        [chargeId, result.error.slice(0, 300), result.final],
      );
  });
}

export async function workspacesWithSubscriptionWork(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const a = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_subscription_work($1)`, [limit]);
    const b = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_pending_inbound('razorpay', $1)`, [limit]);
    return [...new Set([...a.rows, ...b.rows].map((x) => x.out_workspace_id))];
  });
}

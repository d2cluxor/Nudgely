import { randomBytes } from 'node:crypto';
import {
  ORDER_STATUS_TEXT,
  PAY_LIMITS,
  PAY_PROVIDER_SET,
  assertCan,
  canMoveOrder,
  friendlyPaymentError,
  interactivePreview,
  isSandboxProvider,
  nextPaymentCheckMs,
  orderDetailsParameters,
  payReferenceId,
  payConfigFor,
  payTotals,
  paymentVerdict,
  reconcileResult,
  validatePayConfig,
  type ReconcileResult,
  validateInteractive,
  validatePayRequest,
  buildSendComponents,
  formatPaise,
  type GoodsType,
  type InteractiveMessage,
  type OrderStatus,
  type PayItem,
  type PayProvider,
  type PayRequestDraft,
  type PaymentLookup,
  type PaymentTransaction,
  type WorkspaceRole,
} from '@nudgely/core';
import { approvedTemplate } from './campaigns';
import { windowFor } from './conversations';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Pay inside WhatsApp (BUILD-PLAN B9, Meta Payments API — India). An agent sends a
 * "Review and pay" order card from the inbox (or, outside the 24-hour window, the brand's
 * approved "Review and Pay" template); the customer pays in WhatsApp through the brand's own
 * payment gateway or UPI ID. A payment counts only after a lookup at Meta confirms it was
 * captured for exactly the amount asked. The order card then follows the order.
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

export class PayRequestError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'not_set_up' | 'window_closed' | 'opted_out' | 'conflict',
    message: string,
  ) {
    super(message);
    this.name = 'PayRequestError';
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export interface PaySettingsView {
  enabled: boolean;
  provider: PayProvider;
  configurationName: string;
  goodsType: GoodsType;
  expiryMinutes: number;
  autoProcessing: boolean;
  updatedAt: Date | null;
}

const DEFAULT_SETTINGS: PaySettingsView = {
  enabled: false,
  provider: 'razorpay',
  configurationName: '',
  goodsType: 'physical-goods',
  expiryMinutes: 1440,
  autoProcessing: true,
  updatedAt: null,
};

async function settingsIn(db: Queryable): Promise<PaySettingsView> {
  const r = await db.query<{
    enabled: boolean; provider: PayProvider; configuration_name: string; goods_type: GoodsType;
    expiry_minutes: number; auto_processing: boolean; updated_at: Date;
  }>(`select enabled, provider, configuration_name, goods_type, expiry_minutes, auto_processing, updated_at from wa_pay_settings limit 1`);
  const s = r.rows[0];
  if (!s) return { ...DEFAULT_SETTINGS };
  return {
    enabled: s.enabled,
    provider: s.provider,
    configurationName: s.configuration_name,
    goodsType: s.goods_type,
    expiryMinutes: s.expiry_minutes,
    autoProcessing: s.auto_processing,
    updatedAt: s.updated_at,
  };
}

export async function getPaySettings(pool: Pool, actor: Actor): Promise<PaySettingsView> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), settingsIn);
}

export interface PaySettingsInput {
  enabled: boolean;
  provider: string;
  configurationName: string;
  goodsType: string;
  expiryMinutes: number;
  autoProcessing: boolean;
}

export async function savePaySettings(pool: Pool, actor: Actor, input: PaySettingsInput): Promise<void> {
  assertCan(actor.role, 'channels.manage');
  const name = input.configurationName.trim();
  if (!PAY_PROVIDER_SET.has(input.provider)) throw new PayRequestError('invalid', 'Choose how you are paid.');
  if (name.length > PAY_LIMITS.configName) throw new PayRequestError('invalid', `The configuration name is at most ${PAY_LIMITS.configName} characters.`);
  if (name && !/^[A-Za-z0-9 _.-]+$/.test(name))
    throw new PayRequestError('invalid', 'Copy the configuration name exactly as WhatsApp Manager shows it (letters, digits, spaces, - _ .).');
  if (input.enabled && !name) throw new PayRequestError('invalid', 'Add the payment configuration name from WhatsApp Manager first.');
  if (input.goodsType !== 'physical-goods' && input.goodsType !== 'digital-goods') throw new PayRequestError('invalid', 'Choose what you sell.');
  const minutes = Math.round(input.expiryMinutes);
  if (!Number.isFinite(minutes) || minutes < PAY_LIMITS.minExpiryMinutes || minutes > PAY_LIMITS.maxExpiryMinutes)
    throw new PayRequestError('invalid', 'A payment request can stay open from 5 minutes to 7 days.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `insert into wa_pay_settings (workspace_id, enabled, provider, configuration_name, goods_type, expiry_minutes, auto_processing, updated_by, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, now())
       on conflict (workspace_id) do update set enabled = excluded.enabled, provider = excluded.provider,
         configuration_name = excluded.configuration_name, goods_type = excluded.goods_type, expiry_minutes = excluded.expiry_minutes,
         auto_processing = excluded.auto_processing, updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, input.enabled, input.provider, name, input.goodsType, minutes, input.autoProcessing, actor.userId],
    );
    await audit(db, actor, 'payments.whatsapp_settings_saved', 'workspaces', actor.workspaceId, {
      enabled: input.enabled, provider: input.provider, configuration_name: name, goods_type: input.goodsType, expiry_minutes: minutes,
    });
  });
}

// ---------------------------------------------------------------------------
// What the inbox needs to offer "Request payment"
// ---------------------------------------------------------------------------

export interface PayComposerInfo {
  settings: PaySettingsView;
  windowOpen: boolean;
  /** An approved "Review and Pay" template, for when the 24-hour window has closed. */
  template: { id: string; name: string } | null;
  /** Recent orders of this customer, to fill the items in. */
  orders: Array<{ id: string; label: string; items: PayItem[]; shippingPaise: number; discountPaise: number; taxPaise: number }>;
  sandbox: boolean;
}

const toPaise = (v: string | number | null | undefined) => Math.max(0, Math.round(Number(v ?? 0) * 100));

async function payTemplate(db: Queryable): Promise<{ id: string; name: string } | null> {
  const r = await db.query<{ id: string; name: string }>(
    `select t.id, t.name from templates t
      where t.channel = 'whatsapp' and t.status in ('approved', 'submitted') and t.category = 'utility'
        and exists (select 1 from template_versions v where v.template_id = t.id and v.status = 'approved'
                     and v.components::text like '%"ORDER_DETAILS"%')
      order by t.updated_at desc limit 1`,
  );
  return r.rows[0] ?? null;
}

export async function payComposer(pool: Pool, actor: Actor, contactId: string): Promise<PayComposerInfo> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(contactId)) throw new PayRequestError('not_found', 'Conversation not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const settings = await settingsIn(db);
    const w = await windowFor(db, contactId);
    const o = await db.query<{ id: string; order_number: string | null; total: string; placed_at: Date; shipping_total: string; discount_total: string; tax_total: string; items: Array<{ title: string; quantity: number; unit_price: string }> | null }>(
      `select o.id, o.order_number, o.total::text, o.placed_at, o.shipping_total::text, o.discount_total::text, o.tax_total::text,
              (select json_agg(json_build_object('title', i.title, 'quantity', i.quantity, 'unit_price', i.unit_price::text) order by i.title)
                 from order_items i where i.order_id = o.id) as items
         from orders o where o.contact_id = $1 and o.cancelled_at is null
        order by o.placed_at desc limit 5`,
      [contactId],
    );
    const acc = await db.query<{ provider: string }>(
      `select provider from channel_accounts where id = coalesce($1, (select id from channel_accounts where channel = 'whatsapp' and status = 'active' order by created_at limit 1))`,
      [w.channelAccountId],
    );
    return {
      settings,
      windowOpen: w.open,
      template: await payTemplate(db),
      orders: o.rows.map((x) => ({
        id: x.id,
        label: `Order ${x.order_number ?? ''} · ${formatPaise(toPaise(x.total))}`.replace('Order  ·', 'Order ·'),
        items: (x.items ?? []).slice(0, PAY_LIMITS.items).map((i) => ({ name: i.title.slice(0, PAY_LIMITS.itemName), quantity: i.quantity, amountPaise: toPaise(i.unit_price) })),
        shippingPaise: toPaise(x.shipping_total),
        discountPaise: toPaise(x.discount_total),
        taxPaise: 0,
      })),
      sandbox: isSandboxProvider(acc.rows[0]?.provider ?? ''),
    };
  });
}

// ---------------------------------------------------------------------------
// Sending a payment request
// ---------------------------------------------------------------------------

export interface PayRequestInput extends PayRequestDraft {
  /** The message above the order card. */
  body?: string | null;
  orderId?: string | null;
}

/** Message text for the order card. */
export function payRequestBody(input: { body?: string | null; note?: string | undefined }, shop: string): string {
  const custom = input.body?.replace(/\r\n/g, '\n').trim();
  if (custom) return custom.slice(0, PAY_LIMITS.body);
  const note = input.note?.trim();
  return `Here is your order from ${shop || 'us'}${note ? ` (${note})` : ''}. Tap “Review and pay” to pay securely inside WhatsApp.`.slice(0, PAY_LIMITS.body);
}

export async function requestPayment(pool: Pool, actor: Actor, contactId: string, input: PayRequestInput): Promise<{ id: string; referenceId: string; messageId: string; sentAs: 'interactive' | 'template' }> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(contactId)) throw new PayRequestError('not_found', 'Conversation not found.');
  const draft: PayRequestDraft = {
    items: input.items.map((i) => ({ name: i.name.trim(), amountPaise: Math.round(i.amountPaise), quantity: Math.round(i.quantity), ...(i.retailerId ? { retailerId: i.retailerId } : {}) })),
    shippingPaise: Math.round(input.shippingPaise),
    discountPaise: Math.round(input.discountPaise),
    taxPaise: Math.round(input.taxPaise),
    ...(input.note?.trim() ? { note: input.note.trim() } : {}),
  };
  const errs = validatePayRequest(draft);
  if (errs.length) throw new PayRequestError('invalid', errs[0]!);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const settings = await settingsIn(db);
    if (!settings.enabled || !settings.configurationName)
      throw new PayRequestError('not_set_up', 'Set up payments in WhatsApp first (Settings → Payments).');
    const w = await windowFor(db, contactId);
    if (w.reason === 'opted_out') throw new PayRequestError('opted_out', 'They opted out of all WhatsApp messages, so you cannot send a payment request.');
    const c = await db.query<{ phone: string | null; first_name: string | null }>(`select phone_e164 as phone, first_name from contacts where id = $1 and deleted_at is null`, [contactId]);
    const contact = c.rows[0];
    if (!contact?.phone) throw new PayRequestError('not_found', 'This contact has no WhatsApp number.');
    const accountId = w.channelAccountId ?? (await db.query<{ id: string }>(
      `select id from channel_accounts where channel = 'whatsapp' and status = 'active' order by created_at limit 1`,
    )).rows[0]?.id ?? null;
    if (!accountId) throw new PayRequestError('not_found', 'Connect a WhatsApp number first.');
    if (input.orderId && !isUuid(input.orderId)) throw new PayRequestError('invalid', 'Order not found.');
    const shop = (await db.query<{ name: string }>(`select name from workspaces where id = $1`, [actor.workspaceId])).rows[0]?.name ?? '';

    const referenceId = payReferenceId(shop.replace(/\s+/g, '').slice(0, 6) || 'PAY', randomBytes(9).toString('base64url'));
    const expiresAt = new Date(Date.now() + settings.expiryMinutes * 60_000);
    // G12: the WhatsApp number's own payment configuration (its WABA), else the brand default.
    const own = await db.query<{ provider: string; configuration_name: string }>(
      `select provider, configuration_name from wa_pay_configs where channel_account_id = $1`,
      [accountId],
    );
    const cfg = payConfigFor(settings, own.rows[0] ? { provider: own.rows[0].provider, configurationName: own.rows[0].configuration_name } : null);
    const parameters = orderDetailsParameters(
      { provider: cfg.provider, configurationName: cfg.configurationName, goodsType: settings.goodsType },
      draft,
      { referenceId, expiresAt, receipt: referenceId },
    );
    const body = payRequestBody({ body: input.body ?? null, note: draft.note }, shop);
    const t = payTotals(draft);
    let sentAs: 'interactive' | 'template' = 'interactive';
    let messageId: string;
    if (w.open) {
      const m: InteractiveMessage = {
        kind: 'order_details', body, referenceId, totalPaise: t.totalPaise, itemCount: draft.items.length, parameters,
      };
      const verrs = validateInteractive(m);
      if (verrs.length) throw new PayRequestError('invalid', verrs[0]!);
      const r = await db.query<{ id: string }>(
        `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, pricing_category, rendered)
         values ($1, 'whatsapp', $2, $3, $4, 'service', $5, 'queued', 'service', $6) returning id`,
        [actor.workspaceId, accountId, contactId, contact.phone, `auto:pay:${referenceId}`,
         { kind: 'agent_reply', text: interactivePreview(m), interactive: m, by: actor.userId, payment_reference: referenceId }],
      );
      messageId = r.rows[0]!.id;
    } else {
      // Outside the window only the approved "Review and Pay" template may go out.
      const tpl = await payTemplate(db);
      if (!tpl)
        throw new PayRequestError('window_closed', 'More than 24 hours since their last message. Create a “Review and Pay” template (Utility) and get it approved to request payment now.');
      const at = await approvedTemplate(db, tpl.id);
      if (!at?.approved) throw new PayRequestError('window_closed', 'Your “Review and Pay” template is not approved yet.');
      const a = at.approved;
      const { components, missing } = buildSendComponents(a.draft, {
        firstName: contact.first_name,
        shopName: shop,
        orderDetails: parameters,
        overrides: {},
      });
      if (missing.length) throw new PayRequestError('invalid', `The “${a.name}” template needs values for ${missing.join(', ')}. Use a template without variables.`);
      sentAs = 'template';
      const r = await db.query<{ id: string }>(
        `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, template_id, template_version_id,
                               idempotency_key, status, rendered)
         values ($1, 'whatsapp', $2, $3, $4, 'transactional', $5, $6, $7, 'queued', $8) returning id`,
        [actor.workspaceId, accountId, contactId, contact.phone, a.templateId, a.versionId, `auto:pay:${referenceId}`,
         { kind: 'template', template_name: a.name, language: a.language, components, category: a.category, payment_reference: referenceId,
           text: `🧾 Payment request ${formatPaise(t.totalPaise)} (${draft.items.length} ${draft.items.length === 1 ? 'item' : 'items'})\n[Review and Pay]` }],
      );
      messageId = r.rows[0]!.id;
    }
    const ins = await db.query<{ id: string }>(
      `insert into wa_payment_requests (workspace_id, contact_id, channel_account_id, message_id, order_id, reference_id, provider, configuration_name,
                                        sent_as, items, note, subtotal_paise, tax_paise, shipping_paise, discount_paise, total_paise,
                                        check_after, expires_at, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, now() + interval '2 minutes', $17, $18)
       returning id`,
      [actor.workspaceId, contactId, accountId, messageId, input.orderId ?? null, referenceId, cfg.provider, cfg.configurationName,
       sentAs, JSON.stringify(draft.items), draft.note ?? null, t.subtotalPaise, t.taxPaise, t.shippingPaise, t.discountPaise, t.totalPaise,
       expiresAt, actor.userId],
    );
    await audit(db, actor, 'inbox.payment_requested', 'contacts', contactId, { request_id: ins.rows[0]!.id, reference_id: referenceId, total_paise: t.totalPaise, sent_as: sentAs });
    return { id: ins.rows[0]!.id, referenceId, messageId, sentAs };
  });
}

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

export interface PayRequestRow {
  id: string;
  referenceId: string;
  contactId: string | null;
  contactName: string | null;
  contactPhone: string | null;
  items: PayItem[];
  note: string | null;
  subtotalPaise: number;
  taxPaise: number;
  shippingPaise: number;
  discountPaise: number;
  totalPaise: number;
  status: 'pending' | 'paid' | 'expired' | 'canceled';
  orderStatus: OrderStatus;
  sentAs: 'interactive' | 'template';
  provider: PayProvider;
  method: string | null;
  transactionId: string | null;
  lastError: string | null;
  failedAttempts: number;
  checkError: string | null;
  sandbox: boolean;
  expiresAt: Date;
  paidAt: Date | null;
  createdAt: Date;
  /** G12: the gateway's payment id (what a refund is made against). */
  pgTransactionId: string | null;
  reconcileResult: ReconcileResult | null;
  refundedPaise: number;
  refundStatus: 'pending' | 'processed' | 'failed' | null;
}

const ROW_SQL = `
  select r.id, r.reference_id, r.contact_id, nullif(trim(concat_ws(' ', c.first_name, c.last_name)), '') as contact_name, c.phone_e164 as contact_phone,
         r.items, r.note, r.subtotal_paise, r.tax_paise, r.shipping_paise, r.discount_paise, r.total_paise, r.status, r.order_status, r.sent_as,
         r.provider, r.method, r.transaction_id, r.last_error, r.failed_attempts, r.check_error, r.expires_at, r.paid_at, r.created_at,
         a.provider as account_provider, r.pg_transaction_id, r.reconcile_result,
         (select coalesce(sum(f.amount), 0)::text from payment_refunds f where f.wa_payment_request_id = r.id and f.status <> 'failed') as refunded,
         (select f.status from payment_refunds f where f.wa_payment_request_id = r.id order by f.created_at desc limit 1) as refund_status
    from wa_payment_requests r
    left join contacts c on c.id = r.contact_id
    left join channel_accounts a on a.id = r.channel_account_id`;

interface RowDb {
  id: string; reference_id: string; contact_id: string | null; contact_name: string | null; contact_phone: string | null; items: PayItem[];
  note: string | null; subtotal_paise: string; tax_paise: string; shipping_paise: string; discount_paise: string; total_paise: string;
  status: PayRequestRow['status']; order_status: OrderStatus; sent_as: PayRequestRow['sentAs']; provider: PayProvider; method: string | null;
  transaction_id: string | null; last_error: string | null; failed_attempts: number; check_error: string | null; expires_at: Date;
  paid_at: Date | null; created_at: Date; account_provider: string | null;
  pg_transaction_id: string | null; reconcile_result: ReconcileResult | null; refunded: string | null; refund_status: 'pending' | 'processed' | 'failed' | null;
}

const toRow = (x: RowDb): PayRequestRow => ({
  id: x.id,
  referenceId: x.reference_id,
  contactId: x.contact_id,
  contactName: x.contact_name,
  contactPhone: x.contact_phone,
  items: Array.isArray(x.items) ? x.items : [],
  note: x.note,
  subtotalPaise: Number(x.subtotal_paise),
  taxPaise: Number(x.tax_paise),
  shippingPaise: Number(x.shipping_paise),
  discountPaise: Number(x.discount_paise),
  totalPaise: Number(x.total_paise),
  status: x.status,
  orderStatus: x.order_status,
  sentAs: x.sent_as,
  provider: x.provider,
  method: x.method,
  transactionId: x.transaction_id,
  lastError: x.last_error,
  failedAttempts: x.failed_attempts,
  checkError: x.check_error,
  sandbox: isSandboxProvider(x.account_provider ?? ''),
  expiresAt: x.expires_at,
  paidAt: x.paid_at,
  createdAt: x.created_at,
  pgTransactionId: x.pg_transaction_id,
  reconcileResult: x.reconcile_result,
  refundedPaise: Math.round(Number(x.refunded ?? 0) * 100),
  refundStatus: x.refund_status,
});

export async function listPaymentRequests(
  pool: Pool,
  actor: Actor,
  opts: { status?: PayRequestRow['status'] | 'all'; contactId?: string; limit?: number } = {},
): Promise<PayRequestRow[]> {
  assertCan(actor.role, 'timeline.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<RowDb>(
      `${ROW_SQL}
        where ($1::text is null or r.status = $1) and ($2::uuid is null or r.contact_id = $2)
        order by r.created_at desc limit $3`,
      [opts.status && opts.status !== 'all' ? opts.status : null, opts.contactId && isUuid(opts.contactId) ? opts.contactId : null,
       Math.min(Math.max(opts.limit ?? 50, 1), 200)],
    );
    return r.rows.map(toRow);
  });
}

export async function getPaymentRequest(pool: Pool, actor: Actor, id: string): Promise<PayRequestRow | null> {
  assertCan(actor.role, 'timeline.read');
  if (!isUuid(id)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<RowDb>(`${ROW_SQL} where r.id = $1`, [id]);
    return r.rows[0] ? toRow(r.rows[0]) : null;
  });
}

export interface PaySummary {
  collected30dPaise: number;
  paid30d: number;
  pending: number;
  pendingPaise: number;
  conversion30d: number | null;
}

export async function paymentSummary(pool: Pool, actor: Actor): Promise<PaySummary> {
  assertCan(actor.role, 'timeline.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ collected: string; paid: number; pending: number; pending_paise: string; sent: number }>(
      `select coalesce(sum(total_paise) filter (where status = 'paid' and paid_at > now() - interval '30 days'), 0)::text as collected,
              count(*) filter (where status = 'paid' and paid_at > now() - interval '30 days')::int as paid,
              count(*) filter (where status = 'pending')::int as pending,
              coalesce(sum(total_paise) filter (where status = 'pending'), 0)::text as pending_paise,
              count(*) filter (where created_at > now() - interval '30 days')::int as sent
         from wa_payment_requests`,
    );
    const x = r.rows[0]!;
    return {
      collected30dPaise: Number(x.collected),
      paid30d: x.paid,
      pending: x.pending,
      pendingPaise: Number(x.pending_paise),
      conversion30d: x.sent ? x.paid / x.sent : null,
    };
  });
}

// ---------------------------------------------------------------------------
// Order status (the order card after payment)
// ---------------------------------------------------------------------------

async function queueOrderStatus(
  db: Queryable,
  workspaceId: string,
  req: { reference_id: string; contact_id: string | null; channel_account_id: string },
  status: Exclude<OrderStatus, 'pending'>,
  by: string | null,
  description?: string,
): Promise<string | null> {
  if (!req.contact_id) return null;
  const c = await db.query<{ phone: string | null }>(`select phone_e164 as phone from contacts where id = $1`, [req.contact_id]);
  const phone = c.rows[0]?.phone;
  if (!phone) return null;
  const m: InteractiveMessage = {
    kind: 'order_status',
    body: ORDER_STATUS_TEXT[status],
    referenceId: req.reference_id,
    status,
    ...(description?.trim() ? { description: description.trim().slice(0, 120) } : {}),
  };
  const r = await db.query<{ id: string }>(
    `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, pricing_category, rendered)
     values ($1, 'whatsapp', $2, $3, $4, 'service', $5, 'queued', 'service', $6) returning id`,
    [workspaceId, req.channel_account_id, req.contact_id, phone, `auto:order-status:${req.reference_id}:${status}`,
     { kind: 'agent_reply', text: interactivePreview(m), interactive: m, by, payment_reference: req.reference_id }],
  );
  return r.rows[0]?.id ?? null;
}

export async function updateOrderStatus(
  pool: Pool,
  actor: Actor,
  id: string,
  to: OrderStatus,
  description?: string,
): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(id)) throw new PayRequestError('not_found', 'Payment request not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ status: string; order_status: OrderStatus; reference_id: string; contact_id: string | null; channel_account_id: string }>(
      `select status, order_status, reference_id, contact_id, channel_account_id from wa_payment_requests where id = $1 for update`,
      [id],
    );
    const req = r.rows[0];
    if (!req) throw new PayRequestError('not_found', 'Payment request not found.');
    const problem = canMoveOrder(req.order_status, to, req.status === 'paid');
    if (problem) throw new PayRequestError('conflict', problem);
    if (to === 'pending') throw new PayRequestError('conflict', 'An order cannot go back to waiting for payment.');
    if (req.contact_id) {
      const w = await windowFor(db, req.contact_id);
      if (w.reason === 'opted_out') throw new PayRequestError('opted_out', 'They opted out of all WhatsApp messages.');
    }
    await db.query(
      `update wa_payment_requests set order_status = $2,
              status = case when $2 = 'canceled' and status = 'pending' then 'canceled' else status end,
              canceled_at = case when $2 = 'canceled' then now() else canceled_at end,
              check_after = case when $2 = 'canceled' then null else check_after end,
              updated_at = now()
        where id = $1`,
      [id, to],
    );
    const messageId = await queueOrderStatus(db, actor.workspaceId, req, to, actor.userId, description);
    await audit(db, actor, 'payments.order_status_changed', 'wa_payment_requests', id, { from: req.order_status, to, message_id: messageId });
  });
}

// ---------------------------------------------------------------------------
// Payment updates: webhook, lookup, simulator
// ---------------------------------------------------------------------------

/**
 * A payment webhook (inside processWebhookEvents' workspace transaction). It is not trusted on
 * its own: it records the attempt and asks the worker to look the payment up now.
 */
export async function applyPaymentWebhook(
  db: Queryable,
  ev: { referenceId: string; status: 'pending' | 'captured'; transaction?: PaymentTransaction },
): Promise<boolean> {
  const tx = ev.transaction;
  const r = await db.query(
    `update wa_payment_requests set
        transaction_id = coalesce($2, transaction_id),
        pg_transaction_id = coalesce($3, pg_transaction_id),
        method = coalesce($4, method),
        last_attempt_status = coalesce($5, last_attempt_status),
        last_error = case when $5 = 'failed' then $6 when $5 = 'success' then null else last_error end,
        failed_attempts = failed_attempts + case when $5 = 'failed' then 1 else 0 end,
        check_after = case when status = 'pending' then now() else check_after end,
        updated_at = now()
      where reference_id = $1`,
    [ev.referenceId, tx?.id ?? null, tx?.pgTransactionId ?? null, tx?.method ?? null, tx?.status ?? null,
     tx?.status === 'failed' ? friendlyPaymentError(tx) : null],
  );
  return (r.rowCount ?? 0) > 0;
}

interface WorkRow {
  id: string;
  workspace_id: string;
  reference_id: string;
  configuration_name: string;
  channel_account_id: string;
  contact_id: string | null;
  total_paise: string;
  created_at: Date;
  expires_at: Date;
  checks: number;
  sim_status: 'captured' | 'failed' | null;
  account_provider: string;
  auto_processing: boolean | null;
}

/** The sandbox has no Meta to ask: the simulator's choice stands in for the lookup. */
function simulatedLookup(row: WorkRow): PaymentLookup {
  const total = Number(row.total_paise);
  if (row.sim_status === 'captured')
    return { referenceId: row.reference_id, status: 'captured', amountPaise: total, currency: 'INR',
      transactions: [{ id: `sim_${row.reference_id}`, pgTransactionId: `pay_sim${row.id.slice(0, 8)}`, status: 'success', method: 'upi' }] };
  if (row.sim_status === 'failed')
    return { referenceId: row.reference_id, status: 'pending', amountPaise: total, currency: 'INR',
      transactions: [{ id: `sim_${row.reference_id}_f`, status: 'failed', method: 'upi', errorReason: 'incorrect_pin' }] };
  return { referenceId: row.reference_id, status: 'pending', amountPaise: total, currency: 'INR', transactions: [] };
}

export type PaymentLookupFn = (row: { channelAccountId: string; configurationName: string; referenceId: string }) => Promise<PaymentLookup | null>;

async function verifyOne(db: Queryable, row: WorkRow, lookup: PaymentLookupFn | null): Promise<'paid' | 'expired' | 'failed' | 'waiting' | 'error'> {
  let l: PaymentLookup | null;
  try {
    l = isSandboxProvider(row.account_provider)
      ? simulatedLookup(row)
      : lookup
        ? await lookup({ channelAccountId: row.channel_account_id, configurationName: row.configuration_name, referenceId: row.reference_id })
        : null;
  } catch (e) {
    const msg = e instanceof Error ? e.message.slice(0, 200) : 'lookup failed';
    await db.query(
      `update wa_payment_requests set checks = checks + 1, check_error = $2, check_after = now() + make_interval(secs => $3), updated_at = now() where id = $1`,
      [row.id, msg, Math.min(3600, 60 * 2 ** Math.min(row.checks, 6))],
    );
    return 'error';
  }
  const verdict = l ? paymentVerdict(l, { referenceId: row.reference_id, totalPaise: Number(row.total_paise) }) : { kind: 'waiting' as const };
  if (verdict.kind === 'paid') {
    const tx = verdict.transaction;
    const u = await db.query<{ id: string }>(
      `update wa_payment_requests set status = 'paid', paid_at = now(), transaction_id = $2, pg_transaction_id = coalesce($3, pg_transaction_id),
              method = coalesce($4, method), last_attempt_status = 'success', last_error = null, check_after = null, check_error = null,
              checks = checks + 1, order_status = case when $5 then 'processing' else order_status end, updated_at = now()
        where id = $1 and status in ('pending', 'expired') returning id`,
      [row.id, tx.id, tx.pgTransactionId ?? null, tx.method ?? null, row.auto_processing !== false],
    );
    if (!u.rowCount) return 'waiting';
    await db.query(
      `insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload)
       values ($1, 'whatsapp_payment.paid', 'wa_payment_request', $2, $3, $4)`,
      [row.workspace_id, row.id, row.contact_id, { request_id: row.id, reference_id: row.reference_id, amount_paise: Number(row.total_paise), method: tx.method ?? null }],
    );
    if (row.auto_processing !== false) await queueOrderStatus(db, row.workspace_id, row, 'processing', null);
    return 'paid';
  }
  if (verdict.kind === 'mismatch') {
    await db.query(
      `update wa_payment_requests set checks = checks + 1, check_error = $2, check_after = null, updated_at = now() where id = $1`,
      [row.id, verdict.reason === 'amount' ? 'Meta reports a different amount: check this payment at your gateway.' : 'Reference mismatch'],
    );
    return 'error';
  }
  if (verdict.kind === 'failed') {
    await db.query(
      `update wa_payment_requests set last_attempt_status = 'failed', last_error = $2, transaction_id = $3, method = coalesce($4, method),
              checks = checks + 1, check_error = null, updated_at = now(),
              failed_attempts = greatest(failed_attempts, 1)
        where id = $1`,
      [row.id, friendlyPaymentError(verdict.transaction), verdict.transaction.id, verdict.transaction.method ?? null],
    );
  }
  if (row.expires_at.getTime() <= Date.now()) {
    await db.query(
      `update wa_payment_requests set status = 'expired', check_after = null, checks = checks + 1, updated_at = now() where id = $1 and status = 'pending'`,
      [row.id],
    );
    return 'expired';
  }
  await db.query(
    `update wa_payment_requests set checks = checks + 1, check_error = null,
            check_after = now() + make_interval(secs => $2), updated_at = now() where id = $1 and status = 'pending'`,
    [row.id, Math.round(nextPaymentCheckMs(row.created_at) / 1000)],
  );
  return verdict.kind === 'failed' ? 'failed' : 'waiting';
}

const WORK_SQL = `
  select r.id, r.workspace_id, r.reference_id, r.configuration_name, r.channel_account_id, r.contact_id, r.total_paise::text,
         r.created_at, r.expires_at, r.checks, r.sim_status, a.provider as account_provider,
         (select s.auto_processing from wa_pay_settings s where s.workspace_id = r.workspace_id) as auto_processing
    from wa_payment_requests r join channel_accounts a on a.id = r.channel_account_id`;

export async function workspacesWithWaPaymentWork(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_wa_payment_work($1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

export interface WaPaymentWorkSummary {
  checked: number;
  paid: number;
  expired: number;
  failed: number;
  errors: number;
}

/** The worker pass: look due payments up at Meta, mark paid ones, expire old ones. */
export async function runWaPaymentWork(
  pool: Pool,
  workspaceId: string,
  lookup: PaymentLookupFn,
  opts: { limit?: number; deadlineMs?: number } = {},
): Promise<WaPaymentWorkSummary> {
  const sum: WaPaymentWorkSummary = { checked: 0, paid: 0, expired: 0, failed: 0, errors: 0 };
  const until = Date.now() + (opts.deadlineMs ?? 45_000);
  const rows = await withWorkspace(pool, sys(workspaceId), (db) =>
    db.query<WorkRow>(
      `${WORK_SQL} where r.status = 'pending' and (r.check_after <= now() or r.expires_at <= now())
        order by r.check_after nulls first limit $1`,
      [Math.min(Math.max(opts.limit ?? 50, 1), 200)],
    ),
  );
  for (const row of rows.rows) {
    if (Date.now() > until) break;
    const res = await withWorkspace(pool, sys(workspaceId), (db) => verifyOne(db, row, lookup));
    sum.checked++;
    if (res === 'paid') sum.paid++;
    else if (res === 'expired') sum.expired++;
    else if (res === 'failed') sum.failed++;
    else if (res === 'error') sum.errors++;
  }
  return sum;
}

/** Sandbox numbers only: pretend the customer paid (or a payment failed), then verify at once. */
export async function simulatePayment(pool: Pool, actor: Actor, id: string, outcome: 'captured' | 'failed'): Promise<'paid' | 'failed' | 'waiting' | 'expired' | 'error'> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(id)) throw new PayRequestError('not_found', 'Payment request not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<WorkRow>(`${WORK_SQL} where r.id = $1 for update of r`, [id]);
    const row = r.rows[0];
    if (!row) throw new PayRequestError('not_found', 'Payment request not found.');
    if (!isSandboxProvider(row.account_provider)) throw new PayRequestError('invalid', 'Only payments on the test number can be simulated.');
    const st = await db.query<{ status: string }>(`select status from wa_payment_requests where id = $1`, [id]);
    if (st.rows[0]?.status !== 'pending') throw new PayRequestError('conflict', 'This payment request is no longer open.');
    await db.query(`update wa_payment_requests set sim_status = $2 where id = $1`, [id, outcome]);
    if (outcome === 'failed') await db.query(`update wa_payment_requests set failed_attempts = failed_attempts + 1 where id = $1`, [id]);
    return verifyOne(db, { ...row, sim_status: outcome }, null);
  });
}

async function audit(db: Queryable, actor: Actor, action: string, targetType: string, targetId: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, $4, $5, $6)`,
    [actor.workspaceId, actor.userId, action, targetType, targetId, after],
  );
}

// ---------------------------------------------------------------------------
// G12: payment configuration per WhatsApp number (WABA)
// ---------------------------------------------------------------------------

export interface PayConfigRow {
  channelAccountId: string;
  numberName: string;
  phone: string | null;
  sandbox: boolean;
  /** The number's own configuration, or null (it uses the brand default). */
  provider: PayProvider | null;
  configurationName: string | null;
  updatedAt: Date | null;
}

/** Every connected WhatsApp number with its own payment configuration, if any. */
export async function listPayConfigs(pool: Pool, actor: Actor): Promise<PayConfigRow[]> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; display_name: string; phone: string | null; provider_kind: string; provider: PayProvider | null; configuration_name: string | null; updated_at: Date | null }>(
      `select a.id, a.display_name, a.phone_e164 as phone, a.provider as provider_kind, c.provider, c.configuration_name, c.updated_at
         from channel_accounts a left join wa_pay_configs c on c.channel_account_id = a.id
        where a.channel = 'whatsapp' and a.status <> 'disconnected' order by a.created_at`,
    );
    return r.rows.map((x) => ({
      channelAccountId: x.id,
      numberName: x.display_name,
      phone: x.phone,
      sandbox: isSandboxProvider(x.provider_kind),
      provider: x.provider,
      configurationName: x.configuration_name,
      updatedAt: x.updated_at,
    }));
  });
}

/** Set (or, with an empty name, remove) a number's own payment configuration. */
export async function savePayConfig(pool: Pool, actor: Actor, channelAccountId: string, input: { provider: string; configurationName: string }): Promise<void> {
  assertCan(actor.role, 'channels.manage');
  if (!isUuid(channelAccountId)) throw new PayRequestError('not_found', 'WhatsApp number not found.');
  const name = input.configurationName.trim();
  await withWorkspace(pool, ctx(actor), async (db) => {
    const a = await db.query(`select 1 from channel_accounts where id = $1 and channel = 'whatsapp'`, [channelAccountId]);
    if (!a.rowCount) throw new PayRequestError('not_found', 'WhatsApp number not found.');
    if (!name) {
      await db.query(`delete from wa_pay_configs where channel_account_id = $1`, [channelAccountId]);
      await audit(db, actor, 'payments.whatsapp_number_config_removed', 'channel_accounts', channelAccountId, {});
      return;
    }
    const errs = validatePayConfig({ provider: input.provider, configurationName: name });
    if (errs.length) throw new PayRequestError('invalid', errs[0]!);
    await db.query(
      `insert into wa_pay_configs (workspace_id, channel_account_id, provider, configuration_name, updated_by, updated_at)
       values ($1, $2, $3, $4, $5, now())
       on conflict (workspace_id, channel_account_id) do update set provider = excluded.provider,
         configuration_name = excluded.configuration_name, updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, channelAccountId, input.provider, name, actor.userId],
    );
    await audit(db, actor, 'payments.whatsapp_number_config_saved', 'channel_accounts', channelAccountId, { provider: input.provider, configuration_name: name });
  });
}

/** "Check now": look a pending payment up at the next worker pass (within a minute). */
export async function checkPaymentNow(pool: Pool, actor: Actor, id: string): Promise<boolean> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(id)) return false;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query(`update wa_payment_requests set check_after = now(), updated_at = now() where id = $1 and status = 'pending'`, [id]);
    return (r.rowCount ?? 0) > 0;
  });
}

// ---------------------------------------------------------------------------
// G12: daily reconciliation against Meta's lookup
// ---------------------------------------------------------------------------

export async function workspacesWithWaReconcileWork(pool: Pool, limit = 500): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_wa_reconcile_work($1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

export interface WaReconcileSummary {
  checked: number;
  ok: number;
  paidLate: number;
  notPaid: number;
  mismatch: number;
  errors: number;
}

/**
 * Once a day: every paid or expired in-chat payment from the last three days is looked up at Meta
 * once more. A paid one must still be captured for the same amount (else it is flagged for the
 * brand to check at the gateway); an expired one paid at the last minute becomes paid (with its
 * domain event and order card update, as in the normal check).
 */
export async function reconcileWaPayments(
  pool: Pool,
  workspaceId: string,
  lookup: PaymentLookupFn,
  opts: { limit?: number; deadlineMs?: number } = {},
): Promise<WaReconcileSummary> {
  const sum: WaReconcileSummary = { checked: 0, ok: 0, paidLate: 0, notPaid: 0, mismatch: 0, errors: 0 };
  const until = Date.now() + (opts.deadlineMs ?? 45_000);
  const rows = await withWorkspace(pool, sys(workspaceId), (db) =>
    db.query<WorkRow & { status: 'paid' | 'expired' }>(
      `${WORK_SQL.replace('select r.id,', 'select r.status, r.id,')}
        where r.reconciled_at is null and r.status in ('paid', 'expired')
          and coalesce(r.paid_at, r.expires_at) between now() - interval '3 days' and now() - interval '30 minutes'
        order by r.created_at limit $1`,
      [Math.min(Math.max(opts.limit ?? 100, 1), 500)],
    ),
  );
  for (const row of rows.rows) {
    if (Date.now() > until) break;
    sum.checked++;
    let result: ReconcileResult;
    let l: PaymentLookup | null = null;
    try {
      l = isSandboxProvider(row.account_provider) ? simulatedLookup(row) : await lookup({ channelAccountId: row.channel_account_id, configurationName: row.configuration_name, referenceId: row.reference_id });
      result = reconcileResult({ status: row.status, referenceId: row.reference_id, totalPaise: Number(row.total_paise) }, l);
    } catch {
      result = 'error';
    }
    await withWorkspace(pool, sys(workspaceId), async (db) => {
      if (result === 'paid_late') await verifyOne(db, row, async () => l);
      await db.query(
        `update wa_payment_requests set reconciled_at = case when $2 = 'error' then null else now() end, reconcile_result = $2,
                check_error = case when $2 = 'mismatch' then 'Reconciliation: WhatsApp no longer reports this payment as captured for this amount. Check it at your gateway.' else check_error end,
                updated_at = now()
          where id = $1`,
        [row.id, result],
      );
    });
    if (result === 'ok') sum.ok++;
    else if (result === 'paid_late') sum.paidLate++;
    else if (result === 'not_paid') sum.notPaid++;
    else if (result === 'mismatch') sum.mismatch++;
    else sum.errors++;
  }
  return sum;
}

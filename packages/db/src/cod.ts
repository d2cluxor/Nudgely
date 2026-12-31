import { assertCan, can, maskEmail, maskPhone, type WorkspaceRole } from '@nudgely/core';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * COD queue (doc 03 F-11, FR-COD-*): cash-on-delivery orders grouped by where they stand, so
 * support can act on cancel and address-change requests, chase non-replies and confirm or
 * cancel by hand. Acting here updates Nudgely only; cancelling in Shopify is still done there
 * (writing to Shopify needs the Shopify app connection).
 */
export class CodError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'conflict',
    message: string,
  ) {
    super(message);
    this.name = 'CodError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export const COD_VIEWS = ['action', 'waiting', 'no_reply', 'confirmed', 'cancelled'] as const;
export type CodView = (typeof COD_VIEWS)[number];

/** Which view an order is in; the SQL below mirrors this. */
/** Paid online (it wins) while the customer also asked to cancel: someone must decide. */
const REVIEW_SQL = `(k.state = 'cancel_requested' and (o.cod_status = 'converted_to_prepaid' or o.financial_status = 'paid'))`;
const VIEW_SQL = `case
    when o.cancelled_at is not null or o.cod_status = 'cancelled' then 'cancelled'
    when ${REVIEW_SQL} then 'action'
    when o.cod_status in ('confirmed', 'converted_to_prepaid') then 'confirmed'
    when o.cod_status = 'unconfirmed_timeout' then 'no_reply'
    when k.state in ('cancel_requested', 'address_change_requested') then 'action'
    else 'waiting' end`;

/** How far back the queue looks. */
const QUEUE_DAYS = 30;

export interface CodOrder {
  id: string;
  orderNumber: string | null;
  placedAt: Date;
  total: string;
  view: CodView;
  /** cod_confirmations.state, e.g. sent, reminded, cancel_requested, manually_confirmed. */
  state: string | null;
  stateChangedAt: Date | null;
  actedBy: 'system' | 'contact' | 'member' | null;
  tags: string[];
  contactId: string | null;
  contactName: string | null;
  contact: string | null;
  /** The customer's latest WhatsApp message since the order (for address changes). */
  lastReply: string | null;
  lastReplyAt: Date | null;
  /** Paid online, and the customer also asked to cancel. */
  paidThenCancel: boolean;
  /** C7: RTO risk from this store's own history, and the address check. */
  riskScore: number | null;
  riskBand: 'low' | 'medium' | 'high' | null;
  riskReasons: Array<{ code: string; label: string; points: number }>;
  addressQuality: 'good' | 'check' | 'poor' | null;
  addressIssues: string[];
  pincode: string | null;
}

/** Narrow the queue to one risk band (C7). */
export type CodRiskFilter = 'all' | 'high' | 'medium' | 'low' | 'address';

export async function codQueue(
  pool: Pool,
  actor: Actor,
  view: CodView = 'action',
  limit = 100,
  risk: CodRiskFilter = 'all',
): Promise<{ counts: Record<CodView, number>; orders: CodOrder[] }> {
  assertCan(actor.role, 'cod.read');
  const pii = can(actor.role, 'contacts.read_pii');
  if (!(COD_VIEWS as readonly string[]).includes(view)) view = 'action';
  return withWorkspace(pool, ctx(actor), async (db) => {
    const base = `from orders o left join cod_confirmations k on k.order_id = o.id left join contacts c on c.id = o.contact_id
      where o.payment_method = 'cod' and not o.is_test and o.placed_at > now() - make_interval(days => ${QUEUE_DAYS})`;
    const counts = await db.query<{ view: CodView; n: number }>(`select ${VIEW_SQL} as view, count(*)::int as n ${base} group by 1`);
    const r = await db.query<{
      id: string; order_number: string | null; placed_at: Date; total: string; view: CodView; state: string | null; state_changed_at: Date | null;
      actor: CodOrder['actedBy']; tags: string[]; contact_id: string | null; first_name: string | null; last_name: string | null;
      phone: string | null; email: string | null; last_reply: string | null; last_reply_at: Date | null; review: boolean;
      rto_risk_score: number | null; rto_risk_band: CodOrder['riskBand']; rto_risk_reasons: CodOrder['riskReasons'] | null;
      address_quality: CodOrder['addressQuality']; address_issues: string[]; ship_pincode: string | null;
    }>(
      `select o.id, o.order_number, o.placed_at, o.total::text, ${VIEW_SQL} as view, k.state::text as state, k.state_changed_at, k.actor,
              o.tags, o.contact_id, c.first_name, c.last_name, coalesce(o.phone_e164, c.phone_e164) as phone, coalesce(o.email, c.email)::text as email,
              r.body as last_reply, r.received_at as last_reply_at, ${REVIEW_SQL} as review,
              o.rto_risk_score, o.rto_risk_band, o.rto_risk_reasons, o.address_quality, o.address_issues, o.ship_pincode
         ${base.replace('where', `left join lateral (
             select body, received_at from inbound_messages i
              where i.contact_id = o.contact_id and i.received_at >= o.placed_at and i.body is not null
              order by i.received_at desc limit 1) r on true
         where`)}
          and ${VIEW_SQL} = $1
          and ($3 = 'all' or ($3 = 'address' and o.address_quality in ('check', 'poor')) or o.rto_risk_band = $3)
        order by case when $3 <> 'all' then o.rto_risk_score end desc nulls last, case when $1 in ('action', 'no_reply', 'waiting') then o.placed_at end asc, o.placed_at desc
        limit $2`,
      [view, Math.min(Math.max(limit, 1), 500), ['all', 'high', 'medium', 'low', 'address'].includes(risk) ? risk : 'all'],
    );
    const all = Object.fromEntries(COD_VIEWS.map((v) => [v, 0])) as Record<CodView, number>;
    for (const c of counts.rows) all[c.view] = c.n;
    return {
      counts: all,
      orders: r.rows.map((x) => ({
        id: x.id,
        orderNumber: x.order_number,
        placedAt: x.placed_at,
        total: x.total,
        view: x.view,
        state: x.state,
        stateChangedAt: x.state_changed_at,
        actedBy: x.actor,
        tags: x.tags,
        contactId: x.contact_id,
        contactName: [x.first_name, x.last_name].filter(Boolean).join(' ') || null,
        contact: x.phone ? (pii ? x.phone : maskPhone(x.phone)) : x.email ? (pii ? x.email : maskEmail(x.email)) : null,
        lastReply: pii ? x.last_reply : x.last_reply ? '(hidden: your role cannot see message text)' : null,
        lastReplyAt: x.last_reply_at,
        paidThenCancel: x.review,
        riskScore: x.rto_risk_score,
        riskBand: x.rto_risk_band,
        riskReasons: x.rto_risk_reasons ?? [],
        addressQuality: x.address_quality,
        addressIssues: x.address_issues,
        pincode: x.ship_pincode,
      })),
    };
  });
}

/** End the order's running COD journey, if any: someone has handled it by hand. */
export async function stopJourney(db: Queryable, orderId: string) {
  const e = await db.query<{ id: string }>(
    `update journey_enrollments e set status = 'exited', exit_reason = 'handled_manually', exited_at = now(), next_run_at = null
       from journeys j
      where j.id = e.journey_id and j.trigger_type = 'order_cod_created' and j.playbook_key is distinct from 'cod_to_prepaid'
        and e.trigger_ref_type = 'order'
        and e.trigger_ref_id = $1 and e.status in ('active', 'waiting')
     returning e.id`,
    [orderId],
  );
  const ids = e.rows.map((x) => x.id);
  if (!ids.length) return;
  await db.query(`update journey_wait_tokens set completed_at = now() where enrollment_id = any($1::uuid[]) and completed_at is null`, [ids]);
  await db.query(
    `update journey_step_runs set status = 'cancelled', finished_at = now(), outcome = coalesce(outcome, 'handled_manually')
      where enrollment_id = any($1::uuid[]) and status in ('scheduled', 'running', 'waiting', 'deferred')`,
    [ids],
  );
}

/**
 * Confirm or cancel a COD order by hand (cod.act). Confirming marks it manually confirmed;
 * cancelling marks it cancelled in Nudgely (the merchant cancels it in Shopify). Either ends the
 * order's running COD journey. Only open orders (waiting or no reply) can be acted on; a
 * confirmed order that is later cancelled is cancelled in Shopify, and the sync records it.
 */
export async function actOnCodOrder(pool: Pool, actor: Actor, orderId: string, action: 'confirm' | 'cancel'): Promise<void> {
  assertCan(actor.role, 'cod.act');
  if (!isUuid(orderId) || (action !== 'confirm' && action !== 'cancel')) throw new CodError('not_found', 'Order not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const o = await db.query<{ order_number: string | null; cod_status: string; cancelled: boolean; contact_id: string | null; payment_method: string; review: boolean }>(
      `select o.order_number, o.cod_status::text, o.cancelled_at is not null as cancelled, o.contact_id, o.payment_method::text, ${REVIEW_SQL} as review
         from orders o left join cod_confirmations k on k.order_id = o.id where o.id = $1 for update of o`,
      [orderId],
    );
    const order = o.rows[0];
    if (!order || order.payment_method !== 'cod') throw new CodError('not_found', 'Order not found.');
    // Only open orders: a page that is out of date must not overturn a decision already made.
    if (order.cancelled || order.cod_status === 'cancelled')
      throw new CodError('conflict', `Order ${order.order_number ?? ''} is already cancelled. Reload the page.`.replace('  ', ' '));
    // A paid order whose customer asked to cancel is still open for a decision.
    if (!order.review && !['pending_confirmation', 'unconfirmed_timeout'].includes(order.cod_status))
      throw new CodError('conflict', `Order ${order.order_number ?? ''} is already confirmed. Reload the page.`.replace('  ', ' '));
    const tag = action === 'confirm' ? 'cod_confirmed' : 'cod_cancelled';
    await db.query(
      `update orders set cod_status = case when $2 = 'confirmed' and cod_status = 'converted_to_prepaid' then cod_status else $2::cod_status end,
              tags = (select coalesce(array_agg(distinct t order by t), '{}') from unnest(tags || array[$3]::text[]) t)
        where id = $1`,
      [orderId, action === 'confirm' ? 'confirmed' : 'cancelled', tag],
    );
    await db.query(
      `insert into cod_confirmations (workspace_id, order_id, contact_id, state, actor, actor_id)
       values ($1, $2, $3, $4::cod_confirmation_state, 'member', $5)
       on conflict (workspace_id, order_id) do update set state = excluded.state, actor = 'member', actor_id = excluded.actor_id, state_changed_at = now()`,
      // There is no "cancelled" confirmation state: a cancelled order keeps its last state
      // (often cancel_requested) and the order's cod_status says cancelled.
      [actor.workspaceId, orderId, order.contact_id, action === 'confirm' ? 'manually_confirmed' : 'cancel_requested', actor.userId],
    );
    await stopJourney(db, orderId);
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'orders', $4, $5)`,
      [actor.workspaceId, actor.userId, action === 'confirm' ? 'cod.confirmed' : 'cod.cancelled', orderId, { order_number: order.order_number, ...(order.review ? { paid_then_cancel: true } : {}) }],
    );
  });
}

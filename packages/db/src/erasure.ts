import { assertCan, can, maskPhone, type WorkspaceRole } from '@nudgely/core';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Erasure requests (FR-ERA-001..007, doc 10 §18). A team member records a customer's request
 * with how the customer was verified; an owner or admin approves or rejects it; approval runs
 * the erasure at once. Shopify customer redact requests are approved on arrival and run by the
 * worker sweep.
 *
 * Erasure keeps the contact row as an empty tombstone (`pseudonymised_at`): consent history is
 * append-only evidence (doc 10 §17 D3) and hangs off the contact, so the row cannot be deleted.
 * Everything that names the person goes: name, phone, email and attributes on the contact, its
 * identities, message addresses and rendered values, reply texts, checkout and order contact
 * fields and raw payloads, journey context, segment memberships, and personal fields in stored
 * webhook payloads. The identity HMACs go on the suppression list so a later import or sync
 * cannot make the person marketable again (FR-ERA-004). Aggregates (order totals, message
 * counts, conversions) stay.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const userCtx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/**
 * FR-ERA-005: complete within 7 days of a verified request. This is our own target (HYPOTHESIS): the DPDP
 * Rules 2025 give up to 90 days to act on access, correction and erasure requests, in force from
 * May 2027 (checked 2 Jan 2027: static.pib.gov.in/WriteReadData/specificdocs/documents/2025/nov/doc20251117695301.pdf).
 */
export const ERASURE_DUE_DAYS = 7;

export class ErasureError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'already_requested' | 'locked',
    message: string,
  ) {
    super(message);
    this.name = 'ErasureError';
  }
}

export type ErasureStatus = 'received' | 'verifying' | 'approved' | 'in_progress' | 'completed' | 'rejected';
export type ErasureOrigin = 'merchant_request' | 'contact_request' | 'shopify_customers_redact' | 'shopify_shop_redact';

export interface ErasureStep {
  at: string;
  step: string;
  note?: string;
  by?: string;
  counts?: Record<string, number>;
}
export interface ErasureRequestView {
  id: string;
  contactId: string | null;
  /** Masked phone or name before erasure; "Erased contact" after. */
  contact: string;
  origin: ErasureOrigin;
  status: ErasureStatus;
  requestedAt: Date;
  dueAt: Date;
  completedAt: Date | null;
  requestedBy: string | null;
  processedBy: string | null;
  rejectionReason: string | null;
  steps: ErasureStep[];
  overdue: boolean;
}

const ORIGIN_LABELS: Record<ErasureOrigin, string> = {
  merchant_request: 'Requested by your team',
  contact_request: 'Customer request',
  shopify_customers_redact: 'Shopify customer redact',
  shopify_shop_redact: 'Shopify store data removal',
};
export const erasureOriginLabel = (o: ErasureOrigin) => ORIGIN_LABELS[o] ?? o;

/** Record a request for one contact. The note says how the customer was verified. */
export async function requestErasure(
  pool: Pool,
  actor: Actor,
  contactId: string,
  input: { verification: string; customerAsked: boolean },
): Promise<{ id: string; dueAt: Date }> {
  assertCan(actor.role, 'erasure.create');
  if (!isUuid(contactId)) throw new ErasureError('not_found', 'Contact not found.');
  const verification = input.verification.trim().replace(/\s+/g, ' ');
  if (verification.length < 10 || verification.length > 500)
    throw new ErasureError('invalid', 'Say how you confirmed it is the customer asking (10 to 500 characters).');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const c = await db.query<{ id: string }>(`select id from contacts where id = $1 and pseudonymised_at is null`, [contactId]);
    if (!c.rowCount) throw new ErasureError('not_found', 'Contact not found or already erased.');
    const open = await db.query(
      `select 1 from erasure_requests where contact_id = $1 and status not in ('completed', 'rejected')`,
      [contactId],
    );
    if (open.rowCount) throw new ErasureError('already_requested', 'An erasure request for this contact is already open.');
    // The subject is the contact's phone (or email, or Shopify ID) HMAC; a contact with no
    // identity at all is named by a digest of its id.
    const r = await db.query<{ id: string; due_at: Date }>(
      `insert into erasure_requests (workspace_id, contact_id, subject_hmac, origin, status, due_at, steps, requested_by)
       values ($1, $2,
               coalesce((select value_hmac from contact_identities where contact_id = $2
                          order by case type when 'phone' then 0 when 'email' then 1 else 2 end limit 1),
                        digest($2::text, 'sha256')),
               $3, 'received', now() + make_interval(days => $4), $5, $6)
       returning id, due_at`,
      [
        actor.workspaceId,
        contactId,
        input.customerAsked ? 'contact_request' : 'merchant_request',
        ERASURE_DUE_DAYS,
        JSON.stringify([{ at: new Date().toISOString(), step: 'received', note: verification, by: actor.userId }]),
        actor.userId,
      ],
    );
    await db.query(
      `insert into notifications (workspace_id, user_id, type, payload)
       select workspace_id, user_id, 'erasure_requested', $1 from workspace_members where role in ('owner', 'admin') and user_id <> $2`,
      [{ erasure_request_id: r.rows[0]!.id, origin: input.customerAsked ? 'contact_request' : 'merchant_request' }, actor.userId],
    );
    return { id: r.rows[0]!.id, dueAt: r.rows[0]!.due_at };
  });
}

export async function listErasureRequests(pool: Pool, actor: Actor, opts: { contactId?: string } = {}): Promise<ErasureRequestView[]> {
  if (!can(actor.role, 'erasure.create') && !can(actor.role, 'erasure.execute')) assertCan(actor.role, 'erasure.execute');
  const pii = can(actor.role, 'contacts.read_pii');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{
      id: string; contact_id: string | null; origin: ErasureOrigin; status: ErasureStatus; requested_at: Date; due_at: Date;
      completed_at: Date | null; rejection_reason: string | null; steps: ErasureStep[]; requested_by: string | null; processed_by: string | null;
      first_name: string | null; phone_e164: string | null; erased: boolean | null;
    }>(
      `select r.id, r.contact_id, r.origin, r.status, r.requested_at, r.due_at, r.completed_at, r.rejection_reason, r.steps,
              rb.email::text as requested_by, pb.email::text as processed_by,
              c.first_name, c.phone_e164, c.pseudonymised_at is not null as erased
         from erasure_requests r
         left join contacts c on c.id = r.contact_id
         left join users rb on rb.id = r.requested_by
         left join users pb on pb.id = r.processed_by
        where ($1::uuid is null or r.contact_id = $1::uuid)
        order by case when r.status in ('completed', 'rejected') then 1 else 0 end, r.requested_at desc
        limit 200`,
      [opts.contactId && isUuid(opts.contactId) ? opts.contactId : null],
    );
    const now = Date.now();
    return r.rows.map((x) => ({
      id: x.id,
      contactId: x.contact_id,
      contact: x.erased
        ? 'Erased contact'
        : [x.first_name, x.phone_e164 ? (pii ? x.phone_e164 : maskPhone(x.phone_e164)) : null].filter(Boolean).join(' · ') ||
          (x.origin === 'shopify_shop_redact' ? 'Whole store' : 'Unknown contact'),
      origin: x.origin,
      status: x.status,
      requestedAt: x.requested_at,
      dueAt: x.due_at,
      completedAt: x.completed_at,
      requestedBy: x.requested_by,
      processedBy: x.processed_by,
      rejectionReason: x.rejection_reason,
      steps: Array.isArray(x.steps) ? x.steps : [],
      overdue: !['completed', 'rejected'].includes(x.status) && x.due_at.getTime() < now,
    }));
  });
}

/** Approve (and run) or reject a request. */
export async function decideErasure(
  pool: Pool,
  actor: Actor,
  id: string,
  decision: { approve: boolean; reason?: string },
): Promise<ErasureStatus> {
  assertCan(actor.role, 'erasure.execute');
  if (!isUuid(id)) throw new ErasureError('not_found', 'Request not found.');
  const reason = (decision.reason ?? '').trim().replace(/\s+/g, ' ');
  if (!decision.approve && (reason.length < 5 || reason.length > 500))
    throw new ErasureError('invalid', 'Give a reason for rejecting (5 to 500 characters).');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ status: ErasureStatus; origin: ErasureOrigin; contact_id: string | null }>(
      `select status, origin, contact_id from erasure_requests where id = $1 for update`,
      [id],
    );
    const req = r.rows[0];
    if (!req) throw new ErasureError('not_found', 'Request not found.');
    if (!['received', 'verifying'].includes(req.status)) throw new ErasureError('locked', 'This request was already decided.');
    if (req.origin === 'shopify_shop_redact')
      throw new ErasureError('locked', 'Store-wide data removal is handled by support, not from this page.');
    const step = { at: new Date().toISOString(), step: decision.approve ? 'approved' : 'rejected', by: actor.userId, ...(reason ? { note: reason } : {}) };
    await db.query(
      `update erasure_requests set status = $2, processed_by = $3, rejection_reason = $4,
              completed_at = case when $2 = 'rejected' then now() end, steps = steps || $5::jsonb
        where id = $1`,
      [id, decision.approve ? 'approved' : 'rejected', actor.userId, decision.approve ? null : reason, JSON.stringify([step])],
    );
  });
  if (!decision.approve) return 'rejected';
  await executeErasure(pool, actor.workspaceId, id);
  return 'completed';
}

export interface ErasureCounts {
  identities: number;
  messages: number;
  replies: number;
  orders: number;
  checkouts: number;
  enrollmentsStopped: number;
  messagesCancelled: number;
  webhookPayloads: number;
  suppressed: number;
}

/** Run one approved request. Idempotent: a completed request is left alone. */
export async function executeErasure(pool: Pool, workspaceId: string, id: string): Promise<ErasureCounts | null> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ status: ErasureStatus; origin: ErasureOrigin; contact_id: string | null }>(
      `select status, origin, contact_id from erasure_requests where id = $1 for update`,
      [id],
    );
    const req = r.rows[0];
    if (!req) return null;
    const ready = ['approved', 'in_progress'].includes(req.status) || (req.status === 'received' && req.origin === 'shopify_customers_redact');
    if (!ready || req.origin === 'shopify_shop_redact') return null;
    const counts = req.contact_id
      ? await eraseContact(db, workspaceId, req.contact_id, id)
      : { identities: 0, messages: 0, replies: 0, orders: 0, checkouts: 0, enrollmentsStopped: 0, messagesCancelled: 0, webhookPayloads: 0, suppressed: 0 };
    await db.query(
      `update erasure_requests set status = 'completed', completed_at = now(), steps = steps || $2::jsonb where id = $1`,
      [id, JSON.stringify([{ at: new Date().toISOString(), step: 'completed', counts }])],
    );
    return counts;
  });
}

async function eraseContact(db: Queryable, workspaceId: string, contactId: string, requestId: string): Promise<ErasureCounts> {
  const n = async (sql: string, params: unknown[] = [contactId]) => (await db.query(sql, params)).rowCount ?? 0;
  const shopify = await db.query<{ value: string | null }>(
    `select value from contact_identities where contact_id = $1 and type = 'shopify_customer_id' limit 1`,
    [contactId],
  );
  // FR-ERA-004: suppress by HMAC (phones on every phone channel), and drop any stored address.
  const suppressed = await n(
    `insert into suppression_list (workspace_id, channel, address_hmac, address, reason, source)
     select i.workspace_id, ch.channel, i.value_hmac, null, 'erasure', 'erasure_request'
       from contact_identities i
       cross join lateral (select unnest(case i.type when 'phone' then array['whatsapp', 'sms']::channel_type[]
                                                     when 'email' then array['email']::channel_type[] end) as channel) ch
      where i.contact_id = $1
     on conflict (workspace_id, channel, address_hmac) do update set address = null`,
  );
  await n(
    `update suppression_list set address = null
      where address is not null and address_hmac in (select value_hmac from contact_identities where contact_id = $1)`,
  );
  const enrollmentsStopped = await n(
    `update journey_enrollments set status = 'exited', exit_reason = 'erased', exited_at = now(), next_run_at = null
      where contact_id = $1 and status in ('active', 'waiting')`,
  );
  await n(`update journey_enrollments set context = '{}' where contact_id = $1 and context <> '{}'`);
  const messagesCancelled = await n(
    `update messages set status = 'cancelled', updated_at = now() where contact_id = $1 and status = 'queued'`,
  );
  const messages = await n(
    `update messages set to_address = null, rendered = null, error_message = null, updated_at = now()
      where contact_id = $1 and (to_address is not null or rendered is not null or error_message is not null)`,
  );
  const replies = await n(
    `update inbound_messages set from_address = null, body = null, payload = '{}'
      where contact_id = $1 and (from_address is not null or body is not null or payload <> '{}')`,
  );
  // Form answers are what the customer typed: keep that a form was filled in, drop the answers.
  await n(`update wa_form_responses set answers = '[]', saved = '{}' where contact_id = $1 and (answers <> '[]' or saved <> '{}')`);
  await n(`delete from wa_form_tokens where contact_id = $1`);
  // Ad clicks carry Meta's per-person click id: drop the id, keep the ad counts.
  await n(`update ad_clicks set ctwa_clid = null where contact_id = $1 and ctwa_clid is not null`);
  await n(`update ad_conversions set status = 'skipped', last_error = 'Contact erased'
            where status = 'pending' and ad_click_id in (select id from ad_clicks where contact_id = $1)`);
  const checkouts = await n(
    `update checkouts set email = null, phone_e164 = null, recovery_url = null, updated_at = now()
      where contact_id = $1 and (email is not null or phone_e164 is not null or recovery_url is not null)`,
  );
  const orders = await n(
    `update orders set email = null, phone_e164 = null, raw = null, status_url = null, ship_pincode = null, ship_city = null, ship_state = null, rto_risk_reasons = null, updated_at = now()
      where contact_id = $1 and (email is not null or phone_e164 is not null or raw is not null or status_url is not null)`,
  );
  // Stored webhook payloads carry phone, email and reply text when the endpoint asked for them.
  const strip = `payload #- '{data,object,phone}' #- '{data,object,email}' #- '{data,object,text}' #- '{data,object,answers}'`;
  const webhookPayloads =
    (await n(
      `update webhook_deliveries set payload = ${strip}
        where event_id in (select id from domain_events where contact_id = $1) and payload <> ${strip}`,
    )) +
    (await n(
      `update webhook_dead_letters set payload = ${strip}
        where event_id in (select id from domain_events where contact_id = $1) and payload <> ${strip}`,
    ));
  await n(`delete from segment_members where contact_id = $1`);
  // Helpdesk tickets: keep the ticket number (the helpdesk holds the ticket) but drop the subject and the link.
  await n(`update helpdesk_tickets set subject = null, contact_id = null where contact_id = $1`);
  // AI assistant: saved facts and per-chat state about this customer.
  await n(`delete from contact_memories where contact_id = $1`);
  await n(`delete from ai_chat_state where contact_id = $1`);
  // AI copilot (A1/A2): translations of what they wrote, and the question text kept for reports.
  await n(`delete from message_translations where contact_id = $1`);
  await n(`delete from conversation_insight_queue where contact_id = $1`);
  await n(`update conversation_labels set unanswered_question = null, handover_reason = null where contact_id = $1 and (unanswered_question is not null or handover_reason is not null)`);
  // Photos, voice notes and documents in their chat (inbound rows keep no link: on delete set null).
  await n(`delete from media_files where contact_id = $1`);
  await n(`delete from imported_chat_messages where contact_id = $1`);
  // WhatsApp Groups (H3): their phone, name and words in group chats; membership history keeps no link.
  await n(`update wa_group_messages set body = null, sender_name = null, contact_id = null where contact_id = $1`);
  await n(`update wa_group_participants set phone_e164 = null, user_id = null, username = null, display_name = null, member_key = 'u:erased-' || id::text, contact_id = null where contact_id = $1`);
  await n(`update ai_tasks set status = 'skipped', reason = 'contact erased', finished_at = now() where contact_id = $1 and status in ('pending', 'processing')`);
  // Ad audiences (migration 112): the suppression above and the contact update below fire triggers
  // that queue the SHA-256 code of the phone (worked out before it is wiped) for removal from every
  // live Meta custom audience; the worker removes it within a day and deletes the queue row.
  const identities = await n(`delete from contact_identities where contact_id = $1`);
  await n(
    `update contacts set first_name = null, last_name = null, phone_e164 = null, email = null, city = null, locale = null,
            timezone = null, country_code = null, tags = '{}', attributes = '{}', rfm_segment = null,
            predicted_value = null, p_alive = null, churn_risk = null, expected_orders_90d = null, next_order_on = null, predicted_at = null, due_notified_at = null,
            deleted_at = coalesce(deleted_at, now()), pseudonymised_at = now(), updated_at = now()
      where id = $1`,
  );
  // FR-ERA-007: tell the merchant's systems (the Shopify ID lets them find their own record).
  await n(
    `insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload)
     values ($2, 'contact.erased', 'contact', $1, $1, $3)`,
    [contactId, workspaceId, { erasure_request_id: requestId, shopify_customer_id: shopify.rows[0]?.value ?? null, erased_at: new Date().toISOString() }],
  );
  return { identities, messages, replies, orders, checkouts, enrollmentsStopped, messagesCancelled, webhookPayloads, suppressed };
}

/** Worker sweep: run what is ready (Shopify redact requests, approved requests that did not finish). */
export async function workspacesWithPendingErasures(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>('select * from app.workspaces_with_pending_erasures($1)', [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

export async function runPendingErasures(pool: Pool, workspaceId: string): Promise<number> {
  const ids = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ id: string }>(
      `select id from erasure_requests
        where status in ('approved', 'in_progress') or (status = 'received' and origin = 'shopify_customers_redact')
        order by requested_at limit 50`,
    );
    return r.rows.map((x) => x.id);
  });
  let done = 0;
  for (const id of ids) if (await executeErasure(pool, workspaceId, id)) done++;
  return done;
}

/** One request, for its certificate page. */
export async function getErasureRequest(pool: Pool, actor: Actor, id: string): Promise<ErasureRequestView | null> {
  if (!isUuid(id)) return null;
  return (await listErasureRequests(pool, actor)).find((r) => r.id === id) ?? null;
}

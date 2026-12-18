import { assertCan, failureInfo, skipInfo, type WorkspaceRole } from '@nudgely/core';
import { withWorkspace, type Pool } from './with-workspace';

/**
 * Data access requests (FR-ERA-008, AC-04-07, CR-012): everything the workspace holds about one
 * contact, in one file the merchant can send to the customer. Owners and admins only
 * (`contacts.export_pii`); every export is audited without the personal data itself.
 *
 * Message contents are not included: the customer already received them, and rendered values
 * can carry other people's data (a referrer's name). The export lists what was sent, when and
 * what happened to it. Replies are the customer's own words and are included in full.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export interface ContactDataExport {
  exportedAt: string;
  business: string;
  contact: {
    id: string;
    firstName: string | null;
    lastName: string | null;
    phone: string | null;
    email: string | null;
    city: string | null;
    countryCode: string | null;
    language: string | null;
    tags: string[];
    otherDetails: Record<string, unknown>;
    addedOn: string;
    addedFrom: string | null;
    customerGroup: string | null;
    totalOrders: number;
    totalSpent: string;
  };
  identities: Array<{ type: string; value: string | null; addedOn: string }>;
  consents: Array<{ channel: string; purpose: string; status: string; since: string | null; source: string }>;
  consentHistory: Array<{
    at: string;
    channel: string;
    purpose: string;
    action: string;
    source: string;
    noticeVersion: string;
    noticeText: string | null;
  }>;
  messages: Array<{
    at: string;
    channel: string;
    purpose: string;
    message: string | null;
    from: string | null;
    status: string;
    deliveredAt: string | null;
    readAt: string | null;
    firstClickedAt: string | null;
    note: string | null;
  }>;
  replies: Array<{ at: string; type: string; text: string | null }>;
  orders: Array<{
    orderNumber: string | null;
    placedAt: string | null;
    total: string;
    currency: string;
    paymentMethod: string | null;
    paymentStatus: string | null;
    fulfilmentStatus: string | null;
    cancelledAt: string | null;
  }>;
  checkouts: Array<{ startedAt: string; total: string | null; currency: string | null; status: string; completedAt: string | null }>;
  journeys: Array<{ journey: string; status: string; enteredAt: string; exitedAt: string | null; exitReason: string | null }>;
  segments: Array<{ name: string; addedAt: string }>;
  /** Where the data came from and who processes it on the merchant's behalf, from what is on file. */
  sources: string[];
  sharedWith: string[];
  counts: Record<string, number>;
}

/** Caps keep one export bounded; a contact past them is very unusual and the file says so. */
export const DATA_EXPORT_LIMITS = { messages: 5000, replies: 5000, orders: 2000, checkouts: 2000, consentHistory: 5000 } as const;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

const SOURCE_LABELS: Record<string, string> = {
  shopify: 'The business’s Shopify store (customer and order records)',
  import: 'A contact list the business uploaded',
  manual: 'Added by the business’s team',
  api: 'The business’s own systems, through the Nudgely API',
  whatsapp_inbound: 'WhatsApp messages you sent',
};

/** Returns null when the contact does not exist or was erased (nothing personal is left). */
export async function exportContactData(pool: Pool, actor: Actor, contactId: string): Promise<ContactDataExport | null> {
  assertCan(actor.role, 'contacts.export_pii');
  if (!isUuid(contactId)) return null;
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const c = await db.query<{
      id: string; first_name: string | null; last_name: string | null; phone_e164: string | null; email: string | null; city: string | null;
      country_code: string | null; locale: string | null; tags: string[]; attributes: Record<string, unknown>; source: string | null;
      created_at: Date; rfm_segment: string | null; total_orders: number; total_spent: string; business: string;
    }>(
      `select c.id, c.first_name, c.last_name, c.phone_e164, c.email::text as email, c.city, c.country_code, c.locale, c.tags, c.attributes,
              c.source, c.created_at, c.rfm_segment::text as rfm_segment, c.total_orders, c.total_spent::text as total_spent, w.name as business
         from contacts c join workspaces w on w.id = c.workspace_id
        where c.id = $1 and c.deleted_at is null and c.pseudonymised_at is null`,
      [contactId],
    );
    const row = c.rows[0];
    if (!row) return null;

    const ids = await db.query<{ type: string; value: string | null; created_at: Date }>(
      'select type::text, value, created_at from contact_identities where contact_id = $1 order by type, created_at',
      [contactId],
    );
    const consents = await db.query<{ channel: string; purpose: string; status: string; source: string; captured_at: Date | null; withdrawn_at: Date | null }>(
      `select channel::text, purpose::text, status::text, source, captured_at, withdrawn_at
         from consents where contact_id = $1 order by channel, purpose`,
      [contactId],
    );
    const history = await db.query<{ occurred_at: Date; channel: string; purpose: string; action: string; source: string; notice_version: string; notice_text: string | null }>(
      `select e.occurred_at, e.channel::text, e.purpose::text, e.action::text, e.source, e.notice_version,
              coalesce(n.text, e.evidence ->> 'notice_text') as notice_text
         from consent_events e
         left join lateral (
               select x.text from consent_notices x
                where x.channel = e.channel and x.purpose = e.purpose and e.notice_version ~ '^[0-9]{1,9}$'
                  and x.version = e.notice_version::int and x.published_at is not null
                order by x.language limit 1) n on true
        where e.contact_id = $1 order by e.occurred_at, e.id limit ${DATA_EXPORT_LIMITS.consentHistory}`,
      [contactId],
    );
    const messages = await db.query<{
      created_at: Date; sent_at: Date | null; channel: string; purpose: string; template: string | null; campaign: string | null; journey: string | null;
      status: string; delivered_at: Date | null; read_at: Date | null; first_clicked_at: Date | null; error_code: string | null; skip_reason: string | null;
    }>(
      `select m.created_at, m.sent_at, m.channel::text, m.purpose::text, t.name as template, ca.name as campaign, j.name as journey,
              m.status::text, m.delivered_at, m.read_at, m.first_clicked_at, m.error_code, m.skip_reason
         from messages m
         left join templates t on t.id = m.template_id
         left join campaigns ca on ca.id = m.campaign_id
         left join journeys j on j.id = m.journey_id
        where m.contact_id = $1 order by m.created_at limit ${DATA_EXPORT_LIMITS.messages}`,
      [contactId],
    );
    const replies = await db.query<{ received_at: Date; message_type: string | null; body: string | null }>(
      `select received_at, message_type, body from inbound_messages where contact_id = $1 order by received_at limit ${DATA_EXPORT_LIMITS.replies}`,
      [contactId],
    );
    const orders = await db.query<{
      order_number: string | null; placed_at: Date | null; total: string; currency: string; payment_method: string | null;
      financial_status: string | null; fulfillment_status: string | null; cancelled_at: Date | null;
    }>(
      `select order_number, placed_at, total::text, currency, payment_method::text, financial_status::text, fulfillment_status::text, cancelled_at
         from orders where contact_id = $1 and not is_test order by placed_at nulls last limit ${DATA_EXPORT_LIMITS.orders}`,
      [contactId],
    );
    const checkouts = await db.query<{ created_at: Date; total: string | null; currency: string | null; status: string; completed_at: Date | null }>(
      `select created_at, total::text, currency, status::text, completed_at
         from checkouts where contact_id = $1 order by created_at limit ${DATA_EXPORT_LIMITS.checkouts}`,
      [contactId],
    );
    const journeys = await db.query<{ name: string; status: string; entered_at: Date; exited_at: Date | null; exit_reason: string | null }>(
      `select j.name, e.status::text, e.entered_at, e.exited_at, e.exit_reason
         from journey_enrollments e join journeys j on j.id = e.journey_id
        where e.contact_id = $1 order by e.entered_at`,
      [contactId],
    );
    const segments = await db.query<{ name: string; added_at: Date }>(
      `select s.name, m.added_at from segment_members m join segments s on s.id = m.segment_id
        where m.contact_id = $1 and s.archived_at is null order by s.name`,
      [contactId],
    );

    const channels = new Set(messages.rows.filter((m) => m.sent_at).map((m) => m.channel));
    const sources = new Set<string>();
    if (row.source) sources.add(SOURCE_LABELS[row.source] ?? row.source);
    if (orders.rowCount) sources.add(SOURCE_LABELS.shopify!);
    if (replies.rowCount) sources.add(SOURCE_LABELS.whatsapp_inbound!);
    const sharedWith = ['Nudgely, which stores this data and sends messages for the business'];
    if (channels.has('whatsapp') || replies.rowCount) sharedWith.push('Meta (WhatsApp Business Platform), to deliver WhatsApp messages and replies');
    if (channels.has('email')) sharedWith.push('An email delivery provider, to deliver emails');

    const data: ContactDataExport = {
      exportedAt: new Date().toISOString(),
      business: row.business,
      contact: {
        id: row.id,
        firstName: row.first_name,
        lastName: row.last_name,
        phone: row.phone_e164,
        email: row.email,
        city: row.city,
        countryCode: row.country_code,
        language: row.locale,
        tags: row.tags ?? [],
        otherDetails: row.attributes ?? {},
        addedOn: row.created_at.toISOString(),
        addedFrom: row.source,
        customerGroup: row.rfm_segment,
        totalOrders: row.total_orders,
        totalSpent: row.total_spent,
      },
      identities: ids.rows.map((i) => ({ type: i.type, value: i.value, addedOn: i.created_at.toISOString() })),
      consents: consents.rows.map((k) => ({
        channel: k.channel,
        purpose: k.purpose,
        status: k.status,
        since: iso(k.status === 'withdrawn' ? k.withdrawn_at : k.captured_at),
        source: k.source,
      })),
      consentHistory: history.rows.map((e) => ({
        at: e.occurred_at.toISOString(),
        channel: e.channel,
        purpose: e.purpose,
        action: e.action,
        source: e.source,
        noticeVersion: e.notice_version,
        noticeText: e.notice_text,
      })),
      messages: messages.rows.map((m) => ({
        at: (m.sent_at ?? m.created_at).toISOString(),
        channel: m.channel,
        purpose: m.purpose,
        message: m.template,
        from: m.campaign ? `Campaign: ${m.campaign}` : m.journey ? `Journey: ${m.journey}` : null,
        status: m.status,
        deliveredAt: iso(m.delivered_at),
        readAt: iso(m.read_at),
        firstClickedAt: iso(m.first_clicked_at),
        note: m.skip_reason ? `Not sent: ${skipInfo(m.skip_reason).label}` : m.status === 'failed' ? `Failed: ${failureInfo(m.error_code).label}` : null,
      })),
      replies: replies.rows.map((r) => ({ at: r.received_at.toISOString(), type: r.message_type ?? 'text', text: r.body })),
      orders: orders.rows.map((o) => ({
        orderNumber: o.order_number,
        placedAt: iso(o.placed_at),
        total: o.total,
        currency: o.currency,
        paymentMethod: o.payment_method,
        paymentStatus: o.financial_status,
        fulfilmentStatus: o.fulfillment_status,
        cancelledAt: iso(o.cancelled_at),
      })),
      checkouts: checkouts.rows.map((k) => ({
        startedAt: k.created_at.toISOString(),
        total: k.total,
        currency: k.currency,
        status: k.status,
        completedAt: iso(k.completed_at),
      })),
      journeys: journeys.rows.map((j) => ({
        journey: j.name,
        status: j.status,
        enteredAt: j.entered_at.toISOString(),
        exitedAt: iso(j.exited_at),
        exitReason: j.exit_reason,
      })),
      segments: segments.rows.map((s) => ({ name: s.name, addedAt: s.added_at.toISOString() })),
      sources: [...sources],
      sharedWith,
      counts: {},
    };
    data.counts = {
      identities: data.identities.length,
      consentHistory: data.consentHistory.length,
      messages: data.messages.length,
      replies: data.replies.length,
      orders: data.orders.length,
      checkouts: data.checkouts.length,
      journeys: data.journeys.length,
      segments: data.segments.length,
    };

    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'contact.data_exported', 'contacts', $3, $4::jsonb)`,
      [actor.workspaceId, actor.userId, contactId, JSON.stringify({ counts: data.counts })],
    );
    return data;
  });
}

import { assertCan, can, cartTotal, failureInfo, formatMoney, formatPaise, interactivePreview, orderStatusLabel, parseInteractive, type CartItem, type WorkspaceRole } from '@nudgely/core';
import { exitLabel, skipLabel } from './journeys';
import { MEDIA_JSON, mediaRefFrom, type MediaRef } from './media';
import { withWorkspace, type Pool } from './with-workspace';

/**
 * One contact's activity, newest first (doc 09 §5.4 contact detail: "message timeline"):
 * messages we sent (template or reply, with delivery, read, click and failure), messages they
 * sent, journeys they entered or left, and orders. Support reads it to answer "did they get the
 * COD message?" without asking engineering.
 *
 * What the customer typed is personal data: it is shown only with `contacts.read_pii`.
 * Button taps show the button's text (ours), keyword replies the keyword.
 */
export type TimelineItem =
  | {
      kind: 'sent';
      id: string;
      at: Date;
      channel: string;
      status: string;
      /** Template name, or null for a free-form reply. */
      template: string | null;
      text: string | null;
      buttons: string[];
      /** `ai`: written by the AI assistant (name = assistant name); `agent`: typed by a team member in the inbox. */
      source: { type: 'campaign' | 'journey' | 'auto_reply' | 'ai' | 'agent' | 'app' | 'other'; id: string | null; name: string | null; handoff?: boolean };
      deliveredAt: Date | null;
      readAt: Date | null;
      clickedAt: Date | null;
      problem: string | null;
      /** A photo or document a team member sent. */
      media: MediaRef | null;
    }
  | {
      kind: 'received';
      id: string;
      at: Date;
      intent: string;
      /** Null when hidden (no PII permission) or not text. */
      text: string | null;
      hidden: boolean;
      button: string | null;
      keyword: string | null;
      journey: { id: string; name: string; choice: string } | null;
      /** The chat started from this Click-to-WhatsApp ad. */
      ad?: { id: string; headline: string | null } | null;
      /** A photo, video, voice note, sticker or document they sent (shown only with contacts.read_pii). */
      media: MediaRef | null;
      /** A cart sent from the WhatsApp catalog (shown only with contacts.read_pii). */
      cart?: CartView | null;
    }
  | { kind: 'journey_started'; id: string; at: Date; journeyId: string; journey: string }
  | { kind: 'journey_ended'; id: string; at: Date; journeyId: string; journey: string; status: string; reason: string }
  | { kind: 'cod_decision'; id: string; at: Date; orderId: string; number: string | null; decision: 'confirmed' | 'cancelled' }
  | { kind: 'order'; id: string; at: Date; number: string | null; total: string; currency: string; payment: string; codStatus: string; test: boolean; cancelled: boolean }
  /** Team inbox: an internal note (never sent to the customer). */
  | { kind: 'note'; id: string; at: Date; body: string; authorId: string | null; author: string }
  /** H2: a call the AI voice agent handled, with its one-line summary. */
  | { kind: 'voice_call'; id: string; at: Date; direction: 'inbound' | 'outbound'; purpose: string; outcome: string | null; summary: string; callId: string | null };

export interface CartView {
  items: Array<{ retailerId: string; name: string | null; quantity: number; price: string | null; lineTotal: string | null }>;
  count: number;
  total: string | null;
  note: string | null;
}

/** Cart lines from inbound_messages.payload.order, with names from the synced catalog. */
function cartFrom(raw: unknown, names: Map<string, string>): CartView | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as { items?: unknown; text?: unknown };
  if (!Array.isArray(o.items)) return null;
  const items: CartItem[] = (o.items as Array<Record<string, unknown>>).map((i) => ({
    retailerId: String(i.retailer_id ?? ''),
    quantity: Number(i.quantity) || 0,
    itemPrice: typeof i.item_price === 'number' ? i.item_price : null,
    currency: typeof i.currency === 'string' ? i.currency : null,
  }));
  const t = cartTotal(items);
  return {
    items: items.map((i) => ({
      retailerId: i.retailerId,
      name: names.get(i.retailerId) ?? null,
      quantity: i.quantity,
      price: i.itemPrice !== null ? formatMoney(i.itemPrice, i.currency) : null,
      lineTotal: i.itemPrice !== null ? formatMoney(i.itemPrice * i.quantity, i.currency) : null,
    })),
    count: t.count,
    total: t.total !== null ? formatMoney(t.total, t.currency) : null,
    note: typeof o.text === 'string' ? o.text : null,
  };
}

export interface Timeline {
  items: TimelineItem[];
  /** Pass as `before` for the next (older) page; null when there is no more. */
  nextBefore: string | null;
}

const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

const VAR_RE = /\{\{(\d+)\}\}/g;
/** The template body with this message's values filled in. */
export function renderedBody(components: unknown, rendered: Record<string, unknown>): string | null {
  const body = Array.isArray(components)
    ? (components as Array<{ type?: string; text?: string }>).find((c) => c.type?.toUpperCase() === 'BODY')?.text
    : undefined;
  if (!body) return null;
  const comps = Array.isArray(rendered.components) ? (rendered.components as Array<{ type?: string; parameters?: Array<{ text?: string }> }>) : [];
  const params = comps.find((c) => c.type === 'body')?.parameters ?? [];
  return body.replace(VAR_RE, (m, n: string) => params[Number(n) - 1]?.text ?? m);
}

const PROBLEM: Record<string, string> = {
  failed: 'Not delivered',
  cancelled: 'Cancelled before sending',
  suppressed: 'Not sent',
};

export async function contactTimeline(
  pool: Pool,
  actor: { workspaceId: string; userId: string; role: WorkspaceRole },
  contactId: string,
  opts: { before?: string | null; limit?: number } = {},
): Promise<Timeline> {
  assertCan(actor.role, 'contacts.read');
  if (!isUuid(contactId)) return { items: [], nextBefore: null };
  const limit = Math.min(Math.max(opts.limit ?? 40, 1), 200);
  const before = opts.before && !Number.isNaN(Date.parse(opts.before)) ? new Date(opts.before) : new Date('9999-12-31T00:00:00Z');
  const pii = can(actor.role, 'contacts.read_pii');
  const orders = can(actor.role, 'stores.read');

  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const args = [contactId, before, limit + 1];
    const [sent, received, journeys, orderRows, decisions, notes, voiceCalls] = await Promise.all([
      db.query<{
        id: string; at: Date; channel: string; status: string; rendered: Record<string, unknown>; components: unknown;
        template: string | null; campaign_id: string | null; campaign: string | null; journey_id: string | null; journey: string | null;
        idempotency_key: string | null; delivered_at: Date | null; read_at: Date | null; first_clicked_at: Date | null;
        skip_reason: string | null; error_message: string | null; error_code: string | null; media: unknown;
      }>(
        `select m.id, coalesce(m.sent_at, m.created_at) as at, m.channel::text, m.status::text, m.rendered,
                v.components, t.name as template, m.campaign_id, c.name as campaign, m.journey_id, j.name as journey,
                m.idempotency_key, m.delivered_at, m.read_at, m.first_clicked_at, m.skip_reason, m.error_message, m.error_code,
                case when f.id is not null then ${MEDIA_JSON} end as media
           from messages m
           left join media_files f on f.id = case when m.rendered->'media'->>'id' ~ '^[0-9a-f-]{36}$' then (m.rendered->'media'->>'id')::uuid end
           left join template_versions v on v.id = m.template_version_id
           left join templates t on t.id = m.template_id
           left join campaigns c on c.id = m.campaign_id
           left join journeys j on j.id = m.journey_id
          where m.contact_id = $1 and coalesce(m.sent_at, m.created_at) < $2
          order by 2 desc limit $3`,
        args,
      ),
      db.query<{ id: string; at: Date; intent: string; message_type: string; body: string | null; payload: Record<string, unknown>; journey: string | null; media: unknown }>(
        `select i.id, i.received_at as at, i.intent, i.message_type, i.body, i.payload, j.name as journey,
                case when f.id is not null then ${MEDIA_JSON} end as media
           from inbound_messages i
           left join media_files f on f.id = i.media_file_id
           left join journey_enrollments e on e.id = nullif(i.payload->>'journey_enrollment_id', '')::uuid
           left join journeys j on j.id = e.journey_id
          where i.contact_id = $1 and i.received_at < $2
          order by i.received_at desc limit $3`,
        args,
      ),
      db.query<{ id: string; at: Date; ended: boolean; journey_id: string; journey: string; status: string; exit_reason: string | null }>(
        `select * from (
           select e.id, e.entered_at as at, false as ended, e.journey_id, j.name as journey, e.status, e.exit_reason
             from journey_enrollments e join journeys j on j.id = e.journey_id
            where e.contact_id = $1 and e.entered_at < $2
              -- Skipped by the shared reorder slot: never started (only its end row shows, with why).
              and coalesce(e.exit_reason, '') <> 'reorder_already_nudged'
           union all
           select e.id, e.exited_at, true, e.journey_id, j.name, e.status, e.exit_reason
             from journey_enrollments e join journeys j on j.id = e.journey_id
            where e.contact_id = $1 and e.exited_at is not null and e.exited_at < $2
         ) x order by at desc limit $3`,
        args,
      ),
      orders
        ? db.query<{ id: string; at: Date; order_number: string | null; total: string; currency: string; payment_method: string; cod_status: string; is_test: boolean; cancelled: boolean }>(
            `select id, placed_at as at, order_number, total::text, currency, payment_method::text, cod_status::text, is_test, cancelled_at is not null as cancelled
               from orders where contact_id = $1 and placed_at < $2 order by placed_at desc limit $3`,
            args,
          )
        : Promise.resolve({ rows: [] as never[] }),
      // A COD decision made by a member (Store → COD orders); the customer's own answers are replies.
      db.query<{ id: string; at: Date; order_id: string; order_number: string | null; state: string }>(
        `select d.id, d.occurred_at as at, d.aggregate_id as order_id, o.order_number, d.payload->>'state' as state
           from domain_events d left join orders o on o.id = d.aggregate_id
          where d.workspace_id = app.current_workspace_id() and d.event_type = 'cod_confirmation.state_changed'
            and d.contact_id = $1 and d.occurred_at < $2 and d.payload->>'actor' = 'member'
          order by d.occurred_at desc limit $3`,
        args,
      ),
      db.query<{ id: string; at: Date; body: string; author_id: string | null; author: string | null }>(
        `select n.id, n.created_at as at, n.body, n.author_id, coalesce(nullif(trim(u.name), ''), split_part(u.email::text, '@', 1)) as author
           from conversation_notes n left join users u on u.id = n.author_id
          where n.contact_id = $1 and n.created_at < $2
          order by n.created_at desc limit $3`,
        args,
      ),
      // H2: calls the AI voice agent finished (outcome and summary).
      db.query<{ id: string; at: Date; direction: 'inbound' | 'outbound'; purpose: string; outcome: string | null; summary: string; call_id: string | null }>(
        `select v.id, coalesce(v.ended_at, v.created_at) as at, v.direction, v.purpose, v.outcome, v.summary, v.call_id
           from voice_sessions v
          where v.contact_id = $1 and v.mode = 'live' and v.summary is not null and coalesce(v.ended_at, v.created_at) < $2
          order by 2 desc limit $3`,
        args,
      ),
    ]);

    // Names for products in carts (from the synced catalog; the cart itself carries only ids).
    const cartIds = [...new Set(received.rows.flatMap((x) => {
      const o = x.payload.order as { items?: Array<{ retailer_id?: unknown }> } | undefined;
      return Array.isArray(o?.items) ? o.items.map((i) => String(i.retailer_id ?? '')) : [];
    }))].filter(Boolean);
    const productNames = new Map<string, string>();
    if (pii && cartIds.length) {
      const pn = await db.query<{ retailer_id: string; name: string }>(
        `select distinct on (retailer_id) retailer_id, name from catalog_products where retailer_id = any($1::text[]) order by retailer_id, synced_at desc`,
        [cartIds],
      );
      for (const x of pn.rows) productNames.set(x.retailer_id, x.name);
    }
    const items: TimelineItem[] = [
      ...sent.rows.map((m): TimelineItem => {
        const auto = m.idempotency_key?.startsWith('auto:') ?? false;
        // Buttons, lists and link buttons show as their text with the choices under it.
        const im = parseInteractive(m.rendered.interactive);
        const imButtons = !im
          ? null
          : im.kind === 'buttons'
            ? im.buttons.map((b) => b.title)
            : im.kind === 'list'
              ? [`☰ ${im.button}`]
              : im.kind === 'cta_url'
                ? [im.displayText]
                : im.kind === 'product'
                  ? ['🛍️ View product']
                  : im.kind === 'product_list'
                    ? ['🛍️ View items']
                    : im.kind === 'flow'
                      ? [`📝 ${im.flowCta}`]
                      : im.kind === 'order_details'
                        ? ['💳 Review and pay']
                        : im.kind === 'order_status'
                          ? []
                          : im.kind === 'call_permission_request'
                            ? ['📞 Allow calls']
                            : im.kind === 'voice_call'
                              ? [`📞 ${im.buttonText}`]
                              : ['🛍️ View catalog'];
        const session = !m.template;
        const problem =
          m.status === 'failed'
            ? m.error_message && /\s/.test(m.error_message)
              ? `Not delivered: ${m.error_message.slice(0, 160)}`
              : m.error_code || m.error_message
                ? `Not delivered: ${failureInfo(/^\d+$/.test(m.error_message ?? '') ? m.error_message : (m.error_code ?? m.error_message)).label}`
                : PROBLEM.failed!
            : m.skip_reason
              ? `Not sent: ${skipLabel(m.skip_reason)}`
              : (PROBLEM[m.status] ?? null);
        return {
          kind: 'sent',
          id: m.id,
          at: m.at,
          channel: m.channel,
          status: m.status,
          template: m.template,
          text: im ? (im.kind === 'product' || im.kind === 'product_list' || im.kind === 'catalog' ? interactivePreview(im)
            : im.kind === 'order_details' ? `🧾 ${formatPaise(im.totalPaise)} · ${im.itemCount} ${im.itemCount === 1 ? 'item' : 'items'}\n${im.body}`
            : im.kind === 'order_status' ? `📦 Order ${orderStatusLabel(im.status).toLowerCase()}\n${im.body}${im.description ? `\n${im.description}` : ''}`
            : im.body) : m.media ? ((m.rendered.caption as string | undefined) || null) : session ? ((m.rendered.text as string | undefined) ?? null) : renderedBody(m.components, m.rendered),
          buttons:
            imButtons ??
            (Array.isArray(m.rendered.buttons) ? (m.rendered.buttons as Array<{ text?: string }>).map((b) => String(b.text ?? '')).filter(Boolean) : []),
          source: m.campaign_id
            ? { type: 'campaign', id: m.campaign_id, name: m.campaign }
            : m.journey_id
              ? { type: 'journey', id: m.journey_id, name: m.journey }
              : m.rendered.kind === 'ai_reply'
                ? { type: 'ai', id: null, name: (m.rendered.assistant as string | undefined) ?? 'AI assistant', handoff: m.rendered.handoff === true }
                : m.rendered.kind === 'app_echo' || m.rendered.kind === 'app_history'
                  ? { type: 'app', id: null, name: m.rendered.kind === 'app_history' ? 'imported' : null }
                : m.rendered.kind === 'agent_reply' || m.idempotency_key?.startsWith('auto:agent:')
                  ? { type: 'agent', id: null, name: null }
                  : auto
                    ? { type: 'auto_reply', id: null, name: null }
                : { type: 'other', id: null, name: null },
          deliveredAt: m.delivered_at,
          readAt: m.read_at,
          clickedAt: m.first_clicked_at,
          problem,
          media: mediaRefFrom(m.media),
        };
      }),
      ...received.rows.map((r): TimelineItem => {
        const cart = pii && r.payload.order ? cartFrom(r.payload.order, productNames) : null;
        const button = (r.payload.button_payload as string | undefined) ?? null;
        const isButton = r.intent === 'button_reply' || r.intent === 'quick_reply';
        const keyword = (r.payload.keyword as string | undefined) ?? null;
        const typed = !isButton && !keyword;
        return {
          kind: 'received',
          id: r.id,
          at: r.at,
          intent: r.intent,
          text: typed ? (pii ? r.body : null) : (r.body ?? button),
          hidden: typed && !pii && (Boolean(r.body) || r.media != null),
          media: pii ? mediaRefFrom(r.media) : null,
          ...(cart ? { cart } : {}),
          button: isButton ? (r.body ?? button) : null,
          keyword,
          journey: r.payload.journey_enrollment_id
            ? { id: String(r.payload.journey_enrollment_id), name: r.journey ?? 'Journey', choice: String(r.payload.choice ?? '') }
            : null,
          ad: typeof r.payload.ad_id === 'string'
            ? { id: r.payload.ad_id, headline: typeof r.payload.ad_headline === 'string' ? r.payload.ad_headline : null }
            : null,
        };
      }),
      ...journeys.rows.map(
        (e): TimelineItem =>
          e.ended
            ? { kind: 'journey_ended', id: `${e.id}:end`, at: e.at, journeyId: e.journey_id, journey: e.journey, status: e.status, reason: exitLabel(e.exit_reason) || e.status }
            : { kind: 'journey_started', id: `${e.id}:start`, at: e.at, journeyId: e.journey_id, journey: e.journey },
      ),
      ...decisions.rows.map(
        (d): TimelineItem => ({
          kind: 'cod_decision',
          id: d.id,
          at: d.at,
          orderId: d.order_id,
          number: d.order_number,
          decision: d.state === 'manually_confirmed' ? 'confirmed' : 'cancelled',
        }),
      ),
      ...orderRows.rows.map(
        (o): TimelineItem => ({
          kind: 'order',
          id: o.id,
          at: o.at,
          number: o.order_number,
          total: o.total,
          currency: o.currency,
          payment: o.payment_method,
          codStatus: o.cod_status,
          test: o.is_test,
          cancelled: o.cancelled,
        }),
      ),
      ...notes.rows.map(
        (n): TimelineItem => ({ kind: 'note', id: n.id, at: n.at, body: n.body, authorId: n.author_id, author: n.author ?? 'A teammate' }),
      ),
      ...voiceCalls.rows.map(
        (v): TimelineItem => ({ kind: 'voice_call', id: v.id, at: v.at, direction: v.direction, purpose: v.purpose, outcome: v.outcome, summary: v.summary, callId: v.call_id }),
      ),
    ].sort((a, b) => b.at.getTime() - a.at.getTime() || a.id.localeCompare(b.id));

    // Every source was cut at limit+1 rows, so the first `limit` merged items are complete.
    if (items.length <= limit) return { items, nextBefore: null };
    // Timestamps are compared to the millisecond. Items in the last millisecond of this page
    // move to the next page, whose cursor (`< cut + 1 ms`) includes all of them.
    const cut = items[limit - 1]!.at.getTime();
    const page = items.slice(0, limit).filter((x) => x.at.getTime() > cut);
    if (!page.length) return { items: items.slice(0, limit), nextBefore: new Date(cut).toISOString() };
    const nextBefore = new Date(cut + 1).toISOString();
    return { items: page, nextBefore };
  });
}

import { randomUUID } from 'node:crypto';
import {
  AI_LIMITS,
  assertCan,
  chatMenuSettings,
  interactivePreview,
  isMenuTrigger,
  menuItemForPayload,
  menuMessage,
  orderStatusText,
  validateChatMenu,
  type ChatMenuSettings,
  type InteractiveMessage,
  type MenuOrder,
  type WorkspaceRole,
} from '@nudgely/core';
import { InboxError, windowFor } from './conversations';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export class ChatMenuError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChatMenuError';
  }
}

async function loadMenu(db: Queryable): Promise<ChatMenuSettings> {
  const r = await db.query<{ chat_menu: unknown }>(`select chat_menu from messaging_policies limit 1`);
  return chatMenuSettings(r.rows[0]?.chat_menu);
}

export async function getChatMenu(pool: Pool, actor: Actor): Promise<ChatMenuSettings> {
  assertCan(actor.role, 'timeline.read');
  return withWorkspace(pool, ctx(actor), loadMenu);
}

/** Save the menu (workspace.settings.edit). Refuses settings that WhatsApp would reject. */
export async function saveChatMenu(pool: Pool, actor: Actor, input: unknown): Promise<ChatMenuSettings> {
  assertCan(actor.role, 'workspace.settings.edit');
  const s = chatMenuSettings(input);
  const errs = validateChatMenu(s);
  if (errs.length) throw new ChatMenuError(errs[0]!);
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `insert into messaging_policies (workspace_id, chat_menu, updated_by, updated_at) values ($1, $2, $3, now())
       on conflict (workspace_id) do update set chat_menu = excluded.chat_menu, updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, s, actor.userId],
    );
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'chat_menu.updated', 'messaging_policies', $3)`,
      [actor.workspaceId, actor.userId, { enabled: s.enabled, items: s.items.length }],
    );
  });
  return s;
}

/** Queue one service message (text or interactive). The worker sends it within a minute. */
export async function queueService(
  db: Queryable,
  workspaceId: string,
  m: { contactId: string; to: string; channelAccountId: string; key: string; kind: string; text?: string; interactive?: InteractiveMessage },
): Promise<string | null> {
  const text = m.interactive ? interactivePreview(m.interactive) : (m.text ?? '');
  const r = await db.query<{ id: string }>(
    `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, pricing_category, rendered)
     select $1, 'whatsapp', $2, $3, $4, 'service', $5, 'queued', 'service', $6
      where not exists (select 1 from messages where idempotency_key = $5)
     returning id`,
    [workspaceId, m.channelAccountId, m.contactId, m.to, m.key,
     { kind: m.kind, text, ...(m.interactive ? { interactive: m.interactive } : {}) }],
  );
  return r.rows[0]?.id ?? null;
}

async function latestOrder(db: Queryable, contactId: string): Promise<MenuOrder | null> {
  const r = await db.query<{ order_number: string | null; cancelled_at: Date | null; fulfillment_status: string | null;
                             financial_status: string | null; cod_status: string; shipment_status: string | null;
                             tracking_url: string | null; tracking_company: string | null }>(
    `select o.order_number, o.cancelled_at, o.fulfillment_status, o.financial_status, o.cod_status::text,
            f.shipment_status, f.tracking_url, f.tracking_company
       from orders o
       left join lateral (select shipment_status, tracking_url, tracking_company from fulfillments
                           where order_id = o.id order by created_at desc limit 1) f on true
      where o.contact_id = $1 order by o.placed_at desc limit 1`,
    [contactId],
  );
  const o = r.rows[0];
  if (!o) return null;
  const ship = o.shipment_status?.replace(/_/g, ' ').toLowerCase();
  const status = o.cancelled_at
    ? 'cancelled'
    : ship === 'delivered'
      ? 'delivered'
      : ship
        ? `shipped (${ship})`
        : o.fulfillment_status === 'fulfilled'
          ? 'shipped'
          : o.cod_status === 'pending'
            ? 'waiting for your confirmation'
            : 'being packed';
  const name = o.order_number ? (o.order_number.startsWith('#') ? o.order_number : `#${o.order_number}`) : 'Order';
  return { name, status, trackingUrl: o.tracking_url, carrier: o.tracking_company };
}

export type MenuOutcome = { kind: 'menu_sent' } | { kind: 'answered'; action: string } | null;

/**
 * Inbound hook (inside processInboundMessage's transaction). A menu choice is answered; a
 * trigger word ("hi", "menu") opens the menu. Returns null when the message is not for the menu,
 * so journeys and the AI assistant can take it.
 */
export async function handleMenuInbound(
  db: Queryable,
  workspaceId: string,
  m: { inboundId: string; contactId: string; to: string; channelAccountId: string; text: string | null; payload: string | null },
): Promise<MenuOutcome> {
  const s = await loadMenu(db);
  const item = menuItemForPayload(m.payload, s);
  const base = { contactId: m.contactId, to: m.to, channelAccountId: m.channelAccountId, key: `auto:menu:${m.inboundId}` };
  if (item) {
    // A choice from a menu sent earlier still works if the menu was switched off since.
    let text = item.reply ?? '';
    if (item.action === 'track_order') text = orderStatusText(await latestOrder(db, m.contactId), s);
    if (item.action === 'returns') text = s.returnsText;
    if (item.action === 'human') {
      text = s.humanText;
      await db.query(
        `insert into ai_chat_state (workspace_id, contact_id, paused_until, handoff_reason, handoff_at, updated_at)
         values ($1, $2, now() + make_interval(hours => $3), 'asked for a person (chat menu)', now(), now())
         on conflict (workspace_id, contact_id) do update set paused_until = excluded.paused_until,
           handoff_reason = excluded.handoff_reason, handoff_at = now(), updated_at = now()`,
        [workspaceId, m.contactId, AI_LIMITS.handoffPauseHours],
      );
      await db.query(
        `insert into notifications (workspace_id, user_id, type, payload)
         select workspace_id, user_id, 'ai_handoff', $2 from workspace_members
          where workspace_id = $1 and role::text in ('owner', 'admin', 'support')`,
        [workspaceId, { contact_id: m.contactId, reason: 'asked for a person (chat menu)' }],
      );
    }
    if (text) await queueService(db, workspaceId, { ...base, kind: 'menu_answer', text });
    return { kind: 'answered', action: item.action };
  }
  if (isMenuTrigger(m.text, s)) {
    const brand = await db.query<{ name: string }>(`select name from workspaces where id = $1`, [workspaceId]);
    await queueService(db, workspaceId, { ...base, kind: 'chat_menu', interactive: menuMessage(s, brand.rows[0]?.name) });
    return { kind: 'menu_sent' };
  }
  return null;
}

/** Inbox "Send menu": the menu to one customer inside the 24-hour window. */
export async function sendChatMenu(pool: Pool, actor: Actor, contactId: string): Promise<{ messageId: string }> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(contactId)) throw new InboxError('not_found', 'Customer not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const w = await windowFor(db, contactId);
    if (w.reason === 'opted_out') throw new InboxError('opted_out', 'This customer opted out of WhatsApp messages.');
    if (!w.open || !w.to || !w.channelAccountId)
      throw new InboxError('window_closed', 'The 24-hour reply window is closed. Only an approved template can be sent now.');
    const s = await loadMenu(db);
    const brand = await db.query<{ name: string }>(`select name from workspaces where id = $1`, [actor.workspaceId]);
    const id = await queueService(db, actor.workspaceId, {
      contactId, to: w.to, channelAccountId: w.channelAccountId, key: `auto:agent:menu:${randomUUID()}`,
      kind: 'chat_menu', interactive: menuMessage(s, brand.rows[0]?.name),
    });
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'inbox.menu_sent', 'contacts', $3, '{}')`,
      [actor.workspaceId, actor.userId, contactId],
    );
    return { messageId: id! };
  });
}

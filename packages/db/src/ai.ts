import {
  AI_LIMITS,
  DEFAULT_AI_SETTINGS,
  DEFAULT_HANDOFF_MESSAGE,
  assertCan,
  buildContext,
  buildSystemPrompt,
  knowledgeProblems,
  newFacts,
  settingsProblems,
  splitKnowledge,
  wantsHuman,
  type AiSettings,
  type AiTone,
  type KnowledgeItem,
  type KnowledgeKind,
  type OrderLine,
  type ProductLine,
  type WorkspaceRole,
} from '@nudgely/core';
import { AiProviderError, type AiResponder, type AiTurn } from '@nudgely/core/ports';
import { windowFor } from './conversations';
import { renderedBody } from './timeline';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * AI replies on WhatsApp (doc: README "AI assistant notes"). Customer messages that no keyword or
 * journey handled become ai_tasks; the worker answers them with the workspace's knowledge base,
 * the customer's memory, orders and recent chat, and queues the reply like an agent reply
 * (idempotency key 'auto:ai:<task id>'), so the journeys sweep sends it.
 *
 * The assistant stays quiet when: it is off, the chat is paused (handed over, or paused by an
 * agent), an agent replied in the last 30 minutes, the 24-hour window is closed, the customer
 * opted out of all WhatsApp messages, or a daily limit is reached.
 */
export class AiError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'AiError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

async function audit(db: Queryable, a: Actor, action: string, targetType: string, targetId: string | null, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, $4, $5, $6)`,
    [a.workspaceId, a.userId, action, targetType, targetId, after],
  );
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
async function settingsIn(db: Queryable): Promise<AiSettings> {
  const r = await db.query<{
    enabled: boolean; assistant_name: string; tone: AiTone; instructions: string; handoff_message: string;
    include_products: boolean; daily_cap: number; per_contact_daily_cap: number;
  }>(`select enabled, assistant_name, tone, instructions, handoff_message, include_products, daily_cap, per_contact_daily_cap from ai_settings`);
  const s = r.rows[0];
  if (!s) return { ...DEFAULT_AI_SETTINGS };
  return {
    enabled: s.enabled,
    assistantName: s.assistant_name,
    tone: s.tone,
    instructions: s.instructions,
    handoffMessage: s.handoff_message,
    includeProducts: s.include_products,
    dailyCap: s.daily_cap,
    perContactDailyCap: s.per_contact_daily_cap,
  };
}

export async function getAiSettings(pool: Pool, actor: Actor): Promise<AiSettings> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), settingsIn);
}

export async function saveAiSettings(pool: Pool, actor: Actor, s: AiSettings): Promise<void> {
  assertCan(actor.role, 'ai.manage');
  const problems = settingsProblems(s);
  if (problems.length) throw new AiError('invalid', problems[0]!);
  await withWorkspace(pool, ctx(actor), async (db) => {
    const before = await settingsIn(db);
    await db.query(
      `insert into ai_settings (workspace_id, enabled, assistant_name, tone, instructions, handoff_message, include_products,
                                daily_cap, per_contact_daily_cap, updated_by, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
       on conflict (workspace_id) do update set enabled = excluded.enabled, assistant_name = excluded.assistant_name,
         tone = excluded.tone, instructions = excluded.instructions, handoff_message = excluded.handoff_message,
         include_products = excluded.include_products, daily_cap = excluded.daily_cap,
         per_contact_daily_cap = excluded.per_contact_daily_cap, updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, s.enabled, s.assistantName.trim(), s.tone, s.instructions.trim(), s.handoffMessage.trim(),
       s.includeProducts, s.dailyCap, s.perContactDailyCap, actor.userId],
    );
    await audit(db, actor, before.enabled !== s.enabled ? (s.enabled ? 'ai.enabled' : 'ai.disabled') : 'ai.settings_updated',
      'ai_settings', null, { tone: s.tone, daily_cap: s.dailyCap, per_contact_daily_cap: s.perContactDailyCap });
  });
}

// ---------------------------------------------------------------------------
// Knowledge base
// ---------------------------------------------------------------------------
export interface KnowledgeRow extends KnowledgeItem {
  id: string;
  enabled: boolean;
  updatedAt: Date;
}

export async function listKnowledge(pool: Pool, actor: Actor): Promise<KnowledgeRow[]> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; kind: KnowledgeKind; title: string; content: string; enabled: boolean; updated_at: Date }>(
      `select id, kind, title, content, enabled, updated_at from ai_knowledge order by kind, title`,
    );
    return r.rows.map((x) => ({ id: x.id, kind: x.kind, title: x.title, content: x.content, enabled: x.enabled, updatedAt: x.updated_at }));
  });
}

export async function saveKnowledge(pool: Pool, actor: Actor, id: string | null, k: KnowledgeItem & { enabled?: boolean }): Promise<string> {
  assertCan(actor.role, 'ai.manage');
  const item = { kind: k.kind, title: k.title.trim(), content: k.content.replace(/\r\n/g, '\n').trim() };
  const problems = knowledgeProblems(item);
  if (problems.length) throw new AiError('invalid', problems[0]!);
  return withWorkspace(pool, ctx(actor), async (db) => {
    let rowId: string;
    if (id) {
      if (!isUuid(id)) throw new AiError('not_found', 'Entry not found.');
      const r = await db.query<{ id: string }>(
        `update ai_knowledge set kind = $2, title = $3, content = $4, enabled = $5, updated_at = now() where id = $1 returning id`,
        [id, item.kind, item.title, item.content, k.enabled ?? true],
      );
      if (!r.rowCount) throw new AiError('not_found', 'Entry not found.');
      rowId = id;
    } else {
      const count = await db.query<{ n: number }>(`select count(*)::int as n from ai_knowledge`);
      if ((count.rows[0]?.n ?? 0) >= 500) throw new AiError('invalid', 'You can keep up to 500 entries.');
      const r = await db.query<{ id: string }>(
        `insert into ai_knowledge (workspace_id, kind, title, content, created_by) values ($1, $2, $3, $4, $5) returning id`,
        [actor.workspaceId, item.kind, item.title, item.content, actor.userId],
      );
      rowId = r.rows[0]!.id;
    }
    await audit(db, actor, id ? 'ai.knowledge_updated' : 'ai.knowledge_added', 'ai_knowledge', rowId, { kind: item.kind, length: item.content.length });
    return rowId;
  });
}

export async function deleteKnowledge(pool: Pool, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, 'ai.manage');
  if (!isUuid(id)) throw new AiError('not_found', 'Entry not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query(`delete from ai_knowledge where id = $1`, [id]);
    if (!r.rowCount) throw new AiError('not_found', 'Entry not found.');
    await audit(db, actor, 'ai.knowledge_deleted', 'ai_knowledge', id, {});
  });
}

/** Ready-made entries a new workspace can start from (edited before use). */
export const STARTER_KNOWLEDGE: KnowledgeItem[] = [
  { kind: 'policy', title: 'Shipping', content: 'We ship across India. Orders are packed within 1–2 working days and usually arrive in 3–7 days. Shipping is free above ₹499.' },
  { kind: 'policy', title: 'Returns and exchanges', content: 'Unused items in their original packaging can be returned within 7 days of delivery. Refunds go back to the original payment method in 5–7 working days; COD refunds are sent to a bank account or UPI ID.' },
  { kind: 'faq', title: 'Do you offer cash on delivery?', content: 'Yes, cash on delivery is available on most pin codes. We confirm COD orders on WhatsApp before shipping.' },
  { kind: 'faq', title: 'How can I track my order?', content: 'You get a tracking link on WhatsApp as soon as your order ships. You can also ask here with your order number.' },
  { kind: 'faq', title: 'Can I change my delivery address?', content: 'Yes, until the order ships. Share the new address here and our team will update it.' },
];

export async function addStarterKnowledge(pool: Pool, actor: Actor): Promise<number> {
  assertCan(actor.role, 'ai.manage');
  return withWorkspace(pool, ctx(actor), async (db) => {
    let added = 0;
    for (const k of STARTER_KNOWLEDGE) {
      const r = await db.query(
        `insert into ai_knowledge (workspace_id, kind, title, content, created_by)
         select $1, $2, $3, $4, $5 where not exists (select 1 from ai_knowledge where lower(title) = lower($3))`,
        [actor.workspaceId, k.kind, k.title, k.content, actor.userId],
      );
      added += r.rowCount ?? 0;
    }
    if (added) await audit(db, actor, 'ai.knowledge_added', 'ai_knowledge', null, { starter: true, count: added });
    return added;
  });
}

// ---------------------------------------------------------------------------
// Customer memory and per-chat state
// ---------------------------------------------------------------------------
export interface MemoryRow {
  id: string;
  fact: string;
  source: 'ai' | 'agent';
  createdAt: Date;
}

export async function listMemories(pool: Pool, actor: Actor, contactId: string): Promise<MemoryRow[]> {
  assertCan(actor.role, 'timeline.read');
  if (!isUuid(contactId)) return [];
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; fact: string; source: 'ai' | 'agent'; created_at: Date }>(
      `select id, fact, source, created_at from contact_memories where contact_id = $1 order by created_at`,
      [contactId],
    );
    return r.rows.map((x) => ({ id: x.id, fact: x.fact, source: x.source, createdAt: x.created_at }));
  });
}

async function trimMemories(db: Queryable, contactId: string) {
  await db.query(
    `delete from contact_memories where contact_id = $1 and id not in (
       select id from contact_memories where contact_id = $1 order by created_at desc limit $2)`,
    [contactId, AI_LIMITS.memories],
  );
}

export async function addMemory(pool: Pool, actor: Actor, contactId: string, fact: string): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  const f = fact.trim().replace(/\s+/g, ' ');
  if (!f || f.length > AI_LIMITS.factChars) throw new AiError('invalid', `Write a note of up to ${AI_LIMITS.factChars} characters.`);
  if (!isUuid(contactId)) throw new AiError('not_found', 'Customer not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `insert into contact_memories (workspace_id, contact_id, fact, source, created_by) values ($1, $2, $3, 'agent', $4)
       on conflict (workspace_id, contact_id, fact) do nothing`,
      [actor.workspaceId, contactId, f, actor.userId],
    );
    await trimMemories(db, contactId);
  });
}

export async function deleteMemory(pool: Pool, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(id)) return;
  await withWorkspace(pool, ctx(actor), (db) => db.query(`delete from contact_memories where id = $1`, [id]));
}

export interface ChatAiState {
  enabled: boolean;
  paused: boolean;
  pausedUntil: Date | null;
  handoffReason: string | null;
}

export async function getChatAi(pool: Pool, actor: Actor, contactId: string): Promise<ChatAiState> {
  assertCan(actor.role, 'timeline.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const s = await settingsIn(db);
    const r = isUuid(contactId)
      ? await db.query<{ paused_until: Date | null; handoff_reason: string | null }>(
          `select paused_until, handoff_reason from ai_chat_state where contact_id = $1`,
          [contactId],
        )
      : { rows: [] };
    const st = r.rows[0];
    const paused = !!st?.paused_until && st.paused_until.getTime() > Date.now();
    return { enabled: s.enabled, paused, pausedUntil: paused ? st!.paused_until : null, handoffReason: paused ? (st?.handoff_reason ?? null) : null };
  });
}

/** Pause the assistant in one chat (for a week) or let it answer again. */
export async function setChatAiPaused(pool: Pool, actor: Actor, contactId: string, paused: boolean): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(contactId)) throw new AiError('not_found', 'Customer not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `insert into ai_chat_state (workspace_id, contact_id, paused_until, handoff_reason, updated_at)
       values ($1, $2, $3, $4, now())
       on conflict (workspace_id, contact_id) do update set paused_until = excluded.paused_until,
         handoff_reason = excluded.handoff_reason, updated_at = now()`,
      [actor.workspaceId, contactId, paused ? new Date(Date.now() + 7 * 86_400_000) : null, paused ? 'paused by your team' : null],
    );
    await audit(db, actor, paused ? 'ai.chat_paused' : 'ai.chat_resumed', 'contacts', contactId, {});
  });
}

// ---------------------------------------------------------------------------
// Inbound hook (called inside processInboundMessage's transaction)
// ---------------------------------------------------------------------------
export async function queueAiTask(
  db: Queryable,
  workspaceId: string,
  m: { inboundId: string; contactId: string; channelAccountId: string; receivedAt: Date },
): Promise<boolean> {
  const r = await db.query(
    `insert into ai_tasks (workspace_id, contact_id, channel_account_id, inbound_message_id, run_after)
     select $1, $2, $3, $4, greatest(now(), $5::timestamptz) + make_interval(secs => $6)
      where exists (select 1 from ai_settings where enabled)
        and not exists (select 1 from ai_chat_state where contact_id = $2 and paused_until > now())
     on conflict (workspace_id, inbound_message_id) do nothing`,
    [workspaceId, m.contactId, m.channelAccountId, m.inboundId, m.receivedAt, AI_LIMITS.debounceMs / 1000],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function workspacesWithAiWork(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_ai_work($1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

// ---------------------------------------------------------------------------
// Prompt inputs
// ---------------------------------------------------------------------------
interface Prepared {
  system: string;
  context: string;
  history: AiTurn[];
  settings: AiSettings;
  knownFacts: string[];
}

async function workspacePrompt(db: Queryable, workspaceId: string, settings: AiSettings, question: string) {
  const [brand, kb, products] = await Promise.all([
    db.query<{ name: string }>(`select name from workspaces where id = $1`, [workspaceId]),
    db.query<{ kind: KnowledgeKind; title: string; content: string }>(`select kind, title, content from ai_knowledge where enabled`),
    settings.includeProducts
      ? db.query<{ title: string; price_min: string | null; url: string | null }>(
          `select title, price_min::text, url from products where status = 'active' order by title limit $1`,
          [AI_LIMITS.products],
        )
      : Promise.resolve({ rows: [] as Array<{ title: string; price_min: string | null; url: string | null }> }),
  ]);
  const { inPrompt, overflow } = splitKnowledge(kb.rows);
  // Knowledge that does not fit the cached prompt: the best matches for this message.
  let more: KnowledgeItem[] = [];
  if (overflow.length && question.trim()) {
    const titles = new Set(overflow.map((k) => k.title));
    const r = await db.query<{ kind: KnowledgeKind; title: string; content: string }>(
      `select kind, title, content from ai_knowledge
        where enabled and search @@ websearch_to_tsquery('simple', $1)
        order by ts_rank(search, websearch_to_tsquery('simple', $1)) desc limit 8`,
      [question.slice(0, 500)],
    );
    more = r.rows.filter((k) => titles.has(k.title)).slice(0, 4);
  }
  const productLines: ProductLine[] = products.rows.map((p) => ({ title: p.title, price: p.price_min, url: p.url }));
  return {
    system: buildSystemPrompt({ brand: brand.rows[0]?.name ?? 'our store', settings, knowledge: inPrompt, products: productLines }),
    more,
  };
}

const inr = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });

async function prepare(db: Queryable, workspaceId: string, contactId: string, settings: AiSettings): Promise<Prepared> {
  const [contact, memories, orders, inbound, outbound] = await Promise.all([
    db.query<{ first_name: string | null }>(`select first_name from contacts where id = $1`, [contactId]),
    db.query<{ fact: string }>(`select fact from contact_memories where contact_id = $1 order by created_at`, [contactId]),
    db.query<{ order_number: string | null; placed_at: Date; total: string; payment_method: string; financial_status: string | null;
               fulfillment_status: string | null; cancelled_at: Date | null; cod_status: string; shipment_status: string | null;
               tracking_url: string | null; tracking_company: string | null }>(
      `select o.order_number, o.placed_at, o.total::text, o.payment_method::text, o.financial_status, o.fulfillment_status,
              o.cancelled_at, o.cod_status::text, f.shipment_status, f.tracking_url, f.tracking_company
         from orders o
         left join lateral (select shipment_status, tracking_url, tracking_company from fulfillments
                             where order_id = o.id order by created_at desc limit 1) f on true
        where o.contact_id = $1 order by o.placed_at desc limit 3`,
      [contactId],
    ),
    db.query<{ at: Date; body: string | null }>(
      `select received_at as at, coalesce(body, payload->>'button_payload') as body from inbound_messages
        where contact_id = $1 order by received_at desc limit $2`,
      [contactId, AI_LIMITS.historyTurns],
    ),
    db.query<{ at: Date; text: string | null; components: unknown; rendered: Record<string, unknown> }>(
      `select coalesce(m.sent_at, m.created_at) as at, m.rendered->>'text' as text, v.components, m.rendered
         from messages m left join template_versions v on v.id = m.template_version_id
        where m.contact_id = $1 and m.channel = 'whatsapp' and m.status not in ('cancelled', 'suppressed', 'failed')
        order by 1 desc limit $2`,
      [contactId, AI_LIMITS.historyTurns],
    ),
  ]);
  const turns: Array<AiTurn & { at: number }> = [
    ...inbound.rows.filter((x) => x.body).map((x) => ({ from: 'customer' as const, text: x.body!, at: x.at.getTime() })),
    ...outbound.rows
      .map((x) => ({ from: 'business' as const, text: x.text ?? renderedBody(x.components, x.rendered) ?? '', at: x.at.getTime() }))
      .filter((x) => x.text),
  ].sort((a, b) => a.at - b.at);
  const history = turns.slice(-AI_LIMITS.historyTurns).map(({ from, text }) => ({ from, text }));
  const lastCustomer = [...history].reverse().find((t) => t.from === 'customer')?.text ?? '';
  const { system, more } = await workspacePrompt(db, workspaceId, settings, lastCustomer);
  const orderLines: OrderLine[] = orders.rows.map((o) => ({
    name: o.order_number ? (o.order_number.startsWith('#') ? o.order_number : `#${o.order_number}`) : 'Order',
    placedAt: o.placed_at,
    total: inr.format(Number(o.total)),
    payment: o.payment_method === 'cod' ? 'cash on delivery' : o.payment_method === 'prepaid' ? 'paid online' : o.payment_method,
    status: o.cancelled_at
      ? 'cancelled'
      : o.shipment_status?.replace(/_/g, ' ') ??
        (o.fulfillment_status === 'fulfilled' ? 'shipped' : o.cod_status === 'pending' ? 'waiting for COD confirmation' : 'being packed'),
    tracking: o.tracking_url,
    courier: o.tracking_company,
  }));
  const facts = memories.rows.map((m) => m.fact);
  return {
    system,
    context: buildContext({ firstName: contact.rows[0]?.first_name ?? null, memories: facts, orders: orderLines, moreKnowledge: more, now: new Date() }),
    history,
    settings,
    knownFacts: facts,
  };
}

// ---------------------------------------------------------------------------
// Worker: answer pending messages
// ---------------------------------------------------------------------------
export interface AiRunSummary {
  replied: number;
  handoffs: number;
  skipped: number;
  failed: number;
  merged: number;
}

interface Claimed {
  id: string;
  contactId: string;
}

async function finish(db: Queryable, id: string, status: string, reason: string | null, extra: { reply?: string | null; model?: string; usage?: { input: number; output: number; cached: number } } = {}) {
  await db.query(
    `update ai_tasks set status = $2, reason = $3, reply_message_id = $4, model = $5, input_tokens = $6, output_tokens = $7,
            cached_tokens = $8, finished_at = now() where id = $1`,
    [id, status, reason, extra.reply ?? null, extra.model ?? null, extra.usage?.input ?? null, extra.usage?.output ?? null, extra.usage?.cached ?? null],
  );
}

/** Why the assistant should not answer this chat now, or null. */
async function blocker(db: Queryable, contactId: string, s: AiSettings): Promise<string | null> {
  const r = await db.query<{ paused: boolean; agent_active: boolean; today: number; contact_today: number }>(
    `select exists (select 1 from ai_chat_state where contact_id = $1 and paused_until > now()) as paused,
            exists (select 1 from messages where contact_id = $1 and rendered->>'kind' = 'agent_reply'
                     and created_at > now() - make_interval(mins => $2)) as agent_active,
            (select count(*)::int from ai_tasks where status in ('replied', 'handoff') and finished_at > date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata') as today,
            (select count(*)::int from ai_tasks where contact_id = $1 and status in ('replied', 'handoff')
                     and finished_at > now() - interval '1 day') as contact_today`,
    [contactId, AI_LIMITS.humanActiveMinutes],
  );
  const x = r.rows[0]!;
  if (x.paused) return 'chat paused';
  if (x.agent_active) return 'a team member is replying';
  if (x.today >= s.dailyCap) return 'daily limit reached';
  if (x.contact_today >= s.perContactDailyCap) return 'limit for this customer reached';
  return null;
}

/** Answer due messages of one workspace. The responder is called outside any transaction. */
export async function runAiReplies(
  pool: Pool,
  workspaceId: string,
  responder: AiResponder,
  opts: { limit?: number; deadlineMs?: number } = {},
): Promise<AiRunSummary> {
  const sum: AiRunSummary = { replied: 0, handoffs: 0, skipped: 0, failed: 0, merged: 0 };
  const started = Date.now();
  const claimed = await withWorkspace(pool, sys(workspaceId), async (db): Promise<Claimed[]> => {
    await db.query(
      `update ai_tasks set status = 'failed', reason = 'stopped while answering', finished_at = now()
        where status = 'processing' and run_after < now() - interval '10 minutes'`,
    );
    const s = await settingsIn(db);
    if (!s.enabled) {
      const off = await db.query(`update ai_tasks set status = 'skipped', reason = 'assistant off', finished_at = now() where status = 'pending'`);
      sum.skipped += off.rowCount ?? 0;
      return [];
    }
    // One answer per chat: the latest due message; earlier pending ones in that chat are merged.
    const rows = await db.query<{ id: string; contact_id: string }>(
      `select id, contact_id from ai_tasks t
        where status = 'pending' and run_after <= now()
          and not exists (select 1 from ai_tasks n where n.contact_id = t.contact_id and n.status = 'pending' and n.run_after > now())
        order by created_at desc limit 500 for update skip locked`,
    );
    const latest = new Map<string, string>();
    for (const r of rows.rows) if (!latest.has(r.contact_id)) latest.set(r.contact_id, r.id);
    const due = [...latest.entries()].slice(0, Math.min(Math.max(opts.limit ?? 20, 1), 100)).map(([contact_id, id]) => ({ id, contact_id }));
    for (const t of due) {
      const m = await db.query(
        `update ai_tasks set status = 'merged', reason = 'answered together', finished_at = now()
          where contact_id = $1 and status = 'pending' and id <> $2 and run_after <= now()`,
        [t.contact_id, t.id],
      );
      sum.merged += m.rowCount ?? 0;
      await db.query(`update ai_tasks set status = 'processing', run_after = now() where id = $1`, [t.id]);
    }
    return due.map((t) => ({ id: t.id, contactId: t.contact_id }));
  });

  for (const task of claimed) {
    if (opts.deadlineMs && Date.now() - started > opts.deadlineMs) {
      await withWorkspace(pool, sys(workspaceId), (db) => db.query(`update ai_tasks set status = 'pending' where id = $1`, [task.id]));
      continue;
    }
    const prep = await withWorkspace(pool, sys(workspaceId), async (db) => {
      const s = await settingsIn(db);
      const w = await windowFor(db, task.contactId);
      const stop = !w.open ? (w.reason === 'opted_out' ? 'opted out' : w.reason === 'no_number' ? 'no number' : 'window closed') : await blocker(db, task.contactId, s);
      if (stop) {
        await finish(db, task.id, 'skipped', stop);
        return null;
      }
      return prepare(db, workspaceId, task.contactId, s);
    });
    if (!prep) {
      sum.skipped++;
      continue;
    }
    const last = [...prep.history].reverse().find((t) => t.from === 'customer')?.text ?? '';
    let out: { reply: string; handoff: boolean; handoffReason: string | null; remember: string[]; model: string; usage: { input: number; output: number; cached: number } };
    if (wantsHuman(last)) {
      out = { reply: '', handoff: true, handoffReason: 'asked for a person', remember: [], model: 'rule', usage: { input: 0, output: 0, cached: 0 } };
    } else {
      try {
        out = await responder.reply({ system: prep.system, context: prep.context, history: prep.history });
      } catch (err) {
        const reason = err instanceof AiProviderError ? `${err.kind}: ${err.message}` : 'unexpected error';
        await withWorkspace(pool, sys(workspaceId), (db) => finish(db, task.id, 'failed', reason.slice(0, 200)));
        sum.failed++;
        continue;
      }
    }
    // A hand-off with no reply still tells the customer someone will answer.
    const text = out.reply || (out.handoff ? prep.settings.handoffMessage || DEFAULT_HANDOFF_MESSAGE : '');
    await withWorkspace(pool, sys(workspaceId), async (db) => {
      const w = await windowFor(db, task.contactId);
      let messageId: string | null = null;
      if (text && w.open) {
        const r = await db.query<{ id: string }>(
          `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, pricing_category, rendered)
           select $1, 'whatsapp', $2, $3, $4, 'service', $5, 'queued', 'service', $6
            where not exists (select 1 from messages where idempotency_key = $5)
           returning id`,
          [workspaceId, w.channelAccountId, task.contactId, w.to, `auto:ai:${task.id}`,
           { kind: 'ai_reply', text, assistant: prep.settings.assistantName, handoff: out.handoff, model: out.model }],
        );
        messageId = r.rows[0]?.id ?? null;
      }
      const facts = newFacts(out.remember, prep.knownFacts);
      for (const f of facts)
        await db.query(
          `insert into contact_memories (workspace_id, contact_id, fact, source) values ($1, $2, $3, 'ai')
           on conflict (workspace_id, contact_id, fact) do nothing`,
          [workspaceId, task.contactId, f],
        );
      if (facts.length) await trimMemories(db, task.contactId);
      if (out.handoff) {
        await db.query(
          `insert into ai_chat_state (workspace_id, contact_id, paused_until, handoff_reason, handoff_at, updated_at)
           values ($1, $2, now() + make_interval(hours => $3), $4, now(), now())
           on conflict (workspace_id, contact_id) do update set paused_until = excluded.paused_until,
             handoff_reason = excluded.handoff_reason, handoff_at = now(), updated_at = now()`,
          [workspaceId, task.contactId, AI_LIMITS.handoffPauseHours, out.handoffReason],
        );
        await db.query(
          `insert into notifications (workspace_id, user_id, type, payload)
           select workspace_id, user_id, 'ai_handoff', $2 from workspace_members
            where workspace_id = $1 and role::text in ('owner', 'admin', 'support')`,
          [workspaceId, { contact_id: task.contactId, reason: out.handoffReason }],
        );
      }
      await finish(db, task.id, out.handoff ? 'handoff' : 'replied', out.handoff ? out.handoffReason : null, { reply: messageId, model: out.model, usage: out.usage });
    });
    if (out.handoff) sum.handoffs++;
    else sum.replied++;
  }
  return sum;
}

// ---------------------------------------------------------------------------
// Try it (settings page) and stats
// ---------------------------------------------------------------------------
/** Answer a test question with the workspace's knowledge; nothing is sent or stored. */
export async function previewAiReply(pool: Pool, actor: Actor, responder: AiResponder, question: string) {
  assertCan(actor.role, 'ai.manage');
  const q = question.trim().slice(0, 1000);
  if (!q) throw new AiError('invalid', 'Type a question to try.');
  const { system, more, settings } = await withWorkspace(pool, ctx(actor), async (db) => {
    const settings = await settingsIn(db);
    return { ...(await workspacePrompt(db, actor.workspaceId, settings, q)), settings };
  });
  const context = buildContext({ firstName: null, memories: [], orders: [], moreKnowledge: more, now: new Date() });
  if (wantsHuman(q)) return { reply: settings.handoffMessage || DEFAULT_HANDOFF_MESSAGE, handoff: true, handoffReason: 'asked for a person', model: 'rule' };
  const out = await responder.reply({ system, context, history: [{ from: 'customer', text: q }] });
  return { reply: out.reply || (out.handoff ? settings.handoffMessage || DEFAULT_HANDOFF_MESSAGE : ''), handoff: out.handoff, handoffReason: out.handoffReason, model: out.model };
}

export interface AiStats {
  replied: number;
  handoffs: number;
  skipped: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

export async function aiStats(pool: Pool, actor: Actor, days = 30): Promise<AiStats> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ replied: number; handoffs: number; skipped: number; failed: number; i: number; o: number; c: number }>(
      `select count(*) filter (where status = 'replied')::int as replied, count(*) filter (where status = 'handoff')::int as handoffs,
              count(*) filter (where status = 'skipped')::int as skipped, count(*) filter (where status = 'failed')::int as failed,
              coalesce(sum(input_tokens), 0)::int as i, coalesce(sum(output_tokens), 0)::int as o, coalesce(sum(cached_tokens), 0)::int as c
         from ai_tasks where created_at > now() - make_interval(days => $1)`,
      [Math.min(Math.max(days, 1), 365)],
    );
    const x = r.rows[0]!;
    return { replied: x.replied, handoffs: x.handoffs, skipped: x.skipped, failed: x.failed, inputTokens: x.i, outputTokens: x.o, cachedTokens: x.c };
  });
}

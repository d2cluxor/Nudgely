import { assertCan, type KnowledgeItem, type KnowledgeKind, type OrderLine, type WorkspaceRole } from '@nudgely/core';
import {
  COPILOT_LIMITS,
  buildDraftPrompt,
  buildImprovePrompt,
  buildSummaryPrompt,
  buildTranslatePrompt,
  copilotBlocked,
  copilotCapProblems,
  customerLanguage,
  detectLanguage,
  isCopilotLanguage,
  parseCopilotText,
  parseTranslations,
  type CopilotAction,
  type CopilotLanguage,
  type CopilotTone,
  type ImproveMode,
} from '@nudgely/core/ai-copilot';
import { INSIGHT_LIMITS } from '@nudgely/core/conversation-insights';
import { AiProviderError, type AiCopilot, type AiTurn, type CopilotRequest } from '@nudgely/core/ports';
import { windowFor, type ReplyWindow } from './conversations';
import { renderedBody } from './timeline';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Inbox AI copilot (A1; README "AI copilot in the inbox"). Agents click Draft reply, Summarise,
 * Translate or Improve in the composer; the result goes back into the text box for them to edit
 * and send. Nothing here inserts a message: sending stays with sendAgentReply and its 24-hour
 * window and opt-out checks. Each click counts against the brand's daily copilot limit
 * (ai_copilot_calls), reserved before the model is called so parallel clicks cannot go past it.
 * Prompts carry the customer's first name only; phone numbers and emails are removed in core.
 */
export class CopilotError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'limit' | 'blocked' | 'off' | 'provider',
    message: string,
  ) {
    super(message);
    this.name = 'CopilotError';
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
const IST_DAY = `(date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata')`;

async function audit(db: Queryable, a: Actor, action: string, targetType: string, targetId: string | null, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, $4, $5, $6)`,
    [a.workspaceId, a.userId, action, targetType, targetId, after],
  );
}

// ---------------------------------------------------------------------------
// Settings and usage
// ---------------------------------------------------------------------------
export interface CopilotSettings {
  copilotEnabled: boolean;
  copilotDailyCap: number;
  insightsEnabled: boolean;
  insightsDailyCap: number;
}

export async function copilotSettingsIn(db: Queryable): Promise<CopilotSettings> {
  const r = await db.query<{ copilot_enabled: boolean; copilot_daily_cap: number; insights_enabled: boolean; insights_daily_cap: number }>(
    `select copilot_enabled, copilot_daily_cap, insights_enabled, insights_daily_cap from ai_settings`,
  );
  const s = r.rows[0];
  return {
    copilotEnabled: s?.copilot_enabled ?? true,
    copilotDailyCap: s?.copilot_daily_cap ?? COPILOT_LIMITS.defaultDailyCap,
    insightsEnabled: s?.insights_enabled ?? true,
    insightsDailyCap: s?.insights_daily_cap ?? INSIGHT_LIMITS.defaultDailyCap,
  };
}

export async function getCopilotSettings(pool: Pool, actor: Actor): Promise<CopilotSettings> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), copilotSettingsIn);
}

export async function saveCopilotSettings(pool: Pool, actor: Actor, s: CopilotSettings): Promise<void> {
  assertCan(actor.role, 'ai.manage');
  const capProblem = copilotCapProblems(s.copilotDailyCap);
  if (capProblem) throw new CopilotError('invalid', capProblem);
  if (!(Number.isInteger(s.insightsDailyCap) && s.insightsDailyCap >= 0 && s.insightsDailyCap <= INSIGHT_LIMITS.maxDailyCap))
    throw new CopilotError('invalid', `Conversations tagged per day must be 0–${INSIGHT_LIMITS.maxDailyCap.toLocaleString('en-IN')}.`);
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `insert into ai_settings (workspace_id, copilot_enabled, copilot_daily_cap, insights_enabled, insights_daily_cap, updated_by, updated_at)
       values ($1, $2, $3, $4, $5, $6, now())
       on conflict (workspace_id) do update set copilot_enabled = excluded.copilot_enabled, copilot_daily_cap = excluded.copilot_daily_cap,
         insights_enabled = excluded.insights_enabled, insights_daily_cap = excluded.insights_daily_cap,
         updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, s.copilotEnabled, s.copilotDailyCap, s.insightsEnabled, s.insightsDailyCap, actor.userId],
    );
    await audit(db, actor, 'ai.copilot_settings_updated', 'ai_settings', null, {
      copilot_enabled: s.copilotEnabled, copilot_daily_cap: s.copilotDailyCap,
      insights_enabled: s.insightsEnabled, insights_daily_cap: s.insightsDailyCap,
    });
  });
}

/** Copilot clicks today (India day); failed calls do not count. */
export async function copilotCallsToday(db: Queryable): Promise<number> {
  const r = await db.query<{ n: number }>(
    `select count(*)::int as n from ai_copilot_calls where created_at >= ${IST_DAY} and ok is distinct from false`,
  );
  return r.rows[0]?.n ?? 0;
}

export interface CopilotUsage {
  usedToday: number;
  dailyCap: number;
  enabled: boolean;
  /** Last 30 days, by action. */
  byAction: Partial<Record<CopilotAction, number>>;
  tokens30d: { input: number; output: number };
}

export async function copilotUsage(pool: Pool, actor: Actor): Promise<CopilotUsage> {
  assertCan(actor.role, 'timeline.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const s = await copilotSettingsIn(db);
    const by = await db.query<{ action: CopilotAction; n: number; i: string; o: string }>(
      `select action, count(*)::int as n, sum(input_tokens)::text as i, sum(output_tokens)::text as o from ai_copilot_calls
        where created_at > now() - interval '30 days' and ok group by action`,
    );
    return {
      usedToday: await copilotCallsToday(db),
      dailyCap: s.copilotDailyCap,
      enabled: s.copilotEnabled,
      byAction: Object.fromEntries(by.rows.map((r) => [r.action, r.n])),
      tokens30d: {
        input: by.rows.reduce((t, r) => t + Number(r.i ?? 0), 0),
        output: by.rows.reduce((t, r) => t + Number(r.o ?? 0), 0),
      },
    };
  });
}

/**
 * Reserves one copilot call against today's limit under a per-workspace lock. The reserved row
 * (ok = null) counts towards the limit until it is finished or released.
 */
async function reserveCopilotCall(db: Queryable, a: Actor, action: CopilotAction, contactId: string | null, cap: number): Promise<string> {
  await db.query(`select pg_advisory_xact_lock(hashtext('copilot:' || $1::text))`, [a.workspaceId]);
  if ((await copilotCallsToday(db)) >= cap)
    throw new CopilotError('limit', `Your team has used today's ${cap.toLocaleString('en-IN')} AI copilot actions. The limit resets at midnight (India time); an owner or admin can raise it on the AI assistant page.`);
  const r = await db.query<{ id: string }>(
    `insert into ai_copilot_calls (workspace_id, user_id, contact_id, action, ok) values ($1, $2, $3, $4, null) returning id`,
    [a.workspaceId, a.userId, contactId, action],
  );
  return r.rows[0]!.id;
}

async function finishCopilotCall(pool: Pool, a: Actor, id: string, action: CopilotAction, contactId: string | null, res: { model: string; usage: { input: number; output: number } } | null) {
  await withWorkspace(pool, ctx(a), async (db) => {
    await db.query(
      `update ai_copilot_calls set model = $2, input_tokens = $3, output_tokens = $4, ok = $5 where id = $1`,
      [id, (res?.model ?? 'failed').slice(0, 100), res?.usage.input ?? 0, res?.usage.output ?? 0, !!res],
    );
    if (res) await audit(db, a, 'ai.copilot_used', contactId ? 'contacts' : 'ai_settings', contactId, { action, model: res.model.slice(0, 100) });
  });
}

function providerMessage(err: AiProviderError): string {
  switch (err.kind) {
    case 'auth': return 'The AI key was refused. Check ANTHROPIC_API_KEY on the server.';
    case 'rate_limited': return 'The AI service is busy right now. Try again in a minute.';
    case 'refused': return 'The AI declined this one. Write the reply yourself.';
    case 'invalid_output': return 'The AI gave an answer we could not use. Try again.';
    default: return 'The AI service could not be reached. Try again shortly.';
  }
}

/**
 * Runs one copilot request: reserve (inside `prepare`'s transaction), call the model outside any
 * transaction, then record the outcome. A failed call is released (not counted).
 */
async function runReserved<T>(
  pool: Pool,
  a: Actor,
  copilot: AiCopilot,
  action: CopilotAction,
  contactId: string | null,
  req: CopilotRequest,
  callId: string,
  parse: (raw: unknown) => T | null,
): Promise<{ value: T; model: string }> {
  try {
    const res = await copilot.run(req);
    const value = parse(res.output);
    if (value == null) throw new AiProviderError('invalid_output', 'unusable copilot output');
    await finishCopilotCall(pool, a, callId, action, contactId, res);
    return { value, model: res.model };
  } catch (err) {
    await finishCopilotCall(pool, a, callId, action, contactId, null);
    if (err instanceof AiProviderError) throw new CopilotError('provider', providerMessage(err));
    throw err;
  }
}

/** Runs a one-off copilot request that is not about a chat (template checks). */
export async function runCopilotRequest<T>(
  pool: Pool,
  actor: Actor,
  copilot: AiCopilot,
  action: CopilotAction,
  req: CopilotRequest,
  parse: (raw: unknown) => T | null,
): Promise<{ value: T; model: string }> {
  const callId = await withWorkspace(pool, ctx(actor), async (db) => {
    const s = await copilotSettingsIn(db);
    if (!s.copilotEnabled) throw new CopilotError('off', 'The AI copilot is switched off for this workspace.');
    return reserveCopilotCall(db, actor, action, null, s.copilotDailyCap);
  });
  return runReserved(pool, actor, copilot, action, null, req, callId, parse);
}

// ---------------------------------------------------------------------------
// Chat context (shared with conversation analytics)
// ---------------------------------------------------------------------------
export interface ChatTurn extends AiTurn {
  at: Date;
  /** Who wrote it: the customer, the AI assistant, a person on the team, or an automation. */
  kind: 'customer' | 'ai' | 'agent' | 'other';
  by: string | null;
  handoff: boolean;
  inboundId: string | null;
}

/** The chat with one customer, oldest first (customer messages and our WhatsApp/Instagram sends). */
export async function chatTurns(db: Queryable, contactId: string, opts: { since?: Date | null; limit?: number } = {}): Promise<ChatTurn[]> {
  const limit = opts.limit ?? 40;
  const since = opts.since ?? new Date(0);
  const [inbound, outbound] = await Promise.all([
    db.query<{ id: string; at: Date; body: string | null }>(
      `select id, received_at as at, coalesce(body, payload->>'button_payload') as body from inbound_messages
        where contact_id = $1 and received_at > $2 order by received_at desc limit $3`,
      [contactId, since, limit],
    ),
    db.query<{ at: Date; text: string | null; components: unknown; rendered: Record<string, unknown> | null }>(
      `select coalesce(m.sent_at, m.created_at) as at, m.rendered->>'text' as text, v.components, m.rendered
         from messages m left join template_versions v on v.id = m.template_version_id
        where m.contact_id = $1 and m.channel in ('whatsapp', 'instagram') and m.status not in ('cancelled', 'suppressed', 'failed')
          and coalesce(m.sent_at, m.created_at) > $2
        order by 1 desc limit $3`,
      [contactId, since, limit],
    ),
  ]);
  const turns: ChatTurn[] = [
    ...inbound.rows.filter((x) => x.body).map((x) => ({
      from: 'customer' as const, text: x.body!, at: x.at, kind: 'customer' as const, by: null, handoff: false, inboundId: x.id,
    })),
    ...outbound.rows.map((x) => {
      const r = x.rendered ?? {};
      const kind: ChatTurn['kind'] = r.kind === 'ai_reply' ? 'ai' : r.kind === 'agent_reply' ? 'agent' : 'other';
      return {
        from: 'business' as const,
        text: x.text ?? renderedBody(x.components, r) ?? '',
        at: x.at,
        kind,
        by: kind === 'agent' && typeof r.by === 'string' ? r.by : null,
        handoff: kind === 'ai' && (r.handoff === true || r.handoff === 'true'),
        inboundId: null,
      };
    }),
  ].sort((a, b) => a.at.getTime() - b.at.getTime());
  return turns.slice(-limit);
}

const inrFmt = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });
async function orderLines(db: Queryable, contactId: string): Promise<OrderLine[]> {
  const r = await db.query<{ order_number: string | null; placed_at: Date; total: string; payment_method: string; fulfillment_status: string | null;
                             cancelled_at: Date | null; cod_status: string; shipment_status: string | null; tracking_company: string | null }>(
    `select o.order_number, o.placed_at, o.total::text, o.payment_method::text, o.fulfillment_status, o.cancelled_at, o.cod_status::text,
            f.shipment_status, f.tracking_company
       from orders o
       left join lateral (select shipment_status, tracking_company from fulfillments where order_id = o.id order by created_at desc limit 1) f on true
      where o.contact_id = $1 order by o.placed_at desc limit 3`,
    [contactId],
  );
  return r.rows.map((o) => ({
    name: o.order_number ? (o.order_number.startsWith('#') ? o.order_number : `#${o.order_number}`) : 'Order',
    placedAt: o.placed_at,
    total: inrFmt.format(Number(o.total)),
    payment: o.payment_method === 'cod' ? 'cash on delivery' : o.payment_method === 'prepaid' ? 'paid online' : o.payment_method,
    status: o.cancelled_at
      ? 'cancelled'
      : o.shipment_status?.replace(/_/g, ' ') ??
        (o.fulfillment_status === 'fulfilled' ? 'shipped' : o.cod_status === 'pending' ? 'waiting for COD confirmation' : 'being packed'),
    courier: o.tracking_company,
  }));
}

async function knowledgeFor(db: Queryable, question: string): Promise<KnowledgeItem[]> {
  const r = await db.query<{ kind: KnowledgeKind; title: string; content: string }>(
    `select kind, title, content from ai_knowledge where enabled
      order by (case when $1 <> '' and search @@ websearch_to_tsquery('simple', $1) then 0 else 1 end), kind, title limit 40`,
    [question.slice(0, 500)],
  );
  return r.rows;
}

async function handoffReason(db: Queryable, contactId: string): Promise<string | null> {
  const r = await db.query<{ handoff_reason: string | null }>(
    `select handoff_reason from ai_chat_state where contact_id = $1 and paused_until > now()`,
    [contactId],
  );
  return r.rows[0]?.handoff_reason ?? null;
}

async function agentPrefsIn(db: Queryable, userId: string): Promise<{ language: CopilotLanguage; autoTranslate: boolean }> {
  const r = await db.query<{ language: string; auto_translate: boolean }>(
    `select language, auto_translate from ai_agent_prefs where user_id = $1`,
    [userId],
  );
  const p = r.rows[0];
  return { language: isCopilotLanguage(p?.language) ? p.language : 'en', autoTranslate: p?.auto_translate ?? false };
}

// ---------------------------------------------------------------------------
// The composer panel
// ---------------------------------------------------------------------------
export interface CopilotPanel {
  enabled: boolean;
  usedToday: number;
  dailyCap: number;
  agentLanguage: CopilotLanguage;
  autoTranslate: boolean;
  customerLanguage: CopilotLanguage;
  /** Recent customer messages not in the agent's language and not yet translated. */
  untranslated: number;
  /** Inbound message id -> translation in the agent's language. */
  translations: Record<string, string>;
  /** Why drafting a reply is not possible now (24-hour window), or null. */
  draftBlocked: string | null;
}

export async function copilotPanel(pool: Pool, actor: Actor, contactId: string): Promise<CopilotPanel | null> {
  assertCan(actor.role, 'timeline.read');
  if (!isUuid(contactId)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const [s, prefs, used, turns, w] = await Promise.all([
      copilotSettingsIn(db),
      agentPrefsIn(db, actor.userId),
      copilotCallsToday(db),
      chatTurns(db, contactId, { limit: 40 }),
      windowFor(db, contactId, { anyChannel: true }),
    ]);
    const customer = turns.filter((t) => t.kind === 'customer');
    const tr = await db.query<{ inbound_message_id: string; body: string }>(
      `select inbound_message_id, body from message_translations where contact_id = $1 and language = $2`,
      [contactId, prefs.language],
    );
    const translations = Object.fromEntries(tr.rows.map((r) => [r.inbound_message_id, r.body]));
    const untranslated = customer
      .slice(-COPILOT_LIMITS.translateBatch)
      .filter((t) => t.inboundId && !translations[t.inboundId] && detectLanguage(t.text) !== prefs.language).length;
    return {
      enabled: s.copilotEnabled,
      usedToday: used,
      dailyCap: s.copilotDailyCap,
      agentLanguage: prefs.language,
      autoTranslate: prefs.autoTranslate,
      customerLanguage: customerLanguage(customer.map((t) => t.text)),
      untranslated,
      translations,
      draftBlocked: copilotBlocked('draft', w),
    };
  });
}

export async function setAgentLanguage(pool: Pool, actor: Actor, language: string, autoTranslate: boolean): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  if (!isCopilotLanguage(language)) throw new CopilotError('invalid', 'Choose a language from the list.');
  await withWorkspace(pool, ctx(actor), (db) =>
    db.query(
      `insert into ai_agent_prefs (workspace_id, user_id, language, auto_translate, updated_at) values ($1, $2, $3, $4, now())
       on conflict (workspace_id, user_id) do update set language = excluded.language, auto_translate = excluded.auto_translate, updated_at = now()`,
      [actor.workspaceId, actor.userId, language, autoTranslate],
    ),
  );
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
interface Prepared {
  callId: string;
  window: ReplyWindow;
  turns: ChatTurn[];
  firstName: string | null;
  orders: OrderLine[];
  knowledge: KnowledgeItem[];
  brand: string;
  handoff: string | null;
  prefs: { language: CopilotLanguage; autoTranslate: boolean };
  translations: Record<string, string>;
}

async function prepareChat(pool: Pool, a: Actor, contactId: string, action: CopilotAction, need: { knowledge?: boolean; orders?: boolean } = {}): Promise<Prepared> {
  assertCan(a.role, 'inbox.reply');
  if (!isUuid(contactId)) throw new CopilotError('not_found', 'Conversation not found.');
  return withWorkspace(pool, ctx(a), async (db) => {
    const s = await copilotSettingsIn(db);
    if (!s.copilotEnabled) throw new CopilotError('off', 'The AI copilot is switched off for this workspace.');
    const contact = await db.query<{ first_name: string | null }>(`select first_name from contacts where id = $1 and deleted_at is null`, [contactId]);
    if (!contact.rowCount) throw new CopilotError('not_found', 'Conversation not found.');
    const w = await windowFor(db, contactId, { anyChannel: true });
    const blocked = copilotBlocked(action, w);
    if (blocked) throw new CopilotError('blocked', blocked);
    const turns = await chatTurns(db, contactId, { limit: 40 });
    const lastCustomer = [...turns].reverse().find((t) => t.kind === 'customer')?.text ?? '';
    const [orders, knowledge, brand, handoff, prefs] = await Promise.all([
      need.orders ? orderLines(db, contactId) : Promise.resolve([]),
      need.knowledge ? knowledgeFor(db, lastCustomer) : Promise.resolve([]),
      db.query<{ name: string }>(`select name from workspaces where id = $1`, [a.workspaceId]),
      handoffReason(db, contactId),
      agentPrefsIn(db, a.userId),
    ]);
    let translations: Record<string, string> = {};
    if (action === 'translate_in') {
      const tr = await db.query<{ inbound_message_id: string; body: string }>(
        `select inbound_message_id, body from message_translations where contact_id = $1 and language = $2`,
        [contactId, prefs.language],
      );
      translations = Object.fromEntries(tr.rows.map((r) => [r.inbound_message_id, r.body]));
    }
    const callId = await reserveCopilotCall(db, a, action, contactId, s.copilotDailyCap);
    return {
      callId, window: w, turns, firstName: contact.rows[0]!.first_name, orders, knowledge,
      brand: brand.rows[0]?.name ?? 'our store', handoff, prefs, translations,
    };
  });
}

/** Releases a reserved call that was never sent to the model. */
async function release(pool: Pool, a: Actor, callId: string) {
  await withWorkspace(pool, ctx(a), (db) => db.query(`delete from ai_copilot_calls where id = $1 and ok is null`, [callId]));
}

export interface DraftResult {
  text: string;
  language: CopilotLanguage;
  model: string;
}

/**
 * A suggested reply for the composer, in the customer's language unless one is given. It is not
 * sent: the agent edits it and presses send (sendAgentReply re-checks the window).
 */
export async function copilotDraft(
  pool: Pool,
  actor: Actor,
  copilot: AiCopilot,
  contactId: string,
  opts: { tone: CopilotTone; language?: CopilotLanguage | null; hint?: string | null },
): Promise<DraftResult> {
  const p = await prepareChat(pool, actor, contactId, 'draft', { knowledge: true, orders: true });
  const customer = p.turns.filter((t) => t.kind === 'customer');
  if (!customer.length) {
    await release(pool, actor, p.callId);
    throw new CopilotError('invalid', 'The customer has not written anything yet.');
  }
  const language = opts.language ?? customerLanguage(customer.map((t) => t.text));
  const req = buildDraftPrompt({
    brand: p.brand, tone: opts.tone, language, firstName: p.firstName, knowledge: p.knowledge, orders: p.orders,
    history: p.turns, hint: opts.hint ?? null,
  });
  const { value, model } = await runReserved(pool, actor, copilot, 'draft', contactId, req, p.callId, (raw) =>
    parseCopilotText(raw, 'reply', COPILOT_LIMITS.draftChars),
  );
  return { text: value, language, model };
}

/** A handover summary of the chat (saved as an internal note only when the agent asks). */
export async function copilotSummary(pool: Pool, actor: Actor, copilot: AiCopilot, contactId: string): Promise<{ text: string; model: string }> {
  const p = await prepareChat(pool, actor, contactId, 'summarise', { orders: true });
  if (!p.turns.length) {
    await release(pool, actor, p.callId);
    throw new CopilotError('invalid', 'There is nothing to summarise yet.');
  }
  const req = buildSummaryPrompt({ firstName: p.firstName, orders: p.orders, history: p.turns, handoffReason: p.handoff });
  const { value, model } = await runReserved(pool, actor, copilot, 'summarise', contactId, req, p.callId, (raw) =>
    parseCopilotText(raw, 'summary', COPILOT_LIMITS.summaryChars),
  );
  return { text: value, model };
}

/** The agent's draft (written in any language) in the customer's language, for the composer. */
export async function copilotTranslateOut(
  pool: Pool,
  actor: Actor,
  copilot: AiCopilot,
  contactId: string,
  text: string,
  to?: CopilotLanguage | null,
): Promise<{ text: string; original: string; language: CopilotLanguage; model: string }> {
  const original = text.replace(/\r\n/g, '\n').trim();
  if (!original) throw new CopilotError('invalid', 'Type your reply first, then translate it.');
  if (original.length > COPILOT_LIMITS.textChars) throw new CopilotError('invalid', 'That reply is too long to translate.');
  const p = await prepareChat(pool, actor, contactId, 'translate_out');
  const language = to ?? customerLanguage(p.turns.filter((t) => t.kind === 'customer').map((t) => t.text));
  const req = buildTranslatePrompt({ texts: [original], to: language, direction: 'outgoing' });
  const { value, model } = await runReserved(pool, actor, copilot, 'translate_out', contactId, req, p.callId, (raw) =>
    parseTranslations(raw, 1),
  );
  return { text: value[0]!, original, language, model };
}

/**
 * Translates the customer's recent messages into the agent's language (one call for up to ten),
 * and keeps the translations so the chat shows them under the originals.
 */
export async function copilotTranslateIncoming(pool: Pool, actor: Actor, copilot: AiCopilot, contactId: string): Promise<{ translated: number }> {
  const p = await prepareChat(pool, actor, contactId, 'translate_in');
  const todo = p.turns
    .filter((t) => t.kind === 'customer' && t.inboundId && !p.translations[t.inboundId] && detectLanguage(t.text) !== p.prefs.language)
    .slice(-COPILOT_LIMITS.translateBatch);
  if (!todo.length) {
    await release(pool, actor, p.callId);
    return { translated: 0 };
  }
  const req = buildTranslatePrompt({ texts: todo.map((t) => t.text), to: p.prefs.language, direction: 'incoming' });
  const { value, model } = await runReserved(pool, actor, copilot, 'translate_in', contactId, req, p.callId, (raw) =>
    parseTranslations(raw, todo.length),
  );
  await withWorkspace(pool, ctx(actor), async (db) => {
    for (const [i, t] of todo.entries())
      await db.query(
        `insert into message_translations (workspace_id, inbound_message_id, contact_id, language, body, model)
         values ($1, $2, $3, $4, $5, $6)
         on conflict (workspace_id, inbound_message_id, language) do update set body = excluded.body, model = excluded.model, created_at = now()`,
        [actor.workspaceId, t.inboundId, contactId, p.prefs.language, value[i]!.slice(0, 8000), model.slice(0, 100)],
      );
  });
  return { translated: todo.length };
}

/** The agent's draft with grammar fixed, or shortened. */
export async function copilotImprove(
  pool: Pool,
  actor: Actor,
  copilot: AiCopilot,
  contactId: string,
  text: string,
  mode: ImproveMode,
): Promise<{ text: string; model: string }> {
  const draft = text.replace(/\r\n/g, '\n').trim();
  if (!draft) throw new CopilotError('invalid', 'Type your reply first, then improve it.');
  if (draft.length > COPILOT_LIMITS.textChars) throw new CopilotError('invalid', 'That reply is too long.');
  const p = await prepareChat(pool, actor, contactId, 'improve');
  const req = buildImprovePrompt({ text: draft, mode });
  const { value, model } = await runReserved(pool, actor, copilot, 'improve', contactId, req, p.callId, (raw) =>
    parseCopilotText(raw, 'text', COPILOT_LIMITS.textChars),
  );
  return { text: value, model };
}

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  EMPTY_VOICE_STATE,
  VOICE_LANGUAGE_INFO,
  VOICE_LIMITS,
  VOICE_PURPOSE_INFO,
  VOICE_SAMPLE_SCRIPTS,
  WORKSPACE_ROLES,
  assertCan,
  buildVoiceContext,
  buildVoiceSystemPrompt,
  can,
  decideByRules,
  decideFromModel,
  inboundPickup,
  normaliseSdp,
  openingLine,
  outboundBlock,
  outboundBlockIsTemporary,
  parseVoiceAgentSettings,
  parseVoiceOutput,
  parseVoiceState,
  summarizeVoiceCall,
  validateSdp,
  validateVoiceAgentSettings,
  voiceBillableSeconds,
  voiceChargeInr,
  voiceOutcome,
  type ExecAction,
  type LineFacts,
  type OutboundBlock,
  type TranscriptLine,
  type TurnDecision,
  type VoiceAgentSettings,
  type VoiceLanguage,
  type VoiceOrderFacts,
  type VoiceOutcome,
  type VoicePurpose,
  type VoiceSessionPurpose,
  type VoiceState,
  type WorkspaceRole,
} from '@nudgely/core';
import type { VoiceBrain, VoicePipeline } from '@nudgely/core/ports';
import { workspaceSendStanding } from './billing';
import { processPendingCallEvents, type CallProviders } from './calls';
import { messagingPolicies } from './campaigns';
import { stopJourney } from './cod';
import type { CredentialVault } from './credentials';
import { marketingHeldOut } from './holdouts';
import { metaAccountContext } from './marketing-messages';
import { autoAssignConversation } from './team-inbox';
import { sendAccount } from './whatsapp';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * AI voice agent on WhatsApp calls (H2, migration 105). core/voice-agent.ts holds the rules; this
 * file runs them against the database, the WhatsApp calling adapter (Meta's call API), the voice
 * pipeline (speech in and out) and the reasoning model.
 *
 *   runVoiceAgent  (worker, every few seconds): pick up ringing customer calls the brand wants the
 *                  agent to take, dial queued outbound calls, relay Meta's SDP answer to the
 *                  pipeline, hang up calls that are over time or finished, and close each finished
 *                  conversation (outcome and summary on the call, wallet charge, retry if no answer).
 *   planVoiceCalls (worker, every few minutes): queue outbound calls for the purposes the brand
 *                  turned on. Every queued call is checked again just before dialling (consent,
 *                  permission, quiet hours, calling hours, caps, billing).
 *   handleVoiceTurn / handleVoiceEvent: what the pipeline calls for each customer utterance and for
 *                  session events (the /api/voice routes), signed with a per-session token.
 *   start/turn/end test calls: the browser test call on the settings page (mode 'test', nothing is
 *                  changed and nothing is charged).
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

const INBOX_ROLES = WORKSPACE_ROLES.filter((r) => can(r, 'inbox.reply'));
const COD_ROLES = WORKSPACE_ROLES.filter((r) => can(r, 'cod.act'));

export class VoiceAgentError extends Error {
  constructor(
    public readonly code: 'not_found' | 'invalid' | 'forbidden' | 'conflict',
    message: string,
  ) {
    super(message);
    this.name = 'VoiceAgentError';
  }
}

/** What the voice agent needs from the outside world (the worker and the web app build it). */
export interface VoiceDeps {
  vault: CredentialVault;
  providers: CallProviders;
  pipelineFor: (provider: string) => VoicePipeline;
  brain: VoiceBrain;
  /** Public base URL of the web app, for the pipeline's turn and event callbacks. */
  baseUrl: string;
  /** Signs the per-session token (VOICE_GATEWAY_SECRET). */
  secret: string;
  /** INR per minute charged to the wallet (VOICE_AGENT_INR_PER_MINUTE). */
  ratePerMinute?: number;
  now?: () => Date;
}

// ---------------------------------------------------------------------------
// Session token: `${workspaceId}.${sessionId}.${hmac}`
// ---------------------------------------------------------------------------
const sign = (secret: string, payload: string) => createHmac('sha256', secret).update(payload).digest('base64url');

export function voiceSessionToken(secret: string, workspaceId: string, sessionId: string): string {
  if (!secret) throw new Error('VOICE_GATEWAY_SECRET is not set');
  return `${workspaceId}.${sessionId}.${sign(secret, `${workspaceId}.${sessionId}`)}`;
}

export function readVoiceSessionToken(secret: string, token: unknown): { workspaceId: string; sessionId: string } | null {
  if (!secret || typeof token !== 'string' || token.length > 300) return null;
  const [ws, id, mac, extra] = token.split('.');
  if (extra !== undefined || !isUuid(ws) || !isUuid(id) || !mac) return null;
  const want = Buffer.from(sign(secret, `${ws}.${id}`));
  const got = Buffer.from(mac);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  return { workspaceId: ws, sessionId: id };
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
async function settingsIn(db: Queryable): Promise<{ settings: VoiceAgentSettings; updatedAt: Date | null }> {
  const r = await db.query<{ settings: unknown; updated_at: Date }>(`select settings, updated_at from voice_agent_settings limit 1`);
  return { settings: parseVoiceAgentSettings(r.rows[0]?.settings), updatedAt: r.rows[0]?.updated_at ?? null };
}

export async function getVoiceAgentSettings(pool: Pool, actor: Actor): Promise<{ settings: VoiceAgentSettings; updatedAt: Date | null }> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, userCtx(actor), settingsIn);
}

/** Validate and save; throws VoiceAgentError('invalid') with a message for the form. */
export async function saveVoiceAgentSettings(pool: Pool, actor: Actor, input: unknown): Promise<VoiceAgentSettings> {
  assertCan(actor.role, 'channels.manage');
  let settings: VoiceAgentSettings;
  try {
    settings = validateVoiceAgentSettings(input);
  } catch (err) {
    throw new VoiceAgentError('invalid', err instanceof Error ? err.message : 'Check the settings.');
  }
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const before = await settingsIn(db);
    await db.query(
      `insert into voice_agent_settings (workspace_id, settings, updated_by, updated_at) values ($1, $2, $3, now())
       on conflict (workspace_id) do update set settings = excluded.settings, updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, settings, actor.userId],
    );
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, before, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'voice_agent.settings_updated', 'voice_agent_settings', null, $3, $4)`,
      [actor.workspaceId, actor.userId, before.updatedAt ? before.settings : null, settings],
    );
    return settings;
  });
}

// ---------------------------------------------------------------------------
// Reads for the settings page and the calls log
// ---------------------------------------------------------------------------
export interface VoiceSessionSummary {
  id: string;
  direction: 'inbound' | 'outbound';
  purpose: VoiceSessionPurpose;
  mode: 'live' | 'test';
  status: string;
  language: VoiceLanguage;
  contactId: string | null;
  contactName: string | null;
  orderNumber: string | null;
  outcome: VoiceOutcome | null;
  summary: string | null;
  skipReason: string | null;
  durationSeconds: number | null;
  chargeInr: number | null;
  scheduledFor: Date;
  createdAt: Date;
}

const SESSION_LIST_SQL = `select v.id, v.direction, v.purpose, v.mode, v.status, v.language, v.contact_id,
       nullif(btrim(concat_ws(' ', c.first_name, c.last_name)), '') as contact_name, o.order_number, v.outcome, v.summary, v.skip_reason,
       case when v.answered_at is not null and v.ended_at is not null then greatest(0, extract(epoch from v.ended_at - v.answered_at))::int end as duration,
       v.charge_inr::text, v.scheduled_for, v.created_at
  from voice_sessions v left join contacts c on c.id = v.contact_id left join orders o on o.id = v.order_id`;
interface SessionListRaw {
  id: string; direction: 'inbound' | 'outbound'; purpose: VoiceSessionPurpose; mode: 'live' | 'test'; status: string; language: VoiceLanguage;
  contact_id: string | null; contact_name: string | null; order_number: string | null; outcome: VoiceOutcome | null; summary: string | null;
  skip_reason: string | null; duration: number | null; charge_inr: string | null; scheduled_for: Date; created_at: Date;
}
const toSummary = (r: SessionListRaw): VoiceSessionSummary => ({
  id: r.id,
  direction: r.direction,
  purpose: r.purpose,
  mode: r.mode,
  status: r.status,
  language: r.language,
  contactId: r.contact_id,
  contactName: r.contact_name,
  orderNumber: r.order_number,
  outcome: r.outcome,
  summary: r.summary,
  skipReason: r.skip_reason,
  durationSeconds: r.duration,
  chargeInr: r.charge_inr === null ? null : Number(r.charge_inr),
  scheduledFor: r.scheduled_for,
  createdAt: r.created_at,
});

export interface VoiceAgentOverview {
  settings: VoiceAgentSettings;
  updatedAt: Date | null;
  calling: { connected: boolean; enabled: boolean; sandbox: boolean };
  last30: {
    calls: number;
    /** Calls that connected (either direction). */
    answered: number;
    /** Calls the agent placed (outbound) that ended. */
    placed: number;
    /** Customer calls the agent answered (inbound). */
    answeredCustomer: number;
    minutes: number;
    chargeInr: number;
    handovers: number;
    confirmed: number;
  };
  /** Calls the agent placed since local midnight; this is what the daily cap counts. */
  today: number;
  /** Customer calls the agent answered since local midnight (never capped). */
  answeredToday: number;
  queued: number;
  recent: VoiceSessionSummary[];
}

export async function voiceAgentOverview(pool: Pool, actor: Actor): Promise<VoiceAgentOverview> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const { settings, updatedAt } = await settingsIn(db);
    const acc = { rows: [await callingAccountRow(db)].filter((x) => x !== null) };
    const s = await db.query<{ calls: number; answered: number; placed: number; answered_customer: number; secs: string | null; charge: string | null; handovers: number; confirmed: number; today: number; answered_today: number; queued: number }>(
      `select count(*) filter (where status in ('ended', 'failed') and created_at > now() - interval '30 days')::int calls,
              count(*) filter (where answered_at is not null and created_at > now() - interval '30 days')::int answered,
              count(*) filter (where direction = 'outbound' and status in ('ended', 'failed') and created_at > now() - interval '30 days')::int placed,
              count(*) filter (where direction = 'inbound' and status in ('ended', 'failed') and created_at > now() - interval '30 days')::int answered_customer,
              sum(billed_seconds) filter (where created_at > now() - interval '30 days')::text secs,
              sum(charge_inr) filter (where created_at > now() - interval '30 days')::text charge,
              count(*) filter (where outcome = 'handover' and created_at > now() - interval '30 days')::int handovers,
              count(*) filter (where outcome = 'confirmed' and created_at > now() - interval '30 days')::int confirmed,
              count(*) filter (where direction = 'outbound' and status in ('dialing', 'live', 'ended', 'failed')
                                 and created_at >= (date_trunc('day', now() at time zone $1) at time zone $1))::int today,
              count(*) filter (where direction = 'inbound' and status in ('dialing', 'live', 'ended', 'failed')
                                 and created_at >= (date_trunc('day', now() at time zone $1) at time zone $1))::int answered_today,
              count(*) filter (where status = 'queued')::int queued
         from voice_sessions where mode = 'live'`,
      [settings.timezone],
    );
    const recent = await db.query<SessionListRaw>(`${SESSION_LIST_SQL} where v.mode = 'live' order by v.created_at desc limit 25`);
    const x = s.rows[0]!;
    return {
      settings,
      updatedAt,
      calling: { connected: Boolean(acc.rows[0]), enabled: Boolean(acc.rows[0]?.calling_enabled), sandbox: acc.rows[0]?.provider === 'sandbox' },
      last30: {
        calls: x.calls,
        answered: x.answered,
        placed: x.placed,
        answeredCustomer: x.answered_customer,
        minutes: Math.round((Number(x.secs ?? 0) / 60) * 10) / 10,
        chargeInr: Math.round(Number(x.charge ?? 0) * 100) / 100,
        handovers: x.handovers,
        confirmed: x.confirmed,
      },
      today: x.today,
      answeredToday: x.answered_today,
      queued: x.queued,
      recent: recent.rows.map(toSummary),
    };
  });
}

export interface VoiceSessionDetail extends VoiceSessionSummary {
  /** Hidden from roles that cannot read customer details. */
  transcript: TranscriptLine[] | null;
  handoverReason: string | null;
  recording: boolean;
}

export async function voiceSessionDetail(pool: Pool, actor: Actor, sessionId: string): Promise<VoiceSessionDetail> {
  assertCan(actor.role, 'timeline.read');
  if (!isUuid(sessionId)) throw new VoiceAgentError('not_found', 'Call not found.');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<SessionListRaw & { transcript: TranscriptLine[]; handover_reason: string | null; recording: boolean }>(
      `${SESSION_LIST_SQL.replace('v.created_at\n', 'v.created_at, v.transcript, v.handover_reason, v.recording\n')} where v.id = $1`,
      [sessionId],
    );
    const row = r.rows[0];
    if (!row) throw new VoiceAgentError('not_found', 'Call not found.');
    return {
      ...toSummary(row),
      transcript: can(actor.role, 'contacts.read_pii') ? row.transcript : null,
      handoverReason: row.handover_reason,
      recording: row.recording,
    };
  });
}

// ---------------------------------------------------------------------------
// Context for one turn
// ---------------------------------------------------------------------------
interface SessionRow {
  id: string;
  call_id: string | null;
  contact_id: string | null;
  order_id: string | null;
  checkout_id: string | null;
  direction: 'inbound' | 'outbound';
  purpose: VoiceSessionPurpose;
  mode: 'live' | 'test';
  status: string;
  language: VoiceLanguage;
  pipeline: string;
  external_session_id: string | null;
  issue: string | null;
  state: unknown;
  transcript: TranscriptLine[];
  turns: number;
  attempt: number;
  dedupe_key: string | null;
  recording: boolean;
  end_requested: boolean;
  answered_at: Date | null;
  ended_at: Date | null;
  created_at: Date;
  updated_at: Date;
  created_by: string | null;
}
const SESSION_COLS = `id, call_id, contact_id, order_id, checkout_id, direction, purpose, mode, status, language, pipeline, external_session_id,
  issue, state, transcript, turns, attempt, dedupe_key, recording, end_requested, answered_at, ended_at, created_at, updated_at, created_by`;

const rupees = (v: string | number) => `${Math.round(Number(v)).toLocaleString('en-IN')} rupees`;
const orderName = (n: string | null) => (n ? (n.startsWith('#') ? n : `#${n}`) : 'your order');

/** A made-up order for browser test calls that need one. */
const TEST_ORDER: VoiceOrderFacts = {
  id: '00000000-0000-0000-0000-000000000000',
  number: '#TEST-1042',
  total: '1,299 rupees',
  payment: 'cod',
  status: 'waiting for COD confirmation',
  codOpen: true,
  shipped: false,
};

async function orderFacts(db: Queryable, where: string, params: unknown[]): Promise<VoiceOrderFacts[]> {
  const r = await db.query<{
    id: string; order_number: string | null; total: string; payment_method: string; cod_status: string; cancelled_at: Date | null;
    fulfillment_status: string | null; shipment_status: string | null; returned_at: Date | null;
  }>(
    `select o.id, o.order_number, o.total::text, o.payment_method::text, o.cod_status::text, o.cancelled_at, o.fulfillment_status,
            f.shipment_status, o.returned_at
       from orders o
       left join lateral (select shipment_status from fulfillments where order_id = o.id order by created_at desc limit 1) f on true
      where ${where}`,
    params,
  );
  return r.rows.map((o) => {
    const codOpen = o.payment_method === 'cod' && !o.cancelled_at && ['pending_confirmation', 'unconfirmed_timeout'].includes(o.cod_status);
    const shipped = Boolean(o.shipment_status) || o.fulfillment_status === 'fulfilled';
    const status = o.cancelled_at || o.cod_status === 'cancelled'
      ? 'cancelled'
      : o.returned_at
        ? 'returned to us'
        : o.shipment_status
          ? o.shipment_status.replace(/_/g, ' ').toLowerCase()
          : codOpen
            ? 'waiting for COD confirmation'
            : o.cod_status === 'confirmed'
              ? 'confirmed, being packed'
              : 'placed, being packed';
    return { id: o.id, number: orderName(o.order_number), total: rupees(o.total), payment: o.payment_method, status, codOpen, shipped };
  });
}

interface TurnInputs {
  brand: string;
  settings: VoiceAgentSettings;
  firstName: string | null;
  order: VoiceOrderFacts | null;
  otherOrders: VoiceOrderFacts[];
  memories: string[];
  knowledge: { title: string; content: string }[];
}

async function turnInputs(db: Queryable, workspaceId: string, s: SessionRow): Promise<TurnInputs> {
  const [{ settings }, brand, contact, kb] = await Promise.all([
    settingsIn(db),
    db.query<{ name: string }>(`select name from workspaces where id = $1`, [workspaceId]),
    s.contact_id
      ? db.query<{ first_name: string | null }>(`select first_name from contacts where id = $1 and deleted_at is null`, [s.contact_id])
      : Promise.resolve({ rows: [] as { first_name: string | null }[] }),
    db.query<{ title: string; content: string }>(`select title, content from ai_knowledge where enabled order by updated_at desc limit 200`),
  ]);
  let order: VoiceOrderFacts | null = null;
  let otherOrders: VoiceOrderFacts[] = [];
  let memories: string[] = [];
  if (s.order_id) order = (await orderFacts(db, 'o.id = $1', [s.order_id]))[0] ?? null;
  else if (s.mode === 'test' && VOICE_PURPOSE_INFO[s.purpose].needsOrder) order = TEST_ORDER;
  if (s.contact_id) {
    otherOrders = (await orderFacts(db, `o.contact_id = $1 and o.id is distinct from $2 order by o.placed_at desc limit 3`, [s.contact_id, s.order_id])) ?? [];
    memories = (await db.query<{ fact: string }>(`select fact from contact_memories where contact_id = $1 order by created_at`, [s.contact_id])).rows.map((m) => m.fact);
  }
  return {
    brand: brand.rows[0]?.name ?? 'our store',
    settings,
    firstName: contact.rows[0]?.first_name ?? null,
    order,
    otherOrders,
    memories,
    knowledge: kb.rows,
  };
}

function lineFacts(t: TurnInputs, s: Pick<SessionRow, 'recording' | 'issue'>): LineFacts {
  return {
    brand: t.brand,
    agentName: t.settings.persona.name,
    firstName: t.firstName,
    orderNumber: t.order?.number ?? null,
    orderTotal: t.order?.total ?? null,
    issue: s.issue,
    recording: s.recording,
  };
}

const line = (from: TranscriptLine['from'], text: string, language?: VoiceLanguage): TranscriptLine => ({
  from,
  text: text.slice(0, 1000),
  at: new Date().toISOString(),
  ...(language ? { language } : {}),
});

const capTranscript = (t: TranscriptLine[]) => t.slice(-VOICE_LIMITS.transcriptLines);

// ---------------------------------------------------------------------------
// Actions the agent carries out (live calls only)
// ---------------------------------------------------------------------------
async function systemAudit(db: Queryable, workspaceId: string, action: string, targetType: string, targetId: string | null, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'system', null, 'AI voice agent', $2, $3, $4, $5)`,
    [workspaceId, action, targetType, targetId, after],
  );
}

async function notifyRoles(db: Queryable, workspaceId: string, type: string, roles: readonly WorkspaceRole[], payload: Record<string, unknown>) {
  await db.query(
    `insert into notifications (workspace_id, user_id, type, payload)
     select workspace_id, user_id, $2, $3 from workspace_members where workspace_id = $1 and status = 'active' and role::text = any($4::text[])`,
    [workspaceId, type, payload, roles],
  );
}

async function addNote(db: Queryable, workspaceId: string, contactId: string | null, body: string) {
  if (!contactId) return;
  await db.query(`insert into conversation_notes (workspace_id, contact_id, author_id, body) values ($1, $2, null, $3)`, [workspaceId, contactId, body.slice(0, 2000)]);
}

async function executeAction(db: Queryable, workspaceId: string, s: SessionRow, a: ExecAction): Promise<boolean> {
  if (!a.orderId || !isUuid(a.orderId)) return false;
  const o = await db.query<{ order_number: string | null; cod_status: string; cancelled: boolean; payment_method: string; contact_id: string | null }>(
    `select order_number, cod_status::text, cancelled_at is not null as cancelled, payment_method::text, contact_id from orders where id = $1 for update`,
    [a.orderId],
  );
  const order = o.rows[0];
  if (!order || order.cancelled) return false;
  const codOpen = order.payment_method === 'cod' && ['pending_confirmation', 'unconfirmed_timeout'].includes(order.cod_status);
  const name = orderName(order.order_number);
  const meta = { order_number: order.order_number, voice_session_id: s.id };
  switch (a.type) {
    case 'confirm_cod':
    case 'cancel_cod': {
      if (!codOpen) return false;
      const confirm = a.type === 'confirm_cod';
      await db.query(
        `update orders set cod_status = $2::cod_status,
                tags = (select coalesce(array_agg(distinct t order by t), '{}') from unnest(tags || array[$3]::text[]) t)
          where id = $1`,
        [a.orderId, confirm ? 'confirmed' : 'cancelled', confirm ? 'cod_confirmed' : 'cod_cancelled'],
      );
      await db.query(
        `insert into cod_confirmations (workspace_id, order_id, contact_id, state, actor) values ($1, $2, $3, $4::cod_confirmation_state, 'contact')
         on conflict (workspace_id, order_id) do update set state = excluded.state, actor = 'contact', actor_id = null, state_changed_at = now()`,
        [workspaceId, a.orderId, order.contact_id, confirm ? 'confirmed' : 'cancel_requested'],
      );
      await stopJourney(db, a.orderId);
      await systemAudit(db, workspaceId, confirm ? 'voice_agent.cod_confirmed' : 'voice_agent.cod_cancelled', 'orders', a.orderId, meta);
      if (!confirm) {
        await addNote(db, workspaceId, s.contact_id, `AI voice call: the customer asked to cancel ${name}. Cancel it in your store.`);
        await notifyRoles(db, workspaceId, 'voice_handoff', COD_ROLES, { contact_id: s.contact_id, order_id: a.orderId, session_id: s.id, reason: `cancel ${name}` });
      }
      return true;
    }
    case 'update_address': {
      const address = (a.address ?? '').trim();
      if (!address) return false;
      if (codOpen)
        await db.query(
          `insert into cod_confirmations (workspace_id, order_id, contact_id, state, actor) values ($1, $2, $3, 'address_change_requested', 'contact')
           on conflict (workspace_id, order_id) do update set state = 'address_change_requested', actor = 'contact', actor_id = null, state_changed_at = now()`,
          [workspaceId, a.orderId, order.contact_id],
        );
      // The order's address lives in the store; the team updates it there (and with the courier).
      await addNote(db, workspaceId, s.contact_id, `AI voice call: new delivery address for ${name}: ${address}`);
      await notifyRoles(db, workspaceId, 'voice_handoff', COD_ROLES, { contact_id: s.contact_id, order_id: a.orderId, session_id: s.id, reason: `new address for ${name}` });
      await systemAudit(db, workspaceId, 'voice_agent.address_given', 'orders', a.orderId, meta);
      return true;
    }
    case 'request_reattempt': {
      await addNote(db, workspaceId, s.contact_id, `AI voice call: the customer wants another delivery try for ${name}. Ask the courier to re-attempt.`);
      await notifyRoles(db, workspaceId, 'voice_handoff', COD_ROLES, { contact_id: s.contact_id, order_id: a.orderId, session_id: s.id, reason: `re-attempt delivery of ${name}` });
      await systemAudit(db, workspaceId, 'voice_agent.reattempt_requested', 'orders', a.orderId, meta);
      return true;
    }
  }
}

async function handOver(db: Queryable, workspaceId: string, s: SessionRow, reason: string) {
  await addNote(db, workspaceId, s.contact_id, `AI voice call handed to the team: ${reason}. Call or message the customer back.`);
  if (s.contact_id) await autoAssignConversation(db, workspaceId, s.contact_id);
  await notifyRoles(db, workspaceId, 'voice_handoff', INBOX_ROLES, { contact_id: s.contact_id, session_id: s.id, reason });
}

// ---------------------------------------------------------------------------
// One turn
// ---------------------------------------------------------------------------
export interface VoiceTurnResult {
  say: string;
  language: VoiceLanguage;
  /** BCP-47 speech code for the pipeline (hi-IN …). */
  speechLanguage: string;
  end: boolean;
  /** Set on test calls, so the page can show what would have happened. */
  action?: string;
  handover?: string;
}

const ENDED: VoiceTurnResult = { say: '', language: 'en', speechLanguage: 'en-IN', end: true };

/**
 * What the agent says to one customer utterance (after speech-to-text). Rules first (payment
 * details, a person, yes/no to a pending question, the time limit), then the model, then the guard.
 */
async function voiceTurn(pool: Pool, deps: VoiceDeps, workspaceId: string, sessionId: string, text: string, onlyTest?: { userId: string }): Promise<VoiceTurnResult> {
  const heardText = String(text ?? '').slice(0, 1000);
  const now = deps.now?.() ?? new Date();
  const read = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<SessionRow>(`select ${SESSION_COLS} from voice_sessions where id = $1`, [sessionId]);
    const s = r.rows[0];
    if (!s || s.status !== 'live' || s.end_requested) return null;
    if (onlyTest && (s.mode !== 'test' || s.created_by !== onlyTest.userId)) return null;
    if (!onlyTest && s.mode !== 'live') return null;
    return { s, t: await turnInputs(db, workspaceId, s) };
  });
  if (!read) return ENDED;
  const { s, t } = read;
  const state = parseVoiceState(s.state);
  const ctx = {
    purpose: s.purpose,
    settings: t.settings,
    language: s.language,
    order: t.order,
    elapsedSeconds: Math.max(0, (now.getTime() - (s.answered_at ?? s.created_at).getTime()) / 1000),
    turns: s.turns,
    state,
  };
  let decision: TurnDecision | null = decideByRules(ctx, heardText);
  let usage = { input: 0, output: 0, cached: 0 };
  let model: string | null = null;
  if (!decision) {
    const transcript = [...s.transcript, line('customer', heardText)].map((x) => ({ from: x.from, text: x.text }));
    let out: ReturnType<typeof parseVoiceOutput>;
    try {
      const res = await deps.brain.respond({
        system: buildVoiceSystemPrompt({ brand: t.brand, settings: t.settings, knowledge: t.knowledge }),
        context: buildVoiceContext({
          purpose: s.purpose,
          firstName: t.firstName,
          language: s.language,
          order: t.order,
          otherOrders: t.otherOrders,
          memories: t.memories,
          issue: s.issue,
          secondsLeft: t.settings.maxCallSeconds - ctx.elapsedSeconds,
          pending: state.pending,
          moreKnowledge: [],
        }),
        transcript,
        facts: {
          purpose: s.purpose,
          language: s.language,
          brand: t.brand,
          agentName: t.settings.persona.name,
          orderNumber: t.order?.number ?? null,
          codOpen: Boolean(t.order?.codOpen),
          pending: state.pending?.type ?? null,
          knowledge: t.knowledge,
        },
      });
      usage = res.usage;
      model = res.model;
      out = parseVoiceOutput(res.output);
    } catch {
      out = null; // decideFromModel hands over politely
    }
    decision = decideFromModel(ctx, heardText, out);
  }
  const d = decision;
  const notes: TranscriptLine[] = [];
  let say = d.say;
  let action: string | undefined;
  if (d.execute) {
    const ok = s.mode === 'test' ? true : await withWorkspace(pool, sys(workspaceId), (db) => executeAction(db, workspaceId, s, d.execute!)).catch(() => false);
    action = `${d.execute.type}${ok ? '' : ' (failed)'}${s.mode === 'test' ? ' (test: nothing changed)' : ''}`;
    say = `${ok ? d.execute.sayOnSuccess : d.execute.sayOnFailure} ${say}`.trim();
    notes.push(line('system', `Action: ${action.replace(/_/g, ' ')}${d.execute.address ? ` (${d.execute.address})` : ''}`));
    if (!ok && s.mode === 'live') d.handover ??= { reason: `could not ${d.execute.type.replace(/_/g, ' ')}` };
  }
  if (d.note) notes.push(line('system', d.note));
  if (d.handover) notes.push(line('system', `Handed to the team: ${d.handover.reason}`));
  const done: VoiceState = { ...d.state, done: d.execute ? [...new Set([...d.state.done, d.execute.type])] : d.state.done };
  if (d.handover && !done.done.includes('handover')) done.done.push('handover');
  const saved = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const transcript = capTranscript([...s.transcript, line('customer', d.heard), ...notes, ...(say ? [line('agent', say, d.language)] : [])]);
    const u = await db.query(
      `update voice_sessions set state = $3, language = $4, transcript = $5, turns = turns + 1, end_requested = end_requested or $6,
              handover_reason = coalesce(handover_reason, $7), model = coalesce($8, model),
              input_tokens = input_tokens + $9, output_tokens = output_tokens + $10, cached_tokens = cached_tokens + $11, updated_at = now()
        where id = $1 and turns = $2 and status = 'live'`,
      [s.id, s.turns, done, d.language, JSON.stringify(transcript), d.end, d.handover?.reason?.slice(0, 200) ?? null, model, usage.input, usage.output, usage.cached],
    );
    if (!u.rowCount) return false;
    if (d.handover && s.mode === 'live') await handOver(db, workspaceId, s, d.handover.reason);
    return true;
  });
  // Another turn got in first (the pipeline retried): say nothing for this one.
  if (!saved) return { ...ENDED, end: false };
  return {
    say,
    language: d.language,
    speechLanguage: VOICE_LANGUAGE_INFO[d.language].speech,
    end: d.end,
    ...(action ? { action } : {}),
    ...(d.handover ? { handover: d.handover.reason } : {}),
  };
}

/** POST /api/voice/turn: one customer utterance from the pipeline. */
export async function handleVoiceTurn(pool: Pool, deps: VoiceDeps, token: string, text: string): Promise<VoiceTurnResult | null> {
  const t = readVoiceSessionToken(deps.secret, token);
  if (!t) return null;
  return voiceTurn(pool, deps, t.workspaceId, t.sessionId, text);
}

/** POST /api/voice/event: the pipeline reports the call connected, ended or failed. */
export async function handleVoiceEvent(
  pool: Pool,
  deps: Pick<VoiceDeps, 'secret'>,
  token: string,
  event: { type: string; durationSeconds?: number | null; reason?: string | null },
): Promise<boolean> {
  const t = readVoiceSessionToken(deps.secret, token);
  if (!t) return false;
  const duration = typeof event.durationSeconds === 'number' && Number.isFinite(event.durationSeconds) ? Math.max(0, Math.min(event.durationSeconds, 3600)) : null;
  return withWorkspace(pool, sys(t.workspaceId), async (db) => {
    if (event.type === 'answered') {
      const r = await db.query(`update voice_sessions set answered_at = coalesce(answered_at, now()), updated_at = now() where id = $1 and status in ('dialing', 'live')`, [t.sessionId]);
      return Boolean(r.rowCount);
    }
    if (event.type === 'ended' || event.type === 'error') {
      const r = await db.query(
        `update voice_sessions set status = case when $2 = 'error' and answered_at is null then 'failed' else 'ended' end,
                ended_at = coalesce(ended_at, now()),
                answered_at = coalesce(answered_at, case when $3::int > 0 then now() - make_interval(secs => $3::int) end),
                skip_reason = coalesce(skip_reason, $4), updated_at = now()
          where id = $1 and status in ('dialing', 'live')`,
        [t.sessionId, event.type, duration ?? 0, event.type === 'error' ? (event.reason ?? 'The voice pipeline reported an error.').slice(0, 200) : null],
      );
      return Boolean(r.rowCount);
    }
    return false;
  });
}

// ---------------------------------------------------------------------------
// Worker: pick up, dial, relay, hang up, close
// ---------------------------------------------------------------------------
export interface VoiceRunSummary {
  pickedUp: number;
  dialled: number;
  skipped: number;
  finalized: number;
  errors: number;
}

const tokenFor = (deps: VoiceDeps, ws: string, id: string) => voiceSessionToken(deps.secret, ws, id);
const urls = (deps: VoiceDeps) => {
  const base = deps.baseUrl.replace(/\/+$/, '');
  return { turnUrl: `${base}/api/voice/turn`, eventUrl: `${base}/api/voice/event` };
};

/** What Meta says before recording (≤250 chars), in the call's language. */
function recordingPurpose(brand: string, lang: VoiceLanguage): string {
  const core = lang === 'hi' || lang === 'hinglish' ? lang : 'en';
  const text = {
    en: `${brand} records this call for quality and to keep a record of your order.`,
    hi: `${brand} गुणवत्ता और आपके ऑर्डर के रिकॉर्ड के लिए यह कॉल रिकॉर्ड करता है।`,
    hinglish: `${brand} quality aur aapke order ke record ke liye yeh call record karta hai.`,
  }[core];
  return text.slice(0, 250);
}

async function walletOk(db: Queryable): Promise<boolean> {
  const r = await db.query<{ b: string | null }>(`select coalesce(sum(amount), 0)::text b from wallet_ledger`);
  return Number(r.rows[0]?.b ?? 0) > 0;
}

/** Calls the agent PLACED since local midnight. Customer calls it answered are not counted. */
async function callsPlacedToday(db: Queryable, tz: string): Promise<number> {
  const r = await db.query<{ n: number }>(
    `select count(*)::int n from voice_sessions
      where mode = 'live' and direction = 'outbound' and status in ('dialing', 'live', 'ended', 'failed')
        and created_at >= (date_trunc('day', now() at time zone $1) at time zone $1)`,
    [tz],
  );
  return r.rows[0]?.n ?? 0;
}

async function callingAccountRow(db: Queryable) {
  const r = await db.query<{ id: string; provider: string; calling_enabled: boolean | null }>(
    `select id, provider, calling_status = 'on' as calling_enabled from channel_accounts
      where channel = 'whatsapp' and status <> 'disconnected' and provider in ('sandbox', 'meta_cloud')
      order by (status = 'active') desc, (calling_status = 'on') desc, created_at limit 1`,
  );
  return r.rows[0] ?? null;
}

async function adapter(pool: Pool, deps: VoiceDeps, workspaceId: string, accountId: string) {
  const a = await sendAccount(pool, deps.vault, workspaceId, accountId);
  if (!a) throw new Error('no WhatsApp account');
  return { provider: deps.providers(a.provider), ctx: metaAccountContext(workspaceId, a), pipeline: deps.pipelineFor(a.provider), sandbox: a.provider === 'sandbox' };
}

async function pickUpInbound(pool: Pool, deps: VoiceDeps, workspaceId: string, settings: VoiceAgentSettings, now: Date, sum: VoiceRunSummary) {
  const ringing = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ id: string; contact_id: string | null; channel_account_id: string; external_call_id: string; offer_sdp: string; ringing_at: Date }>(
      `select k.id, k.contact_id, k.channel_account_id, k.external_call_id, k.offer_sdp, k.ringing_at from calls k
        where k.direction = 'inbound' and k.status = 'ringing' and k.agent_id is null and k.offer_sdp is not null
          and k.ringing_at > now() - interval '55 seconds'
          and not exists (select 1 from voice_sessions v where v.call_id = k.id)
        order by k.ringing_at limit 5`,
    );
    if (!r.rows.length) return { calls: [], wallet: false };
    return { calls: r.rows, wallet: await walletOk(db) };
  });
  if (!ringing.calls.length) return;
  const due = ringing.calls.filter((c) => inboundPickup(settings, { now, ringingSeconds: (now.getTime() - c.ringing_at.getTime()) / 1000 }) === 'now');
  if (!due.length) return;
  if ((await workspaceSendStanding(pool, workspaceId)) === 'paused' || !ringing.wallet) return;
  // Answering a customer is never blocked by the daily cap: that cap is for calls the agent places.
  for (const c of due) {
    let sessionId: string | null = null;
    let externalId: string | null = null;
    let pipeline: VoicePipeline | null = null;
    try {
      const { provider, ctx, pipeline: p } = await adapter(pool, deps, workspaceId, c.channel_account_id);
      pipeline = p;
      // Prepare the session (and its opening line) before claiming the call, so a teammate can
      // still pick up while the pipeline starts.
      const prep = await withWorkspace(pool, sys(workspaceId), async (db) => {
        const order = c.contact_id
          ? (await db.query<{ id: string }>(
              `select id from orders where contact_id = $1 and cancelled_at is null and placed_at > now() - interval '30 days'
                order by (payment_method = 'cod' and cod_status = 'pending_confirmation') desc, placed_at desc limit 1`,
              [c.contact_id],
            )).rows[0]?.id ?? null
          : null;
        const ins = await db.query<SessionRow>(
          `insert into voice_sessions (workspace_id, call_id, contact_id, order_id, direction, purpose, mode, status, language, pipeline, recording)
           values ($1, $2, $3, $4, 'inbound', 'inbound', 'live', 'dialing', $5, $6, $7) returning ${SESSION_COLS}`,
          [workspaceId, c.id, c.contact_id, order, settings.language.default, p.name, settings.recording],
        );
        const s = ins.rows[0]!;
        const t = await turnInputs(db, workspaceId, s);
        return { s, t, opening: openingLine(s.language, 'inbound', lineFacts(t, s)) };
      });
      sessionId = prep.s.id;
      const started = await p.startSession({
        sessionId,
        direction: 'inbound',
        offerSdp: c.offer_sdp,
        language: VOICE_LANGUAGE_INFO[prep.s.language].speech,
        voice: settings.voice,
        openingLine: prep.opening,
        ...urls(deps),
        token: tokenFor(deps, workspaceId, sessionId),
        maxSeconds: settings.maxCallSeconds,
      });
      externalId = started.externalId;
      const answer = normaliseSdp(started.answerSdp ?? '');
      if (validateSdp(answer, 'answer').length) throw new Error('pipeline gave an unusable SDP answer');
      const claimed = await withWorkspace(pool, sys(workspaceId), async (db) => {
        const r = await db.query(
          `update calls set status = 'answered', handled_by = 'ai', voice_session_id = $2, answered_at = now(), answer_sdp = $3, updated_at = now()
            where id = $1 and status = 'ringing' and agent_id is null`,
          [c.id, sessionId, answer],
        );
        if (!r.rowCount) {
          await db.query(`update voice_sessions set status = 'cancelled', skip_reason = 'A teammate answered first.', finalized_at = now(), updated_at = now() where id = $1`, [sessionId]);
          return false;
        }
        await db.query(
          `update voice_sessions set status = 'live', external_session_id = $2, answered_at = now(), transcript = $3, updated_at = now() where id = $1`,
          [sessionId, externalId, JSON.stringify([line('agent', prep.opening, prep.s.language)])],
        );
        return true;
      });
      if (!claimed) {
        await p.endSession(externalId).catch(() => undefined);
        continue;
      }
      if (!provider.callAction) throw new Error('This number cannot take calls.');
      await provider.callAction(ctx, {
        callId: c.external_call_id,
        action: 'accept',
        sdp: answer,
        ...(settings.recording ? { recording: { purpose: recordingPurpose(prep.t.brand, prep.s.language), language: VOICE_LANGUAGE_INFO[prep.s.language].recordingLocale } } : {}),
      });
      sum.pickedUp++;
    } catch (err) {
      sum.errors++;
      if (externalId && pipeline) await pipeline.endSession(externalId).catch(() => undefined);
      if (sessionId)
        await withWorkspace(pool, sys(workspaceId), async (db) => {
          await db.query(
            `update voice_sessions set status = 'failed', ended_at = now(), skip_reason = $2, updated_at = now() where id = $1 and status in ('dialing', 'live')`,
            [sessionId, (err instanceof Error ? err.message : 'Could not answer the call.').slice(0, 200)],
          );
          // Give the call back to the team if we had claimed it.
          await db.query(
            `update calls set status = 'failed', ended_at = now(), end_reason = 'The AI agent could not connect.', offer_sdp = null, answer_sdp = null, updated_at = now()
              where id = $1 and handled_by = 'ai' and status = 'answered'`,
            [c.id],
          );
        });
    }
  }
}

interface OutboundFacts {
  phone: string | null;
  contactLive: boolean;
  transactionalOptedOut: boolean;
  permission: { status: 'no_permission' | 'temporary' | 'permanent'; source: string | null };
  marketingConsent: string;
  heldOut: boolean;
  liveCall: boolean;
  stillRelevant: boolean;
  attemptsSoFar: number;
}

async function outboundFacts(db: Queryable, s: SessionRow): Promise<OutboundFacts> {
  const c = s.contact_id
    ? (await db.query<{ phone_e164: string | null; deleted: boolean }>(`select phone_e164, deleted_at is not null as deleted from contacts where id = $1`, [s.contact_id])).rows[0]
    : undefined;
  const cons = s.contact_id
    ? (await db.query<{ purpose: string; status: string; expired: boolean }>(
        `select purpose::text, status::text, (expires_at is not null and expires_at <= now()) as expired from consents where contact_id = $1 and channel = 'whatsapp'`,
        [s.contact_id],
      )).rows
    : [];
  const perm = s.contact_id
    ? (await db.query<{ status: OutboundFacts['permission']['status']; expires_at: Date | null; source: string | null }>(
        `select status, expires_at, source from call_permissions where contact_id = $1`,
        [s.contact_id],
      )).rows[0]
    : undefined;
  const permission: OutboundFacts['permission'] =
    !perm || (perm.status === 'temporary' && (!perm.expires_at || perm.expires_at.getTime() <= Date.now()))
      ? { status: 'no_permission', source: null }
      : { status: perm.status, source: perm.source };
  const mk = cons.find((x) => x.purpose === 'marketing');
  const live = s.contact_id
    ? Boolean((await db.query(`select 1 from calls where contact_id = $1 and status in ('ringing', 'answered') limit 1`, [s.contact_id])).rowCount)
    : false;
  let stillRelevant = false;
  if (s.purpose === 'abandoned_cart') {
    stillRelevant = s.checkout_id
      ? Boolean((await db.query(`select 1 from checkouts where id = $1 and status = 'abandoned'`, [s.checkout_id])).rowCount)
      : false;
  } else if (s.order_id) {
    const o = (await db.query<{ cod_status: string; cancelled: boolean; returned: boolean; payment_method: string }>(
      `select cod_status::text, cancelled_at is not null as cancelled, returned_at is not null as returned, payment_method::text from orders where id = $1`,
      [s.order_id],
    )).rows[0];
    stillRelevant = Boolean(o) && !o!.cancelled && !o!.returned &&
      (s.purpose !== 'cod_confirmation' || (o!.payment_method === 'cod' && o!.cod_status === 'pending_confirmation'));
  }
  const ref = s.purpose === 'abandoned_cart' ? s.checkout_id : s.order_id;
  const attempts = ref
    ? (await db.query<{ n: number }>(
        `select count(*)::int n from voice_sessions where id <> $1 and mode = 'live' and purpose = $2
           and coalesce(order_id, checkout_id) = $3 and status in ('dialing', 'live', 'ended', 'failed')`,
        [s.id, s.purpose, ref],
      )).rows[0]!.n
    : 0;
  return {
    phone: c?.phone_e164 ?? null,
    contactLive: Boolean(c) && !c!.deleted,
    transactionalOptedOut: cons.some((x) => x.purpose === 'transactional' && x.status === 'withdrawn'),
    permission,
    marketingConsent: mk && !mk.expired ? mk.status : 'unknown',
    heldOut: s.contact_id && s.purpose === 'abandoned_cart' ? await marketingHeldOut(db, s.contact_id) : false,
    liveCall: live,
    stillRelevant,
    attemptsSoFar: attempts,
  };
}

async function dialQueued(pool: Pool, deps: VoiceDeps, workspaceId: string, settings: VoiceAgentSettings, now: Date, sum: VoiceRunSummary) {
  const standing = await workspaceSendStanding(pool, workspaceId);
  const work = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const q = await db.query<SessionRow>(
      `select ${SESSION_COLS} from voice_sessions where mode = 'live' and status = 'queued' and scheduled_for <= now() order by scheduled_for limit 10`,
    );
    if (!q.rows.length) return null;
    const acc = await callingAccountRow(db);
    const policies = await messagingPolicies(db);
    const wallet = await walletOk(db);
    let today = await callsPlacedToday(db, settings.timezone);
    const ready: SessionRow[] = [];
    for (const s of q.rows) {
      const f = await outboundFacts(db, s);
      const block: OutboundBlock | null = outboundBlock({
        settings,
        purpose: s.purpose as VoicePurpose,
        now,
        callingOn: Boolean(acc?.calling_enabled),
        standing,
        walletOk: wallet,
        quietHours: policies.quiet,
        todayCount: today,
        ...f,
      });
      if (!block) {
        ready.push(s);
        today++;
        continue;
      }
      if (outboundBlockIsTemporary(block)) {
        // Try again later; give up after a day.
        if (now.getTime() - s.created_at.getTime() > 24 * 3_600_000)
          await db.query(`update voice_sessions set status = 'skipped', skip_reason = $2, finalized_at = now(), updated_at = now() where id = $1`, [s.id, block]);
        else await db.query(`update voice_sessions set scheduled_for = now() + interval '20 minutes', skip_reason = $2, updated_at = now() where id = $1`, [s.id, block]);
      } else {
        await db.query(`update voice_sessions set status = 'skipped', skip_reason = $2, finalized_at = now(), updated_at = now() where id = $1`, [s.id, block]);
        sum.skipped++;
      }
    }
    return acc ? { ready, accountId: acc.id } : null;
  });
  if (!work?.ready.length) return;
  for (const s of work.ready) {
    let externalId: string | null = null;
    let pipeline: VoicePipeline | null = null;
    try {
      const { provider, ctx, pipeline: p } = await adapter(pool, deps, workspaceId, work.accountId);
      pipeline = p;
      const prep = await withWorkspace(pool, sys(workspaceId), async (db) => {
        // Claim the queued row so a second worker cannot dial it too.
        const r = await db.query(`update voice_sessions set status = 'dialing', pipeline = $2, recording = $3, updated_at = now() where id = $1 and status = 'queued'`, [s.id, p.name, settings.recording]);
        if (!r.rowCount) return null;
        const t = await turnInputs(db, workspaceId, s);
        const phone = (await db.query<{ phone_e164: string }>(`select phone_e164 from contacts where id = $1`, [s.contact_id])).rows[0]?.phone_e164;
        return { t, phone, opening: openingLine(s.language, s.purpose, lineFacts(t, { ...s, recording: settings.recording })) };
      });
      if (!prep?.phone) continue;
      const started = await p.startSession({
        sessionId: s.id,
        direction: 'outbound',
        language: VOICE_LANGUAGE_INFO[s.language].speech,
        voice: settings.voice,
        openingLine: prep.opening,
        ...urls(deps),
        token: tokenFor(deps, workspaceId, s.id),
        maxSeconds: settings.maxCallSeconds,
      });
      externalId = started.externalId;
      const offer = normaliseSdp(started.offerSdp ?? '');
      if (validateSdp(offer, 'offer').length) throw new Error('pipeline gave an unusable SDP offer');
      // Store the call first: Meta's webhooks for it can arrive before its API reply (as in startCall).
      const callId = await withWorkspace(pool, sys(workspaceId), async (db) => {
        const r = await db.query<{ id: string }>(
          `insert into calls (workspace_id, channel_account_id, contact_id, external_call_id, direction, status, offer_sdp, handled_by, voice_session_id)
           values ($1, $2, $3, $4, 'outbound', 'ringing', $5, 'ai', $6) returning id`,
          [workspaceId, work.accountId, s.contact_id, `pending.${randomUUID()}`, offer, s.id],
        );
        await db.query(
          `update voice_sessions set call_id = $2, external_session_id = $3, transcript = $4, updated_at = now() where id = $1`,
          [s.id, r.rows[0]!.id, externalId, JSON.stringify([line('agent', prep.opening, s.language)])],
        );
        return r.rows[0]!.id;
      });
      if (!provider.startCall) throw new Error('This number cannot make calls.');
      const placed = await provider.startCall(ctx, {
        to: prep.phone,
        sdp: offer,
        opaque: `voice:${s.id}`,
        ...(settings.recording ? { recording: { purpose: recordingPurpose(prep.t.brand, s.language), language: VOICE_LANGUAGE_INFO[s.language].recordingLocale } } : {}),
      });
      await withWorkspace(pool, sys(workspaceId), (db) => db.query(`update calls set external_call_id = $2, updated_at = now() where id = $1`, [callId, placed.callId.slice(0, 200)]));
      sum.dialled++;
    } catch (err) {
      sum.errors++;
      if (externalId && pipeline) await pipeline.endSession(externalId).catch(() => undefined);
      const msg = (err instanceof Error ? err.message : 'Could not place the call.').slice(0, 200);
      await withWorkspace(pool, sys(workspaceId), async (db) => {
        await db.query(`update voice_sessions set status = 'failed', ended_at = now(), skip_reason = $2, updated_at = now() where id = $1 and status = 'dialing'`, [s.id, msg]);
        await db.query(
          `update calls set status = 'failed', ended_at = now(), end_reason = $2, offer_sdp = null, updated_at = now() where voice_session_id = $1 and status = 'ringing'`,
          [s.id, msg],
        );
      });
    }
  }
}

/** Relay Meta's SDP answer, hang up finished or over-time calls, and mark ended sessions. */
async function tendLive(pool: Pool, deps: VoiceDeps, workspaceId: string, settings: VoiceAgentSettings, sum: VoiceRunSummary) {
  const rows = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<SessionRow & { call_status: string | null; answer_sdp: string | null; call_answered_at: Date | null; call_ended_at: Date | null; external_call_id: string | null; channel_account_id: string | null }>(
      `select ${SESSION_COLS.split(',').map((c) => `v.${c.trim()}`).join(', ')}, k.status as call_status, k.answer_sdp, k.answered_at as call_answered_at,
              k.ended_at as call_ended_at, k.external_call_id, k.channel_account_id
         from voice_sessions v left join calls k on k.id = v.call_id
        where v.mode = 'live' and v.status in ('dialing', 'live')`,
    );
    return r.rows;
  });
  for (const s of rows) {
    try {
      const callOver = !s.call_id || ['completed', 'missed', 'rejected', 'failed', 'cancelled'].includes(s.call_status ?? 'cancelled');
      if (callOver) {
        await withWorkspace(pool, sys(workspaceId), (db) =>
          db.query(
            `update voice_sessions set status = case when $2::timestamptz is null and direction = 'outbound' and $3 = 'failed' then 'failed' else 'ended' end,
                    answered_at = coalesce(answered_at, $2), ended_at = coalesce(ended_at, $4, now()), updated_at = now()
              where id = $1 and status in ('dialing', 'live')`,
            [s.id, s.call_answered_at, s.call_status, s.call_ended_at],
          ),
        );
        if (s.external_session_id) await deps.pipelineFor(s.pipeline).endSession(s.external_session_id).catch(() => undefined);
        continue;
      }
      if (s.status === 'dialing' && s.direction === 'outbound' && s.answer_sdp && s.external_session_id) {
        await deps.pipelineFor(s.pipeline).acceptAnswer(s.external_session_id, s.answer_sdp);
        await withWorkspace(pool, sys(workspaceId), (db) =>
          db.query(`update voice_sessions set status = 'live', answered_at = coalesce(answered_at, $2, now()), updated_at = now() where id = $1 and status = 'dialing'`, [s.id, s.call_answered_at]),
        );
        continue;
      }
      // Hang up: the agent said goodbye (give it time to finish speaking) or the call ran over time.
      const since = (Date.now() - (s.answered_at ?? s.created_at).getTime()) / 1000;
      const goodbyeSaid = s.end_requested && Date.now() - s.updated_at.getTime() > 12_000;
      if (s.status === 'live' && (goodbyeSaid || since > settings.maxCallSeconds + 20) && s.external_call_id && s.channel_account_id) {
        const { provider, ctx } = await adapter(pool, deps, workspaceId, s.channel_account_id);
        await provider.callAction?.(ctx, { callId: s.external_call_id, action: 'terminate' }).catch(() => undefined);
        if (s.external_session_id) await deps.pipelineFor(s.pipeline).endSession(s.external_session_id).catch(() => undefined);
        await withWorkspace(pool, sys(workspaceId), async (db) => {
          await db.query(
            `update calls set status = 'completed', ended_at = coalesce(ended_at, now()),
                    duration_seconds = coalesce(duration_seconds, greatest(0, extract(epoch from now() - answered_at))::int),
                    end_reason = coalesce(end_reason, 'Ended by the AI agent.'), offer_sdp = null, answer_sdp = null, updated_at = now()
              where id = $1 and status in ('ringing', 'answered')`,
            [s.call_id],
          );
          await db.query(`update voice_sessions set status = 'ended', ended_at = coalesce(ended_at, now()), updated_at = now() where id = $1 and status = 'live'`, [s.id]);
        });
      }
    } catch {
      sum.errors++;
    }
  }
}

/** Close finished conversations: outcome and summary on the call, wallet charge, a retry if nobody answered. */
async function finalize(pool: Pool, deps: VoiceDeps, workspaceId: string, settings: VoiceAgentSettings, sum: VoiceRunSummary) {
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<SessionRow & { call_duration: number | null; call_status: string | null; order_number: string | null; handover_reason: string | null }>(
      `select ${SESSION_COLS.split(',').map((c) => `v.${c.trim()}`).join(', ')}, k.duration_seconds as call_duration, k.status as call_status, o.order_number, v.handover_reason
         from voice_sessions v left join calls k on k.id = v.call_id left join orders o on o.id = v.order_id
        where v.mode = 'live' and v.status in ('ended', 'failed') and v.finalized_at is null
        order by v.ended_at nulls first limit 50
        for update of v skip locked`,
    );
    for (const s of r.rows) {
      const state = parseVoiceState(s.state);
      const answered = Boolean(s.answered_at);
      const duration = answered
        ? (s.call_duration ?? Math.max(0, Math.round(((s.ended_at ?? new Date()).getTime() - s.answered_at!.getTime()) / 1000)))
        : 0;
      const customerTurns = s.transcript.filter((x) => x.from === 'customer').length;
      const outcome = voiceOutcome({
        done: state.done,
        handover: state.done.includes('handover'),
        answered,
        customerTurns,
        failed: s.status === 'failed' && !answered && s.call_status !== 'missed',
        declined: s.call_status === 'rejected',
      });
      const addressLine = [...s.transcript].reverse().find((x) => x.from === 'system' && x.text.startsWith('Action: update address'));
      const summary = summarizeVoiceCall({
        purpose: s.purpose,
        outcome,
        language: s.language,
        durationSeconds: duration,
        orderNumber: s.order_number ? orderName(s.order_number) : null,
        handoverReason: s.handover_reason,
        address: addressLine ? (/\((.*)\)$/.exec(addressLine.text)?.[1] ?? null) : null,
        customerTurns,
      });
      const billed = voiceBillableSeconds(duration);
      const charge = answered ? voiceChargeInr(duration, deps.ratePerMinute) : 0;
      if (charge > 0) {
        const w = await db.query<{ id: string }>(`select id from wallets limit 1`);
        if (w.rows[0]) {
          await db.query(
            `insert into wallet_ledger (workspace_id, wallet_id, entry_type, amount, idempotency_key, description)
             values ($1, $2, 'voice_minutes', $3, $4, $5) on conflict (workspace_id, idempotency_key) do nothing`,
            [workspaceId, w.rows[0].id, (-charge).toFixed(4), `voice:${s.id}`, `AI voice agent call, ${Math.ceil(billed / 6) / 10} min`],
          );
          await db.query(
            `update wallets set balance_cached = (select coalesce(sum(amount), 0) from wallet_ledger where wallet_id = $1), balance_cached_at = now() where id = $1`,
            [w.rows[0].id],
          );
        }
      }
      await db.query(
        `update voice_sessions set outcome = $2, summary = $3, billed_seconds = $4, charge_inr = $5, finalized_at = now(), updated_at = now(),
                outcome_detail = $6 where id = $1`,
        [s.id, outcome, summary, billed, charge, { done: state.done, customer_turns: customerTurns, duration_seconds: duration }],
      );
      if (s.call_id)
        await db.query(
          `update calls set handled_by = 'ai', voice_session_id = $2, ai_outcome = $3, ai_summary = $4, transcript = $5, updated_at = now() where id = $1`,
          [s.call_id, s.id, outcome, summary, JSON.stringify(s.transcript)],
        );
      // Nobody picked up an outbound call: one more try later (Meta revokes permission after 4 unanswered calls).
      if (s.direction === 'outbound' && (outcome === 'no_answer') && s.attempt < settings.maxAttempts && s.dedupe_key)
        await db.query(
          `insert into voice_sessions (workspace_id, contact_id, order_id, checkout_id, direction, purpose, mode, status, language, dedupe_key, scheduled_for, attempt, issue)
           values ($1, $2, $3, $4, 'outbound', $5, 'live', 'queued', $6, $7, now() + interval '3 hours', $8, $9)
           on conflict (workspace_id, dedupe_key) do nothing`,
          [workspaceId, s.contact_id, s.order_id, s.checkout_id, s.purpose, s.language, `${s.dedupe_key.replace(/:a\d+$/, '')}:a${s.attempt + 1}`, s.attempt + 1, s.issue],
        );
      if (outcome !== 'no_answer' && outcome !== 'declined')
        await systemAudit(db, workspaceId, 'voice_agent.call_finished', 'voice_sessions', s.id, { outcome, purpose: s.purpose, billed_seconds: billed, charge_inr: charge });
      sum.finalized++;
    }
  });
}

/** Worker step for one brand (every few seconds while there is AI call work). */
export async function runVoiceAgent(pool: Pool, deps: VoiceDeps, workspaceId: string): Promise<VoiceRunSummary> {
  const sum: VoiceRunSummary = { pickedUp: 0, dialled: 0, skipped: 0, finalized: 0, errors: 0 };
  const now = deps.now?.() ?? new Date();
  await processPendingCallEvents(pool, workspaceId);
  const { settings } = await withWorkspace(pool, sys(workspaceId), settingsIn);
  if (settings.enabled) {
    await pickUpInbound(pool, deps, workspaceId, settings, now, sum);
    await dialQueued(pool, deps, workspaceId, settings, now, sum);
  }
  await tendLive(pool, deps, workspaceId, settings, sum);
  await finalize(pool, deps, workspaceId, settings, sum);
  return sum;
}

/** Brands with AI call work right now (ringing calls to consider, queued, live or unclosed sessions). */
export async function workspacesWithVoiceWork(pool: Pool, limit = 500): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_voice_work($1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

/** Brands with the voice agent switched on (for planning outbound calls). */
export async function workspacesWithVoiceAgent(pool: Pool, limit = 500): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_voice_agent($1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

// ---------------------------------------------------------------------------
// Planning outbound calls
// ---------------------------------------------------------------------------
/**
 * Queue outbound calls for the purposes the brand turned on. Only candidates are found here; every
 * rule (consent, permission, quiet hours, calling hours, caps, billing) is checked at dial time.
 */
export async function planVoiceCalls(pool: Pool, workspaceId: string): Promise<number> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const { settings } = await settingsIn(db);
    if (!settings.enabled) return 0;
    const p = settings.purposes;
    const lang = settings.language.default;
    let queued = 0;
    const add = async (sql: string, params: unknown[]) => {
      const r = await db.query(sql, params);
      queued += r.rowCount ?? 0;
    };
    const insert = `insert into voice_sessions (workspace_id, contact_id, order_id, checkout_id, direction, purpose, mode, status, language, dedupe_key, issue)`;
    if (p.cod_confirmation.enabled)
      await add(
        `${insert}
         select $1, o.contact_id, o.id, null, 'outbound', 'cod_confirmation', 'live', 'queued', $2, 'cod:' || o.id, null
           from orders o join cod_confirmations k on k.order_id = o.id
          where o.payment_method = 'cod' and o.cod_status = 'pending_confirmation' and not o.is_test and o.cancelled_at is null
            and o.contact_id is not null and o.placed_at > now() - interval '3 days'
            and k.state in ('sent', 'reminded') and k.state_changed_at < now() - make_interval(hours => $3)
          limit 50
         on conflict (workspace_id, dedupe_key) do nothing`,
        [workspaceId, lang, p.cod_confirmation.waitHours],
      );
    if (p.address_check.enabled)
      await add(
        `${insert}
         select distinct on (o.id) $1, o.contact_id, o.id, null, 'outbound', 'address_check', 'live', 'queued', $2, 'addr:' || o.id,
                left(nullif(array_to_string(o.address_issues, ', '), ''), 200)
           from domain_events e join orders o on o.id = e.aggregate_id
          where e.event_type = 'order.address_check_needed' and e.occurred_at > now() - interval '3 days'
            and e.occurred_at < now() - make_interval(hours => $3)
            and o.contact_id is not null and o.cancelled_at is null and not o.is_test
          limit 50
         on conflict (workspace_id, dedupe_key) do nothing`,
        [workspaceId, lang, p.address_check.waitHours],
      );
    if (p.delivery_failed.enabled)
      await add(
        `${insert}
         select distinct on (o.id) $1, o.contact_id, o.id, null, 'outbound', 'delivery_failed', 'live', 'queued', $2, 'ndr:' || coalesce(e.aggregate_id::text, o.id::text),
                left(nullif(e.payload->>'reason', ''), 200)
           from domain_events e join orders o on o.id = (e.payload->>'order_id')::uuid
          where e.event_type = 'delivery.failed' and e.occurred_at > now() - interval '48 hours'
            and e.occurred_at < now() - make_interval(hours => $3)
            and e.payload->>'order_id' ~* '^[0-9a-f-]{36}$'
            and o.contact_id is not null and o.cancelled_at is null and o.returned_at is null
          order by o.id, e.occurred_at desc
          limit 50
         on conflict (workspace_id, dedupe_key) do nothing`,
        [workspaceId, lang, p.delivery_failed.waitHours],
      );
    if (p.abandoned_cart.enabled)
      await add(
        `${insert}
         select $1, c.contact_id, null, c.id, 'outbound', 'abandoned_cart', 'live', 'queued', $2, 'cart:' || c.id, null
           from checkouts c
          where c.status = 'abandoned' and c.contact_id is not null
            and c.abandoned_at > now() - interval '24 hours' and c.abandoned_at < now() - make_interval(hours => $3)
            and exists (select 1 from call_permissions p where p.contact_id = c.contact_id and p.status <> 'no_permission')
          limit 50
         on conflict (workspace_id, dedupe_key) do nothing`,
        [workspaceId, lang, p.abandoned_cart.waitHours],
      );
    return queued;
  });
}

// ---------------------------------------------------------------------------
// Browser test calls (sandbox: nothing changes, nothing is charged)
// ---------------------------------------------------------------------------
export interface TestCallStart {
  sessionId: string;
  opening: string;
  language: VoiceLanguage;
  speechLanguage: string;
  voice: string;
}

export async function startTestVoiceCall(pool: Pool, actor: Actor, input: { purpose: string; language?: string }): Promise<TestCallStart> {
  assertCan(actor.role, 'ai.manage');
  const purpose = (['inbound', 'cod_confirmation', 'address_check', 'delivery_failed', 'abandoned_cart'] as const).find((p) => p === input.purpose);
  if (!purpose) throw new VoiceAgentError('invalid', 'Choose what the test call is about.');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const { settings } = await settingsIn(db);
    const language = settings.language.allowed.find((l) => l === input.language) ?? settings.language.default;
    // Close this person's older test calls.
    await db.query(
      `update voice_sessions set status = 'ended', ended_at = now(), finalized_at = now(), updated_at = now()
        where mode = 'test' and created_by = $1 and status = 'live'`,
      [actor.userId],
    );
    const ins = await db.query<SessionRow>(
      `insert into voice_sessions (workspace_id, direction, purpose, mode, status, language, pipeline, recording, answered_at, created_by, issue, state)
       values ($1, $2, $3, 'test', 'live', $4, 'sandbox', $5, now(), $6, $7, $8) returning ${SESSION_COLS}`,
      [
        actor.workspaceId,
        purpose === 'inbound' ? 'inbound' : 'outbound',
        purpose,
        language,
        settings.recording,
        actor.userId,
        purpose === 'address_check' ? 'the house number is missing' : purpose === 'delivery_failed' ? 'nobody was at home' : null,
        purpose === 'cod_confirmation' ? { ...EMPTY_VOICE_STATE, pending: { type: 'confirm_cod' } } : EMPTY_VOICE_STATE,
      ],
    );
    const s = ins.rows[0]!;
    const t = await turnInputs(db, actor.workspaceId, s);
    const opening = openingLine(language, purpose, lineFacts(t, s));
    await db.query(`update voice_sessions set transcript = $2 where id = $1`, [s.id, JSON.stringify([line('agent', opening, language)])]);
    return { sessionId: s.id, opening, language, speechLanguage: VOICE_LANGUAGE_INFO[language].speech, voice: settings.voice };
  });
}

export async function testVoiceTurn(pool: Pool, deps: Pick<VoiceDeps, 'brain' | 'now'>, actor: Actor, sessionId: string, text: string): Promise<VoiceTurnResult> {
  assertCan(actor.role, 'ai.manage');
  if (!isUuid(sessionId)) throw new VoiceAgentError('not_found', 'Test call not found.');
  if (!String(text ?? '').trim()) throw new VoiceAgentError('invalid', 'Say or type something.');
  return voiceTurn(pool, deps as VoiceDeps, actor.workspaceId, sessionId, text, { userId: actor.userId });
}

export async function endTestVoiceCall(pool: Pool, actor: Actor, sessionId: string): Promise<{ outcome: VoiceOutcome; summary: string } | null> {
  assertCan(actor.role, 'ai.manage');
  if (!isUuid(sessionId)) return null;
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<SessionRow>(`select ${SESSION_COLS} from voice_sessions where id = $1 and mode = 'test' and created_by = $2`, [sessionId, actor.userId]);
    const s = r.rows[0];
    if (!s) return null;
    const state = parseVoiceState(s.state);
    const customerTurns = s.transcript.filter((x) => x.from === 'customer').length;
    const duration = Math.max(0, Math.round((Date.now() - (s.answered_at ?? s.created_at).getTime()) / 1000));
    const outcome = voiceOutcome({ done: state.done, handover: state.done.includes('handover'), answered: true, customerTurns });
    const summary = summarizeVoiceCall({
      purpose: s.purpose,
      outcome,
      language: s.language,
      durationSeconds: duration,
      orderNumber: VOICE_PURPOSE_INFO[s.purpose].needsOrder ? TEST_ORDER.number : null,
      handoverReason: null,
      customerTurns,
    });
    await db.query(
      `update voice_sessions set status = 'ended', ended_at = coalesce(ended_at, now()), outcome = $2, summary = $3, billed_seconds = 0, charge_inr = 0,
              finalized_at = coalesce(finalized_at, now()), updated_at = now() where id = $1`,
      [s.id, outcome, `Test call: ${summary}`],
    );
    return { outcome, summary };
  });
}

/** Play a sample script through a test call (the settings page's "Run a sample"). */
export async function runVoiceSampleScript(
  pool: Pool,
  deps: Pick<VoiceDeps, 'brain' | 'now'>,
  actor: Actor,
  scriptId: string,
): Promise<{ opening: string; turns: Array<{ customer: string; agent: string; action?: string; handover?: string }>; outcome: VoiceOutcome | null; summary: string | null }> {
  const script = VOICE_SAMPLE_SCRIPTS.find((x) => x.id === scriptId);
  if (!script) throw new VoiceAgentError('invalid', 'Choose a sample.');
  const start = await startTestVoiceCall(pool, actor, { purpose: script.purpose, language: script.language });
  const turns: Array<{ customer: string; agent: string; action?: string; handover?: string }> = [];
  for (const customer of script.lines) {
    const r = await testVoiceTurn(pool, deps, actor, start.sessionId, customer);
    turns.push({ customer, agent: r.say, ...(r.action ? { action: r.action } : {}), ...(r.handover ? { handover: r.handover } : {}) });
    if (r.end) break;
  }
  const end = await endTestVoiceCall(pool, actor, start.sessionId);
  return { opening: start.opening, turns, outcome: end?.outcome ?? null, summary: end?.summary ?? null };
}

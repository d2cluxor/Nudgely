import { randomUUID } from 'node:crypto';
import {
  DEFAULT_CALLING_SETTINGS,
  MAX_SDP_LENGTH,
  assertCan,
  callCostInr,
  callErrorText,
  normalizePhone,
  normaliseSdp,
  parseCallingSettings,
  parseMetaSlice,
  toMetaCallingSettings,
  validateCallingSettings,
  validateSdp,
  type CallingSettings,
  type WorkspaceRole,
} from '@nudgely/core';
import { ProviderError, type CallPermissionState, type WhatsAppProvider } from '@nudgely/core/ports';
import { queueService } from './chat-menu';
import { windowFor } from './conversations';
import type { CredentialVault } from './credentials';
import { metaAccountContext } from './marketing-messages';
import { sendAccount } from './whatsapp';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * WhatsApp calling in the inbox (BUILD-PLAN C8). Customers call the brand's number and an agent
 * answers in the browser; agents call customers who allowed calls. Media goes straight between the
 * browser and Meta (WebRTC); here we keep the calls, relay the SDP offer/answer, push the settings
 * and the permission state to and from Meta, and turn Meta's call webhooks into call rows.
 *
 * Call webhooks must reach a ringing agent within seconds, so they are also processed when the
 * browser polls (incomingCalls / callState), not only by the worker's minute sweep.
 */

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const userCtx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** The provider for a channel account's provider name (pass `whatsAppProviderFor`). */
export type CallProviders = (provider: string) => WhatsAppProvider;

export class CallError extends Error {
  constructor(
    public readonly code: 'not_found' | 'invalid' | 'not_enabled' | 'no_permission' | 'busy' | 'provider' | 'gone',
    message: string,
  ) {
    super(message);
    this.name = 'CallError';
  }
}

/** How long an inbound call rings before it counts as missed (Meta gives 30–60 s). */
const RING_SECONDS = 60;
/** An outbound call nobody picked up. */
const OUTBOUND_RING_SECONDS = 75;
/** Meta's limits on permission requests to one customer. */
const REQUESTS_PER_DAY = 1;
const REQUESTS_PER_WEEK = 2;
const TEMPORARY_PERMISSION_DAYS = 7;
const DEFAULT_PERMISSION_TEXT = 'We would like to call you on WhatsApp to help with your order. Tap below to allow calls from us.';
/** Messaging limit tiers that allow calling (2,000 customers a day or more). */
const CALLING_TIERS = /^(TIER_2K|TIER_10K|TIER_100K|TIER_UNLIMITED|TIER_\d{4,}K?)$/i;

export type CallStatusValue = 'ringing' | 'answered' | 'completed' | 'missed' | 'rejected' | 'failed' | 'cancelled';
export interface CallRow {
  id: string;
  direction: 'inbound' | 'outbound';
  status: CallStatusValue;
  contactId: string | null;
  contactName: string | null;
  phone: string | null;
  agentName: string | null;
  ringingAt: Date;
  answeredAt: Date | null;
  endedAt: Date | null;
  durationSeconds: number | null;
  costInr: number | null;
  endReason: string | null;
  /** H2: who handled the call ('ai' = the voice agent), its outcome and one-line summary. */
  handledBy?: 'team' | 'ai';
  aiOutcome?: string | null;
  aiSummary?: string | null;
}

export interface CallingSetup {
  accountId: string;
  phone: string | null;
  provider: 'sandbox' | 'meta_cloud';
  coexistence: boolean;
  limitOk: boolean;
  limitTier: string | null;
  status: 'off' | 'on' | 'failed';
  error: string | null;
  syncedAt: Date | null;
  settings: CallingSettings;
}

export interface ContactCallAccess {
  enabled: boolean;
  status: 'no_permission' | 'temporary' | 'permanent';
  expiresAt: Date | null;
  canRequest: boolean;
  canCall: boolean;
  reason: string | null;
}

// ---------------------------------------------------------------------------
// Account and settings
// ---------------------------------------------------------------------------
interface AccountRow {
  id: string;
  provider: string;
  phone_e164: string | null;
  coexistence: boolean;
  messaging_limit_tier: string | null;
  calling_status: 'off' | 'on' | 'failed';
  calling_settings: CallingSettings | null;
  calling_error: string | null;
  calling_synced_at: Date | null;
}

async function callingAccount(db: Queryable): Promise<AccountRow | null> {
  const r = await db.query<AccountRow>(
    `select id, provider, phone_e164, coalesce(coexistence, false) as coexistence, messaging_limit_tier, calling_status,
            calling_settings, calling_error, calling_synced_at
       from channel_accounts
      where channel = 'whatsapp' and status <> 'disconnected' and provider in ('sandbox', 'meta_cloud')
      order by (status = 'active') desc, (calling_status = 'on') desc, created_at limit 1`,
  );
  return r.rows[0] ?? null;
}

function setupOf(a: AccountRow): CallingSetup {
  const sandbox = a.provider === 'sandbox';
  return {
    accountId: a.id,
    phone: a.phone_e164,
    provider: sandbox ? 'sandbox' : 'meta_cloud',
    coexistence: a.coexistence,
    // Unknown tier: let Meta decide (it answers 138015 when the limit is too low).
    limitOk: sandbox || !a.messaging_limit_tier || CALLING_TIERS.test(a.messaging_limit_tier),
    limitTier: a.messaging_limit_tier,
    status: a.calling_status,
    error: a.calling_error,
    syncedAt: a.calling_synced_at,
    settings: a.calling_settings ? parseCallingSettings(a.calling_settings) : DEFAULT_CALLING_SETTINGS,
  };
}

export async function getCallingSetup(pool: Pool, actor: Actor): Promise<CallingSetup | null> {
  assertCan(actor.role, 'workspace.settings.read');
  const a = await withWorkspace(pool, userCtx(actor), callingAccount);
  return a ? setupOf(a) : null;
}

function providerCode(err: unknown): number | null {
  if (!(err instanceof ProviderError) || !err.providerCode) return null;
  const n = Number.parseInt(err.providerCode, 10);
  return Number.isFinite(n) ? n : null;
}

function providerMessage(err: unknown, fallback: string): string {
  if (err instanceof CallError) return err.message;
  return callErrorText(providerCode(err), fallback);
}

async function adapterFor(pool: Pool, vault: CredentialVault, workspaceId: string, accountId: string, providers: CallProviders) {
  const a = await sendAccount(pool, vault, workspaceId, accountId);
  if (!a) throw new CallError('not_found', 'Connect a WhatsApp number first.');
  return { provider: providers(a.provider), ctx: metaAccountContext(workspaceId, a), sandbox: a.provider === 'sandbox' };
}

/** Validate, push to Meta and store the calling settings of the brand's WhatsApp number. */
export async function saveCallingSettings(
  pool: Pool,
  vault: CredentialVault,
  actor: Actor,
  input: CallingSettings,
  providers: CallProviders,
): Promise<CallingSetup> {
  assertCan(actor.role, 'channels.manage');
  let settings: CallingSettings;
  try {
    settings = validateCallingSettings(input);
  } catch (e) {
    throw new CallError('invalid', e instanceof Error ? e.message : 'Check the calling settings.');
  }
  const acc = await withWorkspace(pool, userCtx(actor), callingAccount);
  if (!acc) throw new CallError('not_found', 'Connect a WhatsApp number first.');
  if (settings.enabled && acc.coexistence)
    throw new CallError('invalid', 'Calling does not work on a number that also uses the WhatsApp Business app. Meta does not allow it yet.');
  const { provider, ctx } = await adapterFor(pool, vault, actor.workspaceId, acc.id, providers);
  let error: string | null = null;
  try {
    if (!provider.updateCallingSettings) throw new CallError('provider', 'This number cannot take calls.');
    await provider.updateCallingSettings(ctx, toMetaCallingSettings(settings));
  } catch (err) {
    error = providerMessage(err, 'Meta did not accept the calling settings. Try again in a few minutes.');
  }
  const row = await withWorkspace(pool, userCtx(actor), async (db) => {
    await db.query(
      `update channel_accounts set calling_settings = $2, calling_error = $3, calling_synced_at = case when $3::text is null then now() else calling_synced_at end,
              calling_status = case when $3::text is not null then (case when $4 then 'failed' else calling_status end)
                                    when $4 then 'on' else 'off' end,
              updated_at = now()
        where id = $1`,
      [acc.id, settings, error, settings.enabled],
    );
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'calling.settings_updated', 'channel_account', $3, $4)`,
      [actor.workspaceId, actor.userId, acc.id, { enabled: settings.enabled, ok: !error }],
    );
    return callingAccount(db);
  });
  if (error) throw new CallError('provider', error);
  return setupOf(row!);
}

// ---------------------------------------------------------------------------
// Webhooks → calls
// ---------------------------------------------------------------------------
type ParsedEvent = ReturnType<typeof parseMetaSlice>[number];
type CallEvent = Extract<ParsedEvent, { kind: 'call_event' }>;
type CallStatusEvent = Extract<ParsedEvent, { kind: 'call_status' }>;
type PermissionReply = Extract<ParsedEvent, { kind: 'call_permission_reply' }>;

const e164 = (waId: string | null | undefined): string | null => {
  if (!waId) return null;
  const p = normalizePhone(waId.startsWith('+') ? waId : `+${waId}`);
  return p.ok ? p.e164 : null;
};

async function contactForPhone(db: Queryable, workspaceId: string, phone: string | null, name: string | null, create: boolean): Promise<string | null> {
  if (!phone) return null;
  const r = await db.query<{ id: string }>(
    `select id from contacts where phone_e164 = $1 and deleted_at is null and pseudonymised_at is null order by created_at limit 1`,
    [phone],
  );
  if (r.rows[0]) return r.rows[0].id;
  if (!create) return null;
  const ins = await db.query<{ id: string }>(
    `insert into contacts (workspace_id, first_name, phone_e164, source) values ($1, $2, $3, 'whatsapp_call') on conflict do nothing returning id`,
    [workspaceId, name?.trim().slice(0, 100) || null, phone],
  );
  if (ins.rows[0]) return ins.rows[0].id;
  // Another process created them at the same moment.
  const again = await db.query<{ id: string }>(`select id from contacts where phone_e164 = $1 and deleted_at is null order by created_at limit 1`, [phone]);
  return again.rows[0]?.id ?? null;
}

async function monthMinutesBefore(db: Queryable, at: Date, excludeId: string): Promise<number> {
  const r = await db.query<{ m: string | null }>(
    `select sum(ceil(duration_seconds / 6.0) * 6 / 60.0)::text m from calls
      where direction = 'outbound' and duration_seconds > 0 and ended_at >= date_trunc('month', $1::timestamptz) and ended_at < $1 and id <> $2`,
    [at, excludeId],
  );
  return Number(r.rows[0]?.m ?? 0);
}

async function missedEvent(db: Queryable, workspaceId: string, callId: string, contactId: string | null) {
  if (!contactId) return;
  await db.query(
    `insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload) values ($1, 'call.missed', 'call', $2, $3, $4)`,
    [workspaceId, callId, contactId, { call_id: callId }],
  );
}

/** 'retry': the call this event is about is not stored yet (Meta's webhook beat its API reply). */
type ApplyResult = boolean | 'retry';
const RETRY_WINDOW_MS = 90_000;
async function notStoredYet(db: Queryable, callId: string, at: Date): Promise<ApplyResult> {
  const r = await db.query(`select 1 from calls where external_call_id = $1`, [callId]);
  return !r.rowCount && Date.now() - at.getTime() < RETRY_WINDOW_MS ? 'retry' : false;
}
const fitSdp = (raw: string): string | null => {
  const s = normaliseSdp(raw);
  return s.length > MAX_SDP_LENGTH ? null : s;
};

/** Apply one parsed call webhook (also used by the test phone). Idempotent. */
async function applyCallEvent(db: Queryable, workspaceId: string, accountId: string, ev: CallEvent): Promise<ApplyResult> {
  if (ev.event === 'connect' && ev.direction === 'inbound') {
    const sdp = ev.sdp && ev.sdpType === 'offer' ? fitSdp(ev.sdp) : null;
    if (!sdp) return false;
    const phone = e164(ev.from);
    const contactId = await contactForPhone(db, workspaceId, phone, ev.contactName, true);
    const ins = await db.query<{ id: string }>(
      `insert into calls (workspace_id, channel_account_id, contact_id, external_call_id, direction, status, offer_sdp, ringing_at, cta_payload)
       values ($1, $2, $3, $4, 'inbound', 'ringing', $5, $6, $7)
       on conflict (workspace_id, external_call_id) do nothing returning id`,
      [workspaceId, accountId, contactId, ev.callId.slice(0, 200), sdp, ev.at, ev.ctaPayload?.slice(0, 512) ?? null],
    );
    const id = ins.rows[0]?.id;
    if (id && contactId) {
      await db.query(`insert into push_events (workspace_id, kind, contact_id) values ($1, 'call', $2)`, [workspaceId, contactId]);
      // "Customers who call can be called back": Meta grants 7 days' permission when they call in.
      const s = await db.query<{ calling_settings: unknown }>(`select calling_settings from channel_accounts where id = $1`, [accountId]);
      const settings = s.rows[0]?.calling_settings ? parseCallingSettings(s.rows[0].calling_settings) : DEFAULT_CALLING_SETTINGS;
      if (settings.callbackPermission)
        await db.query(
          `insert into call_permissions (workspace_id, contact_id, status, expires_at, source, updated_at) values ($1, $2, 'temporary', $3, 'call', now())
           on conflict (workspace_id, contact_id) do update set status = 'temporary', expires_at = excluded.expires_at, source = 'call', updated_at = now()
            where call_permissions.status <> 'permanent'`,
          [workspaceId, contactId, new Date(ev.at.getTime() + TEMPORARY_PERMISSION_DAYS * 86_400_000)],
        );
    }
    return Boolean(id);
  }
  if (ev.event === 'connect' && ev.direction === 'outbound') {
    // Meta's SDP answer to the agent's offer.
    const sdp = ev.sdp && ev.sdpType === 'answer' ? fitSdp(ev.sdp) : null;
    if (!sdp) return false;
    const r = await db.query(
      `update calls set answer_sdp = $2, updated_at = now() where external_call_id = $1 and direction = 'outbound' and status in ('ringing', 'answered') and answer_sdp is null`,
      [ev.callId, sdp],
    );
    return r.rowCount ? true : notStoredYet(db, ev.callId, ev.at);
  }
  // terminate
  const r = await db.query<{ id: string; direction: 'inbound' | 'outbound'; status: CallStatusValue; contact_id: string | null; answered_at: Date | null; duration_seconds: number | null }>(
    `select id, direction, status, contact_id, answered_at, duration_seconds from calls where external_call_id = $1 for update`,
    [ev.callId],
  );
  const c = r.rows[0];
  if (!c) return notStoredYet(db, ev.callId, ev.at);
  const endedAt = ev.endedAt ?? ev.at;
  const duration =
    ev.durationSeconds ?? (c.answered_at ? Math.max(0, Math.round((endedAt.getTime() - c.answered_at.getTime()) / 1000)) : null);
  const picked = Boolean(c.answered_at) || (ev.durationSeconds ?? 0) > 0 || ev.startedAt !== null;
  const live = c.status === 'ringing' || c.status === 'answered';
  let status: CallStatusValue = c.status;
  // An unanswered customer call is missed whatever Meta's status; our own unanswered call failed or nobody picked up.
  if (live) status = picked ? 'completed' : c.direction === 'inbound' ? 'missed' : ev.status === 'failed' ? 'failed' : 'missed';
  // A call we already closed (agent hung up) still takes Meta's exact duration.
  const finalDuration = picked ? (ev.durationSeconds ?? c.duration_seconds ?? duration) : null;
  const cost = c.direction === 'outbound' && finalDuration ? callCostInr(finalDuration, await monthMinutesBefore(db, endedAt, c.id)) : null;
  await db.query(
    `update calls set status = $2, ended_at = coalesce(ended_at, $3), duration_seconds = $4, cost_inr = $5,
            answered_at = coalesce(answered_at, $6), error_code = coalesce($7, error_code),
            end_reason = coalesce(end_reason, $8), offer_sdp = null, answer_sdp = null, updated_at = now()
      where id = $1`,
    [c.id, status, endedAt, finalDuration, cost, picked ? (ev.startedAt ?? null) : null, ev.errorCode, ev.errorCode ? callErrorText(ev.errorCode, ev.errorMessage ?? undefined).slice(0, 200) : null],
  );
  if (live && status === 'missed' && c.direction === 'inbound') await missedEvent(db, workspaceId, c.id, c.contact_id);
  return true;
}

async function applyCallStatus(db: Queryable, ev: CallStatusEvent): Promise<ApplyResult> {
  if (ev.status === 'accepted') {
    const r = await db.query(
      `update calls set status = 'answered', answered_at = coalesce(answered_at, $2), updated_at = now()
        where external_call_id = $1 and direction = 'outbound' and status = 'ringing'`,
      [ev.callId, ev.at],
    );
    return r.rowCount ? true : notStoredYet(db, ev.callId, ev.at);
  }
  if (ev.status === 'rejected') {
    const r = await db.query(
      `update calls set status = 'rejected', ended_at = $2, end_reason = 'The customer declined the call.', offer_sdp = null, answer_sdp = null, updated_at = now()
        where external_call_id = $1 and status = 'ringing'`,
      [ev.callId, ev.at],
    );
    return r.rowCount ? true : notStoredYet(db, ev.callId, ev.at);
  }
  return true; // ringing: nothing to change
}

async function applyPermissionReply(db: Queryable, workspaceId: string, ev: PermissionReply): Promise<boolean> {
  const contactId = await contactForPhone(db, workspaceId, e164(ev.from), ev.contactName, false);
  if (!contactId) return false;
  const status = ev.response === 'reject' ? 'no_permission' : ev.permanent ? 'permanent' : 'temporary';
  const expires = status === 'temporary' ? (ev.expiresAt ?? new Date(ev.at.getTime() + TEMPORARY_PERMISSION_DAYS * 86_400_000)) : null;
  await db.query(
    `insert into call_permissions (workspace_id, contact_id, status, expires_at, source, updated_at) values ($1, $2, $3, $4, 'reply', now())
     on conflict (workspace_id, contact_id) do update set status = excluded.status, expires_at = excluded.expires_at, source = 'reply', updated_at = now()`,
    [workspaceId, contactId, status, expires],
  );
  return true;
}

async function applyCallWebhookIn(db: Queryable, workspaceId: string, accountId: string | null, ev: ParsedEvent): Promise<ApplyResult> {
  if (ev.kind === 'call_event') return accountId ? applyCallEvent(db, workspaceId, accountId, ev) : false;
  if (ev.kind === 'call_status') return applyCallStatus(db, ev);
  if (ev.kind === 'call_permission_reply') return applyPermissionReply(db, workspaceId, ev);
  return false;
}

/**
 * Called from processWhatsAppEvents for call kinds. false when nothing matched; 'retry' when the
 * call is not stored yet (try the event again shortly).
 */
export async function applyCallWebhook(pool: Pool, workspaceId: string, accountId: string | null, ev: ParsedEvent): Promise<ApplyResult> {
  return withWorkspace(pool, sys(workspaceId), (db) => applyCallWebhookIn(db, workspaceId, accountId, ev));
}

/**
 * Process call webhooks waiting in the inbox of inbound events, right away (the browser polls
 * every few seconds while a call may be ringing). Other webhooks are left for the worker. Rows are
 * claimed with SKIP LOCKED so several polling tabs never apply the same event at once; a call
 * that is not stored yet is retried every few seconds.
 */
export async function processPendingCallEvents(pool: Pool, workspaceId: string): Promise<number> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const events = await db.query<{ id: string; external_account_id: string; payload: unknown }>(
      `select id, external_account_id, payload from inbound_events
        where provider = 'meta_whatsapp' and topic = 'calls'
          and (status = 'received' or (status = 'failed' and attempts < 5 and coalesce(processed_at, received_at) <= now() - make_interval(secs => attempts * 2)))
        order by received_at, id limit 50 for update skip locked`,
    );
    for (const ev of events.rows) {
      let status: 'processed' | 'ignored' | 'failed' = 'processed';
      let note: string | null = null;
      await db.query('savepoint call_ev');
      try {
        const account =
          (await db.query<{ id: string }>(`select id from channel_accounts where phone_number_id = $1 order by (status = 'disconnected'), created_at desc limit 1`, [ev.external_account_id])).rows[0]?.id ?? null;
        let hit = false as ApplyResult;
        for (const p of parseMetaSlice(ev.payload)) {
          const r = await applyCallWebhookIn(db, workspaceId, account, p);
          hit = r === 'retry' || hit === 'retry' ? 'retry' : r || hit;
        }
        if (hit === 'retry') {
          status = 'failed';
          note = 'call not stored yet';
        } else if (!hit) status = 'ignored';
        await db.query('release savepoint call_ev');
      } catch (err) {
        await db.query('rollback to savepoint call_ev');
        status = 'failed';
        note = err instanceof Error ? `error: ${err.message}` : 'error';
      }
      await db.query(`update inbound_events set status = $2::inbound_status, attempts = attempts + 1, processed_at = now(), last_error = $3 where id = $1`, [ev.id, status, note?.slice(0, 500) ?? null]);
    }
    return events.rows.length;
  });
}

/** Ringing calls nobody answered become missed; calls left open for hours are closed. */
async function expireStaleCalls(db: Queryable, workspaceId: string): Promise<void> {
  const missed = await db.query<{ id: string; contact_id: string | null; direction: string }>(
    `update calls set status = 'missed', ended_at = now(), offer_sdp = null, answer_sdp = null, updated_at = now()
      where status = 'ringing'
        and ((direction = 'inbound' and ringing_at < now() - make_interval(secs => ${RING_SECONDS + 15}))
          or (direction = 'outbound' and ringing_at < now() - make_interval(secs => ${OUTBOUND_RING_SECONDS})))
      returning id, contact_id, direction`,
  );
  for (const m of missed.rows) if (m.direction === 'inbound') await missedEvent(db, workspaceId, m.id, m.contact_id);
  await db.query(
    `update calls set status = 'completed', ended_at = now(), duration_seconds = coalesce(duration_seconds, extract(epoch from now() - answered_at)::int),
            offer_sdp = null, answer_sdp = null, end_reason = coalesce(end_reason, 'Closed after 4 hours without an end signal.'), updated_at = now()
      where status = 'answered' and answered_at < now() - interval '4 hours'`,
  );
}

/** Worker sweep: brands with calls still ringing or live. */
export async function workspacesWithLiveCalls(pool: Pool, limit = 500): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_live_calls($1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

/** Worker step: apply waiting call webhooks, then turn unanswered calls into missed ones. */
export async function sweepCalls(pool: Pool, workspaceId: string): Promise<void> {
  await processPendingCallEvents(pool, workspaceId);
  await withWorkspace(pool, sys(workspaceId), (db) => expireStaleCalls(db, workspaceId));
}

// ---------------------------------------------------------------------------
// Agent actions
// ---------------------------------------------------------------------------
const ROW_SQL = `select k.id, k.direction, k.status, k.contact_id, nullif(btrim(concat_ws(' ', c.first_name, c.last_name)), '') as contact_name,
       c.phone_e164 as phone, u.name as agent_name, k.ringing_at, k.answered_at, k.ended_at, k.duration_seconds, k.cost_inr::text,
       k.handled_by, k.ai_outcome, k.ai_summary, k.end_reason
  from calls k left join contacts c on c.id = k.contact_id left join users u on u.id = k.agent_id`;
interface RawRow {
  id: string;
  direction: 'inbound' | 'outbound';
  status: CallStatusValue;
  contact_id: string | null;
  contact_name: string | null;
  phone: string | null;
  agent_name: string | null;
  ringing_at: Date;
  answered_at: Date | null;
  ended_at: Date | null;
  duration_seconds: number | null;
  cost_inr: string | null;
  end_reason: string | null;
  handled_by?: 'team' | 'ai';
  ai_outcome?: string | null;
  ai_summary?: string | null;
}
const toRow = (r: RawRow): CallRow => ({
  id: r.id,
  direction: r.direction,
  status: r.status,
  contactId: r.contact_id,
  contactName: r.contact_name,
  phone: r.phone,
  agentName: r.agent_name,
  ringingAt: r.ringing_at,
  answeredAt: r.answered_at,
  endedAt: r.ended_at,
  durationSeconds: r.duration_seconds,
  costInr: r.cost_inr === null ? null : Number(r.cost_inr),
  endReason: r.end_reason,
  handledBy: r.handled_by ?? 'team',
  aiOutcome: r.ai_outcome ?? null,
  aiSummary: r.ai_summary ?? null,
});

/** Ringing customer calls nobody has picked up yet (the call bar polls this every 2 s). */
export async function incomingCalls(pool: Pool, actor: Actor): Promise<(CallRow & { offerSdp: string })[]> {
  assertCan(actor.role, 'inbox.reply');
  await processPendingCallEvents(pool, actor.workspaceId);
  return withWorkspace(pool, userCtx(actor), async (db) => {
    await expireStaleCalls(db, actor.workspaceId);
    const r = await db.query<RawRow & { offer_sdp: string }>(
      `${ROW_SQL.replace('k.end_reason', 'k.end_reason, k.offer_sdp')}
        where k.direction = 'inbound' and k.status = 'ringing' and k.agent_id is null and k.offer_sdp is not null
          and k.ringing_at > now() - make_interval(secs => ${RING_SECONDS})
        order by k.ringing_at limit 5`,
    );
    return r.rows.map((x) => ({ ...toRow(x), offerSdp: x.offer_sdp }));
  });
}

async function callRef(db: Queryable, callId: string) {
  if (!isUuid(callId)) return null;
  const r = await db.query<{ id: string; external_call_id: string; channel_account_id: string; direction: 'inbound' | 'outbound'; status: CallStatusValue; agent_id: string | null; ringing_at: Date; answered_at: Date | null; contact_id: string | null }>(
    `select id, external_call_id, channel_account_id, direction, status, agent_id, ringing_at, answered_at, contact_id from calls where id = $1`,
    [callId],
  );
  return r.rows[0] ?? null;
}

/** Answer a ringing customer call with the browser's SDP answer. The first agent wins. */
export async function answerCall(pool: Pool, vault: CredentialVault, actor: Actor, callId: string, answerSdp: string, providers: CallProviders): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  const sdp = normaliseSdp(answerSdp);
  const problems = validateSdp(sdp, 'answer');
  if (problems.length) throw new CallError('invalid', `The browser could not set up the call (${problems[0]}).`);
  // A hang-up may be waiting in the webhook inbox: apply it before claiming the call.
  await processPendingCallEvents(pool, actor.workspaceId);
  const claimed = await withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ external_call_id: string; channel_account_id: string }>(
      `update calls set status = 'answered', agent_id = $2, answered_at = now(), answer_sdp = $3, updated_at = now()
        where id = $1 and direction = 'inbound' and status = 'ringing' and agent_id is null
          and ringing_at > now() - make_interval(secs => ${RING_SECONDS})
        returning external_call_id, channel_account_id`,
      [callId, actor.userId, sdp],
    );
    if (r.rows[0]) return r.rows[0];
    const now = await callRef(db, callId);
    if (!now) throw new CallError('not_found', 'Call not found.');
    if (now.status === 'answered' || now.agent_id) throw new CallError('busy', 'Someone else answered this call.');
    throw new CallError('gone', 'The customer has hung up.');
  });
  const { provider, ctx } = await adapterFor(pool, vault, actor.workspaceId, claimed.channel_account_id, providers);
  try {
    if (!provider.callAction) throw new CallError('provider', 'This number cannot take calls.');
    await provider.callAction(ctx, { callId: claimed.external_call_id, action: 'accept', sdp });
  } catch (err) {
    const msg = providerMessage(err, 'Meta did not connect the call. The customer may have hung up.');
    await withWorkspace(pool, userCtx(actor), (db) =>
      db.query(
        `update calls set status = 'failed', ended_at = now(), end_reason = $2, offer_sdp = null, answer_sdp = null, error_code = $3, updated_at = now()
          where id = $1 and status = 'answered' and agent_id = $4`,
        [callId, msg.slice(0, 200), providerCode(err), actor.userId],
      ),
    );
    throw new CallError('provider', msg);
  }
}

export async function declineCall(pool: Pool, vault: CredentialVault, actor: Actor, callId: string, providers: CallProviders): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  const claimed = await withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ external_call_id: string; channel_account_id: string; contact_id: string | null }>(
      `update calls set status = 'rejected', agent_id = $2, ended_at = now(), end_reason = 'Declined by the team.', offer_sdp = null, answer_sdp = null, updated_at = now()
        where id = $1 and direction = 'inbound' and status = 'ringing' and agent_id is null
        returning external_call_id, channel_account_id, contact_id`,
      [callId, actor.userId],
    );
    if (!r.rows[0]) return null;
    // A declined call is followed up like a missed one.
    await missedEvent(db, actor.workspaceId, callId, r.rows[0].contact_id);
    return r.rows[0];
  });
  if (!claimed) return; // already answered, declined or over
  const { provider, ctx } = await adapterFor(pool, vault, actor.workspaceId, claimed.channel_account_id, providers);
  await provider.callAction?.(ctx, { callId: claimed.external_call_id, action: 'reject' }).catch(() => undefined);
}

/** End a call from our side (Meta bills outbound calls until terminate). */
export async function hangUpCall(pool: Pool, vault: CredentialVault, actor: Actor, callId: string, providers: CallProviders): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  const ended = await withWorkspace(pool, userCtx(actor), async (db) => {
    const c = await callRef(db, callId);
    if (!c) throw new CallError('not_found', 'Call not found.');
    if (c.status !== 'ringing' && c.status !== 'answered') return null;
    const duration = c.answered_at ? Math.max(0, Math.round((Date.now() - c.answered_at.getTime()) / 1000)) : null;
    const status: CallStatusValue = c.status === 'answered' ? 'completed' : 'cancelled';
    const cost = c.direction === 'outbound' && duration ? callCostInr(duration, await monthMinutesBefore(db, new Date(), c.id)) : null;
    await db.query(
      `update calls set status = $2, ended_at = now(), duration_seconds = $3, cost_inr = $4, end_reason = coalesce(end_reason, 'Ended by the team.'),
              offer_sdp = null, answer_sdp = null, updated_at = now()
        where id = $1 and status in ('ringing', 'answered')`,
      [callId, status, duration, cost],
    );
    return c;
  });
  if (!ended) return;
  const { provider, ctx } = await adapterFor(pool, vault, actor.workspaceId, ended.channel_account_id, providers);
  await provider.callAction?.(ctx, { callId: ended.external_call_id, action: 'terminate' }).catch(() => undefined);
}

/** The latest state of a call (the browser polls it for Meta's answer and for the end). */
export async function callState(pool: Pool, actor: Actor, callId: string): Promise<CallRow & { answerSdp: string | null }> {
  assertCan(actor.role, 'inbox.reply');
  await processPendingCallEvents(pool, actor.workspaceId);
  return withWorkspace(pool, userCtx(actor), async (db) => {
    await expireStaleCalls(db, actor.workspaceId);
    if (!isUuid(callId)) throw new CallError('not_found', 'Call not found.');
    const r = await db.query<RawRow & { answer_sdp: string | null; agent_id: string | null }>(
      `${ROW_SQL.replace('k.end_reason', 'k.end_reason, k.answer_sdp, k.agent_id')} where k.id = $1`,
      [callId],
    );
    const row = r.rows[0];
    if (!row) throw new CallError('not_found', 'Call not found.');
    // Only the agent who placed an outbound call needs Meta's answer.
    return { ...toRow(row), answerSdp: row.direction === 'outbound' && row.agent_id === actor.userId ? row.answer_sdp : null };
  });
}

// ---------------------------------------------------------------------------
// Permission and outbound calls
// ---------------------------------------------------------------------------
async function localPermission(db: Queryable, contactId: string): Promise<{ status: ContactCallAccess['status']; expiresAt: Date | null }> {
  const r = await db.query<{ status: ContactCallAccess['status']; expires_at: Date | null }>(
    `select status, expires_at from call_permissions where contact_id = $1`,
    [contactId],
  );
  const p = r.rows[0];
  if (!p) return { status: 'no_permission', expiresAt: null };
  if (p.status === 'temporary' && (!p.expires_at || p.expires_at.getTime() <= Date.now())) return { status: 'no_permission', expiresAt: null };
  return { status: p.status, expiresAt: p.expires_at };
}

async function requestsSent(db: Queryable, contactId: string): Promise<{ day: number; week: number }> {
  const r = await db.query<{ d: number; w: number }>(
    `select count(*) filter (where created_at > now() - interval '24 hours')::int d, count(*)::int w from messages
      where contact_id = $1 and rendered->'interactive'->>'kind' = 'call_permission_request' and created_at > now() - interval '7 days'
        and status <> 'failed'`,
    [contactId],
  );
  return { day: r.rows[0]?.d ?? 0, week: r.rows[0]?.w ?? 0 };
}

/** Whether an agent can call this customer now, or ask them to allow calls. */
export async function contactCallAccess(pool: Pool, vault: CredentialVault, actor: Actor, contactId: string, providers: CallProviders): Promise<ContactCallAccess> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(contactId)) throw new CallError('not_found', 'Contact not found.');
  const base = await withWorkspace(pool, userCtx(actor), async (db) => {
    await expireStaleCalls(db, actor.workspaceId);
    const acc = await callingAccount(db);
    const c = await db.query<{ phone_e164: string | null }>(`select phone_e164 from contacts where id = $1 and deleted_at is null`, [contactId]);
    if (!c.rows[0]) throw new CallError('not_found', 'Contact not found.');
    return {
      acc,
      phone: c.rows[0].phone_e164,
      local: await localPermission(db, contactId),
      sent: await requestsSent(db, contactId),
      window: await windowFor(db, contactId),
      live: (await db.query(`select 1 from calls where contact_id = $1 and status in ('ringing', 'answered') limit 1`, [contactId])).rowCount ?? 0,
    };
  });
  const off: ContactCallAccess = { enabled: false, status: 'no_permission', expiresAt: null, canRequest: false, canCall: false, reason: 'Calling is off. Turn it on in Settings → Channels.' };
  if (!base.acc || base.acc.calling_status !== 'on') return off;
  if (!base.phone) return { ...off, enabled: true, reason: 'This customer has no phone number.' };
  let state: { status: ContactCallAccess['status']; expiresAt: Date | null; canCall?: boolean; canRequest?: boolean } = base.local;
  if (base.acc.provider !== 'sandbox') {
    // Meta knows the real state and limits; fall back to what we stored if it does not answer.
    try {
      const { provider, ctx } = await adapterFor(pool, vault, actor.workspaceId, base.acc.id, providers);
      const p: CallPermissionState | undefined = await provider.getCallPermission?.(ctx, base.phone);
      if (p) {
        state = { status: p.status, expiresAt: p.expiresAt, canCall: p.canCall, canRequest: p.canRequest };
        await withWorkspace(pool, userCtx(actor), (db) =>
          db.query(
            `insert into call_permissions (workspace_id, contact_id, status, expires_at, source, updated_at) values ($1, $2, $3, $4, 'lookup', now())
             on conflict (workspace_id, contact_id) do update set status = excluded.status, expires_at = excluded.expires_at, source = 'lookup', updated_at = now()`,
            [actor.workspaceId, contactId, p.status, p.expiresAt],
          ),
        );
      }
    } catch {
      /* keep the stored state */
    }
  }
  const allowed = state.status !== 'no_permission';
  const canCall = (state.canCall ?? allowed) && allowed && !base.live;
  const underLimit = base.sent.day < REQUESTS_PER_DAY && base.sent.week < REQUESTS_PER_WEEK;
  const canRequest = !allowed && base.window.open && underLimit && (state.canRequest ?? true);
  let reason: string | null = null;
  if (base.live) reason = 'A call with this customer is in progress.';
  else if (!allowed && !base.window.open) reason = 'Ask to call works within 24 hours of the customer’s last message. Wait for them to write, or send a template first.';
  else if (!allowed && !underLimit) reason = 'You already asked this customer recently. Meta allows 1 request a day and 2 a week.';
  else if (allowed && !canCall) reason = 'Meta’s daily call limit for this customer is reached. Try again tomorrow.';
  else if (!allowed && !canRequest) reason = 'Meta does not allow asking this customer again yet (1 request a day, 2 a week).';
  return { enabled: true, status: state.status, expiresAt: state.status === 'temporary' ? state.expiresAt : null, canRequest, canCall, reason };
}

/** Send the customer a WhatsApp message with a button to allow calls (within the 24-hour window). */
export async function requestCallPermission(pool: Pool, actor: Actor, contactId: string, body?: string): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(contactId)) throw new CallError('not_found', 'Contact not found.');
  const text = (body ?? '').trim().slice(0, 1024) || DEFAULT_PERMISSION_TEXT;
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const acc = await callingAccount(db);
    if (!acc || acc.calling_status !== 'on') throw new CallError('not_enabled', 'Calling is off. Turn it on in Settings → Channels.');
    const w = await windowFor(db, contactId);
    if (!w.open || !w.to || !w.channelAccountId)
      throw new CallError('invalid', 'Ask to call works within 24 hours of the customer’s last message.');
    // Two agents (or a double click) must not both pass the limit check.
    await db.query(`select pg_advisory_xact_lock(hashtext('callperm:' || $1))`, [contactId]);
    const sent = await requestsSent(db, contactId);
    if (sent.day >= REQUESTS_PER_DAY || sent.week >= REQUESTS_PER_WEEK)
      throw new CallError('invalid', 'You already asked this customer recently. Meta allows 1 request a day and 2 a week.');
    const id = await queueService(db, actor.workspaceId, {
      contactId,
      to: w.to,
      channelAccountId: w.channelAccountId,
      key: `callperm:${contactId}:${randomUUID()}`,
      kind: 'call_permission_request',
      interactive: { kind: 'call_permission_request', body: text },
    });
    if (!id) throw new CallError('invalid', 'Could not queue the request.');
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'calling.permission_requested', 'contact', $3)`,
      [actor.workspaceId, actor.userId, contactId],
    );
  });
}

/** Place a call to a customer who allowed calls, with the browser's SDP offer. */
export async function startCall(pool: Pool, vault: CredentialVault, actor: Actor, contactId: string, offerSdp: string, providers: CallProviders): Promise<{ id: string }> {
  assertCan(actor.role, 'inbox.reply');
  const sdp = normaliseSdp(offerSdp);
  const problems = validateSdp(sdp, 'offer');
  if (problems.length) throw new CallError('invalid', `The browser could not set up the call (${problems[0]}).`);
  const access = await contactCallAccess(pool, vault, actor, contactId, providers);
  if (!access.enabled) throw new CallError('not_enabled', access.reason ?? 'Calling is off.');
  if (!access.canCall) throw new CallError('no_permission', access.reason ?? 'The customer has not allowed calls yet. Use “Ask to call” first.');
  const { acc, phone } = await withWorkspace(pool, userCtx(actor), async (db) => ({
    acc: (await callingAccount(db))!,
    phone: (await db.query<{ phone_e164: string }>(`select phone_e164 from contacts where id = $1`, [contactId])).rows[0]!.phone_e164,
  }));
  const { provider, ctx } = await adapterFor(pool, vault, actor.workspaceId, acc.id, providers);
  // Store the call first: Meta's webhooks for it (its SDP answer, ringing) can arrive before its API reply.
  const id = await withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ id: string }>(
      `insert into calls (workspace_id, channel_account_id, contact_id, external_call_id, direction, status, offer_sdp, agent_id)
       values ($1, $2, $3, $4, 'outbound', 'ringing', $5, $6) returning id`,
      [actor.workspaceId, acc.id, contactId, `pending.${randomUUID()}`, sdp, actor.userId],
    );
    return r.rows[0]!.id;
  });
  try {
    if (!provider.startCall) throw new CallError('provider', 'This number cannot make calls.');
    const externalId = (await provider.startCall(ctx, { to: phone, sdp, opaque: contactId })).callId;
    await withWorkspace(pool, userCtx(actor), (db) => db.query(`update calls set external_call_id = $2, updated_at = now() where id = $1`, [id, externalId.slice(0, 200)]));
  } catch (err) {
    const msg = providerMessage(err, 'Meta did not place the call. Try again.');
    await withWorkspace(pool, userCtx(actor), (db) =>
      db.query(`update calls set status = 'failed', ended_at = now(), end_reason = $2, error_code = $3, offer_sdp = null, updated_at = now() where id = $1 and status = 'ringing'`, [id, msg.slice(0, 200), providerCode(err)]),
    );
    throw new CallError(providerCode(err) === 138006 ? 'no_permission' : 'provider', msg);
  }
  return { id };
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------
export type CallFilter = 'all' | 'missed' | 'inbound' | 'outbound';
export async function listCalls(
  pool: Pool,
  actor: Actor,
  opts: { filter: CallFilter; limit?: number },
): Promise<{ calls: CallRow[]; summary: { total: number; answered: number; missed: number; outboundMinutes: number; costInr: number } }> {
  assertCan(actor.role, 'inbox.reply');
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const where =
    opts.filter === 'missed' ? `k.status in ('missed', 'rejected') and k.direction = 'inbound'` : opts.filter === 'inbound' ? `k.direction = 'inbound'` : opts.filter === 'outbound' ? `k.direction = 'outbound'` : 'true';
  return withWorkspace(pool, userCtx(actor), async (db) => {
    await expireStaleCalls(db, actor.workspaceId);
    const rows = await db.query<RawRow>(`${ROW_SQL} where ${where} and k.ringing_at > now() - interval '90 days' order by k.ringing_at desc limit ${limit}`);
    const s = await db.query<{ total: number; answered: number; missed: number; minutes: string | null; cost: string | null }>(
      `select count(*)::int total, count(*) filter (where answered_at is not null)::int answered,
              count(*) filter (where direction = 'inbound' and status in ('missed', 'rejected'))::int missed,
              (sum(duration_seconds) filter (where direction = 'outbound') / 60.0)::text minutes, sum(cost_inr)::text cost
         from calls where ringing_at > now() - interval '30 days'`,
    );
    const x = s.rows[0]!;
    return {
      calls: rows.rows.map(toRow),
      summary: { total: x.total, answered: x.answered, missed: x.missed, outboundMinutes: Math.round(Number(x.minutes ?? 0) * 10) / 10, costInr: Math.round(Number(x.cost ?? 0) * 100) / 100 },
    };
  });
}

export async function contactCalls(pool: Pool, actor: Actor, contactId: string, limit = 20): Promise<CallRow[]> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(contactId)) return [];
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<RawRow>(`${ROW_SQL} where k.contact_id = $1 order by k.ringing_at desc limit $2`, [contactId, Math.min(Math.max(limit, 1), 100)]);
    return r.rows.map(toRow);
  });
}

// ---------------------------------------------------------------------------
// Test phone (sandbox numbers): the customer's side, through the same webhook handling
// ---------------------------------------------------------------------------
async function sandboxAccount(db: Queryable): Promise<{ id: string; phone_e164: string | null }> {
  const a = await db.query<{ id: string; phone_e164: string | null; provider: string }>(
    `select id, phone_e164, provider from channel_accounts where channel = 'whatsapp' and status <> 'disconnected' and provider in ('sandbox', 'meta_cloud')
      order by (status = 'active') desc, (calling_status = 'on') desc, created_at limit 1`,
  );
  const row = a.rows[0];
  if (!row || row.provider !== 'sandbox') throw new CallError('invalid', 'The test phone works with a test number only.');
  return row;
}

const waId = (phone: string): string => {
  const p = normalizePhone(phone);
  if (!p.ok) throw new CallError('invalid', 'Enter a valid phone number.');
  return p.e164.replace(/^\+/, '');
};

export async function simulateInboundCall(pool: Pool, actor: Actor, input: { phone: string; name?: string; offerSdp: string }): Promise<{ id: string }> {
  assertCan(actor.role, 'inbox.reply');
  const sdp = normaliseSdp(input.offerSdp);
  const problems = validateSdp(sdp, 'offer');
  if (problems.length) throw new CallError('invalid', `The test phone could not set up the call (${problems[0]}).`);
  const from = waId(input.phone);
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const acc = await sandboxAccount(db);
    const s = await db.query<{ calling_status: string }>(`select calling_status from channel_accounts where id = $1`, [acc.id]);
    if (s.rows[0]?.calling_status !== 'on') throw new CallError('not_enabled', 'Turn calling on in Settings → Channels first.');
    const callId = `sbxcall.in.${randomUUID()}`;
    await applyCallEvent(db, actor.workspaceId, acc.id, {
      kind: 'call_event',
      phoneNumberId: 'sandbox',
      callId,
      event: 'connect',
      direction: 'inbound',
      from,
      to: (acc.phone_e164 ?? '').replace(/^\+/, ''),
      contactName: input.name?.trim() || null,
      sdpType: 'offer',
      sdp,
      status: null,
      startedAt: null,
      endedAt: null,
      durationSeconds: null,
      errorCode: null,
      errorMessage: null,
      ctaPayload: null,
      bizOpaque: null,
      at: new Date(),
    } as CallEvent);
    const r = await db.query<{ id: string }>(`select id from calls where external_call_id = $1`, [callId]);
    return { id: r.rows[0]!.id };
  });
}

export async function testPhoneCalls(
  pool: Pool,
  actor: Actor,
): Promise<{ id: string; direction: 'inbound' | 'outbound'; status: CallStatusValue; phone: string | null; offerSdp: string | null; answerSdp: string | null }[]> {
  assertCan(actor.role, 'inbox.reply');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const acc = await sandboxAccount(db);
    await expireStaleCalls(db, actor.workspaceId);
    const r = await db.query<{ id: string; direction: 'inbound' | 'outbound'; status: CallStatusValue; phone: string | null; offer_sdp: string | null; answer_sdp: string | null }>(
      `select k.id, k.direction, k.status, c.phone_e164 as phone, k.offer_sdp, k.answer_sdp from calls k left join contacts c on c.id = k.contact_id
        where k.channel_account_id = $1 and (k.status in ('ringing', 'answered') or k.ended_at > now() - interval '30 seconds')
        order by k.ringing_at desc limit 10`,
      [acc.id],
    );
    // The customer's phone sees the agent's offer (outbound) and the agent's answer (inbound).
    return r.rows.map((x) => ({
      id: x.id,
      direction: x.direction,
      status: x.status,
      phone: x.phone,
      offerSdp: x.direction === 'outbound' ? x.offer_sdp : null,
      answerSdp: x.direction === 'inbound' ? x.answer_sdp : null,
    }));
  });
}

async function sandboxCall(db: Queryable, callId: string) {
  await sandboxAccount(db);
  const c = await callRef(db, callId);
  if (!c) throw new CallError('not_found', 'Call not found.');
  // Never let the test phone touch a call on a real number.
  const a = await db.query<{ provider: string }>(`select provider from channel_accounts where id = $1`, [c.channel_account_id]);
  if (a.rows[0]?.provider !== 'sandbox') throw new CallError('invalid', 'The test phone works with a test number only.');
  return c;
}

/** The customer picks up an agent's call on the test phone. */
export async function simulateCustomerAnswer(pool: Pool, actor: Actor, callId: string, answerSdp: string): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  const sdp = normaliseSdp(answerSdp);
  const problems = validateSdp(sdp, 'answer');
  if (problems.length) throw new CallError('invalid', `The test phone could not set up the call (${problems[0]}).`);
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const c = await sandboxCall(db, callId);
    if (c.direction !== 'outbound' || c.status !== 'ringing') throw new CallError('gone', 'This call is over.');
    const at = new Date();
    await applyCallEvent(db, actor.workspaceId, c.channel_account_id, {
      kind: 'call_event', phoneNumberId: 'sandbox', callId: c.external_call_id, event: 'connect', direction: 'outbound', from: '', to: '', contactName: null,
      sdpType: 'answer', sdp, status: null, startedAt: null, endedAt: null, durationSeconds: null, errorCode: null, errorMessage: null, ctaPayload: null, bizOpaque: null, at,
    } as CallEvent);
    await applyCallStatus(db, { kind: 'call_status', phoneNumberId: 'sandbox', callId: c.external_call_id, status: 'accepted', recipient: null, bizOpaque: null, at } as CallStatusEvent);
  });
}

/** The customer hangs up (or declines a ringing call) on the test phone. */
export async function simulateCustomerHangUp(pool: Pool, actor: Actor, callId: string): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const c = await sandboxCall(db, callId);
    if (c.status !== 'ringing' && c.status !== 'answered') return;
    const at = new Date();
    if (c.direction === 'outbound' && c.status === 'ringing') {
      await applyCallStatus(db, { kind: 'call_status', phoneNumberId: 'sandbox', callId: c.external_call_id, status: 'rejected', recipient: null, bizOpaque: null, at } as CallStatusEvent);
      return;
    }
    const duration = c.answered_at ? Math.max(0, Math.round((at.getTime() - c.answered_at.getTime()) / 1000)) : null;
    await applyCallEvent(db, actor.workspaceId, c.channel_account_id, {
      kind: 'call_event', phoneNumberId: 'sandbox', callId: c.external_call_id, event: 'terminate', direction: c.direction, from: '', to: '', contactName: null,
      sdpType: null, sdp: null, status: 'completed', startedAt: c.answered_at, endedAt: at, durationSeconds: duration, errorCode: null, errorMessage: null,
      ctaPayload: null, bizOpaque: null, at,
    } as CallEvent);
  });
}

/** The customer taps Allow / Always allow / Don't allow on the test phone. */
export async function simulatePermissionReply(pool: Pool, actor: Actor, input: { phone: string; accept: boolean; permanent?: boolean }): Promise<void> {
  assertCan(actor.role, 'inbox.reply');
  const from = waId(input.phone);
  await withWorkspace(pool, userCtx(actor), async (db) => {
    await sandboxAccount(db);
    const ok = await applyPermissionReply(db, actor.workspaceId, {
      kind: 'call_permission_reply',
      phoneNumberId: 'sandbox',
      from,
      messageId: `sbx.perm.${randomUUID()}`,
      contactName: null,
      response: input.accept ? 'accept' : 'reject',
      permanent: Boolean(input.permanent),
      expiresAt: null,
      source: 'user_action',
      at: new Date(),
    } as PermissionReply);
    if (!ok) throw new CallError('not_found', 'No contact with this phone number. Send them a message first.');
  });
}

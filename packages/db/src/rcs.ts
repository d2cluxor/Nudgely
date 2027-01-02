import { randomBytes } from 'node:crypto';
import {
  RBM_AGENT_ID,
  RCS_LIMITS,
  assertCan,
  cleanRcsCard,
  isIndianMobile,
  isRcsOptOut,
  normalizePhone,
  parseRbmPayload,
  promoWindow,
  rbmAgentMessage,
  sampleRcsCard,
  type RcsCard,
  type SmsPurpose,
  type WorkspaceRole,
} from '@nudgely/core';
import type { CredentialVault } from './credentials';
import { MAX_INBOUND_ATTEMPTS } from './shopify-sync';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * RCS Business Messaging (BUILD-PLAN C2 part 2; migration 068).
 *
 * An SMS template can carry an RCS card. `queueSms` sends the card instead of the SMS when the
 * brand has an RCS agent; this file sends it (after a capability check), waits for delivery,
 * revokes it when the wait is over, and turns any failure into the template's SMS
 * (`queueSmsFallbacks` in sms.ts picks up failed 'rcs' messages).
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const webhookKey = () => randomBytes(24).toString('base64url');

export class RcsError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'exists' | 'not_ready',
    message: string,
  ) {
    super(message);
    this.name = 'RcsError';
  }
}

async function audit(db: Queryable, actor: Actor, action: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'channel_accounts', $4, $5)`,
    [actor.workspaceId, actor.userId, action, id, after],
  );
}

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------
export interface RcsAgent {
  id: string;
  provider: 'rcs_google' | 'rcs_sandbox';
  agentId: string;
  displayName: string;
  webhookKey: string | null;
  status: string;
  stats: { sent7d: number; delivered7d: number; read7d: number; toSms7d: number };
}

export async function listRcsAgents(pool: Pool, actor: Actor): Promise<RcsAgent[]> {
  assertCan(actor.role, 'channels.read');
  const admin = actor.role === 'owner' || actor.role === 'admin';
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string; provider: RcsAgent['provider']; rcs_agent_id: string; display_name: string; rcs_webhook_key: string | null; status: string;
      sent: number; delivered: number; read: number; to_sms: number;
    }>(
      `select a.id, a.provider, a.rcs_agent_id, a.display_name, a.rcs_webhook_key, a.status,
              count(m.id) filter (where m.status in ('sent', 'delivered', 'read'))::int as sent,
              count(m.id) filter (where m.status in ('delivered', 'read'))::int as delivered,
              count(m.id) filter (where m.status = 'read')::int as read,
              count(m.id) filter (where m.status = 'failed')::int as to_sms
         from channel_accounts a
         left join messages m on m.channel_account_id = a.id and m.created_at > now() - interval '7 days'
        where a.channel = 'rcs' and a.status <> 'disconnected'
        group by a.id order by a.created_at`,
    );
    return r.rows.map((x) => ({
      id: x.id, provider: x.provider, agentId: x.rcs_agent_id, displayName: x.display_name, webhookKey: admin ? x.rcs_webhook_key : null,
      status: x.status, stats: { sent7d: x.sent, delivered7d: x.delivered, read7d: x.read, toSms7d: x.to_sms },
    }));
  });
}

export function cleanAgentId(raw: string): string {
  const v = raw.trim().toLowerCase();
  if (!RBM_AGENT_ID.test(v)) throw new RcsError('invalid', 'The agent id ends in @rbm.goog, like rose_co_agent@rbm.goog.');
  return v;
}

/** Connect a Google RBM agent (the key file was checked with Google first). */
export async function connectRcs(
  pool: Pool,
  vault: CredentialVault,
  actor: Actor,
  input: { agentId: string; name: string; secret: string },
): Promise<string> {
  assertCan(actor.role, 'channels.manage');
  const agentId = cleanAgentId(input.agentId);
  const name = input.name.trim().slice(0, 80) || 'RCS agent';
  return withWorkspace(pool, ctx(actor), async (db) => {
    const existing = await db.query(`select 1 from channel_accounts where channel = 'rcs' and provider <> 'rcs_sandbox' and status <> 'disconnected'`);
    if (existing.rowCount) throw new RcsError('exists', 'An RCS agent is already connected. Disconnect it first.');
    const cred = await vault.store(db, actor.workspaceId, { provider: 'rcs_google', purpose: 'rcs_service_account', secret: input.secret });
    const r = await db.query<{ id: string }>(
      `insert into channel_accounts (workspace_id, channel, provider, display_name, status, credential_id, rcs_agent_id, rcs_webhook_key,
                                     connected_at, last_health_check_at, config)
       values ($1, 'rcs', 'rcs_google', $2, 'active', $3, $4, $5, now(), now(), '{}') returning id`,
      [actor.workspaceId, name, cred.id, agentId, webhookKey()],
    );
    await audit(db, actor, 'channel.rcs_connected', r.rows[0]!.id, { agent_id: agentId });
    return r.rows[0]!.id;
  });
}

/** A test agent: numbers ending 2222 have no RCS, 3333 never open the card, the rest get it at once. */
export async function addSandboxRcs(pool: Pool, actor: Actor): Promise<string> {
  assertCan(actor.role, 'channels.manage');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const existing = await db.query(`select 1 from channel_accounts where provider = 'rcs_sandbox' and status <> 'disconnected'`);
    if (existing.rowCount) throw new RcsError('exists', 'This workspace already has a test RCS agent.');
    const r = await db.query<{ id: string }>(
      `insert into channel_accounts (workspace_id, channel, provider, display_name, status, rcs_agent_id, rcs_webhook_key, connected_at, config)
       values ($1, 'rcs', 'rcs_sandbox', 'Test RCS agent', 'active', $2, $3, now(), '{"sandbox": true}') returning id`,
      [actor.workspaceId, `test_${actor.workspaceId.replace(/-/g, '').slice(0, 12)}_agent@rbm.goog`, webhookKey()],
    );
    await audit(db, actor, 'channel.rcs_sandbox_added', r.rows[0]!.id, {});
    return r.rows[0]!.id;
  });
}

// ---------------------------------------------------------------------------
// Cards on SMS templates
// ---------------------------------------------------------------------------
/** Save (or remove, with null) the RCS card of an SMS template. */
export async function saveRcsCard(pool: Pool, actor: Actor, templateId: string, card: unknown | null, waitSeconds: number): Promise<void> {
  assertCan(actor.role, 'templates.write');
  if (!isUuid(templateId)) throw new RcsError('not_found', 'Template not found.');
  let value: RcsCard | null = null;
  if (card != null) {
    const c = cleanRcsCard(card);
    if (!c.ok) throw new RcsError('invalid', c.error);
    value = c.value;
  }
  const w = RCS_LIMITS.waitSeconds;
  const wait = Number.isFinite(waitSeconds) ? Math.min(Math.max(Math.round(waitSeconds), w.min), w.max) : w.default;
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query(`update sms_templates set rcs_card = $2, rcs_wait_seconds = $3, updated_at = now() where id = $1 and archived_at is null`, [
      templateId, value, wait,
    ]);
    if (!r.rowCount) throw new RcsError('not_found', 'Template not found.');
  });
}

/** Send the card with sample values to a number (no SMS follows a test card). */
export async function testRcsCard(pool: Pool, actor: Actor, templateId: string, phone: string): Promise<string> {
  assertCan(actor.role, 'templates.write');
  const p = normalizePhone(phone);
  if (!p.ok || !isIndianMobile(p.e164)) throw new RcsError('invalid', 'Enter an Indian mobile number, like 98765 43210.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const t = await db.query<{ id: string; purpose: SmsPurpose; rcs_card: RcsCard | null; rcs_wait_seconds: number }>(
      `select id, purpose, rcs_card, rcs_wait_seconds from sms_templates where id = $1 and archived_at is null`,
      [isUuid(templateId) ? templateId : null],
    );
    const tpl = t.rows[0];
    if (!tpl) throw new RcsError('not_found', 'Template not found.');
    if (!tpl.rcs_card) throw new RcsError('not_ready', 'Add an RCS card first.');
    const agent = await db.query<{ id: string; rcs_agent_id: string }>(
      `select id, rcs_agent_id from channel_accounts where channel = 'rcs' and status = 'active' order by (provider = 'rcs_sandbox'), created_at limit 1`,
    );
    if (!agent.rows[0]) throw new RcsError('not_ready', 'Connect an RCS agent in Settings → Channels first.');
    const brand = await db.query<{ name: string }>(`select name from workspaces where id = $1`, [actor.workspaceId]);
    const card = sampleRcsCard(tpl.rcs_card, brand.rows[0]?.name);
    const r = await db.query<{ id: string }>(
      `insert into messages (workspace_id, channel, channel_account_id, to_address, purpose, idempotency_key, status, rendered, sms_template_id)
       values ($1, 'rcs', $2, $3, $4, $5, 'queued', $6, $7) returning id`,
      [
        actor.workspaceId, agent.rows[0].id, p.e164, tpl.purpose === 'marketing' ? 'marketing' : 'transactional', `rcstest:${tpl.id}:${Date.now()}`,
        {
          kind: 'rcs', test: true, agent_id: agent.rows[0].rcs_agent_id, card, purpose: tpl.purpose, wait_seconds: tpl.rcs_wait_seconds,
          body: rbmAgentMessage({ card }, { purpose: tpl.purpose, ttlSeconds: tpl.rcs_wait_seconds }),
        },
        tpl.id,
      ],
    );
    return r.rows[0]!.id;
  });
}

// ---------------------------------------------------------------------------
// Sending, waiting, revoking
// ---------------------------------------------------------------------------
export interface RcsJob {
  id: string;
  accountId: string;
  provider: string;
  agentId: string;
  to: string;
  body: Record<string, unknown>;
}

/** Claim due cards (status → sending). Promotional ones outside 10:00–21:00 wait like SMS. */
export async function claimRcs(pool: Pool, workspaceId: string, limit = 50): Promise<RcsJob[]> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ id: string; channel_account_id: string; provider: string; status: string; to_address: string | null; rendered: Record<string, unknown> }>(
      `select m.id, m.channel_account_id, a.provider, a.status::text as status, m.to_address, m.rendered
         from messages m join channel_accounts a on a.id = m.channel_account_id
        where m.channel = 'rcs' and m.status = 'queued' and (m.scheduled_at is null or m.scheduled_at <= now())
        order by m.created_at limit $1 for update of m skip locked`,
      [Math.min(Math.max(limit, 1), 200)],
    );
    const jobs: RcsJob[] = [];
    for (const m of r.rows) {
      const rd = m.rendered ?? {};
      if (m.status !== 'active' || !m.to_address || typeof rd.agent_id !== 'string' || !rd.body || typeof rd.body !== 'object') {
        await fail(db, workspaceId, m.id, m.status !== 'active' ? 'channel_paused' : 'not_ready');
        continue;
      }
      if (rd.purpose === 'marketing') {
        const w = promoWindow(new Date());
        if (!w.open) {
          await db.query(`update messages set scheduled_at = $2, updated_at = now() where id = $1`, [m.id, w.next]);
          continue;
        }
      }
      await db.query(`update messages set status = 'sending', updated_at = now() where id = $1`, [m.id]);
      jobs.push({ id: m.id, accountId: m.channel_account_id, provider: m.provider, agentId: rd.agent_id, to: m.to_address, body: rd.body as Record<string, unknown> });
    }
    return jobs;
  });
}

async function event(db: Queryable, workspaceId: string, messageId: string, type: 'sent' | 'delivered' | 'read' | 'failed' | 'clicked', code: string | null, at = new Date()) {
  await db.query(
    `insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, provider_status, error_code)
     select $1, $2, id, created_at, $4::message_event_type, $5, $6 from messages where id = $3`,
    [workspaceId, at, messageId, type, type, code],
  );
}

/** A card that cannot be delivered fails; a failed card with an SMS fallback is turned into the SMS. */
async function fail(db: Queryable, workspaceId: string, id: string, code: string, at = new Date()) {
  const r = await db.query(
    `update messages set status = 'failed', error_code = $2, failed_at = coalesce(failed_at, $3), updated_at = now()
      where id = $1 and status not in ('delivered', 'read', 'failed')`,
    [id, code.slice(0, 60), at],
  );
  if (r.rowCount) await event(db, workspaceId, id, 'failed', code.slice(0, 40), at);
}

export type RcsSendOutcome =
  | { kind: 'sent'; delivered?: boolean }
  | { kind: 'unreachable' }
  | { kind: 'error'; error: string; retry: boolean };

export async function recordRcsResult(pool: Pool, workspaceId: string, job: Pick<RcsJob, 'id'>, out: RcsSendOutcome): Promise<void> {
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    if (out.kind === 'sent') {
      await db.query(
        `update messages set status = 'sent', provider_message_id = id::text, sent_at = now(), updated_at = now(),
                pricing_category = case when rendered->>'purpose' = 'marketing' then 'rcs_promo' else 'rcs_trans' end,
                rendered = rendered || jsonb_build_object('rcs_expires_at', now() + make_interval(secs => coalesce((rendered->>'wait_seconds')::int, 300)))
          where id = $1`,
        [job.id],
      );
      await event(db, workspaceId, job.id, 'sent', null);
      if (out.delivered) await applyStatus(db, workspaceId, job.id, 'delivered', new Date());
      return;
    }
    if (out.kind === 'error' && out.retry) {
      const r = await db.query(
        `update messages set status = 'queued', scheduled_at = now() + interval '1 minute', error_code = $2, updated_at = now(),
                rendered = rendered || jsonb_build_object('attempts', coalesce((rendered->>'attempts')::int, 0) + 1)
          where id = $1 and coalesce((rendered->>'attempts')::int, 0) < 3`,
        [job.id, out.error.slice(0, 60)],
      );
      if (r.rowCount) return;
    }
    await fail(db, workspaceId, job.id, out.kind === 'unreachable' ? 'rcs_unreachable' : `rcs_${out.error}`);
  });
}

/** Cards past their wait that were not delivered: the task revokes them, then the SMS goes. */
export async function expiredRcs(pool: Pool, workspaceId: string, limit = 100): Promise<RcsJob[]> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ id: string; channel_account_id: string; provider: string; to_address: string; rendered: Record<string, unknown> }>(
      `select m.id, m.channel_account_id, a.provider, m.to_address, m.rendered
         from messages m join channel_accounts a on a.id = m.channel_account_id
        where m.channel = 'rcs' and m.status = 'sent' and (m.rendered->>'rcs_expires_at')::timestamptz <= now()
        order by m.created_at limit $1`,
      [Math.min(Math.max(limit, 1), 500)],
    );
    return r.rows.map((m) => ({
      id: m.id, accountId: m.channel_account_id, provider: m.provider, agentId: String(m.rendered.agent_id ?? ''), to: m.to_address, body: {},
    }));
  });
}

export async function recordRcsRevoke(pool: Pool, workspaceId: string, id: string, result: 'revoked' | 'delivered' | 'error'): Promise<void> {
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    if (result === 'revoked') await fail(db, workspaceId, id, 'rcs_expired');
    else if (result === 'delivered') await applyStatus(db, workspaceId, id, 'delivered', new Date());
    else
      await db.query(
        `update messages set rendered = rendered || jsonb_build_object('rcs_expires_at', now() + interval '5 minutes'), updated_at = now() where id = $1 and status = 'sent'`,
        [id],
      );
  });
}

async function applyStatus(db: Queryable, workspaceId: string, id: string, status: 'delivered' | 'read', at: Date): Promise<boolean> {
  const order = status === 'read' ? `('sent', 'delivered')` : `('sent')`;
  const r = await db.query(
    `update messages set status = $2::message_status, delivered_at = coalesce(delivered_at, $3), read_at = case when $2 = 'read' then coalesce(read_at, $3) else read_at end,
            updated_at = now()
      where id = $1 and status in ${order}`,
    [id, status, at],
  );
  if (!r.rowCount) return false;
  await event(db, workspaceId, id, status, null, at);
  return true;
}

// ---------------------------------------------------------------------------
// Webhook events (inbound_events provider google_rbm)
// ---------------------------------------------------------------------------
export type RcsVerifier = (accountId: string, data: Buffer, signature: string | null) => Promise<boolean>;

/**
 * Events stored by the ingress: `{provider, key, data (base64), signature}`. Google's events are
 * used only when X-Goog-Signature matches the agent's client token (checked by `verify`).
 */
export async function processRcsEvents(pool: Pool, workspaceId: string, verify: RcsVerifier, limit = 100): Promise<{ processed: number; rejected: number; failed: number }> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ id: string; payload: { provider?: string; key?: string; data?: string; signature?: string | null } }>(
      `select id, payload from inbound_events
        where provider = 'google_rbm' and (status = 'received' or (status = 'failed' and attempts < ${MAX_INBOUND_ATTEMPTS}
          and coalesce(processed_at, received_at) <= now() - make_interval(mins => attempts * attempts)))
        order by received_at limit $1 for update skip locked`,
      [Math.min(Math.max(limit, 1), 500)],
    );
    let processed = 0;
    let rejected = 0;
    let failed = 0;
    for (const ev of r.rows) {
      try {
        const p = ev.payload ?? {};
        const acc = await db.query<{ id: string; provider: string; rcs_agent_id: string }>(
          `select id, provider, rcs_agent_id from channel_accounts where channel = 'rcs' and rcs_webhook_key = $1 limit 1`,
          [String(p.key ?? '')],
        );
        const account = acc.rows[0];
        const data = Buffer.from(String(p.data ?? ''), 'base64');
        const ok = account && (account.provider === 'rcs_sandbox' || (await verify(account.id, data, p.signature ?? null)));
        if (!account || !ok) {
          await db.query(`update inbound_events set status = 'ignored', attempts = attempts + 1, processed_at = now(), last_error = $2 where id = $1`, [
            ev.id, account ? 'bad_signature' : 'unknown_agent',
          ]);
          rejected++;
          continue;
        }
        let json: unknown = null;
        try {
          json = JSON.parse(data.toString('utf8'));
        } catch {
          json = null;
        }
        await applyRbmEvent(db, workspaceId, account, json);
        await db.query(`update inbound_events set status = 'processed', attempts = attempts + 1, processed_at = now(), last_error = null where id = $1`, [ev.id]);
        processed++;
      } catch (err) {
        await db.query(`update inbound_events set status = 'failed', attempts = attempts + 1, processed_at = now(), last_error = $2 where id = $1`, [ev.id, String(err).slice(0, 200)]);
        failed++;
      }
    }
    return { processed, rejected, failed };
  });
}

async function applyRbmEvent(db: Queryable, workspaceId: string, account: { id: string; rcs_agent_id: string }, raw: unknown): Promise<void> {
  const e = parseRbmPayload(raw);
  if (e.kind === 'ignored' || e.agentId !== account.rcs_agent_id) return;
  if (e.kind === 'status') {
    const m = await db.query<{ id: string }>(`select id from messages where channel = 'rcs' and provider_message_id = $1 and channel_account_id = $2 limit 1`, [
      e.messageId, account.id,
    ]);
    if (!m.rows[0]) return;
    if (e.status === 'revoked') await fail(db, workspaceId, m.rows[0].id, 'rcs_expired', e.at);
    else {
      if (e.status === 'read') await applyStatus(db, workspaceId, m.rows[0].id, 'delivered', e.at);
      await applyStatus(db, workspaceId, m.rows[0].id, e.status, e.at);
    }
    return;
  }
  if (e.kind === 'unsubscribe') {
    // The app's Unsubscribe button: the same opt-out as replying STOP, without crediting a click.
    const c = await db.query<{ contact_id: string | null }>(
      `select contact_id from messages where channel = 'rcs' and channel_account_id = $1 and to_address = $2 and contact_id is not null
        order by created_at desc limit 1`,
      [account.id, e.phone],
    );
    const k = await db.query<{ id: string }>(`select id from contacts where phone_e164 = $1 and deleted_at is null limit 1`, [e.phone]);
    const contactId = c.rows[0]?.contact_id ?? k.rows[0]?.id;
    if (contactId) await withdrawSmsOffers(db, workspaceId, contactId, { event: 'UNSUBSCRIBE', channel: 'rcs', event_id: e.eventId }, e.at);
    return;
  }
  // A reply or a button tap: credit the latest card to this phone, and honour STOP for SMS/RCS offers.
  const last = await db.query<{ id: string; contact_id: string | null }>(
    `select id, contact_id from messages where channel = 'rcs' and channel_account_id = $1 and to_address = $2 and status in ('sent', 'delivered', 'read')
      order by created_at desc limit 1`,
    [account.id, e.phone],
  );
  const msg = last.rows[0];
  if (msg) await event(db, workspaceId, msg.id, 'clicked', e.postback ? e.postback.slice(0, 40) : 'reply', e.at);
  if (isRcsOptOut(e.text)) {
    const c = await db.query<{ id: string }>(`select id from contacts where phone_e164 = $1 and deleted_at is null limit 1`, [e.phone]);
    const contactId = msg?.contact_id ?? c.rows[0]?.id;
    if (!contactId) return;
    await withdrawSmsOffers(db, workspaceId, contactId, { keyword: e.text.trim().slice(0, 20), channel: 'rcs', provider_message_id: e.messageId }, e.at);
  }
}

/** Withdraws SMS/RCS marketing consent (RCS offers use it), once: a second opt-out changes nothing. */
async function withdrawSmsOffers(db: Queryable, workspaceId: string, contactId: string, evidence: Record<string, unknown>, at: Date): Promise<void> {
  const cur = await db.query<{ status: string }>(`select status::text from consents where contact_id = $1 and channel = 'sms' and purpose = 'marketing'`, [contactId]);
  if (cur.rows[0]?.status === 'withdrawn') return;
  await db.query(
    `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, actor_id, evidence, occurred_at)
     values ($1, $2, 'sms', 'marketing', 'withdraw', 'keyword', 'inbound_opt_out_keyword', 'contact', $2, $3, $4)`,
    [workspaceId, contactId, evidence, at],
  );
}

export async function workspacesWithPendingRcsEvents(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_pending_inbound('google_rbm', $1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

/** The decrypted key file of an agent (for sends and signature checks). */
export async function rcsAccountSecret(pool: Pool, vault: CredentialVault, workspaceId: string, accountId: string): Promise<string | null> {
  if (!isUuid(accountId)) return null;
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const a = await db.query<{ credential_id: string | null }>(`select credential_id from channel_accounts where id = $1 and channel = 'rcs'`, [accountId]);
    const cred = a.rows[0]?.credential_id;
    if (!cred) return null;
    try {
      return await vault.use(db, workspaceId, cred, async (s) => s.toString('utf8'));
    } catch {
      return null;
    }
  });
}

/** Recent cards for the channels page. */
export async function recentRcs(pool: Pool, actor: Actor, limit = 10): Promise<Array<{ id: string; to: string; title: string; status: string; error: string | null; test: boolean; at: Date }>> {
  assertCan(actor.role, 'channels.read');
  const pii = actor.role === 'owner' || actor.role === 'admin' || actor.role === 'support';
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; to_address: string | null; title: string | null; status: string; error_code: string | null; test: boolean; created_at: Date }>(
      `select id, to_address, rendered->'card'->>'title' as title, status::text, error_code, idempotency_key like 'rcstest:%' as test, created_at
         from messages where channel = 'rcs' order by created_at desc limit $1`,
      [Math.min(Math.max(limit, 1), 50)],
    );
    return r.rows.map((x) => ({
      id: x.id, to: x.to_address ? (pii ? x.to_address : `${x.to_address.slice(0, 5)}•••••${x.to_address.slice(-2)}`) : '—',
      title: pii ? (x.title ?? '') : 'RCS card', status: x.status, error: x.error_code, test: x.test, at: x.created_at,
    }));
  });
}

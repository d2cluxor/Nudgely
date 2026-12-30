import { randomBytes, randomInt } from 'node:crypto';
import {
  DLT_CATEGORY,
  DLT_ID,
  SMS_LIMITS,
  assertCan,
  cleanSmsTemplate,
  fillRcsCard,
  fillSms,
  rbmAgentMessage,
  type RcsCard,
  headerProblem,
  isIndianMobile,
  normalizePhone,
  promoWindow,
  sampleSms,
  smsSegments,
  type DltCategory,
  type SmsDeliveryState,
  type SmsPurpose,
  type WorkspaceRole,
} from '@nudgely/core';
import type { CredentialVault } from './credentials';
import { marketingHeldOut } from './holdouts';
import { MAX_INBOUND_ATTEMPTS } from './shopify-sync';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * SMS over India DLT (BUILD-PLAN C2, doc 07 §6; migration 067).
 *
 * - A sender is a channel account with the brand's DLT entity id and headers; its aggregator key is
 *   in the vault. Test senders send nothing.
 * - Templates hold the brand's text with {{tokens}}; the DLT text is generated for them to register.
 * - `queueSms` checks the SMS gate and inserts a queued message; the SMS task claims and sends them
 *   (`claimSms` / `recordSmsResult`), holding promotional ones for 10:00–21:00 India time.
 * - A WhatsApp message with rendered.sms_fallback gets one SMS when it fails (`queueSmsFallbacks`).
 * - Delivery reports update the message; DND numbers are suppressed for promotional SMS for 30 days.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export class SmsError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'exists' | 'limit' | 'not_ready',
    message: string,
  ) {
    super(message);
    this.name = 'SmsError';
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
// Senders
// ---------------------------------------------------------------------------
export interface SmsSender {
  id: string;
  provider: 'sms_msg91' | 'sms_sandbox';
  displayName: string;
  dltEntityId: string | null;
  header: string | null;
  promoHeader: string | null;
  webhookKey: string | null;
  status: string;
  stats: { sent7d: number; delivered7d: number; failed7d: number; segments7d: number };
}

export async function listSmsSenders(pool: Pool, actor: Actor): Promise<SmsSender[]> {
  assertCan(actor.role, 'channels.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string; provider: SmsSender['provider']; display_name: string; dlt_entity_id: string | null; sms_header: string | null;
      sms_promo_header: string | null; sms_webhook_key: string | null; status: string; sent: number; delivered: number; failed: number; segments: number;
    }>(
      `select a.id, a.provider, a.display_name, a.dlt_entity_id, a.sms_header, a.sms_promo_header, a.sms_webhook_key, a.status,
              count(m.id) filter (where m.status in ('sent', 'delivered', 'read'))::int as sent,
              count(m.id) filter (where m.status in ('delivered', 'read'))::int as delivered,
              count(m.id) filter (where m.status = 'failed')::int as failed,
              coalesce(sum(m.sms_segments) filter (where m.status in ('sent', 'delivered', 'read')), 0)::int as segments
         from channel_accounts a
         left join messages m on m.channel_account_id = a.id and m.created_at > now() - interval '7 days'
        where a.channel = 'sms' and a.status <> 'disconnected'
        group by a.id order by a.created_at`,
    );
    return r.rows.map((x) => ({
      id: x.id, provider: x.provider, displayName: x.display_name, dltEntityId: x.dlt_entity_id, header: x.sms_header,
      promoHeader: x.sms_promo_header, webhookKey: can(actor.role) ? x.sms_webhook_key : null, status: x.status,
      stats: { sent7d: x.sent, delivered7d: x.delivered, failed7d: x.failed, segments7d: x.segments },
    }));
  });
}
const can = (role: WorkspaceRole) => role === 'owner' || role === 'admin';

export interface SmsSenderInput {
  dltEntityId: string;
  header: string;
  promoHeader: string;
}

function cleanSender(input: SmsSenderInput): { dltEntityId: string; header: string; promoHeader: string | null } {
  const dltEntityId = input.dltEntityId.replace(/\s/g, '');
  const header = input.header.trim().toUpperCase();
  const promoHeader = input.promoHeader.trim() || null;
  if (!DLT_ID.test(dltEntityId)) throw new SmsError('invalid', 'The DLT entity id (PE-ID) is the long number from your DLT portal.');
  const h = headerProblem(header, 'service');
  if (h) throw new SmsError('invalid', h);
  const p = promoHeader ? headerProblem(promoHeader, 'promotional') : null;
  if (p) throw new SmsError('invalid', p);
  return { dltEntityId, header, promoHeader };
}

const webhookKey = () => randomBytes(24).toString('base64url');

/** Connect an aggregator account (the key was checked with the aggregator first). */
export async function connectSms(pool: Pool, vault: CredentialVault, actor: Actor, input: SmsSenderInput & { provider: 'sms_msg91'; key: string }): Promise<string> {
  assertCan(actor.role, 'channels.manage');
  const c = cleanSender(input);
  if (input.key.trim().length < 10) throw new SmsError('invalid', 'That key looks incomplete.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const existing = await db.query(`select 1 from channel_accounts where channel = 'sms' and provider <> 'sms_sandbox' and status <> 'disconnected'`);
    if (existing.rowCount) throw new SmsError('exists', 'An SMS provider is already connected. Disconnect it first.');
    const cred = await vault.store(db, actor.workspaceId, { provider: input.provider, purpose: 'sms_api_key', secret: input.key.trim() });
    const r = await db.query<{ id: string }>(
      `insert into channel_accounts (workspace_id, channel, provider, display_name, status, credential_id, dlt_entity_id, sms_header, sms_promo_header,
                                     sms_webhook_key, connected_at, last_health_check_at, config)
       values ($1, 'sms', $2, $3, 'active', $4, $5, $6, $7, $8, now(), now(), '{}') returning id`,
      [actor.workspaceId, input.provider, `SMS ${c.header}`, cred.id, c.dltEntityId, c.header, c.promoHeader, webhookKey()],
    );
    await audit(db, actor, 'channel.sms_connected', r.rows[0]!.id, { provider: input.provider, header: c.header, promo_header: c.promoHeader });
    return r.rows[0]!.id;
  });
}

/** A test sender: SMS are "sent" and reported delivered (numbers ending 1111: DND; 0000: invalid). */
export async function addSandboxSms(pool: Pool, actor: Actor): Promise<string> {
  assertCan(actor.role, 'channels.manage');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const existing = await db.query(`select 1 from channel_accounts where provider = 'sms_sandbox' and status <> 'disconnected'`);
    if (existing.rowCount) throw new SmsError('exists', 'This workspace already has a test SMS sender.');
    const pe = `1201${String(randomInt(10 ** 12)).padStart(15, '0')}`;
    const r = await db.query<{ id: string }>(
      `insert into channel_accounts (workspace_id, channel, provider, display_name, status, dlt_entity_id, sms_header, sms_promo_header,
                                     sms_webhook_key, connected_at, config)
       values ($1, 'sms', 'sms_sandbox', 'Test SMS sender', 'active', $2, 'TESTSM', '100001', $3, now(), '{"sandbox": true}') returning id`,
      [actor.workspaceId, pe, webhookKey()],
    );
    await audit(db, actor, 'channel.sms_sandbox_added', r.rows[0]!.id, {});
    return r.rows[0]!.id;
  });
}

export async function updateSmsSender(pool: Pool, actor: Actor, accountId: string, input: SmsSenderInput): Promise<void> {
  assertCan(actor.role, 'channels.manage');
  const c = cleanSender(input);
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query(
      `update channel_accounts set dlt_entity_id = $2, sms_header = $3, sms_promo_header = $4, display_name = $5, updated_at = now()
        where id = $1 and channel = 'sms' and status <> 'disconnected'`,
      [accountId, c.dltEntityId, c.header, c.promoHeader, `SMS ${c.header}`],
    );
    if (!r.rowCount) throw new SmsError('not_found', 'SMS sender not found.');
    await audit(db, actor, 'channel.sms_updated', accountId, { header: c.header, promo_header: c.promoHeader });
  });
}

interface SenderRow {
  id: string;
  provider: string;
  dlt_entity_id: string | null;
  sms_header: string | null;
  sms_promo_header: string | null;
}

/** The sender SMS go out from: a real one before a test one. */
async function activeSender(db: Queryable): Promise<SenderRow | null> {
  const r = await db.query<SenderRow>(
    `select id, provider, dlt_entity_id, sms_header, sms_promo_header from channel_accounts
      where channel = 'sms' and status = 'active' order by (provider = 'sms_sandbox'), created_at limit 1`,
  );
  return r.rows[0] ?? null;
}

/** The RCS agent cards go out from: a real one before a test one. */
async function activeRcsAgent(db: Queryable): Promise<{ id: string; rcs_agent_id: string } | null> {
  const r = await db.query<{ id: string; rcs_agent_id: string }>(
    `select id, rcs_agent_id from channel_accounts
      where channel = 'rcs' and status = 'active' and rcs_agent_id is not null order by (provider = 'rcs_sandbox'), created_at limit 1`,
  );
  return r.rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------
export interface SmsTemplate {
  id: string;
  name: string;
  purpose: SmsPurpose;
  body: string;
  dltTemplateId: string | null;
  verifiedAt: Date | null;
  lastTestStatus: string | null;
  /** Optional RCS card sent first to phones with RCS (C2 part 2). */
  rcsCard: RcsCard | null;
  rcsWaitSeconds: number;
  stats: { sent30d: number; delivered30d: number; failed30d: number; rcs30d: number };
}

export async function listSmsTemplates(pool: Pool, actor: Actor): Promise<SmsTemplate[]> {
  assertCan(actor.role, 'templates.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string; name: string; purpose: SmsPurpose; body: string; dlt_template_id: string | null; verified_at: Date | null;
      last_test_status: string | null; sent: number; delivered: number; failed: number; rcs_card: RcsCard | null; rcs_wait_seconds: number; rcs: number;
    }>(
      `select t.id, t.name, t.purpose, t.body, t.dlt_template_id, t.verified_at, t.last_test_status, t.rcs_card, t.rcs_wait_seconds,
              count(m.id) filter (where m.channel = 'rcs' and m.status in ('delivered', 'read'))::int as rcs,
              count(m.id) filter (where m.status in ('sent', 'delivered', 'read'))::int as sent,
              count(m.id) filter (where m.status in ('delivered', 'read'))::int as delivered,
              count(m.id) filter (where m.status = 'failed')::int as failed
         from sms_templates t
         left join messages m on m.sms_template_id = t.id and m.created_at > now() - interval '30 days' and m.contact_id is not null
        where t.archived_at is null group by t.id order by t.created_at`,
    );
    return r.rows.map((x) => ({
      id: x.id, name: x.name, purpose: x.purpose, body: x.body, dltTemplateId: x.dlt_template_id, verifiedAt: x.verified_at,
      lastTestStatus: x.last_test_status, rcsCard: x.rcs_card, rcsWaitSeconds: x.rcs_wait_seconds,
      stats: { sent30d: x.sent, delivered30d: x.delivered, failed30d: x.failed, rcs30d: x.rcs },
    }));
  });
}

/** Create or update. Changing the text or the DLT id clears the verified mark: it must be tested again. */
export async function saveSmsTemplate(
  pool: Pool,
  actor: Actor,
  id: string | null,
  input: { name: string; purpose: SmsPurpose; body: string; dltTemplateId: string },
): Promise<string> {
  assertCan(actor.role, 'templates.write');
  const c = cleanSmsTemplate(input);
  if (!c.ok) throw new SmsError('invalid', c.error);
  const v = c.value;
  return withWorkspace(pool, ctx(actor), async (db) => {
    try {
      if (id) {
        const r = await db.query<{ id: string }>(
          `update sms_templates set name = $2, purpose = $3, body = $4, dlt_template_id = nullif($5, ''),
                  verified_at = case when body = $4 and coalesce(dlt_template_id, '') = $5 and purpose = $3 then verified_at end,
                  updated_at = now()
            where id = $1 and archived_at is null returning id`,
          [id, v.name, v.purpose, v.body, v.dltTemplateId],
        );
        if (!r.rowCount) throw new SmsError('not_found', 'Template not found.');
        return id;
      }
      const n = await db.query<{ n: number }>(`select count(*)::int as n from sms_templates where archived_at is null`);
      if (n.rows[0]!.n >= SMS_LIMITS.templates) throw new SmsError('limit', `Up to ${SMS_LIMITS.templates} SMS templates.`);
      const r = await db.query<{ id: string }>(
        `insert into sms_templates (workspace_id, name, purpose, body, dlt_template_id, created_by) values ($1, $2, $3, $4, nullif($5, ''), $6) returning id`,
        [actor.workspaceId, v.name, v.purpose, v.body, v.dltTemplateId, actor.userId],
      );
      return r.rows[0]!.id;
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new SmsError('exists', 'Another SMS template has that name.');
      throw err;
    }
  });
}

export async function archiveSmsTemplate(pool: Pool, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, 'templates.write');
  await withWorkspace(pool, ctx(actor), (db) => db.query(`update sms_templates set archived_at = now(), updated_at = now() where id = $1`, [id]));
}

interface TemplateRow {
  id: string;
  purpose: SmsPurpose;
  body: string;
  dlt_template_id: string | null;
  rcs_card: RcsCard | null;
  rcs_wait_seconds: number;
}

async function templateRow(db: Queryable, id: string): Promise<TemplateRow | null> {
  if (!isUuid(id)) return null;
  const r = await db.query<TemplateRow>(`select id, purpose, body, dlt_template_id, rcs_card, rcs_wait_seconds from sms_templates where id = $1 and archived_at is null`, [id]);
  return r.rows[0] ?? null;
}

/** Templates that can be picked in a journey (all live ones; sending needs a DLT id). */
export async function smsTemplateOptions(db: Queryable): Promise<Array<{ id: string; name: string; purpose: SmsPurpose; ready: boolean }>> {
  const r = await db.query<{ id: string; name: string; purpose: SmsPurpose; ready: boolean }>(
    `select id, name, purpose, dlt_template_id is not null as ready from sms_templates where archived_at is null order by name`,
  );
  return r.rows;
}

/** Send the template with sample values to a number (usually the brand's own) to check DLT. */
export async function testSmsTemplate(pool: Pool, actor: Actor, id: string, phone: string): Promise<string> {
  assertCan(actor.role, 'templates.write');
  const p = normalizePhone(phone);
  if (!p.ok || !isIndianMobile(p.e164)) throw new SmsError('invalid', 'Enter an Indian mobile number, like 98765 43210.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const t = await templateRow(db, id);
    if (!t) throw new SmsError('not_found', 'Template not found.');
    if (!t.dlt_template_id) throw new SmsError('not_ready', 'Add the DLT template id first.');
    const sender = await activeSender(db);
    if (!sender) throw new SmsError('not_ready', 'Connect an SMS provider in Settings → Channels first.');
    const brand = await db.query<{ name: string }>(`select name from workspaces where id = $1`, [actor.workspaceId]);
    const text = sampleSms(t.body, brand.rows[0]?.name);
    const r = await db.query<{ id: string }>(
      `insert into messages (workspace_id, channel, channel_account_id, to_address, purpose, idempotency_key, status, rendered, sms_template_id, sms_segments)
       values ($1, 'sms', $2, $3, $4, $5, 'queued', $6, $7, $8) returning id`,
      [actor.workspaceId, sender.id, p.e164, t.purpose === 'marketing' ? 'marketing' : 'transactional', `smstest:${t.id}:${Date.now()}`,
        renderedFor(sender, t, text, { test: true }), t.id, smsSegments(text).segments],
    );
    await db.query(`update sms_templates set last_test_status = 'queued', updated_at = now() where id = $1`, [t.id]);
    return r.rows[0]!.id;
  });
}

function renderedFor(sender: SenderRow, t: TemplateRow, text: string, extra: Record<string, unknown> = {}) {
  const category: DltCategory = DLT_CATEGORY[t.purpose];
  return {
    kind: 'sms', text, category, dlt_template_id: t.dlt_template_id, dlt_entity_id: sender.dlt_entity_id,
    header: category === 'promotional' ? sender.sms_promo_header : sender.sms_header, ...extra,
  };
}

// ---------------------------------------------------------------------------
// Gate and queue
// ---------------------------------------------------------------------------
/**
 * Can this contact get an SMS for this purpose? Indian mobile, not suppressed, and:
 * marketing needs SMS marketing consent (e.g. Shopify's SMS checkbox) and no DND mark;
 * order updates need an existing relationship (an order, or any transactional consent) and no SMS opt-out.
 */
export async function smsGate(db: Queryable, contactId: string, purpose: SmsPurpose): Promise<{ reason: string | null; phone: string | null; firstName: string | null }> {
  const r = await db.query<{ phone: string | null; first_name: string | null; live: boolean; blocked: string | null; marketing: string | null; transactional: string | null; customer: boolean }>(
    `select c.phone_e164 as phone, c.first_name, (c.deleted_at is null and c.pseudonymised_at is null) as live,
            (select s.reason from contact_identities i join suppression_list s on s.address_hmac = i.value_hmac and s.channel = 'sms'
                and (s.expires_at is null or s.expires_at > now())
              where i.contact_id = c.id and i.type = 'phone' and i.value = c.phone_e164 limit 1) as blocked,
            (select k.status::text from consents k where k.contact_id = c.id and k.channel = 'sms' and k.purpose = 'marketing' and (k.expires_at is null or k.expires_at > now())) as marketing,
            (select k.status::text from consents k where k.contact_id = c.id and k.channel = 'sms' and k.purpose = 'transactional') as transactional,
            (exists (select 1 from orders o where o.contact_id = c.id)
              or exists (select 1 from consents k where k.contact_id = c.id and k.purpose = 'transactional' and k.status = 'granted')) as customer
       from contacts c where c.id = $1`,
    [contactId],
  );
  const c = r.rows[0];
  const out = (reason: string | null) => ({ reason, phone: c?.phone ?? null, firstName: c?.first_name ?? null });
  if (!c || !c.live || !c.phone) return out('invalid_recipient');
  if (!isIndianMobile(c.phone)) return out('not_indian_number');
  if (c.blocked && (c.blocked !== 'dnd' || purpose === 'marketing')) return out(c.blocked === 'dnd' ? 'dnd' : 'suppressed');
  if (purpose === 'marketing') return out(c.marketing === 'granted' ? null : 'no_consent');
  if (c.transactional === 'withdrawn') return out('no_consent');
  return out(c.transactional === 'granted' || c.customer ? null : 'no_consent');
}

export type SmsValues = Partial<Record<string, string | null>>;

export type QueueSmsResult = { ok: true; messageId: string } | { ok: false; reason: string };

/**
 * Queue one SMS for a contact (gate, template ready, values fit). Idempotent on `key`.
 * Promotional SMS outside 10:00–21:00 are queued with scheduled_at at the next 10:00.
 */
export async function queueSms(
  db: Queryable,
  workspaceId: string,
  input: {
    contactId: string; templateId: string; values: SmsValues; key: string; journeyId?: string | null; enrollmentId?: string | null; fallbackFor?: string | null;
    /** What the SMS replaces: a failed WhatsApp message (default) or an undelivered RCS card. */
    fallbackFrom?: 'whatsapp' | 'rcs';
    /** Skip the RCS card (the SMS that follows a card that was not delivered). */
    noRcs?: boolean;
  },
): Promise<QueueSmsResult> {
  const dup = await db.query<{ id: string }>(`select id from messages where idempotency_key = $1 and channel in ('sms', 'rcs') limit 1`, [input.key]);
  if (dup.rows[0]) return { ok: true, messageId: dup.rows[0].id };
  const t = await templateRow(db, input.templateId);
  if (!t) return { ok: false, reason: 'template_missing' };
  if (!t.dlt_template_id) return { ok: false, reason: 'template_not_registered' };
  const sender = await activeSender(db);
  if (!sender || !sender.dlt_entity_id) return { ok: false, reason: 'channel_paused' };
  if (t.purpose === 'marketing' && !sender.sms_promo_header) return { ok: false, reason: 'no_promo_header' };
  const gate = await smsGate(db, input.contactId, t.purpose);
  if (gate.reason) return { ok: false, reason: gate.reason };
  // G1: promotional SMS/RCS (journey steps and fallbacks, campaign backups) skip the holdout.
  if (t.purpose === 'marketing' && (await marketingHeldOut(db, input.contactId, input.journeyId ?? null))) return { ok: false, reason: 'held_out' };
  const brand = await db.query<{ name: string }>(`select name from workspaces where id = $1`, [workspaceId]);
  const values: SmsValues = { brand_name: brand.rows[0]?.name.slice(0, 30) ?? null, first_name: gate.firstName, ...input.values };
  const filled = fillSms(t.body, values);
  if (filled.missing.length) return { ok: false, reason: 'missing_variable' };
  if (filled.tooLong.length) return { ok: false, reason: 'variable_too_long' };
  const window = t.purpose === 'marketing' ? promoWindow(new Date()) : { open: true, next: new Date() };
  // RCS first: the card goes to phones with RCS; the SMS follows only if the card is not delivered.
  const agent = !input.noRcs && t.rcs_card ? await activeRcsAgent(db) : null;
  if (agent && t.rcs_card) {
    const card = fillRcsCard(t.rcs_card, values);
    if (!card.missing.length) {
      const r = await db.query<{ id: string }>(
        `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, rendered,
                               sms_template_id, journey_id, journey_enrollment_id, scheduled_at)
         values ($1, 'rcs', $2, $3, $4, $5, $6, 'queued', $7, $8, $9, $10, $11) returning id`,
        [
          workspaceId, agent.id, input.contactId, gate.phone, t.purpose === 'marketing' ? 'marketing' : 'transactional', input.key,
          {
            kind: 'rcs', agent_id: agent.rcs_agent_id, text: filled.text, card: card.card, purpose: t.purpose, wait_seconds: t.rcs_wait_seconds,
            body: rbmAgentMessage({ card: card.card }, { purpose: t.purpose, ttlSeconds: t.rcs_wait_seconds }),
            sms_fallback: { template_id: t.id, values: input.values },
            ...(input.fallbackFor ? { fallback_for: input.fallbackFor, fallback_from: input.fallbackFrom ?? 'whatsapp' } : {}),
          },
          t.id, input.journeyId ?? null, input.enrollmentId ?? null, window.open ? null : window.next,
        ],
      );
      return { ok: true, messageId: r.rows[0]!.id };
    }
  }
  const r = await db.query<{ id: string }>(
    `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, rendered,
                           sms_template_id, sms_segments, journey_id, journey_enrollment_id, scheduled_at)
     values ($1, 'sms', $2, $3, $4, $5, $6, 'queued', $7, $8, $9, $10, $11, $12) returning id`,
    [
      workspaceId, sender.id, input.contactId, gate.phone, t.purpose === 'marketing' ? 'marketing' : 'transactional', input.key,
      renderedFor(sender, t, filled.text, input.fallbackFor ? { fallback_for: input.fallbackFor, fallback_from: input.fallbackFrom ?? 'whatsapp' } : {}), t.id,
      smsSegments(filled.text).segments, input.journeyId ?? null, input.enrollmentId ?? null, window.open ? null : window.next,
    ],
  );
  return { ok: true, messageId: r.rows[0]!.id };
}

/** Failed WhatsApp messages and undelivered RCS cards that carry an SMS fallback get it (once). */
export async function queueSmsFallbacks(pool: Pool, workspaceId: string, limit = 100): Promise<{ queued: number; skipped: number }> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ id: string; channel: string; contact_id: string | null; journey_id: string | null; journey_enrollment_id: string | null; fb: { template_id?: string; values?: SmsValues } }>(
      `select id, channel::text, contact_id, journey_id, journey_enrollment_id, rendered->'sms_fallback' as fb from messages
        where channel in ('whatsapp', 'rcs') and status = 'failed' and rendered ? 'sms_fallback' and rendered->>'sms_fallback_done' is null
          and failed_at > now() - interval '1 day'
        order by failed_at limit $1 for update skip locked`,
      [Math.min(Math.max(limit, 1), 500)],
    );
    let queued = 0;
    let skipped = 0;
    for (const m of r.rows) {
      const res = m.contact_id && m.fb?.template_id
        ? await queueSms(db, workspaceId, {
            contactId: m.contact_id, templateId: m.fb.template_id, values: m.fb.values ?? {}, key: `smsfb:${m.id}`,
            journeyId: m.journey_id, enrollmentId: m.journey_enrollment_id,
            fallbackFor: m.id, fallbackFrom: m.channel === 'rcs' ? 'rcs' : 'whatsapp', noRcs: m.channel === 'rcs',
          })
        : { ok: false as const, reason: 'invalid_recipient' };
      if (res.ok) queued++;
      else skipped++;
      await db.query(`update messages set rendered = rendered || jsonb_build_object('sms_fallback_done', $2::text), updated_at = now() where id = $1`, [
        m.id, res.ok ? res.messageId : `skipped_${res.reason}`,
      ]);
    }
    return { queued, skipped };
  });
}

// ---------------------------------------------------------------------------
// Sending (the SMS task) and delivery reports
// ---------------------------------------------------------------------------
export interface SmsJob {
  id: string;
  accountId: string;
  provider: string;
  to: string;
  text: string;
  dltEntityId: string;
  dltTemplateId: string;
  header: string;
  category: DltCategory;
  templateId: string | null;
}

/** Claim due SMS (status → sending). Promotional ones outside the window are pushed to the next 10:00. */
export async function claimSms(pool: Pool, workspaceId: string, limit = 50): Promise<SmsJob[]> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ id: string; channel_account_id: string; provider: string; status: string; to_address: string | null; rendered: Record<string, unknown>; sms_template_id: string | null }>(
      `select m.id, m.channel_account_id, a.provider, a.status::text as status, m.to_address, m.rendered, m.sms_template_id
         from messages m join channel_accounts a on a.id = m.channel_account_id
        where m.channel = 'sms' and m.status = 'queued' and (m.scheduled_at is null or m.scheduled_at <= now())
        order by m.created_at limit $1 for update of m skip locked`,
      [Math.min(Math.max(limit, 1), 200)],
    );
    const jobs: SmsJob[] = [];
    for (const m of r.rows) {
      const rd = m.rendered ?? {};
      const fail = (code: string) =>
        db.query(`update messages set status = 'failed', error_code = $2, failed_at = now(), updated_at = now() where id = $1`, [m.id, code]);
      if (m.status !== 'active') {
        await fail('channel_paused');
        continue;
      }
      if (!m.to_address || typeof rd.text !== 'string' || typeof rd.dlt_template_id !== 'string' || typeof rd.dlt_entity_id !== 'string' || typeof rd.header !== 'string') {
        await fail('not_ready');
        continue;
      }
      if (rd.category === 'promotional') {
        const w = promoWindow(new Date());
        if (!w.open) {
          await db.query(`update messages set scheduled_at = $2, updated_at = now() where id = $1`, [m.id, w.next]);
          continue;
        }
      }
      await db.query(`update messages set status = 'sending', updated_at = now() where id = $1`, [m.id]);
      jobs.push({
        id: m.id, accountId: m.channel_account_id, provider: m.provider, to: m.to_address, text: rd.text, dltEntityId: rd.dlt_entity_id,
        dltTemplateId: rd.dlt_template_id, header: rd.header, category: rd.category as DltCategory, templateId: m.sms_template_id,
      });
    }
    return jobs;
  });
}

export type SmsSendOutcome =
  | { ok: true; providerMessageId: string; delivered?: SmsDeliveryState }
  | { ok: false; error: string; retry: boolean };

/** Record a send (and, for test senders, the made-up delivery report). A retry goes back to queued in a minute. */
export async function recordSmsResult(pool: Pool, workspaceId: string, job: SmsJob, out: SmsSendOutcome): Promise<void> {
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    if (out.ok) {
      await db.query(
        `update messages set status = 'sent', provider_message_id = $2, sent_at = now(), pricing_category = $3, updated_at = now() where id = $1`,
        [job.id, out.providerMessageId, job.category === 'promotional' ? 'sms_promo' : 'sms_trans'],
      );
      await event(db, workspaceId, job.id, 'sent', null);
      if (out.delivered) await applyState(db, workspaceId, job.id, out.delivered, out.delivered === 'delivered' ? '1' : 'sandbox', new Date());
      else await markTest(db, job, 'sent');
      return;
    }
    if (out.retry) {
      await db.query(
        `update messages set status = 'queued', scheduled_at = now() + interval '1 minute', error_code = $2, updated_at = now()
          where id = $1 and coalesce((rendered->>'attempts')::int, 0) < 5`,
        [job.id, out.error.slice(0, 60)],
      );
      await db.query(`update messages set rendered = rendered || jsonb_build_object('attempts', coalesce((rendered->>'attempts')::int, 0) + 1) where id = $1`, [job.id]);
      const still = await db.query(`select 1 from messages where id = $1 and status = 'queued'`, [job.id]);
      if (still.rowCount) return;
    }
    await db.query(`update messages set status = 'failed', error_code = $2, failed_at = now(), updated_at = now() where id = $1`, [job.id, out.error.slice(0, 60)]);
    await event(db, workspaceId, job.id, 'failed', out.error);
    await markTest(db, job, `failed: ${out.error}`);
  });
}

async function markTest(db: Queryable, job: Pick<SmsJob, 'id' | 'templateId'>, status: string) {
  if (!job.templateId) return;
  const test = await db.query(`select 1 from messages where id = $1 and idempotency_key like 'smstest:%'`, [job.id]);
  if (!test.rowCount) return;
  await db.query(
    `update sms_templates set last_test_status = $2, verified_at = case when $2 in ('sent', 'delivered') then coalesce(verified_at, now()) else verified_at end,
            updated_at = now() where id = $1`,
    [job.templateId, status.slice(0, 40)],
  );
}

async function event(db: Queryable, workspaceId: string, messageId: string, type: 'sent' | 'delivered' | 'failed', code: string | null, at = new Date()) {
  await db.query(
    `insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, provider_status, error_code)
     select $1, $2, id, created_at, $4::message_event_type, $5, $6 from messages where id = $3`,
    [workspaceId, at, messageId, type, type, code],
  );
}

async function applyState(db: Queryable, workspaceId: string, messageId: string, state: SmsDeliveryState, code: string, at: Date): Promise<boolean> {
  const m = await db.query<{ id: string; status: string; contact_id: string | null; to_address: string | null; sms_template_id: string | null }>(
    `select id, status::text, contact_id, to_address, sms_template_id from messages where id = $1`,
    [messageId],
  );
  const row = m.rows[0];
  if (!row || state === 'pending') return false;
  if (state === 'delivered') {
    if (row.status === 'delivered' || row.status === 'read') return false;
    await db.query(`update messages set status = 'delivered', delivered_at = coalesce(delivered_at, $2), updated_at = now() where id = $1`, [row.id, at]);
    await event(db, workspaceId, row.id, 'delivered', null, at);
    await markTest(db, { id: row.id, templateId: row.sms_template_id }, 'delivered');
    return true;
  }
  const errorCode = state === 'dnd' ? 'dnd' : state === 'rejected' ? 'rejected' : 'failed';
  await db.query(`update messages set status = 'failed', error_code = $2, failed_at = coalesce(failed_at, $3), updated_at = now() where id = $1`, [row.id, errorCode, at]);
  await event(db, workspaceId, row.id, 'failed', `${errorCode}:${code}`.slice(0, 40), at);
  await markTest(db, { id: row.id, templateId: row.sms_template_id }, `failed: ${errorCode}`);
  if (state === 'dnd' && row.contact_id && row.to_address) {
    // Promotional SMS to a DND number are rejected every time: stop paying for them for 30 days.
    await db.query(
      `insert into suppression_list (workspace_id, channel, address_hmac, address, reason, source, expires_at)
       select $1, 'sms', i.value_hmac, i.value, 'dnd', 'sms_delivery_report', now() + interval '30 days'
         from contact_identities i where i.contact_id = $2 and i.type = 'phone' and i.value = $3 limit 1
       on conflict (workspace_id, channel, address_hmac) do update set expires_at = excluded.expires_at
         where suppression_list.reason = 'dnd'`,
      [workspaceId, row.contact_id, row.to_address],
    );
  }
  return true;
}

export interface SmsReport {
  providerMessageId: string;
  number: string;
  state: SmsDeliveryState;
  code: string;
  occurredAt: Date;
}

/** Apply delivery reports from the aggregator (matched by provider message id and number). */
export async function applySmsReports(db: Queryable, workspaceId: string, reports: SmsReport[]): Promise<{ applied: number; unknown: number }> {
  let applied = 0;
  let unknown = 0;
  for (const rep of reports) {
    const m = await db.query<{ id: string }>(
      `select id from messages where channel = 'sms' and provider_message_id = $1
          and ($2 = '' or right(regexp_replace(coalesce(to_address, ''), '\\D', '', 'g'), 10) = right($2, 10)) limit 1`,
      [rep.providerMessageId, rep.number],
    );
    if (!m.rows[0]) {
      unknown++;
      continue;
    }
    if (await applyState(db, workspaceId, m.rows[0].id, rep.state, rep.code, rep.occurredAt)) applied++;
  }
  return { applied, unknown };
}

/** Delivery-report webhooks waiting in inbound_events (provider sms_aggregator). */
export async function processSmsEvents(pool: Pool, workspaceId: string, parse: (provider: string, body: unknown) => SmsReport[], limit = 100): Promise<{ processed: number; failed: number }> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ id: string; payload: { provider?: string; body?: unknown } }>(
      `select id, payload from inbound_events
        where provider = 'sms_aggregator' and (status = 'received' or (status = 'failed' and attempts < ${MAX_INBOUND_ATTEMPTS}
          and coalesce(processed_at, received_at) <= now() - make_interval(mins => attempts * attempts)))
        order by received_at limit $1 for update skip locked`,
      [Math.min(Math.max(limit, 1), 500)],
    );
    let processed = 0;
    let failed = 0;
    for (const ev of r.rows) {
      try {
        const reports = parse(String(ev.payload?.provider ?? ''), ev.payload?.body);
        await applySmsReports(db, workspaceId, reports);
        await db.query(`update inbound_events set status = 'processed', attempts = attempts + 1, processed_at = now(), last_error = null where id = $1`, [ev.id]);
        processed++;
      } catch (err) {
        await db.query(`update inbound_events set status = 'failed', attempts = attempts + 1, processed_at = now(), last_error = $2 where id = $1`, [ev.id, String(err).slice(0, 200)]);
        failed++;
      }
    }
    return { processed, failed };
  });
}

export async function workspacesWithSmsWork(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_sms_work($1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

export async function workspacesWithPendingSmsReports(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_pending_inbound('sms_aggregator', $1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

/** Recent SMS for the channels page. */
export async function recentSms(pool: Pool, actor: Actor, limit = 20): Promise<Array<{ id: string; to: string; text: string; status: string; error: string | null; fallback: 'whatsapp' | 'rcs' | null; at: Date; test: boolean }>> {
  assertCan(actor.role, 'channels.read');
  const pii = actor.role === 'owner' || actor.role === 'admin' || actor.role === 'support';
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; to_address: string | null; text: string | null; status: string; error_code: string | null; fallback: 'whatsapp' | 'rcs' | null; created_at: Date; test: boolean }>(
      `select id, to_address, rendered->>'text' as text, status::text, error_code,
              case when rendered ? 'fallback_for' then coalesce(rendered->>'fallback_from', 'whatsapp') end as fallback, created_at,
              idempotency_key like 'smstest:%' as test
         from messages where channel = 'sms' order by created_at desc limit $1`,
      [Math.min(Math.max(limit, 1), 100)],
    );
    return r.rows.map((x) => ({
      id: x.id, to: x.to_address ? (pii ? x.to_address : `${x.to_address.slice(0, 5)}•••••${x.to_address.slice(-2)}`) : '—',
      text: pii ? (x.text ?? '') : 'SMS', status: x.status, error: x.error_code, fallback: x.fallback, at: x.created_at, test: x.test,
    }));
  });
}

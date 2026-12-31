import {
  CAMPAIGN_FALLBACK_SKIPS,
  CAMPAIGN_SMS_VARIABLES,
  DEFAULT_AUTO_RETRY_HOURS,
  INBOX_RETRY_LABELS,
  MARKETING_LIMIT_CODES,
  assertCan,
  buildSendComponents,
  checkAutoRetryNow,
  failureClass,
  failureInfo,
  inQuietHours,
  inboxRetryCheck,
  isAutoRetryHours,
  isResendable,
  newLinkCode,
  planAutoRetry,
  skipInfo,
  smsTokensIn,
  trackedDestination,
  usesTrackedLink,
  utmSlug,
  type AutoRetryHours,
  type EmailTemplateDraft,
  type FailureClass,
  type InboxRetryCheck,
  type WorkspaceRole,
} from '@nudgely/core';
import { approvedTemplate, messagingPolicies, sendRoute, type ApprovedTemplate, type SendOutcome, type SendRequest } from './campaigns';
import { windowFor } from './conversations';
import {
  activeEmailSender,
  campaignTemplateProblems,
  emailGate,
  emailSendingHealth,
  emailTemplateRow,
  prepareEmail,
  senderHeaders,
  type EmailSendRequest,
} from './email';
import { accountHeldOutSql, marketingHeldOut } from './holdouts';
import { queueSms } from './sms';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Smart retries (F2, migration 090).
 *
 * - Automatic resend after Meta's per-person marketing limit (131049): planned once per
 *   failed campaign message (`message_retries`, unique on the original), sent when due after
 *   re-checking the campaign, consent, opt-outs, the frequency cap, sending hours, the template
 *   and the offer. A retry is its own message (idempotency key retry:<original id>).
 * - "Resend to failed": a snapshot segment and a draft campaign for the contacts whose WhatsApp
 *   message failed for a reason that may clear with time.
 * - Campaign fallback: SMS and/or email once per contact (`campaign_fallbacks`) after WhatsApp
 *   failed or could not be tried, through the existing SMS gate (DLT, DND, SMS consent,
 *   10:00–21:00 for promotional SMS) and email gate (consent, caps, warm-up, complaints).
 * - Retry in the inbox: a new message for a failed one, audit-logged, once per message.
 *
 * Exactly-once: a retry or fallback is claimed ('sending') in one transaction before the
 * provider call. One found still 'sending' after STALE_MINUTES (worker restarted mid-call) is
 * closed as failed with outcome_unknown, never sent again.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const STALE_MINUTES = 10;
const LIMIT_CODES = [...MARKETING_LIMIT_CODES] as string[];

export class SmartRetryError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'locked' | 'not_allowed',
    message: string,
  ) {
    super(message);
    this.name = 'SmartRetryError';
  }
}

async function audit(db: Queryable, actor: Actor, action: string, targetType: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, $4, $5, $6)`,
    [actor.workspaceId, actor.userId, action, targetType, id, after],
  );
}

/** Why this contact cannot get a WhatsApp marketing message now (null = may send). */
async function whatsappMarketingGate(
  db: Queryable,
  contactId: string,
  pol: { cap: number; weeklyCap: number },
): Promise<{ reason: string | null; phone: string | null; firstName: string | null; lastName: string | null }> {
  const r = await db.query<{ phone: string | null; first_name: string | null; last_name: string | null; live: boolean; suppressed: boolean; consent: string | null; capped: boolean }>(
    `select c.phone_e164 as phone, c.first_name, c.last_name, (c.deleted_at is null and c.pseudonymised_at is null) as live,
            exists (select 1 from contact_identities i join suppression_list s on s.address_hmac = i.value_hmac
                      and s.channel = 'whatsapp' and (s.expires_at is null or s.expires_at > now())
                     where i.contact_id = c.id and i.type = 'phone' and i.value = c.phone_e164) as suppressed,
            (select k.status::text from consents k where k.contact_id = c.id and k.channel = 'whatsapp' and k.purpose = 'marketing') as consent,
            coalesce((select ($2::int > 0 and count(*) filter (where g.created_at > now() - interval '24 hours') >= $2::int)
                          or ($3::int > 0 and count(*) >= $3::int)
                        from messages g where g.contact_id = c.id and g.channel = 'whatsapp' and g.purpose = 'marketing'
                         and g.status in ('sending', 'sent', 'delivered', 'read') and g.created_at > now() - interval '7 days'), false) as capped
       from contacts c where c.id = $1`,
    [contactId, pol.cap, pol.weeklyCap],
  );
  const c = r.rows[0];
  const out = (reason: string | null) => ({ reason, phone: c?.phone ?? null, firstName: c?.first_name ?? null, lastName: c?.last_name ?? null });
  if (!c || !c.live || !c.phone) return out('invalid_recipient');
  if (c.suppressed) return out('suppressed');
  if (c.consent !== 'granted') return out('no_consent');
  if (c.capped) return out('frequency_cap');
  return out(null);
}

// ---------------------------------------------------------------------------
// Brand setting
// ---------------------------------------------------------------------------
export async function getRetrySettings(pool: Pool, actor: Actor): Promise<{ autoRetryHours: AutoRetryHours }> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ h: number }>(`select marketing_limit_retry_hours as h from messaging_policies limit 1`);
    const h = r.rows[0]?.h;
    return { autoRetryHours: isAutoRetryHours(h) ? h : DEFAULT_AUTO_RETRY_HOURS };
  });
}

export async function saveRetrySettings(pool: Pool, actor: Actor, input: { autoRetryHours: number }): Promise<void> {
  assertCan(actor.role, 'workspace.settings.edit');
  if (!isAutoRetryHours(input.autoRetryHours)) throw new SmartRetryError('invalid', 'Choose off, 24, 48 or 72 hours.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    // The audit trigger on messaging_policies records the change.
    await db.query(
      `insert into messaging_policies (workspace_id, marketing_limit_retry_hours, updated_by, updated_at) values ($1, $2, $3, now())
       on conflict (workspace_id) do update set marketing_limit_retry_hours = excluded.marketing_limit_retry_hours,
                                                updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, input.autoRetryHours, actor.userId],
    );
  });
}

// ---------------------------------------------------------------------------
// Campaign settings: automatic resend, offer end, fallback channels
// ---------------------------------------------------------------------------
export interface CampaignRetrySettings {
  channel: 'whatsapp' | 'email';
  status: string;
  /** 0 = off. */
  autoRetryHours: AutoRetryHours;
  offerEndsAt: Date | null;
  fallbackSmsTemplateId: string | null;
  fallbackEmailTemplateId: string | null;
  /** What can be changed now. */
  editable: { autoRetry: boolean; fallback: boolean };
  sms: { ready: boolean; why: string | null; templates: Array<{ id: string; name: string; usable: boolean; why: string | null }> };
  email: { ready: boolean; why: string | null; templates: Array<{ id: string; name: string; usable: boolean; why: string | null }> };
  /** Problems with the chosen fallbacks (shown in the editor). */
  problems: string[];
}

const RETRY_EDITABLE = ['draft', 'pending_approval', 'scheduled', 'running', 'paused', 'completed'];

async function smsReadiness(db: Queryable): Promise<{ ready: boolean; why: string | null }> {
  const s = await db.query<{ dlt_entity_id: string | null; sms_promo_header: string | null }>(
    `select dlt_entity_id, sms_promo_header from channel_accounts where channel = 'sms' and status = 'active' order by (provider = 'sms_sandbox'), created_at limit 1`,
  );
  const a = s.rows[0];
  if (!a) return { ready: false, why: 'Connect an SMS sender first (Settings → Channels → SMS).' };
  if (!a.dlt_entity_id) return { ready: false, why: 'Add your DLT entity id to the SMS sender.' };
  if (!a.sms_promo_header) return { ready: false, why: 'Add your promotional header in Settings → Channels → SMS.' };
  return { ready: true, why: null };
}

function smsTemplateWhy(t: { purpose: string; dlt_template_id: string | null; body: string }): string | null {
  if (t.purpose !== 'marketing') return 'Campaigns need a promotional (marketing) SMS template.';
  if (!t.dlt_template_id) return 'Add the DLT template id first.';
  const extra = smsTokensIn(t.body).filter((v) => !(CAMPAIGN_SMS_VARIABLES as readonly string[]).includes(v));
  if (extra.length) return `Uses ${extra.map((v) => `{{${v}}}`).join(', ')}, which a campaign cannot fill.`;
  return null;
}

async function settingsIn(db: Queryable, campaignId: string): Promise<CampaignRetrySettings | null> {
  const r = await db.query<{ channel: 'whatsapp' | 'email'; status: string; auto_retry_hours: number | null; offer_ends_at: Date | null; fallback_sms_template_id: string | null; fallback_email_template_id: string | null }>(
    `select channel::text as channel, status, auto_retry_hours, offer_ends_at, fallback_sms_template_id, fallback_email_template_id from campaigns where id = $1`,
    [campaignId],
  );
  const c = r.rows[0];
  if (!c) return null;
  const sms = await smsReadiness(db);
  const smsT = await db.query<{ id: string; name: string; purpose: string; dlt_template_id: string | null; body: string }>(
    `select id, name, purpose::text as purpose, dlt_template_id, body from sms_templates where archived_at is null order by (purpose = 'marketing') desc, name limit 200`,
  );
  const sender = await activeEmailSender(db);
  const emailT = await db.query<{ id: string; name: string; purpose: string; subject: string; preheader: string; blocks: unknown }>(
    `select id, name, purpose::text as purpose, subject, preheader, blocks from email_templates where archived_at is null order by (purpose = 'marketing') desc, name limit 200`,
  );
  const emailWhy = (t: (typeof emailT.rows)[number]) =>
    campaignTemplateProblems({
      subject: t.subject,
      preheader: t.preheader,
      blocks: t.blocks as EmailTemplateDraft['blocks'],
      purpose: t.purpose as EmailTemplateDraft['purpose'],
    })[0] ?? null;
  const out: CampaignRetrySettings = {
    channel: c.channel,
    status: c.status,
    autoRetryHours: isAutoRetryHours(c.auto_retry_hours) ? c.auto_retry_hours : 0,
    offerEndsAt: c.offer_ends_at,
    fallbackSmsTemplateId: c.fallback_sms_template_id,
    fallbackEmailTemplateId: c.fallback_email_template_id,
    editable: { autoRetry: c.channel === 'whatsapp' && RETRY_EDITABLE.includes(c.status), fallback: c.channel === 'whatsapp' && c.status === 'draft' },
    sms: { ...sms, templates: smsT.rows.map((t) => ({ id: t.id, name: t.name, why: smsTemplateWhy(t), usable: !smsTemplateWhy(t) })) },
    email: {
      ready: !!sender,
      why: sender ? null : 'Verify a sending domain first (Settings → Channels → Email).',
      templates: emailT.rows.map((t) => ({ id: t.id, name: t.name, why: emailWhy(t), usable: !emailWhy(t) })),
    },
    problems: [],
  };
  if (c.fallback_sms_template_id) {
    const t = out.sms.templates.find((x) => x.id === c.fallback_sms_template_id);
    if (!out.sms.ready) out.problems.push(`SMS backup: ${out.sms.why}`);
    else if (!t) out.problems.push('SMS backup: the template was archived. Choose another one.');
    else if (t.why) out.problems.push(`SMS backup: ${t.why}`);
  }
  if (c.fallback_email_template_id) {
    const t = out.email.templates.find((x) => x.id === c.fallback_email_template_id);
    if (!out.email.ready) out.problems.push(`Email backup: ${out.email.why}`);
    else if (!t) out.problems.push('Email backup: the email was archived. Choose another one.');
    else if (t.why) out.problems.push(`Email backup: ${t.why}`);
  }
  return out;
}

export async function campaignRetrySettings(pool: Pool, actor: Actor, campaignId: string): Promise<CampaignRetrySettings | null> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(campaignId)) return null;
  return withWorkspace(pool, ctx(actor), (db) => settingsIn(db, campaignId));
}

export interface CampaignRetryInput {
  autoRetryHours: number;
  offerEndsAt: Date | null;
  fallbackSmsTemplateId?: string | null;
  fallbackEmailTemplateId?: string | null;
}

/**
 * Save the campaign's resend and backup settings. The automatic resend and offer end can be
 * changed until the campaign is over (turning it off cancels resends not yet sent); the backup
 * channels only on a draft, because they change what the campaign costs.
 */
export async function saveCampaignRetrySettings(pool: Pool, actor: Actor, campaignId: string, input: CampaignRetryInput): Promise<void> {
  assertCan(actor.role, 'campaigns.write');
  if (!isUuid(campaignId)) throw new SmartRetryError('not_found', 'Campaign not found.');
  if (!isAutoRetryHours(input.autoRetryHours)) throw new SmartRetryError('invalid', 'Choose off, 24, 48 or 72 hours.');
  if (input.offerEndsAt && Number.isNaN(input.offerEndsAt.getTime())) throw new SmartRetryError('invalid', 'Enter a valid offer end time.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const s = await settingsIn(db, campaignId);
    if (!s) throw new SmartRetryError('not_found', 'Campaign not found.');
    if (!s.editable.autoRetry) throw new SmartRetryError('locked', 'Resend settings are for WhatsApp campaigns that are not finished.');
    const sms = input.fallbackSmsTemplateId === undefined ? s.fallbackSmsTemplateId : input.fallbackSmsTemplateId || null;
    const email = input.fallbackEmailTemplateId === undefined ? s.fallbackEmailTemplateId : input.fallbackEmailTemplateId || null;
    const fallbackChanged = sms !== s.fallbackSmsTemplateId || email !== s.fallbackEmailTemplateId;
    if (fallbackChanged && !s.editable.fallback) throw new SmartRetryError('locked', 'Backup channels can only be changed on a draft.');
    if (sms && sms !== s.fallbackSmsTemplateId) {
      if (!s.sms.ready) throw new SmartRetryError('invalid', s.sms.why!);
      const t = s.sms.templates.find((x) => x.id === sms);
      if (!t) throw new SmartRetryError('invalid', 'Choose an SMS template.');
      if (t.why) throw new SmartRetryError('invalid', t.why);
    }
    if (email && email !== s.fallbackEmailTemplateId) {
      if (!s.email.ready) throw new SmartRetryError('invalid', s.email.why!);
      const t = s.email.templates.find((x) => x.id === email);
      if (!t) throw new SmartRetryError('invalid', 'Choose an email.');
      if (t.why) throw new SmartRetryError('invalid', t.why);
    }
    await db.query(
      `update campaigns set auto_retry_hours = $2, offer_ends_at = $3, fallback_sms_template_id = $4, fallback_email_template_id = $5, updated_at = now() where id = $1`,
      [campaignId, input.autoRetryHours, input.offerEndsAt, sms, email],
    );
    // Resends not yet sent follow the new setting.
    if (!input.autoRetryHours)
      await db.query(
        `update message_retries set status = 'skipped', skip_reason = 'off' where campaign_id = $1 and kind = 'auto_limit' and status = 'scheduled'`,
        [campaignId],
      );
    else if (input.offerEndsAt)
      await db.query(
        `update message_retries set deadline = least(coalesce(deadline, $2), $2) where campaign_id = $1 and kind = 'auto_limit' and status = 'scheduled'`,
        [campaignId, input.offerEndsAt],
      );
    await audit(db, actor, 'campaign.retry_settings_saved', 'campaigns', campaignId, {
      auto_retry_hours: input.autoRetryHours,
      offer_ends_at: input.offerEndsAt?.toISOString() ?? null,
      fallback_sms_template_id: sms,
      fallback_email_template_id: email,
    });
  });
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------
export interface CampaignRetryStats {
  autoRetryHours: number;
  /** Failed with Meta's marketing limit (first attempts). */
  limitFailures: number;
  /** Automatic resends: waiting, sent (own attempts), delivered, read, failed, and why some did not go. */
  resend: { waiting: number; sent: number; delivered: number; read: number; failed: number; skipped: Record<string, number> };
  fallback: {
    sms: { queued: number; sent: number; delivered: number; failed: number };
    email: { sent: number; delivered: number; failed: number };
    waiting: number;
    skipped: Record<string, number>;
  };
}

export async function campaignRetryStats(pool: Pool, actor: Actor, campaignId: string): Promise<CampaignRetryStats | null> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(campaignId)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const c = await db.query<{ auto_retry_hours: number | null }>(`select auto_retry_hours from campaigns where id = $1`, [campaignId]);
    if (!c.rows[0]) return null;
    const lf = await db.query<{ n: number }>(
      `select count(*)::int as n from messages m
        where m.campaign_id = $1 and m.channel = 'whatsapp' and m.status = 'failed'
          and (m.error_code = any($2::text[]) or m.error_message = any($2::text[]))
          and not exists (select 1 from message_retries r where r.retry_message_id = m.id)`,
      [campaignId, LIMIT_CODES],
    );
    const out: CampaignRetryStats = {
      autoRetryHours: c.rows[0].auto_retry_hours ?? 0,
      limitFailures: lf.rows[0]!.n,
      resend: { waiting: 0, sent: 0, delivered: 0, read: 0, failed: 0, skipped: {} },
      fallback: { sms: { queued: 0, sent: 0, delivered: 0, failed: 0 }, email: { sent: 0, delivered: 0, failed: 0 }, waiting: 0, skipped: {} },
    };
    const r = await db.query<{ status: string; skip_reason: string | null; msg: string | null; n: number }>(
      `select r.status, r.skip_reason, m.status::text as msg, count(*)::int as n
         from message_retries r left join messages m on m.id = r.retry_message_id and m.created_at = r.retry_created_at
        where r.campaign_id = $1 and r.kind = 'auto_limit' group by 1, 2, 3`,
      [campaignId],
    );
    for (const x of r.rows) {
      if (x.status === 'scheduled' || (x.status === 'sending' && (x.msg === 'queued' || x.msg === 'sending'))) out.resend.waiting += x.n;
      else if (x.status === 'skipped') out.resend.skipped[x.skip_reason ?? 'other'] = (out.resend.skipped[x.skip_reason ?? 'other'] ?? 0) + x.n;
      else if (x.msg && ['sent', 'delivered', 'read', 'failed'].includes(x.msg)) {
        out.resend.sent += x.n;
        if (x.msg === 'delivered' || x.msg === 'read') out.resend.delivered += x.n;
        if (x.msg === 'read') out.resend.read += x.n;
        if (x.msg === 'failed') out.resend.failed += x.n;
      } else if (x.status === 'failed') out.resend.failed += x.n;
    }
    const f = await db.query<{ channel: string | null; status: string; skip_reason: string | null; msg: string | null; n: number }>(
      `select f.channel, f.status, f.skip_reason, m.status::text as msg, count(*)::int as n
         from campaign_fallbacks f left join messages m on m.id = f.message_id and m.created_at = f.message_created_at
        where f.campaign_id = $1 group by 1, 2, 3, 4`,
      [campaignId],
    );
    for (const x of f.rows) {
      if (x.status === 'pending') out.fallback.waiting += x.n;
      else if (x.status === 'skipped') out.fallback.skipped[x.skip_reason ?? 'other'] = (out.fallback.skipped[x.skip_reason ?? 'other'] ?? 0) + x.n;
      else if (x.channel === 'sms') {
        if (x.msg === 'failed' || x.status === 'failed') out.fallback.sms.failed += x.n;
        else if (x.msg === 'delivered' || x.msg === 'read') {
          out.fallback.sms.sent += x.n;
          out.fallback.sms.delivered += x.n;
        } else if (x.msg === 'sent') out.fallback.sms.sent += x.n;
        else out.fallback.sms.queued += x.n;
      } else if (x.channel === 'email') {
        if (x.msg === 'failed' || x.status === 'failed') out.fallback.email.failed += x.n;
        else if (x.msg && ['sent', 'delivered', 'read'].includes(x.msg)) {
          out.fallback.email.sent += x.n;
          if (x.msg !== 'sent') out.fallback.email.delivered += x.n;
        } else out.fallback.waiting += x.n;
      }
    }
    return out;
  });
}

// ---------------------------------------------------------------------------
// "Resend to failed"
// ---------------------------------------------------------------------------
export interface ResendCounts {
  /** Contacts that would be in the resend, by reason. */
  included: Array<{ code: string; label: string; cls: FailureClass; n: number }>;
  /** Contacts left out, by reason (permanent failures, message problems, …). */
  excluded: Array<{ code: string; label: string; cls: FailureClass; n: number }>;
  total: number;
}

async function resendCandidates(db: Queryable, campaignId: string): Promise<{ counts: ResendCounts; contactIds: string[] }> {
  // Each contact's best outcome in this campaign (any run, automatic resends included).
  const r = await db.query<{ contact_id: string; status: string; error_code: string | null; error_message: string | null; skip_reason: string | null; backup: boolean; held_out: boolean }>(
    `with last as (
       select distinct on (m.contact_id) m.contact_id, m.status::text as status, m.error_code, m.error_message, m.skip_reason
         from messages m join contacts c on c.id = m.contact_id and c.deleted_at is null and c.pseudonymised_at is null
        where m.campaign_id = $1 and m.channel = 'whatsapp' and m.contact_id is not null
        order by m.contact_id, (m.status in ('sent', 'delivered', 'read')) desc, (m.status in ('queued', 'sending')) desc, m.created_at desc)
     select l.*, exists (select 1 from campaign_fallbacks f where f.campaign_id = $1 and f.contact_id = l.contact_id and f.status in ('queued', 'sent')) as backup,
            ${accountHeldOutSql('l.contact_id')} as held_out
       from last l where l.status in ('failed', 'skipped')`,
    [campaignId],
  );
  const inc = new Map<string, { code: string; label: string; cls: FailureClass; n: number }>();
  const exc = new Map<string, { code: string; label: string; cls: FailureClass; n: number }>();
  const contactIds: string[] = [];
  for (const x of r.rows) {
    // G1: someone in the account holdout now is left out of the resend (whatever the first outcome).
    if (x.held_out && !x.backup) {
      const e = exc.get('held_out') ?? { code: 'held_out', label: skipInfo('held_out').label, cls: failureClass('held_out'), n: 0 };
      e.n++;
      exc.set('held_out', e);
      continue;
    }
    const code = x.status === 'failed' ? (LIMIT_CODES.includes(x.error_message ?? '') ? x.error_message! : (x.error_code ?? 'unknown')) : (x.skip_reason ?? 'other');
    const cls = x.status === 'failed' ? failureClass(x.error_code, x.error_message) : failureClass(x.skip_reason);
    const label = x.backup ? 'Reached by the SMS or email backup' : x.status === 'failed' ? failureInfo(code).label : skipInfo(code).label;
    const key = x.backup ? 'backup' : code;
    const into = !x.backup && isResendable(cls) ? inc : exc;
    const e = into.get(key) ?? { code: key, label, cls, n: 0 };
    e.n++;
    into.set(key, e);
    if (into === inc) contactIds.push(x.contact_id);
  }
  const sort = (m: Map<string, { code: string; label: string; cls: FailureClass; n: number }>) => [...m.values()].sort((a, b) => b.n - a.n);
  return { counts: { included: sort(inc), excluded: sort(exc), total: contactIds.length }, contactIds };
}

export async function resendToFailedCounts(pool: Pool, actor: Actor, campaignId: string): Promise<ResendCounts> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(campaignId)) return { included: [], excluded: [], total: 0 };
  return withWorkspace(pool, ctx(actor), async (db) => (await resendCandidates(db, campaignId)).counts);
}

/**
 * A static segment of the contacts whose WhatsApp message failed for a reason that may clear
 * with time (marketing limit, temporary problems, not reachable at the time), and a draft
 * campaign for it with the same template. Permanent failures (wrong number, not on WhatsApp,
 * opted out, blocked) and message problems are left out. Returns the new campaign id.
 */
export async function createResendCampaign(pool: Pool, actor: Actor, campaignId: string): Promise<{ campaignId: string; segmentId: string; members: number }> {
  assertCan(actor.role, 'campaigns.write');
  assertCan(actor.role, 'segments.write');
  if (!isUuid(campaignId)) throw new SmartRetryError('not_found', 'Campaign not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const c = (
      await db.query<{ name: string; status: string; channel: string; template_id: string | null; link_url: string | null; auto_retry_hours: number | null; fallback_sms_template_id: string | null; fallback_email_template_id: string | null }>(
        `select name, status, channel::text as channel, template_id, link_url, auto_retry_hours, fallback_sms_template_id, fallback_email_template_id from campaigns where id = $1`,
        [campaignId],
      )
    ).rows[0];
    if (!c) throw new SmartRetryError('not_found', 'Campaign not found.');
    if (c.channel !== 'whatsapp') throw new SmartRetryError('invalid', 'Resend to failed is for WhatsApp campaigns.');
    if (!['running', 'completed', 'paused'].includes(c.status)) throw new SmartRetryError('invalid', 'Resend to failed is for campaigns that have been sent.');
    const { counts, contactIds } = await resendCandidates(db, campaignId);
    if (!contactIds.length) throw new SmartRetryError('invalid', 'Nobody to resend to: every failure was permanent or needs the message fixed first.');
    const base = `Resend to failed · ${c.name}`.slice(0, 92);
    const taken = await db.query<{ name: string }>(`select name from segments where name like $1 || '%'`, [base]);
    const names = new Set(taken.rows.map((x) => x.name));
    let name = base;
    for (let i = 2; names.has(name); i++) name = `${base} (${i})`;
    const seg = await db.query<{ id: string }>(
      `insert into segments (workspace_id, name, description, kind, definition, created_by)
       values ($1, $2, $3, 'static', '{"op": "and", "rules": []}', $4) returning id`,
      [actor.workspaceId, name, `People whose message from “${c.name}” failed for a reason that may clear with time. A snapshot taken ${new Date().toISOString().slice(0, 10)}.`, actor.userId],
    );
    const segmentId = seg.rows[0]!.id;
    await db.query(
      `insert into segment_members (workspace_id, segment_id, contact_id) select $1, $2, x from unnest($3::uuid[]) x on conflict do nothing`,
      [actor.workspaceId, segmentId, contactIds],
    );
    const members = (await db.query<{ n: number }>(`select count(*)::int as n from segment_members where segment_id = $1`, [segmentId])).rows[0]!.n;
    await db.query(`update segments set member_count = $2, last_computed_at = now() where id = $1`, [segmentId, members]);
    const campaignName = `Resend: ${c.name}`.replace(/\s+/g, ' ').trim().slice(0, 100);
    const ins = await db.query<{ id: string }>(
      `insert into campaigns (workspace_id, name, channel, segment_id, template_id, link_url, created_by, auto_retry_hours, fallback_sms_template_id, fallback_email_template_id)
       values ($1, $2, 'whatsapp', $3, $4, $5, $6, $7, $8, $9) returning id`,
      [actor.workspaceId, campaignName, segmentId, c.template_id, c.link_url, actor.userId, c.auto_retry_hours ?? 0, c.fallback_sms_template_id, c.fallback_email_template_id],
    );
    const id = ins.rows[0]!.id;
    await audit(db, actor, 'campaign.created', 'campaigns', id, {
      name: campaignName,
      resend_of: campaignId,
      members,
      reasons: Object.fromEntries(counts.included.map((x) => [x.code, x.n])),
    });
    return { campaignId: id, segmentId, members };
  });
}

// ---------------------------------------------------------------------------
// Worker: plan automatic resends
// ---------------------------------------------------------------------------
/** Plans one automatic resend for each new marketing-limit failure of a campaign with it on. */
export async function planMarketingLimitRetries(pool: Pool, workspaceId: string, limit = 200): Promise<{ scheduled: number; skipped: number }> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{
      id: string; created_at: Date; contact_id: string | null; campaign_id: string; template_id: string | null; sent_at: Date; failed_at: Date;
      auto_retry_hours: number; offer_ends_at: Date | null; quiet_hours_override: boolean; ttl: number | null;
    }>(
      `select m.id, m.created_at, m.contact_id, m.campaign_id, m.template_id, coalesce(m.sent_at, m.created_at) as sent_at, coalesce(m.failed_at, m.updated_at) as failed_at,
              c.auto_retry_hours, c.offer_ends_at, c.quiet_hours_override, t.message_ttl_seconds as ttl
         from messages m join campaigns c on c.id = m.campaign_id
         left join templates t on t.id = m.template_id
        where m.created_at > now() - interval '7 days' and m.channel = 'whatsapp' and m.status = 'failed'
          and (m.error_code = any($1::text[]) or m.error_message = any($1::text[]))
          and coalesce(m.failed_at, m.updated_at) > now() - interval '3 days'
          and c.channel = 'whatsapp' and coalesce(c.auto_retry_hours, 0) > 0
          and not exists (select 1 from message_retries r where r.original_message_id = m.id)
          and not exists (select 1 from message_retries r where r.retry_message_id = m.id)
        order by m.failed_at limit $2`,
      [LIMIT_CODES, Math.min(Math.max(limit, 1), 1000)],
    );
    if (!r.rows.length) return { scheduled: 0, skipped: 0 };
    const pol = await messagingPolicies(db);
    const offers = new Map<string, number | null>();
    let scheduled = 0;
    let skipped = 0;
    for (const m of r.rows) {
      let offerHours: number | null = null;
      if (m.template_id) {
        if (!offers.has(m.template_id)) {
          const t = await approvedTemplate(db, m.template_id);
          const o = t?.approved?.draft.offer;
          offers.set(m.template_id, o?.hasExpiration ? o.hours : null);
        }
        offerHours = offers.get(m.template_id) ?? null;
      }
      const plan = planAutoRetry({
        sentAt: m.sent_at, failedAt: m.failed_at, hours: m.auto_retry_hours, quiet: pol.quiet, templateTtlSeconds: m.ttl,
        offerHours, offerEndsAt: m.offer_ends_at, quietOverride: m.quiet_hours_override,
      });
      const ins = await db.query(
        // created_at is copied in SQL: a JS Date would drop the microseconds of the partition key.
        `insert into message_retries (workspace_id, kind, original_message_id, original_created_at, campaign_id, contact_id, status, due_at, deadline, skip_reason)
         select $1, 'auto_limit', m.id, m.created_at, $3, $4, $5, $6, $7, $8 from messages m where m.id = $2
         on conflict (workspace_id, original_message_id) do nothing`,
        [
          workspaceId, m.id, m.campaign_id, m.contact_id, plan.ok ? 'scheduled' : 'skipped',
          plan.ok ? plan.dueAt : new Date(), plan.ok ? plan.deadline : null, plan.ok ? null : plan.reason,
        ],
      );
      if (!ins.rowCount) continue;
      if (plan.ok) scheduled++;
      else skipped++;
    }
    return { scheduled, skipped };
  });
}

// ---------------------------------------------------------------------------
// Worker: send due automatic resends
// ---------------------------------------------------------------------------
export interface RetryBatchResult {
  sent: number;
  failed: number;
  skipped: number;
  waiting: number;
  /** Accepted messages (the worker records sandbox receipts for these). */
  sentIds: Array<{ provider: string; providerMessageId: string; sentAt: Date }>;
}

interface RetryTodo {
  retryId: string;
  messageId: string;
  provider: string;
  deadline: Date | null;
  req: SendRequest | null;
}

/**
 * Sends automatic resends that are due. Each is claimed and re-checked in one transaction, sent
 * outside it, and recorded in another; a claimed one is never sent twice.
 */
export async function sendDueRetries(
  pool: Pool,
  workspaceId: string,
  send: (provider: string, req: SendRequest) => Promise<SendOutcome>,
  opts: { limit?: number } = {},
): Promise<RetryBatchResult> {
  const res: RetryBatchResult = { sent: 0, failed: 0, skipped: 0, waiting: 0, sentIds: [] };
  const todo = await withWorkspace(pool, sys(workspaceId), async (db) => {
    // Interrupted mid-call: the outcome is unknown, so close it instead of sending again.
    const stale = await db.query<{ retry_message_id: string | null }>(
      `update message_retries set status = 'failed', skip_reason = 'outcome_unknown'
        where status = 'sending' and kind = 'auto_limit' and updated_at < now() - make_interval(mins => $1) returning retry_message_id`,
      [STALE_MINUTES],
    );
    const staleIds = stale.rows.map((x) => x.retry_message_id).filter((x): x is string => !!x);
    if (staleIds.length)
      await db.query(
        `with u as (update messages set status = 'failed', error_code = 'outcome_unknown', failed_at = now(), updated_at = now()
                     where id = any($1::uuid[]) and status in ('queued', 'sending') returning id, created_at)
         insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, error_code)
         select $2, now(), id, created_at, 'failed', 'outcome_unknown' from u`,
        [staleIds, workspaceId],
      );
    const r = await db.query<{
      id: string; deadline: Date | null; contact_id: string | null; campaign_id: string | null; orig_id: string; orig_template_id: string | null; orig_sent_at: Date;
      orig_journey_id: string | null; retry_message_id: string | null; campaign_status: string | null; quiet_hours_override: boolean; link_url: string | null; campaign_name: string | null;
      account_id: string | null; account_status: string | null; provider: string | null; reached: boolean;
    }>(
      `select r.id, r.deadline, r.contact_id, r.campaign_id, m.id as orig_id, m.template_id as orig_template_id, coalesce(m.sent_at, m.created_at) as orig_sent_at,
              m.journey_id as orig_journey_id, r.retry_message_id, c.status as campaign_status, coalesce(c.quiet_hours_override, false) as quiet_hours_override, c.link_url, c.name as campaign_name,
              c.channel_account_id as account_id, a.status::text as account_status, a.provider,
              exists (select 1 from messages x where x.campaign_id = r.campaign_id and x.contact_id = r.contact_id and x.channel = 'whatsapp'
                        and x.status in ('sent', 'delivered', 'read') and x.created_at > m.created_at
                        and x.id is distinct from r.retry_message_id) as reached
         from message_retries r
         join messages m on m.workspace_id = r.workspace_id and m.id = r.original_message_id and m.created_at = r.original_created_at
         left join campaigns c on c.id = r.campaign_id
         left join channel_accounts a on a.id = c.channel_account_id
        where r.kind = 'auto_limit' and r.status = 'scheduled' and r.due_at <= now()
        order by r.due_at limit $1 for update of r skip locked`,
      [Math.min(Math.max(opts.limit ?? 50, 1), 200)],
    );
    if (!r.rows.length) return [] as RetryTodo[];
    const pol = await messagingPolicies(db);
    const shop = (await db.query<{ name: string }>(`select name from workspaces where id = $1`, [workspaceId])).rows[0]?.name ?? '';
    const tpls = new Map<string, ApprovedTemplate | null>();
    const out: RetryTodo[] = [];
    const now = new Date();
    const skip = async (id: string, reason: string) => {
      await db.query(`update message_retries set status = 'skipped', skip_reason = $2 where id = $1`, [id, reason]);
      res.skipped++;
    };
    const wait = async (id: string, until: Date) => {
      await db.query(`update message_retries set due_at = $2 where id = $1`, [id, until]);
      res.waiting++;
    };
    for (const x of r.rows) {
      const deadline = x.deadline ?? new Date(now.getTime() + 86_400_000);
      const check = checkAutoRetryNow({ now, deadline, campaignStatus: x.campaign_status, quiet: pol.quiet, quietOverride: x.quiet_hours_override });
      if (check.action === 'skip') {
        await skip(x.id, check.reason);
        continue;
      }
      if (check.action === 'wait') {
        await wait(x.id, check.until);
        continue;
      }
      if (x.account_status !== 'active' || !x.provider || !x.account_id) {
        const until = new Date(now.getTime() + 3_600_000);
        if (until > deadline) await skip(x.id, 'channel_paused');
        else await wait(x.id, until);
        continue;
      }
      if (!x.contact_id) {
        await skip(x.id, 'invalid_recipient');
        continue;
      }
      if (x.reached) {
        await skip(x.id, 'already_reached');
        continue;
      }
      if (!x.orig_template_id) {
        await skip(x.id, 'template_not_approved');
        continue;
      }
      if (!tpls.has(x.orig_template_id)) tpls.set(x.orig_template_id, (await approvedTemplate(db, x.orig_template_id))?.approved ?? null);
      const t = tpls.get(x.orig_template_id);
      if (!t) {
        await skip(x.id, 'template_not_approved');
        continue;
      }
      const gate = await whatsappMarketingGate(db, x.contact_id, pol);
      if (gate.reason) {
        await skip(x.id, gate.reason);
        continue;
      }
      // G1: the resend is marketing, so the account holdout (and the journey's) applies like the original.
      if (await marketingHeldOut(db, x.contact_id, x.orig_journey_id)) {
        await skip(x.id, 'held_out');
        continue;
      }
      // The resend is a new message of the campaign (outside any run), claimed for sending now.
      let msgId = x.retry_message_id;
      if (msgId) {
        await db.query(`update messages set status = 'sending', updated_at = now() where id = $1 and status = 'queued'`, [msgId]);
      } else {
        const ins = await db.query<{ id: string; created_at: Date }>(
          `with i as (
             insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, template_id, template_version_id,
                                   campaign_id, idempotency_key, status, rendered)
             values ($1, 'whatsapp', $2, $3, $4, 'marketing', $5, $6, $7, 'retry:' || $8::text, 'sending', jsonb_build_object('retry_of', $8::text))
             returning id, created_at),
           ev as (insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type) select $1, now(), id, created_at, 'queued' from i)
           select id, created_at from i`,
          [workspaceId, x.account_id, x.contact_id, gate.phone, t.templateId, t.versionId, x.campaign_id, x.orig_id],
        );
        msgId = ins.rows[0]!.id;
        await db.query(`update message_retries r set retry_message_id = m.id, retry_created_at = m.created_at from messages m where r.id = $1 and m.id = $2`, [x.id, msgId]);
      }
      await db.query(`update message_retries set status = 'sending' where id = $1`, [x.id]);
      // A tracked-link button gets its own short link for the resend.
      let linkCode: string | null = null;
      if (x.link_url && usesTrackedLink(t.draft)) {
        const have = await db.query<{ code: string }>(`select code from short_links where message_id = $1 limit 1`, [msgId]);
        linkCode = have.rows[0]?.code ?? null;
        if (!linkCode) {
          linkCode = newLinkCode();
          const utm = { source: 'whatsapp', medium: 'nudgely_campaign', campaign: utmSlug(x.campaign_name ?? 'campaign'), id: (x.campaign_id ?? '').slice(-12) };
          await db.query(
            `insert into short_links (workspace_id, code, message_id, message_created_at, destination_url, expires_at)
             select $1, $2, id, created_at, $3, now() + interval '180 days' from messages where id = $4`,
            [workspaceId, linkCode, trackedDestination(x.link_url, utm, linkCode), msgId],
          );
        }
      }
      // A limited-time offer keeps the original countdown (it ends when the first one would have).
      const { components, missing } = buildSendComponents(t.draft, {
        firstName: gate.firstName,
        fullName: [gate.firstName, gate.lastName].filter(Boolean).join(' '),
        shopName: shop,
        linkCode,
        now: x.orig_sent_at,
      });
      if (missing.length) {
        out.push({ retryId: x.id, messageId: msgId, provider: x.provider, deadline, req: null });
        continue;
      }
      out.push({
        retryId: x.id, messageId: msgId, provider: x.provider, deadline,
        req: { messageId: msgId, to: gate.phone!, templateName: t.name, language: t.language, components, category: t.category },
      });
    }
    return out;
  });
  if (!todo.length) return res;

  const outcomes: Array<{ t: RetryTodo; out: SendOutcome }> = [];
  for (const t of todo) {
    if (!t.req) {
      outcomes.push({ t, out: { ok: false, errorKind: 'bad_request', errorCode: 'missing_variable', retryable: false } });
      continue;
    }
    try {
      outcomes.push({ t, out: await send(t.provider, t.req) });
    } catch (err) {
      outcomes.push({ t, out: { ok: false, errorKind: 'unknown', errorCode: String((err as Error)?.message ?? err).slice(0, 60), retryable: false } });
    }
  }

  await withWorkspace(pool, sys(workspaceId), async (db) => {
    for (const { t, out } of outcomes) {
      if (out.ok) {
        const r = await db.query<{ sent_at: Date }>(
          `with u as (
             update messages set status = 'sent', provider_message_id = $2, pricing_category = $3, send_route = $5, sent_at = now(), updated_at = now()
              where id = $1 and status = 'sending' returning id, created_at, sent_at),
           ev as (insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, provider_status)
                  select $4, now(), id, created_at, 'sent', 'accepted' from u)
           select sent_at from u`,
          [t.messageId, out.providerMessageId, out.pricingCategory ?? null, workspaceId, sendRoute(out.route)],
        );
        await db.query(`update message_retries set status = 'sent' where id = $1`, [t.retryId]);
        if (r.rows[0]) {
          res.sent++;
          res.sentIds.push({ provider: t.provider, providerMessageId: out.providerMessageId!, sentAt: r.rows[0].sent_at });
        }
      } else if (out.retryable && (!t.deadline || Date.now() + (out.retryAfterMs ?? 60_000) < t.deadline.getTime())) {
        // Rate limited and the like: the same message goes again shortly (same retry, same message).
        await db.query(`update messages set status = 'queued', updated_at = now() where id = $1 and status = 'sending'`, [t.messageId]);
        await db.query(`update message_retries set status = 'scheduled', due_at = now() + make_interval(secs => $2) where id = $1`, [
          t.retryId,
          Math.ceil((out.retryAfterMs ?? 60_000) / 1000),
        ]);
        res.waiting++;
      } else {
        await db.query(
          `with u as (
             update messages set status = 'failed', error_code = $2, error_message = $3, failed_at = now(), updated_at = now()
              where id = $1 and status = 'sending' returning id, created_at)
           insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, error_code)
           select $4, now(), id, created_at, 'failed', $2 from u`,
          [t.messageId, out.errorCode === 'missing_variable' ? 'missing_variable' : (out.errorKind ?? 'unknown'), out.errorCode ?? null, workspaceId],
        );
        await db.query(`update message_retries set status = 'failed' where id = $1`, [t.retryId]);
        res.failed++;
      }
    }
  });
  return res;
}

// ---------------------------------------------------------------------------
// Worker: campaign fallbacks (SMS / email)
// ---------------------------------------------------------------------------
export interface FallbackBatchResult {
  found: number;
  sms: number;
  email: number;
  skipped: number;
  /** Emails accepted (the worker records sandbox receipts for these). */
  emailSent: Array<{ provider: string; providerMessageId: string; messageId: string; to: string; sentAt: Date }>;
}

/**
 * Finds contacts whose WhatsApp message from a campaign with a backup channel failed (or could
 * not be tried) and who were not reached another way, then sends the backup once: SMS first
 * when chosen, else (or when the SMS cannot go) email. A pending automatic resend is waited for.
 */
export async function processCampaignFallbacks(
  pool: Pool,
  workspaceId: string,
  sendEmail: ((req: EmailSendRequest) => Promise<SendOutcome>) | null,
  opts: { limit?: number; linkBase?: string } = {},
): Promise<FallbackBatchResult> {
  const linkBase = (opts.linkBase ?? process.env.LINK_BASE_URL ?? 'https://go.nudgely.app').replace(/\/+$/, '');
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const res: FallbackBatchResult = { found: 0, sms: 0, email: 0, skipped: 0, emailSent: [] };
  const todo = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const stale = await db.query<{ message_id: string | null }>(
      `update campaign_fallbacks set status = 'failed', skip_reason = 'outcome_unknown'
        where status = 'sending' and updated_at < now() - make_interval(mins => $1) returning message_id`,
      [STALE_MINUTES],
    );
    const staleIds = stale.rows.map((x) => x.message_id).filter((x): x is string => !!x);
    if (staleIds.length)
      await db.query(
        `update messages set status = 'failed', error_code = 'outcome_unknown', failed_at = now(), updated_at = now() where id = any($1::uuid[]) and status = 'sending'`,
        [staleIds],
      );
    const found = await db.query(
      `with cand as (
         select distinct on (m.campaign_id, m.contact_id) m.campaign_id, m.contact_id, m.id, m.created_at
           from messages m join campaigns c on c.id = m.campaign_id
          where m.created_at > now() - interval '7 days' and m.channel = 'whatsapp' and m.contact_id is not null
            and c.channel = 'whatsapp' and c.status in ('running', 'completed')
            and (c.fallback_sms_template_id is not null or c.fallback_email_template_id is not null)
            and ((m.status = 'failed' and coalesce(m.failed_at, m.updated_at) > now() - interval '2 days'
                  and coalesce(m.error_code, '') not in ('outcome_unknown', 'account_suspended'))
              or (m.status = 'skipped' and m.skip_reason = any($2::text[]) and m.updated_at > now() - interval '2 days'))
            and not exists (select 1 from campaign_fallbacks f where f.campaign_id = m.campaign_id and f.contact_id = m.contact_id)
            -- Reached (or still being tried) on WhatsApp by this campaign.
            and not exists (select 1 from messages x where x.campaign_id = m.campaign_id and x.contact_id = m.contact_id and x.channel = 'whatsapp'
                              and x.status in ('queued', 'sending', 'sent', 'delivered', 'read') and x.created_at >= m.created_at)
            -- An automatic resend is still to come.
            and not exists (select 1 from message_retries r where r.campaign_id = m.campaign_id and r.contact_id = m.contact_id and r.status in ('scheduled', 'sending'))
            and not (coalesce(c.auto_retry_hours, 0) > 0 and (coalesce(m.error_code, '') = any($3::text[]) or coalesce(m.error_message, '') = any($3::text[]))
                     and not exists (select 1 from message_retries r where r.original_message_id = m.id)
                     and not exists (select 1 from message_retries r where r.retry_message_id = m.id))
          order by m.campaign_id, m.contact_id, m.created_at desc
          limit $4)
       insert into campaign_fallbacks (workspace_id, campaign_id, contact_id, source_message_id, source_created_at)
       select $1, campaign_id, contact_id, id, created_at from cand
       on conflict (workspace_id, campaign_id, contact_id) do nothing`,
      [workspaceId, [...CAMPAIGN_FALLBACK_SKIPS], LIMIT_CODES, limit],
    );
    res.found = found.rowCount ?? 0;
    const pending = await db.query<{
      id: string; campaign_id: string; contact_id: string; created_at: Date; sms_template_id: string | null; email_template_id: string | null;
      quiet_hours_override: boolean; campaign_name: string;
    }>(
      `select f.id, f.campaign_id, f.contact_id, f.created_at, c.fallback_sms_template_id as sms_template_id, c.fallback_email_template_id as email_template_id,
              c.quiet_hours_override, c.name as campaign_name
         from campaign_fallbacks f join campaigns c on c.id = f.campaign_id
        where f.status = 'pending' order by f.created_at limit $1 for update of f skip locked`,
      [limit],
    );
    if (!pending.rows.length) return [] as Array<{ fallbackId: string; req: EmailSendRequest }>;
    const pol = await messagingPolicies(db);
    const sender = await activeEmailSender(db);
    const health = sender ? await emailSendingHealth(db, sender) : null;
    let allowance = health?.allowanceToday ?? null;
    const out: Array<{ fallbackId: string; req: EmailSendRequest }> = [];
    for (const f of pending.rows) {
      const reasons: string[] = [];
      // G1: the backup is marketing too; someone in the account holdout gets nothing.
      if (await marketingHeldOut(db, f.contact_id)) {
        await db.query(`update campaign_fallbacks set status = 'skipped', skip_reason = 'held_out' where id = $1`, [f.id]);
        res.skipped++;
        continue;
      }
      if (f.sms_template_id) {
        const q = await queueSms(db, workspaceId, { contactId: f.contact_id, templateId: f.sms_template_id, values: {}, key: `cfb:${f.id}` });
        if (q.ok) {
          await db.query(
            `update campaign_fallbacks f set channel = 'sms', status = 'queued', message_id = m.id, message_created_at = m.created_at
               from messages m where f.id = $1 and m.id = $2`,
            [f.id, q.messageId],
          );
          res.sms++;
          continue;
        }
        reasons.push(`sms:${q.reason}`);
      }
      if (f.email_template_id) {
        const tpl = await emailTemplateRow(db, f.email_template_id);
        const gate = await emailGate(db, f.contact_id, 'marketing', { cap: pol.cap, weeklyCap: pol.weeklyCap });
        const why = !tpl
          ? 'email:template_missing'
          : !sender
            ? 'email:channel_paused'
            : health?.complaints === 'pause'
              ? 'email:complaints'
              : gate.reason
                ? `email:${gate.reason}`
                : null;
        if (!why) {
          // Held for sending hours or the new domain's daily allowance (tried again later).
          if ((!f.quiet_hours_override && inQuietHours(new Date(), pol.quiet)) || allowance === 0) {
            if (Date.now() - f.created_at.getTime() > 2 * 86_400_000) reasons.push('email:expired');
            else continue;
          } else {
            if (allowance != null) allowance--;
            const ins = await db.query<{ id: string; created_at: Date }>(
              `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, email_template_id, idempotency_key, status)
               values ($1, 'email', $2, $3, $4, 'marketing', $5, $6, 'sending') returning id, created_at`,
              [workspaceId, sender!.id, f.contact_id, gate.email, tpl!.id, `cfb:${f.id}`],
            );
            const msg = ins.rows[0]!;
            await db.query(
              `update campaign_fallbacks f set channel = 'email', status = 'sending', message_id = m.id, message_created_at = m.created_at
                 from messages m where f.id = $1 and m.id = $2`,
              [f.id, msg.id],
            );
            const rendered = await prepareEmail(db, workspaceId, { id: msg.id, contactId: f.contact_id, to: gate.email! }, tpl!, { first_name: gate.firstName }, {
              linkBase,
              utm: { medium: 'nudgely_campaign', campaign: utmSlug(f.campaign_name), id: f.campaign_id.slice(-12) },
            });
            out.push({
              fallbackId: f.id,
              req: {
                messageId: msg.id, accountId: sender!.id, provider: sender!.provider, ...senderHeaders(sender!), to: gate.email!,
                subject: rendered.subject, html: rendered.html, text: rendered.text, headers: rendered.headers,
              },
            });
            continue;
          }
        } else reasons.push(why);
      }
      await db.query(`update campaign_fallbacks set status = 'skipped', skip_reason = $2 where id = $1`, [f.id, (reasons.join(',') || 'no_channel').slice(0, 60)]);
      res.skipped++;
    }
    return out;
  });
  if (!todo.length) return res;

  const outcomes: Array<{ fallbackId: string; req: EmailSendRequest; out: SendOutcome }> = [];
  for (const t of todo) {
    let out: SendOutcome;
    try {
      out = sendEmail ? await sendEmail(t.req) : { ok: false, errorKind: 'bad_request', errorCode: 'email_not_available', retryable: false };
    } catch (err) {
      out = { ok: false, errorKind: 'unknown', errorCode: String((err as Error)?.message ?? err).slice(0, 60), retryable: false };
    }
    outcomes.push({ ...t, out });
  }
  await withWorkspace(pool, sys(workspaceId), async (db) => {
    for (const { fallbackId, req, out } of outcomes) {
      if (out.ok) {
        const r = await db.query<{ sent_at: Date }>(
          `with u as (update messages set status = 'sent', provider_message_id = $2, sent_at = now(), updated_at = now()
                       where id = $1 and status = 'sending' returning id, created_at, sent_at),
           ev as (insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, provider_status)
                  select $3, now(), id, created_at, 'sent', 'accepted' from u)
           select sent_at from u`,
          [req.messageId, out.providerMessageId, workspaceId],
        );
        await db.query(`update campaign_fallbacks set status = 'sent' where id = $1`, [fallbackId]);
        if (r.rows[0]) {
          res.email++;
          res.emailSent.push({ provider: req.provider, providerMessageId: out.providerMessageId!, messageId: req.messageId, to: req.to, sentAt: r.rows[0].sent_at });
        }
      } else {
        // At most once: a backup email that could not go is not tried again.
        await db.query(
          `with u as (update messages set status = 'failed', error_code = $2, error_message = $3, failed_at = now(), updated_at = now()
                       where id = $1 and status = 'sending' returning id, created_at)
           insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, error_code)
           select $4, now(), id, created_at, 'failed', $2 from u`,
          [req.messageId, out.errorKind ?? 'unknown', out.errorCode ?? null, workspaceId],
        );
        await db.query(`update campaign_fallbacks set status = 'failed' where id = $1`, [fallbackId]);
      }
    }
  });
  return res;
}

/** Workspaces with resends due, backups to send, or recent campaigns to check. */
export async function workspacesWithSmartRetryWork(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_smart_retry_work($1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

// ---------------------------------------------------------------------------
// Retry in the inbox
// ---------------------------------------------------------------------------
export interface InboxRetryState {
  ok: boolean;
  /** Plain words: why it failed. */
  reason: string;
  /** Why it cannot be retried (when not ok). */
  why: string | null;
}

interface FailedRow {
  id: string;
  created_at: Date;
  contact_id: string | null;
  channel_account_id: string;
  to_address: string | null;
  purpose: string;
  template_id: string | null;
  template_version_id: string | null;
  campaign_id: string | null;
  journey_id: string | null;
  status: string;
  error_code: string | null;
  error_message: string | null;
  rendered: Record<string, unknown> | null;
  pricing_category: string | null;
  retried: boolean;
  template_category: string | null;
}

const FAILED_COLS = `m.id, m.created_at, m.contact_id, m.channel_account_id, m.to_address, m.purpose::text as purpose, m.template_id, m.template_version_id,
  m.campaign_id, m.journey_id, m.status::text as status, m.error_code, m.error_message, m.rendered, m.pricing_category,
  exists (select 1 from message_retries r where r.original_message_id = m.id) as retried,
  (select t.category::text from templates t where t.id = m.template_id) as template_category`;

/** The category a resend of this template message would go out as (the template's, else what was recorded). */
function templateCategory(m: FailedRow): string {
  return m.template_category ?? (typeof m.rendered?.category === 'string' ? m.rendered.category : m.purpose === 'marketing' ? 'marketing' : 'utility');
}

/**
 * G1: a retry of a marketing template to someone in the holdout (the account's, or the journey's
 * the message came from) would be skipped, so it is not offered. The same marketingHeldOut()
 * check the send paths use. Free-form replies, service and utility messages are never held out.
 */
async function retryHeldOut(db: Queryable, m: FailedRow): Promise<boolean> {
  if (!m.contact_id || messageKind(m) !== 'template' || templateCategory(m) !== 'marketing') return false;
  return marketingHeldOut(db, m.contact_id, m.journey_id);
}

function messageKind(m: FailedRow): 'session' | 'template' | 'other' {
  const kind = m.rendered?.kind;
  if (kind === 'template') return 'template';
  if (m.campaign_id || !m.rendered || m.template_id) return 'other';
  if (kind === 'email' || kind === 'sms' || kind === 'rcs') return 'other';
  return typeof m.rendered.text === 'string' || m.rendered.media || m.rendered.interactive ? 'session' : 'other';
}

function stateOf(m: FailedRow, windowOpen: boolean, heldOut: boolean): InboxRetryState & { check: InboxRetryCheck } {
  const check = inboxRetryCheck({ status: m.status, errorCode: m.error_code, errorDetail: m.error_message, kind: messageKind(m), windowOpen, alreadyRetried: m.retried, heldOut });
  const code = LIMIT_CODES.includes(m.error_message ?? '') ? m.error_message : m.error_code;
  return { check, ok: check.ok, reason: failureInfo(code).label, why: check.ok ? null : INBOX_RETRY_LABELS[check.reason] };
}

/** Failed WhatsApp messages to this contact (last 7 days) and whether each can be retried now. */
export async function inboxRetryStates(pool: Pool, actor: Actor, contactId: string): Promise<Record<string, InboxRetryState>> {
  assertCan(actor.role, 'timeline.read');
  if (!isUuid(contactId)) return {};
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<FailedRow>(
      `select ${FAILED_COLS} from messages m
        where m.contact_id = $1 and m.channel = 'whatsapp' and m.status = 'failed' and m.created_at > now() - interval '7 days'
        order by m.created_at desc limit 50`,
      [contactId],
    );
    if (!r.rows.length) return {};
    const w = await windowFor(db, contactId);
    const out: Record<string, InboxRetryState> = {};
    for (const m of r.rows) {
      const { check: _c, ...s } = stateOf(m, w.open, await retryHeldOut(db, m));
      out[m.id] = s;
    }
    return out;
  });
}

/**
 * Retry a failed message from the inbox: a new message with the same content goes out within
 * about a minute (the failed one is kept). Free-form replies only inside the 24-hour window;
 * never for permanent failures; once per message. Audit-logged.
 */
export async function retryInboxMessage(pool: Pool, actor: Actor, messageId: string): Promise<{ messageId: string }> {
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(messageId)) throw new SmartRetryError('not_found', 'Message not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<FailedRow>(
      `select ${FAILED_COLS} from messages m where m.id = $1 and m.channel = 'whatsapp' and m.created_at > now() - interval '7 days' for update`,
      [messageId],
    );
    const m = r.rows[0];
    if (!m || !m.contact_id) throw new SmartRetryError('not_found', 'Message not found.');
    const kind = messageKind(m);
    const w = await windowFor(db, m.contact_id);
    const s = stateOf(m, w.open, await retryHeldOut(db, m));
    if (!s.check.ok) throw new SmartRetryError('not_allowed', s.why!);
    if (w.reason === 'opted_out') throw new SmartRetryError('not_allowed', 'They opted out of all WhatsApp messages.');
    let accountId = m.channel_account_id;
    let to = m.to_address;
    if (kind === 'session') {
      accountId = w.channelAccountId ?? accountId;
      to = w.to ?? to;
    } else {
      // A template: the number must still work and the customer must still allow it.
      const g = await db.query<{ account_ok: boolean; phone: string | null; live: boolean; suppressed: boolean; marketing: string | null; transactional: string | null }>(
        `select (select a.status = 'active' from channel_accounts a where a.id = $2) as account_ok, c.phone_e164 as phone,
                (c.deleted_at is null and c.pseudonymised_at is null) as live,
                exists (select 1 from contact_identities i join suppression_list s on s.address_hmac = i.value_hmac and s.channel = 'whatsapp'
                          and (s.expires_at is null or s.expires_at > now()) where i.contact_id = c.id and i.type = 'phone' and i.value = c.phone_e164) as suppressed,
                (select k.status::text from consents k where k.contact_id = c.id and k.channel = 'whatsapp' and k.purpose = 'marketing') as marketing,
                (select k.status::text from consents k where k.contact_id = c.id and k.channel = 'whatsapp' and k.purpose = 'transactional') as transactional,
           from contacts c where c.id = $1`,
        [m.contact_id, m.channel_account_id],
      );
      const x = g.rows[0];
      const category = templateCategory(m);
      if (!x || !x.live || !x.phone) throw new SmartRetryError('not_allowed', 'The contact has no WhatsApp number any more.');
      if (!x.account_ok) throw new SmartRetryError('not_allowed', 'The WhatsApp number it was sent from is not connected.');
      if (x.suppressed) throw new SmartRetryError('not_allowed', 'The customer opted out.');
      if (category === 'marketing' && x.marketing !== 'granted') throw new SmartRetryError('not_allowed', 'The customer has no marketing consent now.');
      // G1 (held-out marketing) was refused above with the label the inbox shows.
      if (category !== 'marketing' && x.transactional === 'withdrawn') throw new SmartRetryError('not_allowed', 'They opted out of all WhatsApp messages.');
      to = x.phone;
    }
    if (!accountId || !to) throw new SmartRetryError('not_allowed', 'This chat has no working WhatsApp number to reply from.');
    // The unique row is the guard: two clicks (or two people) make one retry.
    const claim = await db.query<{ id: string }>(
      `insert into message_retries (workspace_id, kind, original_message_id, original_created_at, campaign_id, contact_id, status, requested_by)
       select $1, 'inbox', m.id, m.created_at, null, $3, 'scheduled', $4 from messages m where m.id = $2
       on conflict (workspace_id, original_message_id) do nothing returning id`,
      [actor.workspaceId, m.id, m.contact_id, actor.userId],
    );
    if (!claim.rows[0]) throw new SmartRetryError('not_allowed', INBOX_RETRY_LABELS.already_retried);
    // Queued like an inbox reply ('auto:agent:…'): the worker sends it within about a minute.
    const ins = await db.query<{ id: string; created_at: Date }>(
      `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, template_id, template_version_id,
                             idempotency_key, status, pricing_category, rendered)
       values ($1, 'whatsapp', $2, $3, $4, $5::consent_purpose, $6, $7, $8, 'queued', $9, $10) returning id, created_at`,
      [
        actor.workspaceId, accountId, m.contact_id, to, m.purpose, m.template_id, m.template_version_id, `auto:agent:retry:${m.id}`,
        kind === 'session' ? (m.pricing_category ?? 'service') : null,
        { ...(m.rendered ?? {}), retry_of: m.id, by: actor.userId },
      ],
    );
    const msg = ins.rows[0]!;
    await db.query(
      `update message_retries r set status = 'sent', retry_message_id = m.id, retry_created_at = m.created_at from messages m where r.id = $1 and m.id = $2`,
      [claim.rows[0].id, msg.id],
    );
    await audit(db, actor, 'inbox.message_retried', 'contacts', m.contact_id, { message_id: msg.id, retry_of: m.id, reason: m.error_code });
    return { messageId: msg.id };
  });
}


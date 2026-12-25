import {
  CAMPAIGN_LIMITS,
  DEFAULT_FREQUENCY_CAP,
  DEFAULT_WEEKLY_CAP,
  routeFromPricing,
  DEFAULT_QUIET_HOURS,
  assertCan,
  broadcastBindingProblems,
  buildSendComponents,
  estimateWhatsAppCost,
  messagingTierLimit,
  fromMetaComponents,
  inQuietHours,
  isLinkDestination,
  nextSendableTime,
  newLinkCode,
  trackedDestination,
  usesTrackedLink,
  utmSlug,
  type CampaignStatus,
  type QuietHours,
  type TemplateCategory,
  type TemplateDraft,
  type VariableSpec,
  type WorkspaceRole,
} from '@nudgely/core';
import {
  activeEmailSender,
  campaignTemplateProblems,
  classifiedEmail,
  emailGate,
  emailSendingHealth,
  emailTemplateRow,
  nextIstMidnight,
  prepareEmail,
  senderHeaders,
  type EmailSendRequest,
} from './email';
import { LIVE_CONTACT, segmentAudienceWhere } from './segments';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Broadcast campaigns (FR-CMP-001..008, doc 03 F-09).
 *
 * Draft → review → scheduled → (worker) running → completed. The audience is resolved when the
 * campaign starts and frozen into one `messages` row per contact (campaign_runs = the snapshot).
 * Every message passes the send-time gate (SBR-1) again right before the provider call:
 * consent, suppression, contact still live, channel active, template approved, quiet hours and
 * the frequency cap. Messages that fail it are `skipped` with a reason and never sent.
 * Email campaigns (F-06) share the snapshot and run model, with their own gate and sender.
 */
export class CampaignError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'locked' | 'blocked' | 'confirm_needed' | 'forbidden',
    message: string,
  ) {
    super(message);
    this.name = 'CampaignError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const canOverrideQuietHours = (role: WorkspaceRole) => role === 'owner' || role === 'admin';
const STALE_SENDING_MINUTES = 10;

// ---------------------------------------------------------------------------
// Shared lookups
// ---------------------------------------------------------------------------
export interface Policies {
  quiet: QuietHours;
  /** Marketing messages per contact per 24 hours, and per 7 days. */
  cap: number;
  weeklyCap: number;
}

export async function messagingPolicies(db: Queryable): Promise<Policies> {
  const r = await db.query<{ q: { start?: string; end?: string } | null; cap: string | null; week: string | null }>(
    `select quiet_hours->'marketing' as q, freq_caps->'marketing'->'whatsapp'->>'max' as cap,
            freq_caps->'marketing'->'whatsapp'->>'weekly_max' as week
       from messaging_policies limit 1`,
  );
  const row = r.rows[0];
  const valid = (t?: string) => typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
  const quiet = row?.q && valid(row.q.start) && valid(row.q.end) ? { start: row.q.start!, end: row.q.end! } : DEFAULT_QUIET_HOURS;
  const cap = row?.cap != null && /^\d+$/.test(row.cap) ? Number(row.cap) : DEFAULT_FREQUENCY_CAP;
  const weeklyCap = row?.week != null && /^\d+$/.test(row.week) ? Number(row.week) : DEFAULT_WEEKLY_CAP;
  return { quiet, cap, weeklyCap };
}

export interface ApprovedTemplate {
  templateId: string;
  versionId: string;
  name: string;
  language: string;
  category: TemplateCategory;
  channelAccountId: string | null;
  status: string;
  draft: TemplateDraft;
}

/** The template's latest approved version (a newer draft or submission may exist). */
export async function approvedTemplate(db: Queryable, templateId: string): Promise<{ status: string; name: string; approved: ApprovedTemplate | null } | null> {
  const t = await db.query<{ status: string; name: string; language: string; category: TemplateCategory; channel_account_id: string | null }>(
    `select status, name, language, category, channel_account_id from templates where id = $1 and channel = 'whatsapp'`,
    [templateId],
  );
  const tpl = t.rows[0];
  if (!tpl) return null;
  const v = await db.query<{ id: string; components: Array<Record<string, unknown>>; variable_bindings: Record<string, VariableSpec> }>(
    `select id, components, variable_bindings from template_versions where template_id = $1 and status = 'approved' order by version desc limit 1`,
    [templateId],
  );
  const ver = v.rows[0];
  const usable = ver && ['approved', 'submitted'].includes(tpl.status); // a newer version in review keeps the approved one sendable
  return {
    status: tpl.status,
    name: tpl.name,
    approved: usable
      ? {
          templateId,
          versionId: ver.id,
          name: tpl.name,
          language: tpl.language,
          category: tpl.category,
          channelAccountId: tpl.channel_account_id,
          status: tpl.status,
          draft: fromMetaComponents(ver.components, ver.variable_bindings, { name: tpl.name, category: tpl.category, language: tpl.language }),
        }
      : null,
  };
}

/**
 * WhatsApp reachability of an audience, one row per live contact: `skip` is the reason the
 * contact cannot be messaged at all (no number, suppressed, no marketing consent), else null.
 * Frequency caps are applied per message at send time, not here.
 */
function classified(where: string): string {
  return `with m as (select c.id, c.phone_e164 as phone from contacts c where ${LIVE_CONTACT} and (${where})),
  x as (
    select m.id, m.phone,
      case
        when m.phone is null then 'invalid_recipient'
        when exists (select 1 from contact_identities i
                       join suppression_list s on s.address_hmac = i.value_hmac and s.channel = 'whatsapp'
                        and (s.expires_at is null or s.expires_at > now())
                      where i.contact_id = m.id and i.type = 'phone' and i.value = m.phone) then 'suppressed'
        when coalesce((select k.status::text from consents k where k.contact_id = m.id and k.channel = 'whatsapp' and k.purpose = 'marketing'), '') <> 'granted' then 'no_consent'
      end as skip
    from m)`;
}

/** True when the contact already had the most marketing messages allowed in 24 hours or 7 days. */
const capSql = (contactExpr: string, dayParam: string, weekParam: string, excludeExpr = 'null', channel: 'whatsapp' | 'email' = 'whatsapp') =>
  `coalesce((select (${dayParam}::int > 0 and count(*) filter (where g.created_at > now() - interval '24 hours') >= ${dayParam}::int)
                 or (${weekParam}::int > 0 and count(*) >= ${weekParam}::int)
      from messages g where g.contact_id = ${contactExpr} and g.channel = '${channel}'
      and g.purpose = 'marketing' and g.status in ('sending', 'sent', 'delivered', 'read')
      and g.created_at > now() - interval '7 days' and g.id is distinct from ${excludeExpr}), false)`;

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------
export interface CampaignInput {
  name: string;
  segmentId: string | null;
  templateId: string | null;
  /** 'now' sends as soon as scheduled; 'later' at scheduledAt. */
  sendAt: 'now' | 'later';
  scheduledAt: string | null;
  quietHoursOverride: boolean;
  /** Page a tracked-link button opens (https). Empty when the template has no tracked link. */
  linkUrl?: string | null;
  /** Email campaigns: the email to send. */
  emailTemplateId?: string | null;
}

function cleanName(name: string): string {
  const n = name.trim().replace(/\s+/g, ' ');
  if (!n || n.length > CAMPAIGN_LIMITS.nameMax) throw new CampaignError('invalid', `Give the campaign a name (up to ${CAMPAIGN_LIMITS.nameMax} characters).`);
  return n;
}

async function audit(db: Queryable, actor: Actor, action: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'campaigns', $4, $5)`,
    [actor.workspaceId, actor.userId, action, id, after],
  );
}

export async function createCampaign(pool: Pool, actor: Actor, input: { name: string; segmentId?: string | null; channel?: 'whatsapp' | 'email' }): Promise<string> {
  assertCan(actor.role, 'campaigns.write');
  const name = cleanName(input.name);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const segmentId = isUuid(input.segmentId) ? input.segmentId : null;
    const r = await db.query<{ id: string }>(
      `insert into campaigns (workspace_id, name, channel, segment_id, created_by)
       values ($1, $2, $5::channel_type, (select id from segments where id = $3 and archived_at is null), $4) returning id`,
      [actor.workspaceId, name, segmentId, actor.userId, input.channel === 'email' ? 'email' : 'whatsapp'],
    );
    const id = r.rows[0]!.id;
    await audit(db, actor, 'campaign.created', id, { name, channel: input.channel ?? 'whatsapp' });
    return id;
  });
}

export async function updateCampaign(pool: Pool, actor: Actor, id: string, input: CampaignInput): Promise<void> {
  assertCan(actor.role, 'campaigns.write');
  if (!isUuid(id)) throw new CampaignError('not_found', 'Campaign not found.');
  const name = cleanName(input.name);
  let scheduledAt: Date | null = null;
  if (input.sendAt === 'later') {
    scheduledAt = input.scheduledAt ? new Date(input.scheduledAt) : null;
    if (!scheduledAt || Number.isNaN(scheduledAt.getTime())) throw new CampaignError('invalid', 'Pick a date and time to send.');
    if (scheduledAt.getTime() > Date.now() + 90 * 86_400_000) throw new CampaignError('invalid', 'Schedule within the next 90 days.');
  }
  const linkUrl = input.linkUrl?.trim() || null;
  if (linkUrl && !isLinkDestination(linkUrl)) throw new CampaignError('invalid', 'Enter the full link address, starting with https://.');
  if (input.quietHoursOverride && !canOverrideQuietHours(actor.role)) {
    throw new CampaignError('forbidden', 'Only an owner or admin can send during quiet hours.');
  }
  await withWorkspace(pool, ctx(actor), async (db) => {
    const cur = await db.query<{ status: string; quiet_hours_override: boolean }>(`select status, quiet_hours_override from campaigns where id = $1 for update`, [id]);
    const c = cur.rows[0];
    if (!c) throw new CampaignError('not_found', 'Campaign not found.');
    if (c.status !== 'draft') throw new CampaignError('locked', 'Only drafts can be edited. Unschedule it first.');
    const segmentId = isUuid(input.segmentId) ? input.segmentId : null;
    const templateId = isUuid(input.templateId) ? input.templateId : null;
    const emailTemplateId = isUuid(input.emailTemplateId) ? input.emailTemplateId : null;
    // A marketer may keep an override an admin set, but not add one.
    const override = input.quietHoursOverride && (c.quiet_hours_override || canOverrideQuietHours(actor.role));
    await db.query(
      `update campaigns set name = $2,
              segment_id = (select id from segments where id = $3 and archived_at is null),
              template_id = (select id from templates where id = $4 and channel = 'whatsapp'),
              scheduled_at = $5, quiet_hours_override = $6,
              override_confirmed_by = case when $6 then coalesce(override_confirmed_by, $7) end,
              link_url = $8, email_template_id = (select id from email_templates where id = $9 and archived_at is null and campaigns.channel = 'email'),
              updated_at = now()
        where id = $1`,
      [id, name, segmentId, templateId, scheduledAt, override, override && canOverrideQuietHours(actor.role) ? actor.userId : null, linkUrl, emailTemplateId],
    );
  });
}

export async function duplicateCampaign(pool: Pool, actor: Actor, id: string): Promise<string> {
  assertCan(actor.role, 'campaigns.write');
  if (!isUuid(id)) throw new CampaignError('not_found', 'Campaign not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; name: string }>(
      `insert into campaigns (workspace_id, name, channel, segment_id, template_id, link_url, email_template_id, created_by)
       select workspace_id, left('Copy of ' || name, 100), channel, segment_id, template_id, link_url, email_template_id, $2 from campaigns where id = $1
       returning id, name`,
      [id, actor.userId],
    );
    if (!r.rows[0]) throw new CampaignError('not_found', 'Campaign not found.');
    await audit(db, actor, 'campaign.created', r.rows[0].id, { name: r.rows[0].name, copied_from: id });
    return r.rows[0].id;
  });
}

export async function deleteCampaign(pool: Pool, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, 'campaigns.write');
  if (!isUuid(id)) throw new CampaignError('not_found', 'Campaign not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ status: string; name: string; runs: number }>(
      `select status, name, (select count(*)::int from campaign_runs where campaign_id = c.id) as runs from campaigns c where id = $1 for update`,
      [id],
    );
    const c = r.rows[0];
    if (!c) throw new CampaignError('not_found', 'Campaign not found.');
    if (c.status !== 'draft' || c.runs > 0) throw new CampaignError('locked', 'Only drafts that never ran can be deleted.');
    await db.query('delete from campaigns where id = $1', [id]);
    await audit(db, actor, 'campaign.deleted', id, { name: c.name });
  });
}

// ---------------------------------------------------------------------------
// Review (FR-CMP-002) and scheduling
// ---------------------------------------------------------------------------
export interface CampaignReview {
  channel: 'whatsapp' | 'email';
  /** Email: the email being sent. */
  emailTemplate?: { id: string; name: string; subject: string } | null;
  audience: number;
  sendable: number;
  excluded: { noPhone: number; noConsent: number; suppressed: number; frequencyCap: number };
  estimatedCost: number | null;
  category: TemplateCategory | null;
  sendAt: Date | null;
  deferredTo: Date | null;
  quietHours: QuietHours;
  frequencyCap: number;
  weeklyCap: number;
  largeSend: boolean;
  account: { id: string; name: string; sandbox: boolean } | null;
  problems: string[];
  warnings: string[];
}

interface CampaignRow {
  id: string;
  name: string;
  status: CampaignStatus;
  segment_id: string | null;
  template_id: string | null;
  scheduled_at: Date | null;
  quiet_hours_override: boolean;
  channel_account_id: string | null;
  link_url: string | null;
  channel: 'whatsapp' | 'email';
  email_template_id: string | null;
}

/** Review, plus the billing state: campaigns wait while a plan is unpaid (doc 13 §5.2, §9.3). */
async function reviewIn(db: Queryable, c: CampaignRow, now: Date): Promise<CampaignReview & { approved: ApprovedTemplate | null }> {
  const out = await reviewChannelIn(db, c, now);
  const standing = await db.query<{ s: string }>(`select app.workspace_send_standing(nullif(current_setting('app.workspace_id', true), '')::uuid) as s`);
  const s = standing.rows[0]?.s;
  if (s === 'marketing_paused' || (s === 'paused' && !out.problems.length))
    out.problems.unshift(
      s === 'paused'
        ? 'Sending is paused for this account. If your plan is unpaid, pay in Settings → Billing and sending starts again at once.'
        : 'Campaigns are paused until your plan is paid (Settings → Billing). Order updates keep going.',
    );
  return out;
}

async function reviewChannelIn(db: Queryable, c: CampaignRow, now: Date): Promise<CampaignReview & { approved: ApprovedTemplate | null }> {
  const pol = await messagingPolicies(db);
  const problems: string[] = [];
  const warnings: string[] = [];
  if (c.channel === 'email') return { ...(await reviewEmailIn(db, c, now)), approved: null };
  const out: CampaignReview & { approved: ApprovedTemplate | null } = {
    channel: 'whatsapp',
    audience: 0,
    sendable: 0,
    excluded: { noPhone: 0, noConsent: 0, suppressed: 0, frequencyCap: 0 },
    estimatedCost: null,
    category: null,
    sendAt: null,
    deferredTo: null,
    quietHours: pol.quiet,
    frequencyCap: pol.cap,
    weeklyCap: pol.weeklyCap,
    largeSend: false,
    account: null,
    problems,
    warnings,
    approved: null,
  };

  const accounts = await db.query<{ id: string; display_name: string; provider: string; messaging_limit_tier: string | null }>(
    `select id, display_name, provider, messaging_limit_tier from channel_accounts where channel = 'whatsapp' and status = 'active' order by created_at`,
  );

  if (!c.template_id) problems.push('Choose a template.');
  else {
    const t = await approvedTemplate(db, c.template_id);
    if (!t) problems.push('The template was deleted. Choose another.');
    else if (!t.approved) problems.push(`Template ${t.name} is not approved yet (${t.status}). Submit it to WhatsApp first.`);
    else {
      out.approved = t.approved;
      out.category = t.approved.category;
      const acc = accounts.rows.find((a) => a.id === t.approved!.channelAccountId);
      if (!acc) problems.push(`Template ${t.name} was approved on a WhatsApp number that is no longer connected.`);
      else out.account = { id: acc.id, name: acc.display_name, sandbox: acc.provider === 'sandbox' };
      const missing = broadcastBindingProblems(t.approved.draft);
      if (missing.length)
        problems.push(
          `Template ${t.name} has variables a broadcast cannot fill (${missing.join(', ')}). Give them fallback text in the template and resubmit.`,
        );
      if (usesTrackedLink(t.approved.draft) && !c.link_url) problems.push('This template has a tracked link. Add the page it should open.');
      if (!usesTrackedLink(t.approved.draft) && c.link_url) warnings.push('This template has no tracked-link button, so the link is not used.');
      if (t.approved.category !== 'marketing')
        warnings.push(`This is a ${t.approved.category} template. WhatsApp may re-categorise promotional content as marketing.`);
    }
  }
  if (!accounts.rowCount) problems.push('Connect a WhatsApp number first (Settings → Channels).');

  if (!c.segment_id) problems.push('Choose an audience segment.');
  else {
    const params: unknown[] = [];
    const aud = await segmentAudienceWhere(db, c.segment_id, params);
    if (!aud) problems.push('The segment was deleted. Choose another.');
    else {
      params.push(pol.cap, pol.weeklyCap);
      const capP = `$${params.length - 1}`;
      const weekP = `$${params.length}`;
      const r = await db.query<Record<string, string>>(
        `${classified(aud.where)}
         select count(*) as total,
                count(*) filter (where skip = 'invalid_recipient') as no_phone,
                count(*) filter (where skip = 'suppressed') as suppressed,
                count(*) filter (where skip = 'no_consent') as no_consent,
                count(*) filter (where skip is null and ${capSql('x.id', capP, weekP)}) as capped
           from x`,
        params,
      );
      const n = (k: string) => Number(r.rows[0]?.[k] ?? 0);
      out.audience = n('total');
      out.excluded = { noPhone: n('no_phone'), noConsent: n('no_consent'), suppressed: n('suppressed'), frequencyCap: n('capped') };
      out.sendable = out.audience - out.excluded.noPhone - out.excluded.noConsent - out.excluded.suppressed - out.excluded.frequencyCap;
      if (out.audience === 0) problems.push('The segment is empty.');
      else if (out.sendable === 0) problems.push('Nobody in this segment can be messaged on WhatsApp right now.');
    }
  }

  out.sendAt = c.scheduled_at ?? null;
  const when = c.scheduled_at ?? now;
  if (c.scheduled_at && c.scheduled_at.getTime() < now.getTime() - 60_000) problems.push('The send time is in the past. Pick a new time or send now.');
  if (out.category === 'marketing' || out.category === null) {
    if (inQuietHours(when, pol.quiet)) {
      if (c.quiet_hours_override) warnings.push(`Sends during quiet hours (${pol.quiet.start}–${pol.quiet.end}) — an admin allowed it.`);
      else {
        out.deferredTo = nextSendableTime(when, pol.quiet);
        warnings.push(`That is inside quiet hours (${pol.quiet.start}–${pol.quiet.end}), so sending starts when they end.`);
      }
    }
  }
  if (out.category) out.estimatedCost = estimateWhatsAppCost(out.category, out.sendable);
  // Meta caps how many people a number can start conversations with per 24 hours.
  const limit = messagingTierLimit(accounts.rows.find((a) => a.id === out.account?.id)?.messaging_limit_tier);
  if (limit != null && out.sendable > limit)
    warnings.push(
      `Your WhatsApp number can message about ${limit.toLocaleString('en-IN')} new people a day at its current limit, and this sends to ${out.sendable.toLocaleString('en-IN')}. Meta rejects the rest: split the segment and send over several days. The limit rises as you send good-quality messages.`,
    );
  out.largeSend = out.sendable > CAMPAIGN_LIMITS.largeSend;
  return out;
}

/** Review of an email campaign: sender, email, footer, sending health, audience counts. */
async function reviewEmailIn(db: Queryable, c: CampaignRow, now: Date): Promise<CampaignReview> {
  const pol = await messagingPolicies(db);
  const problems: string[] = [];
  const warnings: string[] = [];
  const out: CampaignReview = {
    channel: 'email', emailTemplate: null, audience: 0, sendable: 0,
    excluded: { noPhone: 0, noConsent: 0, suppressed: 0, frequencyCap: 0 },
    estimatedCost: null, category: 'marketing', sendAt: null, deferredTo: null, quietHours: pol.quiet,
    frequencyCap: pol.cap, weeklyCap: pol.weeklyCap, largeSend: false, account: null, problems, warnings,
  };
  const sender = await activeEmailSender(db);
  if (!sender) problems.push('Add a sending domain first (Settings → Channels → Email), or use the test sender.');
  else out.account = { id: sender.id, name: sender.fromAddress, sandbox: sender.sandbox };
  if (!c.email_template_id) problems.push('Choose an email.');
  else {
    const t = await emailTemplateRow(db, c.email_template_id);
    if (!t) problems.push('The email was deleted. Choose another.');
    else {
      out.emailTemplate = { id: t.id, name: t.name, subject: t.subject };
      problems.push(...campaignTemplateProblems(t));
    }
  }
  const footer = await db.query<{ address: string | null }>(`select email_footer_address as address from workspace_settings limit 1`);
  if (!footer.rows[0]?.address?.trim()) {
    const msg = 'Add your business address for the email footer (Settings → Channels → Email). Inbox providers and Indian e-commerce rules expect it.';
    if (sender && !sender.sandbox) problems.push(msg);
    else warnings.push(msg);
  }
  let allowance: number | null = null;
  if (sender) {
    const h = await emailSendingHealth(db, sender);
    allowance = h.allowanceToday;
    if (h.complaints === 'pause') problems.push('Too many people marked your emails as spam this week (over 0.2%). Marketing email is paused: review where this list came from.');
    else if (h.complaints === 'warn') warnings.push('More people than usual marked your emails as spam this week. Send only to people who recently agreed.');
  }
  if (!c.segment_id) problems.push('Choose an audience segment.');
  else {
    const params: unknown[] = [];
    const aud = await segmentAudienceWhere(db, c.segment_id, params);
    if (!aud) problems.push('The segment was deleted. Choose another.');
    else {
      params.push(pol.cap, pol.weeklyCap);
      const capP = `$${params.length - 1}`;
      const weekP = `$${params.length}`;
      const r = await db.query<Record<string, string>>(
        `${classifiedEmail(aud.where, LIVE_CONTACT)}
         select count(*) as total,
                count(*) filter (where skip = 'invalid_recipient') as no_email,
                count(*) filter (where skip = 'suppressed') as suppressed,
                count(*) filter (where skip = 'no_consent') as no_consent,
                count(*) filter (where skip is null and ${capSql('x.id', capP, weekP, 'null', 'email')}) as capped
           from x`,
        params,
      );
      const n = (k: string) => Number(r.rows[0]?.[k] ?? 0);
      out.audience = n('total');
      out.excluded = { noPhone: n('no_email'), noConsent: n('no_consent'), suppressed: n('suppressed'), frequencyCap: n('capped') };
      out.sendable = out.audience - out.excluded.noPhone - out.excluded.noConsent - out.excluded.suppressed - out.excluded.frequencyCap;
      if (out.audience === 0) problems.push('The segment is empty.');
      else if (out.sendable === 0) problems.push('Nobody in this segment can be emailed right now (no email address or no email consent).');
    }
  }
  out.sendAt = c.scheduled_at ?? null;
  const when = c.scheduled_at ?? now;
  if (c.scheduled_at && c.scheduled_at.getTime() < now.getTime() - 60_000) problems.push('The send time is in the past. Pick a new time or send now.');
  if (inQuietHours(when, pol.quiet)) {
    if (c.quiet_hours_override) warnings.push(`Sends during quiet hours (${pol.quiet.start}–${pol.quiet.end}) — an admin allowed it.`);
    else {
      out.deferredTo = nextSendableTime(when, pol.quiet);
      warnings.push(`That is inside quiet hours (${pol.quiet.start}–${pol.quiet.end}), so sending starts when they end.`);
    }
  }
  if (allowance != null && out.sendable > allowance)
    warnings.push(
      `Your sending domain is new, so it warms up: ${allowance.toLocaleString('en-IN')} more marketing emails today, doubling each day. The rest of this send continues automatically over the next days.`,
    );
  out.largeSend = out.sendable > CAMPAIGN_LIMITS.largeSend;
  return out;
}

const CAMPAIGN_COLS = `id, name, status, segment_id, template_id, scheduled_at, quiet_hours_override, channel_account_id, link_url, channel::text as channel, email_template_id`;

export async function reviewCampaign(pool: Pool, actor: Actor, id: string): Promise<CampaignReview> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(id)) throw new CampaignError('not_found', 'Campaign not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<CampaignRow>(`select ${CAMPAIGN_COLS} from campaigns where id = $1`, [id]);
    if (!r.rows[0]) throw new CampaignError('not_found', 'Campaign not found.');
    const { approved: _approved, ...review } = await reviewIn(db, r.rows[0], new Date());
    return review;
  });
}

/** Schedule (or send now). Large sends need the sendable count typed back (FR-CMP-008). */
export async function scheduleCampaign(
  pool: Pool,
  actor: Actor,
  id: string,
  opts: { confirm?: number | null } = {},
): Promise<{ scheduledAt: Date; deferred: boolean; sendable: number }> {
  assertCan(actor.role, 'campaigns.send');
  if (!isUuid(id)) throw new CampaignError('not_found', 'Campaign not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<CampaignRow>(`select ${CAMPAIGN_COLS} from campaigns where id = $1 for update`, [id]);
    const c = r.rows[0];
    if (!c) throw new CampaignError('not_found', 'Campaign not found.');
    if (c.status !== 'draft') throw new CampaignError('locked', 'This campaign is already scheduled or sent.');
    const now = new Date();
    const review = await reviewIn(db, c, now);
    if (review.problems.length) throw new CampaignError('blocked', review.problems[0]!);
    if (review.largeSend && opts.confirm !== review.sendable) {
      throw new CampaignError('confirm_needed', `This sends to ${review.sendable.toLocaleString('en-IN')} people. Type that number to confirm.`);
    }
    const scheduledAt = review.deferredTo ?? c.scheduled_at ?? now;
    await db.query(
      `update campaigns set status = 'scheduled', scheduled_at = $2, channel_account_id = $3, estimated_audience = $4,
              estimated_cost = $5, confirmed_audience = $6, status_reason = null, updated_at = now() where id = $1`,
      [id, scheduledAt, review.account!.id, review.sendable, review.estimatedCost, review.largeSend ? review.sendable : null],
    );
    await audit(db, actor, 'campaign.scheduled', id, {
      name: c.name,
      sendable: review.sendable,
      scheduled_at: scheduledAt.toISOString(),
      deferred: !!review.deferredTo,
      quiet_hours_override: c.quiet_hours_override,
    });
    return { scheduledAt, deferred: !!review.deferredTo, sendable: review.sendable };
  });
}

type Transition = 'unschedule' | 'pause' | 'resume' | 'cancel';
const TRANSITIONS: Record<Transition, { from: CampaignStatus[]; to: CampaignStatus; perm: 'campaigns.write' | 'campaigns.send' }> = {
  unschedule: { from: ['scheduled'], to: 'draft', perm: 'campaigns.write' },
  pause: { from: ['running'], to: 'paused', perm: 'campaigns.send' },
  resume: { from: ['paused'], to: 'running', perm: 'campaigns.send' },
  cancel: { from: ['scheduled', 'running', 'paused'], to: 'cancelled', perm: 'campaigns.send' },
};

const PAST: Record<Transition, string> = { unschedule: 'unscheduled', pause: 'paused', resume: 'resumed', cancel: 'cancelled' };

/** Unschedule, pause, resume or cancel (FR-CMP-004). Cancel stops every message not yet sent. */
export async function changeCampaignState(pool: Pool, actor: Actor, id: string, action: Transition): Promise<CampaignStatus> {
  const t = TRANSITIONS[action];
  assertCan(actor.role, t.perm);
  if (!isUuid(id)) throw new CampaignError('not_found', 'Campaign not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ status: CampaignStatus; name: string }>(`select status, name from campaigns where id = $1 for update`, [id]);
    const c = r.rows[0];
    if (!c) throw new CampaignError('not_found', 'Campaign not found.');
    if (!t.from.includes(c.status)) throw new CampaignError('locked', `A ${c.status} campaign cannot be ${PAST[action]}.`);
    await db.query(`update campaigns set status = $2, status_reason = null, updated_at = now() where id = $1`, [id, t.to]);
    let cancelled = 0;
    if (action === 'cancel') {
      // Messages already claimed by a batch ('sending') finish; nothing new is handed over.
      const m = await db.query(
        `update messages set status = 'cancelled', updated_at = now() where campaign_id = $1 and status = 'queued'`,
        [id],
      );
      cancelled = m.rowCount ?? 0;
      await db.query(
        `update campaign_runs set status = 'cancelled', finished_at = now() where campaign_id = $1 and status in ('pending', 'snapshotting', 'sending')`,
        [id],
      );
    }
    await audit(db, actor, `campaign.${PAST[action]}`, id, { name: c.name, ...(action === 'cancel' ? { messages_cancelled: cancelled } : {}) });
    return t.to;
  });
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------
export interface CampaignListItem {
  id: string;
  channel: 'whatsapp' | 'email';
  name: string;
  status: CampaignStatus;
  segmentName: string | null;
  templateName: string | null;
  scheduledAt: Date | null;
  sent: number;
  audience: number | null;
  updatedAt: Date;
}

export async function listCampaigns(pool: Pool, actor: Actor): Promise<CampaignListItem[]> {
  assertCan(actor.role, 'campaigns.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string; name: string; status: CampaignStatus; segment_name: string | null; template_name: string | null;
      scheduled_at: Date | null; sent: number | null; audience: number | null; updated_at: Date; channel: 'whatsapp' | 'email';
    }>(
      `select c.id, c.name, c.status, c.channel::text as channel, s.name as segment_name, coalesce(t.name, et.name) as template_name, c.scheduled_at, c.updated_at,
              coalesce(r.audience_count, c.estimated_audience) as audience, r.sent_count as sent
         from campaigns c
         left join segments s on s.id = c.segment_id
         left join templates t on t.id = c.template_id
         left join email_templates et on et.id = c.email_template_id
         left join lateral (select audience_count, sent_count from campaign_runs where campaign_id = c.id order by run_number desc limit 1) r on true
        order by c.updated_at desc limit 200`,
    );
    return r.rows.map((x) => ({
      id: x.id, name: x.name, status: x.status, channel: x.channel, segmentName: x.segment_name, templateName: x.template_name,
      scheduledAt: x.scheduled_at, sent: x.sent ?? 0, audience: x.audience, updatedAt: x.updated_at,
    }));
  });
}

export interface RunProgress {
  id: string;
  status: string;
  audience: number;
  queued: number;
  sending: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  cancelled: number;
  skipped: Record<string, number>;
  failedBy: Record<string, number>;
  startedAt: Date | null;
  finishedAt: Date | null;
}

export interface CampaignDetail {
  id: string;
  channel: 'whatsapp' | 'email';
  emailTemplateId: string | null;
  name: string;
  status: CampaignStatus;
  statusReason: string | null;
  segmentId: string | null;
  segmentName: string | null;
  templateId: string | null;
  templateName: string | null;
  scheduledAt: Date | null;
  quietHoursOverride: boolean;
  linkUrl: string | null;
  estimatedAudience: number | null;
  estimatedCost: number | null;
  createdBy: string | null;
  createdAt: Date;
  run: RunProgress | null;
}

export async function getCampaign(pool: Pool, actor: Actor, id: string): Promise<CampaignDetail | null> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(id)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string; name: string; status: CampaignStatus; status_reason: string | null; segment_id: string | null; segment_name: string | null;
      template_id: string | null; template_name: string | null; scheduled_at: Date | null; quiet_hours_override: boolean; link_url: string | null;
      estimated_audience: number | null; estimated_cost: string | null; created_by: string | null; created_at: Date;
      channel: 'whatsapp' | 'email'; email_template_id: string | null;
    }>(
      `select c.id, c.name, c.status, c.status_reason, c.segment_id, s.name as segment_name, c.template_id, coalesce(t.name, et.name) as template_name,
              c.channel::text as channel, c.email_template_id,
              c.scheduled_at, c.quiet_hours_override, c.link_url, c.estimated_audience, c.estimated_cost, u.email::text as created_by, c.created_at
         from campaigns c
         left join segments s on s.id = c.segment_id
         left join templates t on t.id = c.template_id
         left join email_templates et on et.id = c.email_template_id
         left join users u on u.id = c.created_by
        where c.id = $1`,
      [id],
    );
    const c = r.rows[0];
    if (!c) return null;
    const run = await db.query<{ id: string; status: string; audience_count: number; started_at: Date | null; finished_at: Date | null }>(
      `select id, status, audience_count, started_at, finished_at from campaign_runs where campaign_id = $1 order by run_number desc limit 1`,
      [id],
    );
    let progress: RunProgress | null = null;
    if (run.rows[0]) {
      const rr = run.rows[0];
      const m = await db.query<{ status: string; skip_reason: string | null; error_code: string | null; n: number }>(
        `select status::text, skip_reason, error_code, count(*)::int as n from messages where campaign_run_id = $1 group by 1, 2, 3`,
        [rr.id],
      );
      progress = {
        id: rr.id, status: rr.status, audience: rr.audience_count, queued: 0, sending: 0, sent: 0, delivered: 0, read: 0,
        failed: 0, cancelled: 0, skipped: {}, failedBy: {}, startedAt: rr.started_at, finishedAt: rr.finished_at,
      };
      for (const row of m.rows) {
        if (row.status === 'queued') progress.queued += row.n;
        else if (row.status === 'sending') progress.sending += row.n;
        else if (row.status === 'cancelled') progress.cancelled += row.n;
        else if (row.status === 'skipped') progress.skipped[row.skip_reason ?? 'other'] = (progress.skipped[row.skip_reason ?? 'other'] ?? 0) + row.n;
        else if (row.status === 'failed') {
          progress.failed += row.n;
          progress.failedBy[row.error_code ?? 'unknown'] = (progress.failedBy[row.error_code ?? 'unknown'] ?? 0) + row.n;
        } else if (['sent', 'delivered', 'read'].includes(row.status)) {
          progress.sent += row.n;
          if (row.status !== 'sent') progress.delivered += row.n;
          if (row.status === 'read') progress.read += row.n;
        }
      }
    }
    return {
      id: c.id, channel: c.channel, emailTemplateId: c.email_template_id, name: c.name, status: c.status, statusReason: c.status_reason, segmentId: c.segment_id, segmentName: c.segment_name,
      templateId: c.template_id, templateName: c.template_name, scheduledAt: c.scheduled_at, quietHoursOverride: c.quiet_hours_override, linkUrl: c.link_url,
      estimatedAudience: c.estimated_audience, estimatedCost: c.estimated_cost === null ? null : Number(c.estimated_cost),
      createdBy: c.created_by, createdAt: c.created_at, run: progress,
    };
  });
}

/** Approved WhatsApp templates and live segments, for the campaign editor's pickers. */
export async function campaignOptions(pool: Pool, actor: Actor): Promise<{
  templates: Array<{ id: string; name: string; language: string; category: string; status: string; sendable: boolean }>;
  segments: Array<{ id: string; name: string; memberCount: number; kind: string }>;
  emailTemplates: Array<{ id: string; name: string; subject: string; purpose: string }>;
}> {
  assertCan(actor.role, 'campaigns.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const t = await db.query<{ id: string; name: string; language: string; category: string; status: string; sendable: boolean }>(
      `select t.id, t.name, t.language, t.category, t.status,
              exists (select 1 from template_versions v where v.template_id = t.id and v.status = 'approved') and t.status in ('approved', 'submitted') as sendable
         from templates t where t.channel = 'whatsapp' order by sendable desc, t.name, t.language`,
    );
    const s = await db.query<{ id: string; name: string; member_count: number; kind: string }>(
      `select id, name, member_count, kind::text as kind from segments where archived_at is null order by name`,
    );
    const e = await db.query<{ id: string; name: string; subject: string; purpose: string }>(
      `select id, name, subject, purpose::text as purpose from email_templates where archived_at is null order by (purpose = 'marketing') desc, name`,
    );
    return { templates: t.rows, segments: s.rows.map((x) => ({ id: x.id, name: x.name, memberCount: x.member_count, kind: x.kind })), emailTemplates: e.rows };
  });
}

// ---------------------------------------------------------------------------
// Worker side (actor 'system')
// ---------------------------------------------------------------------------
async function finishCampaign(db: Queryable, campaignId: string, status: CampaignStatus, reason: string | null) {
  await db.query(`update campaigns set status = $2, status_reason = $3, updated_at = now() where id = $1`, [campaignId, status, reason]);
}

/**
 * Start a due campaign (`campaign-start`): re-check it, freeze the audience into messages and
 * mark the run `sending`. Returns the run id, or null when there is nothing to send.
 */
export async function startCampaign(pool: Pool, workspaceId: string, campaignId: string): Promise<string | null> {
  if (!isUuid(campaignId)) return null;
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<CampaignRow>(
      `select ${CAMPAIGN_COLS} from campaigns where id = $1 and status = 'scheduled' and scheduled_at <= now() for update skip locked`,
      [campaignId],
    );
    const c = r.rows[0];
    if (!c) return null;
    const now = new Date();
    const review = await reviewIn(db, { ...c, scheduled_at: null }, now);
    // At start, quiet hours defer instead of blocking; anything else stops the campaign.
    const blocking = review.problems.filter((p) => !p.startsWith('Nobody') && !p.startsWith('The segment is empty'));
    if (blocking.length) {
      await finishCampaign(db, campaignId, 'failed', blocking[0]!);
      return null;
    }
    if (review.deferredTo) {
      await db.query(`update campaigns set scheduled_at = $2, updated_at = now() where id = $1`, [campaignId, review.deferredTo]);
      return null;
    }
    if (c.channel === 'email') return startEmailRun(db, workspaceId, c, review);
    const approved = review.approved!;
    const run = await db.query<{ id: string }>(
      `insert into campaign_runs (workspace_id, campaign_id, run_number, status, started_at)
       values ($1, $2, coalesce((select max(run_number) from campaign_runs where campaign_id = $2), 0) + 1, 'snapshotting', now())
       returning id`,
      [workspaceId, campaignId],
    );
    const runId = run.rows[0]!.id;
    const params: unknown[] = [];
    const aud = (await segmentAudienceWhere(db, c.segment_id!, params))!;
    params.push(workspaceId, approved.channelAccountId, approved.templateId, approved.versionId, campaignId, runId);
    const p = (k: number) => `$${params.length - 6 + k}`;
    const ins = await db.query<{ queued: number; skipped: number }>(
      `${classified(aud.where)},
       ins as (
         insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, template_id,
                               template_version_id, campaign_id, campaign_run_id, idempotency_key, status, skip_reason)
         select ${p(1)}::uuid, 'whatsapp', ${p(2)}::uuid, x.id, x.phone, 'marketing', ${p(3)}::uuid, ${p(4)}::uuid, ${p(5)}::uuid, ${p(6)}::uuid,
                'campaign:' || ${p(6)}::uuid::text || ':' || x.id::text,
                case when x.skip is null then 'queued' else 'skipped' end::message_status, x.skip
           from x
         returning status, id, created_at, skip_reason
       ),
       ev as (
         insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, skip_reason)
         select ${p(1)}::uuid, now(), id, created_at, case when status = 'skipped' then 'skipped' else 'queued' end::message_event_type, skip_reason from ins
       )
       select count(*) filter (where status = 'queued')::int as queued, count(*) filter (where status = 'skipped')::int as skipped from ins`,
      params,
    );
    const { queued, skipped } = ins.rows[0]!;
    await db.query(
      `update campaign_runs set status = $2, audience_count = $3, queued_count = $4, suppressed_count = $5,
              finished_at = case when $2 = 'completed' then now() end where id = $1`,
      [runId, queued ? 'sending' : 'completed', queued + skipped, queued, skipped],
    );
    if (queued) await finishCampaign(db, campaignId, 'running', null);
    else await finishCampaign(db, campaignId, 'completed', queued + skipped ? 'Nobody in the audience could be messaged at send time.' : 'The segment was empty at send time.');
    return queued ? runId : null;
  });
}

/** The email campaign snapshot: one message per contact, classified by the email gate. */
async function startEmailRun(db: Queryable, workspaceId: string, c: CampaignRow, review: CampaignReview): Promise<string | null> {
  const run = await db.query<{ id: string }>(
    `insert into campaign_runs (workspace_id, campaign_id, run_number, status, started_at)
     values ($1, $2, coalesce((select max(run_number) from campaign_runs where campaign_id = $2), 0) + 1, 'snapshotting', now())
     returning id`,
    [workspaceId, c.id],
  );
  const runId = run.rows[0]!.id;
  const params: unknown[] = [];
  const aud = (await segmentAudienceWhere(db, c.segment_id!, params))!;
  params.push(workspaceId, review.account!.id, c.email_template_id, c.id, runId);
  const p = (k: number) => `$${params.length - 5 + k}`;
  const ins = await db.query<{ queued: number; skipped: number }>(
    `${classifiedEmail(aud.where, LIVE_CONTACT)},
     ins as (
       insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, email_template_id,
                             campaign_id, campaign_run_id, idempotency_key, status, skip_reason)
       select ${p(1)}::uuid, 'email', ${p(2)}::uuid, x.id, x.email, 'marketing', ${p(3)}::uuid, ${p(4)}::uuid, ${p(5)}::uuid,
              'campaign:' || ${p(5)}::uuid::text || ':' || x.id::text,
              case when x.skip is null then 'queued' else 'skipped' end::message_status, x.skip
         from x
       returning status, id, created_at, skip_reason
     ),
     ev as (
       insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, skip_reason)
       select ${p(1)}::uuid, now(), id, created_at, case when status = 'skipped' then 'skipped' else 'queued' end::message_event_type, skip_reason from ins
     )
     select count(*) filter (where status = 'queued')::int as queued, count(*) filter (where status = 'skipped')::int as skipped from ins`,
    params,
  );
  const { queued, skipped } = ins.rows[0]!;
  await db.query(
    `update campaign_runs set status = $2, audience_count = $3, queued_count = $4, suppressed_count = $5,
            finished_at = case when $2 = 'completed' then now() end where id = $1`,
    [runId, queued ? 'sending' : 'completed', queued + skipped, queued, skipped],
  );
  if (queued) await finishCampaign(db, c.id, 'running', null);
  else await finishCampaign(db, c.id, 'completed', queued + skipped ? 'Nobody in the audience could be emailed at send time.' : 'The segment was empty at send time.');
  return queued ? runId : null;
}

/** Only the two known routes are stored. */
export function sendRoute(route: string | undefined): 'mm_api' | 'cloud_api' | null {
  return route === 'mm_api' || route === 'cloud_api' ? route : null;
}

export interface SendRequest {
  messageId: string;
  to: string;
  templateName: string;
  language: string;
  components: unknown[];
  /** The template's category: marketing goes to Meta's Marketing Messages API. */
  category?: string;
}
export interface SendOutcome {
  ok: boolean;
  providerMessageId?: string;
  pricingCategory?: string;
  /** Which Meta endpoint took it (mm_api or cloud_api). */
  route?: string;
  errorKind?: string;
  errorCode?: string;
  retryable?: boolean;
  retryAfterMs?: number;
}
export interface BatchResult {
  state: 'continue' | 'done' | 'stopped' | 'deferred';
  sent: number;
  failed: number;
  skipped: number;
  remaining: number;
  deferUntil?: Date;
  provider?: string;
  campaignId?: string;
  sentIds?: Array<{ providerMessageId: string; sentAt: Date }>;
}

/**
 * One batch of a run (`campaign-send`): claim up to `limit` queued messages, apply the
 * send-time gate, call `send` for the rest (outside the transaction) and record outcomes.
 */
export async function sendRunBatch(
  pool: Pool,
  workspaceId: string,
  runId: string,
  send: (provider: string, req: SendRequest) => Promise<SendOutcome>,
  opts: { limit?: number } = {},
): Promise<BatchResult> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const empty = { sent: 0, failed: 0, skipped: 0, remaining: 0 };
  if (!isUuid(runId)) return { state: 'stopped', ...empty };

  const claim = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ campaign_id: string; run_status: string; status: CampaignStatus; quiet_hours_override: boolean; template_id: string | null; account_status: string | null; provider: string | null; link_url: string | null; name: string }>(
      `select r.campaign_id, r.status as run_status, c.status, c.quiet_hours_override, c.template_id, a.status as account_status, a.provider, c.link_url, c.name
         from campaign_runs r join campaigns c on c.id = r.campaign_id
         left join channel_accounts a on a.id = c.channel_account_id
        where r.id = $1 for update of r`,
      [runId],
    );
    const run = r.rows[0];
    if (!run || run.run_status !== 'sending' || run.status !== 'running') return { stop: true as const };
    // Claimed earlier but never recorded (worker died mid-call): the outcome is unknown, and
    // re-sending could duplicate the message, so mark failed instead of retrying.
    await db.query(
      `update messages set status = 'failed', error_code = 'outcome_unknown', failed_at = now(), updated_at = now()
        where campaign_run_id = $1 and status = 'sending' and updated_at < now() - make_interval(mins => $2)`,
      [runId, STALE_SENDING_MINUTES],
    );
    const ws = await db.query<{ status: string }>(`select status::text from workspaces where id = $1`, [workspaceId]);
    if (ws.rows[0]?.status === 'suspended' || ws.rows[0]?.status === 'closed') {
      await finishCampaign(db, run.campaign_id, 'paused', 'This account is suspended, so nothing is sent. Contact Nudgely support.');
      return { stop: true as const };
    }
    if (run.account_status !== 'active' || !run.provider) {
      await finishCampaign(db, run.campaign_id, 'paused', 'The WhatsApp number is not connected. Reconnect it, then resume.');
      return { stop: true as const };
    }
    const tpl = run.template_id ? await approvedTemplate(db, run.template_id) : null;
    if (!tpl?.approved) {
      const s = await db.query(
        `update messages set status = 'skipped', skip_reason = 'template_not_approved', updated_at = now() where campaign_run_id = $1 and status = 'queued'`,
        [runId],
      );
      await db.query(`update campaign_runs set status = 'completed', finished_at = now(), suppressed_count = suppressed_count + $2 where id = $1`, [runId, s.rowCount ?? 0]);
      await finishCampaign(db, run.campaign_id, 'failed', 'The template stopped being approved during the send; the rest was not sent.');
      return { stop: true as const };
    }
    const pol = await messagingPolicies(db);
    const now = new Date();
    if (!run.quiet_hours_override && tpl.approved.category === 'marketing' && inQuietHours(now, pol.quiet)) {
      return { defer: nextSendableTime(now, pol.quiet), campaignId: run.campaign_id };
    }
    const claimed = await db.query<{ id: string; contact_id: string | null }>(
      `with c as (
         select workspace_id, id, created_at from messages where campaign_run_id = $1 and status = 'queued'
          order by id limit $2 for update skip locked)
       update messages m set status = 'sending', updated_at = now()
         from c where m.workspace_id = c.workspace_id and m.id = c.id and m.created_at = c.created_at
       returning m.id, m.contact_id`,
      [runId, limit],
    );
    const ids = claimed.rows.map((x) => x.id);
    if (!ids.length) return { ids: [], todo: [], skipped: 0, tpl: tpl.approved, provider: run.provider, campaignId: run.campaign_id, links: new Map<string, string>() };
    // SBR-1, per message, right before the provider call.
    const gated = await db.query<{ id: string }>(
      `with g as (
         select m.id, m.created_at,
           case
             when c.id is null or c.deleted_at is not null or c.pseudonymised_at is not null or c.phone_e164 is null
                  or c.phone_e164 is distinct from m.to_address then 'invalid_recipient'
             when exists (select 1 from contact_identities i join suppression_list s on s.address_hmac = i.value_hmac
                            and s.channel = 'whatsapp' and (s.expires_at is null or s.expires_at > now())
                           where i.contact_id = c.id and i.type = 'phone' and i.value = c.phone_e164) then 'suppressed'
             when coalesce((select k.status::text from consents k where k.contact_id = c.id and k.channel = 'whatsapp' and k.purpose = 'marketing'), '') <> 'granted' then 'no_consent'
             when ${capSql('c.id', '$2', '$4', 'm.id')} then 'frequency_cap'
           end as reason
         from messages m left join contacts c on c.id = m.contact_id
        where m.id = any($1::uuid[]) and m.status = 'sending'),
       upd as (
         update messages m set status = 'skipped', skip_reason = g.reason, updated_at = now()
           from g where m.id = g.id and m.created_at = g.created_at and g.reason is not null
         returning m.id, m.created_at, m.skip_reason)
       , ev as (
         insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, skip_reason)
         select $3, now(), id, created_at, 'skipped', skip_reason from upd)
       select id from upd`,
      [ids, pol.cap, workspaceId, pol.weeklyCap],
    );
    const skippedIds = new Set(gated.rows.map((x) => x.id));
    const todo = await db.query<{ id: string; to_address: string; first_name: string | null; last_name: string | null }>(
      `select m.id, m.to_address, c.first_name, c.last_name from messages m join contacts c on c.id = m.contact_id
        where m.id = any($1::uuid[]) and m.status = 'sending'`,
      [ids.filter((x) => !skippedIds.has(x))],
    );
    const shop = await db.query<{ name: string }>(`select name from workspaces where id = $1`, [workspaceId]);
    // One short link per message for a tracked-link button (reused if the message is retried).
    const links = new Map<string, string>();
    if (usesTrackedLink(tpl.approved.draft) && run.link_url && todo.rows.length) {
      const todoIds = todo.rows.map((m) => m.id);
      const have = await db.query<{ message_id: string; code: string }>(
        `select message_id, code from short_links where message_id = any($1::uuid[])`,
        [todoIds],
      );
      for (const x of have.rows) links.set(x.message_id, x.code);
      const fresh = todoIds.filter((m) => !links.has(m)).map((m) => ({ id: m, code: newLinkCode() }));
      if (fresh.length) {
        const utm = { source: 'whatsapp', medium: 'nudgely_campaign', campaign: utmSlug(run.name), id: runId.slice(-12) };
        await db.query(
          `insert into short_links (workspace_id, code, message_id, message_created_at, destination_url, expires_at)
           select $1, x.code, m.id, m.created_at, x.dest, now() + interval '180 days'
             from unnest($2::uuid[], $3::text[], $4::text[]) as x(id, code, dest)
             join messages m on m.id = x.id`,
          [workspaceId, fresh.map((f) => f.id), fresh.map((f) => f.code), fresh.map((f) => trackedDestination(run.link_url!, utm, f.code))],
        );
        for (const f of fresh) links.set(f.id, f.code);
      }
    }
    return { ids, todo: todo.rows, skipped: skippedIds.size, tpl: tpl.approved, provider: run.provider, campaignId: run.campaign_id, shopName: shop.rows[0]?.name ?? '', links };
  });

  if ('stop' in claim) return { state: 'stopped', ...empty };
  if ('defer' in claim) return { state: 'deferred', ...empty, deferUntil: claim.defer, campaignId: claim.campaignId };

  const outcomes: Array<{ id: string; out: SendOutcome }> = [];
  for (const m of claim.todo) {
    const { components, missing } = buildSendComponents(claim.tpl.draft, {
      firstName: m.first_name,
      fullName: [m.first_name, m.last_name].filter(Boolean).join(' '),
      shopName: 'shopName' in claim ? claim.shopName : '',
      linkCode: claim.links.get(m.id) ?? null,
    });
    if (missing.length) {
      outcomes.push({ id: m.id, out: { ok: false, errorKind: 'bad_request', errorCode: 'missing_variable' } });
      continue;
    }
    try {
      outcomes.push({
        id: m.id,
        out: await send(claim.provider, { messageId: m.id, to: m.to_address, templateName: claim.tpl.name, language: claim.tpl.language, components, category: claim.tpl.category }),
      });
    } catch (err) {
      outcomes.push({ id: m.id, out: { ok: false, errorKind: 'unknown', errorCode: String((err as Error)?.message ?? err).slice(0, 60) } });
    }
  }

  return recordBatch(pool, workspaceId, runId, outcomes, { skipped: claim.skipped, provider: claim.provider, campaignId: claim.campaignId });
}

/** Records a batch's provider outcomes (sent, failed, back to the queue to retry) and closes the run when done. */
async function recordBatch(
  pool: Pool,
  workspaceId: string,
  runId: string,
  outcomes: Array<{ id: string; out: SendOutcome }>,
  claim: { skipped: number; provider: string; campaignId: string },
): Promise<BatchResult> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    let sent = 0;
    let failed = 0;
    let retryAfter = 0;
    const sentIds: Array<{ providerMessageId: string; sentAt: Date }> = [];
    for (const { id, out } of outcomes) {
      if (out.ok) {
        const r = await db.query<{ sent_at: Date }>(
          `with u as (
             update messages set status = 'sent', provider_message_id = $2, pricing_category = $3, send_route = $5, sent_at = now(), updated_at = now()
              where id = $1 and status = 'sending' returning id, created_at, sent_at),
           ev as (
             insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, provider_status)
             select $4, now(), id, created_at, 'sent', 'accepted' from u)
           select sent_at from u`,
          [id, out.providerMessageId, out.pricingCategory ?? null, workspaceId, sendRoute(out.route)],
        );
        if (r.rows[0]) {
          sent++;
          sentIds.push({ providerMessageId: out.providerMessageId!, sentAt: r.rows[0].sent_at });
        }
      } else if (out.retryable) {
        retryAfter = Math.max(retryAfter, out.retryAfterMs ?? 5000);
        await db.query(`update messages set status = 'queued', updated_at = now() where id = $1 and status = 'sending'`, [id]);
      } else {
        const r = await db.query(
          `with u as (
             update messages set status = 'failed', error_code = $2, error_message = $3, failed_at = now(), updated_at = now()
              where id = $1 and status = 'sending' returning id, created_at)
           insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, error_code)
           select $4, now(), id, created_at, 'failed', $2 from u`,
          [id, out.errorKind ?? 'unknown', out.errorCode ?? null, workspaceId],
        );
        if (r.rowCount) failed++;
      }
    }
    await db.query(
      `update campaign_runs set sent_count = sent_count + $2, failed_count = failed_count + $3, suppressed_count = suppressed_count + $4 where id = $1`,
      [runId, sent, failed, claim.skipped],
    );
    const left = await db.query<{ n: number }>(`select count(*)::int as n from messages where campaign_run_id = $1 and status in ('queued', 'sending')`, [runId]);
    const remaining = left.rows[0]!.n;
    const base = { sent, failed, skipped: claim.skipped, remaining, provider: claim.provider, campaignId: claim.campaignId, sentIds };
    if (remaining === 0) {
      const done = await db.query(`update campaign_runs set status = 'completed', finished_at = now() where id = $1 and status = 'sending'`, [runId]);
      if (done.rowCount) {
        await db.query(`update campaigns set status = 'completed', updated_at = now() where id = $1 and status = 'running'`, [claim.campaignId]);
      }
      return { state: 'done', ...base };
    }
    if (retryAfter) return { state: 'deferred', ...base, deferUntil: new Date(Date.now() + retryAfter) };
    return { state: 'continue', ...base };
  });
}

/** Which channel a run sends on (the worker picks the sender). */
export async function campaignRunChannel(pool: Pool, workspaceId: string, runId: string): Promise<'whatsapp' | 'email' | null> {
  if (!isUuid(runId)) return null;
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ channel: 'whatsapp' | 'email' }>(
      `select c.channel::text as channel from campaign_runs r join campaigns c on c.id = r.campaign_id where r.id = $1`,
      [runId],
    );
    return r.rows[0]?.channel ?? null;
  });
}

export interface EmailBatchResult extends BatchResult {
  /** Sent through the test sender: the worker records simulated receipts for these. */
  sandboxSent?: Array<{ providerMessageId: string; messageId: string; to: string; sentAt: Date }>;
}

/**
 * One batch of an email run: like sendRunBatch, plus the warm-up allowance of a new domain
 * (the rest waits for tomorrow) and the complaint-rate pause (doc 07 §5.6).
 */
export async function sendEmailRunBatch(
  pool: Pool,
  workspaceId: string,
  runId: string,
  send: (req: EmailSendRequest) => Promise<SendOutcome>,
  opts: { limit?: number; linkBase?: string } = {},
): Promise<EmailBatchResult> {
  const linkBase = (opts.linkBase ?? process.env.LINK_BASE_URL ?? 'https://go.nudgely.app').replace(/\/+$/, '');
  let limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const empty = { sent: 0, failed: 0, skipped: 0, remaining: 0 };
  if (!isUuid(runId)) return { state: 'stopped', ...empty };

  const claim = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ campaign_id: string; run_status: string; status: CampaignStatus; quiet_hours_override: boolean; email_template_id: string | null; name: string }>(
      `select r.campaign_id, r.status as run_status, c.status, c.quiet_hours_override, c.email_template_id, c.name
         from campaign_runs r join campaigns c on c.id = r.campaign_id where r.id = $1 for update of r`,
      [runId],
    );
    const run = r.rows[0];
    if (!run || run.run_status !== 'sending' || run.status !== 'running') return { stop: true as const };
    await db.query(
      `update messages set status = 'failed', error_code = 'outcome_unknown', failed_at = now(), updated_at = now()
        where campaign_run_id = $1 and status = 'sending' and updated_at < now() - make_interval(mins => $2)`,
      [runId, STALE_SENDING_MINUTES],
    );
    const ws = await db.query<{ status: string }>(`select status::text from workspaces where id = $1`, [workspaceId]);
    if (ws.rows[0]?.status === 'suspended' || ws.rows[0]?.status === 'closed') {
      await finishCampaign(db, run.campaign_id, 'paused', 'This account is suspended, so nothing is sent. Contact Nudgely support.');
      return { stop: true as const };
    }
    const sender = await activeEmailSender(db);
    if (!sender) {
      await finishCampaign(db, run.campaign_id, 'paused', 'The sending domain is not verified any more. Fix its DNS records (Settings → Channels → Email), then resume.');
      return { stop: true as const };
    }
    const tpl = run.email_template_id ? await emailTemplateRow(db, run.email_template_id) : null;
    if (!tpl) {
      await finishCampaign(db, run.campaign_id, 'failed', 'The email was deleted during the send; the rest was not sent.');
      return { stop: true as const };
    }
    const health = await emailSendingHealth(db, sender);
    if (health.complaints === 'pause') {
      await finishCampaign(db, run.campaign_id, 'paused', 'Paused: too many people marked your emails as spam this week (over 0.2%). Review where this list came from before resuming.');
      return { stop: true as const };
    }
    const pol = await messagingPolicies(db);
    const now = new Date();
    if (!run.quiet_hours_override && inQuietHours(now, pol.quiet)) return { defer: nextSendableTime(now, pol.quiet), campaignId: run.campaign_id };
    if (health.allowanceToday === 0) return { defer: nextIstMidnight(now), campaignId: run.campaign_id };
    if (health.allowanceToday != null) limit = Math.min(limit, health.allowanceToday);
    const claimed = await db.query<{ id: string; contact_id: string | null; to_address: string | null }>(
      `with c as (
         select workspace_id, id, created_at from messages where campaign_run_id = $1 and status = 'queued'
          order by id limit $2 for update skip locked)
       update messages m set status = 'sending', updated_at = now()
         from c where m.workspace_id = c.workspace_id and m.id = c.id and m.created_at = c.created_at
       returning m.id, m.contact_id, m.to_address`,
      [runId, limit],
    );
    let skipped = 0;
    const todo: EmailSendRequest[] = [];
    for (const m of claimed.rows) {
      const g = m.contact_id ? await emailGate(db, m.contact_id, 'marketing', { cap: pol.cap, weeklyCap: pol.weeklyCap, excludeMessageId: m.id }) : null;
      const reason = !g ? 'invalid_recipient' : g.reason ?? (g.email?.toLowerCase() !== m.to_address?.toLowerCase() ? 'invalid_recipient' : null);
      if (reason) {
        await db.query(
          `with u as (update messages set status = 'skipped', skip_reason = $2, updated_at = now() where id = $1 returning id, created_at)
           insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, skip_reason)
           select $3, now(), id, created_at, 'skipped', $2 from u`,
          [m.id, reason, workspaceId],
        );
        skipped++;
        continue;
      }
      const rendered = await prepareEmail(db, workspaceId, { id: m.id, contactId: m.contact_id!, to: m.to_address! }, tpl, { first_name: g!.firstName }, {
        linkBase,
        utm: { medium: 'nudgely_campaign', campaign: utmSlug(run.name), id: runId.slice(-12) },
      });
      todo.push({
        messageId: m.id, accountId: sender.id, provider: sender.provider, ...senderHeaders(sender), to: m.to_address!,
        subject: rendered.subject, html: rendered.html, text: rendered.text, headers: rendered.headers,
      });
    }
    return { todo, skipped, provider: sender.provider, campaignId: run.campaign_id };
  });

  if ('stop' in claim) return { state: 'stopped', ...empty };
  if ('defer' in claim) return { state: 'deferred', ...empty, deferUntil: claim.defer, campaignId: claim.campaignId };

  const outcomes: Array<{ id: string; out: SendOutcome }> = [];
  for (const req of claim.todo) {
    try {
      outcomes.push({ id: req.messageId, out: await send(req) });
    } catch (err) {
      outcomes.push({ id: req.messageId, out: { ok: false, errorKind: 'unknown', errorCode: String((err as Error)?.message ?? err).slice(0, 60) } });
    }
  }
  const res: EmailBatchResult = await recordBatch(pool, workspaceId, runId, outcomes, { skipped: claim.skipped, provider: claim.provider, campaignId: claim.campaignId });
  if (claim.provider === 'sandbox' && res.sentIds?.length) {
    const byProvider = new Map(outcomes.filter((o) => o.out.ok).map((o) => [o.out.providerMessageId!, o.id]));
    const to = new Map(claim.todo.map((t) => [t.messageId, t.to]));
    res.sandboxSent = res.sentIds.map((x) => ({ ...x, messageId: byProvider.get(x.providerMessageId) ?? '', to: to.get(byProvider.get(x.providerMessageId) ?? '') ?? '' }));
  }
  return res;
}

const ORDER: Record<string, number> = { queued: 0, sending: 1, sent: 2, delivered: 3, read: 4 };

/**
 * Apply a delivery receipt (`message_status` from a provider webhook, or the sandbox). Status
 * only moves forward (doc 04 §6); every receipt is still recorded as an event.
 */
export async function recordMessageStatus(
  pool: Pool,
  workspaceId: string,
  ev: {
    providerMessageId: string;
    status: 'sent' | 'delivered' | 'read' | 'failed';
    occurredAt: Date;
    errorCode?: string;
    pricing?: { category: string; billable: boolean; type?: string };
  },
): Promise<boolean> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    // Meta's own pricing beats our guess, whichever status carries it (sent, delivered or read).
    if (ev.pricing) {
      // Marketing Messages API sends are priced as "marketing_lite": charged like marketing, and
      // they tell us which route Meta really used (it falls back to the Cloud API on its own).
      const route = routeFromPricing(ev.pricing.category);
      const category = route ? 'marketing' : ev.pricing.category.slice(0, 32);
      await db.query(
        `update messages set pricing_category = $2, pricing_type = coalesce($3, pricing_type), billable = $4,
                send_route = coalesce($5, send_route), updated_at = now()
          where provider_message_id = $1 and (pricing_category is distinct from $2 or pricing_type is distinct from coalesce($3, pricing_type)
                or billable is distinct from $4 or ($5::text is not null and send_route is distinct from $5))`,
        [ev.providerMessageId, category, ev.pricing.type?.slice(0, 48) ?? null, ev.pricing.billable, route],
      );
    }
    // Timestamps stay in SQL: a JS Date would drop the microseconds the partition key needs.
    const m = await db.query<{ id: string; status: string }>(
      `with m as (select id, created_at, status::text as status from messages where provider_message_id = $1 limit 1),
       ev as (
         insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, provider_status, error_code)
         select $2::uuid, $3::timestamptz, m.id, m.created_at, $4::text::message_event_type, $4::text, $5::text from m)
       select id, status from m`,
      [ev.providerMessageId, workspaceId, ev.occurredAt, ev.status, ev.errorCode ?? null],
    );
    const msg = m.rows[0];
    if (!msg) return false;
    const advance = ev.status === 'failed' ? !['failed', 'read', 'delivered'].includes(msg.status) : (ORDER[ev.status] ?? -1) > (ORDER[msg.status] ?? 99);
    if (!advance) return false;
    await db.query(
      `update messages set status = $2::text::message_status,
              delivered_at = case when $2::text in ('delivered', 'read') then coalesce(delivered_at, $3::timestamptz) else delivered_at end,
              read_at = case when $2::text = 'read' then $3::timestamptz else read_at end,
              failed_at = case when $2::text = 'failed' then $3::timestamptz else failed_at end,
              error_code = case when $2::text = 'failed' then $4::text else error_code end,
              updated_at = now()
        where id = $1 and provider_message_id = $5`,
      [msg.id, ev.status, ev.occurredAt, ev.errorCode ?? null, ev.providerMessageId],
    );
    return true;
  });
}

// ---------------------------------------------------------------------------
// Follow-up (retargeting) campaigns: a snapshot of who did not act on a sent campaign
// ---------------------------------------------------------------------------
export const FOLLOW_UP_RULES = ['not_read', 'not_clicked', 'not_ordered'] as const;
export type FollowUpRule = (typeof FOLLOW_UP_RULES)[number];
export const FOLLOW_UP_LABELS: Record<FollowUpRule, string> = {
  not_read: 'Delivered but not read',
  not_clicked: 'Read but did not tap the link',
  not_ordered: 'Tapped the link but did not order',
};

/** Contacts of one campaign matching a follow-up rule (messages alias m). */
const FOLLOW_UP_WHERE: Record<FollowUpRule, string> = {
  not_read: `m.status in ('sent', 'delivered') and m.read_at is null`,
  not_clicked: `m.read_at is not null and m.first_clicked_at is null`,
  not_ordered: `m.first_clicked_at is not null and not exists (
                  select 1 from orders o where o.contact_id = m.contact_id and o.placed_at >= m.first_clicked_at)`,
};

const followUpSql = (rule: FollowUpRule) =>
  `select distinct m.contact_id from messages m join contacts c on c.id = m.contact_id and c.deleted_at is null
    where m.campaign_id = $1 and m.contact_id is not null and ${FOLLOW_UP_WHERE[rule]}`;

/** How many recipients of a sent campaign each follow-up would reach. */
export async function followUpCounts(pool: Pool, actor: Actor, campaignId: string): Promise<Record<FollowUpRule, number>> {
  assertCan(actor.role, 'campaigns.read');
  const out = { not_read: 0, not_clicked: 0, not_ordered: 0 } as Record<FollowUpRule, number>;
  if (!isUuid(campaignId)) return out;
  return withWorkspace(pool, ctx(actor), async (db) => {
    for (const rule of FOLLOW_UP_RULES) {
      const r = await db.query<{ n: number }>(`select count(*)::int as n from (${followUpSql(rule)}) x`, [campaignId]);
      out[rule] = r.rows[0]!.n;
    }
    return out;
  });
}

/**
 * Create a static segment of the campaign's recipients who match the rule, and a draft campaign
 * for it with the same template (to change before sending). Returns the new campaign id.
 */
export async function createFollowUpCampaign(
  pool: Pool,
  actor: Actor,
  campaignId: string,
  rule: FollowUpRule,
): Promise<{ campaignId: string; segmentId: string; members: number }> {
  assertCan(actor.role, 'campaigns.write');
  assertCan(actor.role, 'segments.write');
  if (!(FOLLOW_UP_RULES as readonly string[]).includes(rule)) throw new CampaignError('invalid', 'Choose who to follow up with.');
  if (!isUuid(campaignId)) throw new CampaignError('not_found', 'Campaign not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const c = (
      await db.query<{ name: string; status: CampaignStatus; template_id: string | null; link_url: string | null }>(
        `select name, status, template_id, link_url from campaigns where id = $1`,
        [campaignId],
      )
    ).rows[0];
    if (!c) throw new CampaignError('not_found', 'Campaign not found.');
    if (!['running', 'completed'].includes(c.status)) throw new CampaignError('invalid', 'Follow-ups are for campaigns that have been sent.');
    const label = FOLLOW_UP_LABELS[rule];
    const base = `${label} · ${c.name}`.slice(0, 92);
    const taken = await db.query<{ name: string }>(`select name from segments where name like $1 || '%'`, [base]);
    const names = new Set(taken.rows.map((x) => x.name));
    let name = base;
    for (let i = 2; names.has(name); i++) name = `${base} (${i})`;
    const seg = await db.query<{ id: string }>(
      `insert into segments (workspace_id, name, description, kind, definition, created_by)
       values ($1, $2, $3, 'static', '{"op": "and", "rules": []}', $4) returning id`,
      [actor.workspaceId, name, `Follow-up of the campaign “${c.name}”: ${label.toLowerCase()}. A snapshot taken ${new Date().toISOString().slice(0, 10)}.`, actor.userId],
    );
    const segmentId = seg.rows[0]!.id;
    await db.query(
      `insert into segment_members (workspace_id, segment_id, contact_id) select $2, $3, x.contact_id from (${followUpSql(rule)}) x on conflict do nothing`,
      [campaignId, actor.workspaceId, segmentId],
    );
    const members = (await db.query<{ n: number }>(`select count(*)::int as n from segment_members where segment_id = $1`, [segmentId])).rows[0]!.n;
    await db.query(`update segments set member_count = $2, last_computed_at = now() where id = $1`, [segmentId, members]);
    const r = await db.query<{ id: string }>(
      `insert into campaigns (workspace_id, name, channel, segment_id, template_id, link_url, created_by)
       values ($1, $2, 'whatsapp', $3, $4, $5, $6) returning id`,
      [actor.workspaceId, cleanName(`Follow-up: ${c.name}`.slice(0, 100)), segmentId, c.template_id, c.link_url, actor.userId],
    );
    const id = r.rows[0]!.id;
    await audit(db, actor, 'campaign.created', id, { name: `Follow-up: ${c.name}`, follow_up_of: campaignId, rule, members });
    return { campaignId: id, segmentId, members };
  });
}

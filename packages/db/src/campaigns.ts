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
  AB_TEST_PERCENTS,
  AB_METRICS,
  AB_WAIT_HOURS,
  DRIP_RULE_LABELS,
  RecurrenceError,
  abRate,
  describeRecurrence,
  nextOccurrence,
  pickAbWinner,
  recurrenceToRule,
  ruleToRecurrence,
  validateDripSteps,
  validateRecurrence,
  type AbMetric,
  type AbVariantStats,
  type DripRule,
  type DripStep,
  type Recurrence,
  type CampaignStatus,
  type QuietHours,
  type TemplateCategory,
  type TemplateDraft,
  type VariableSpec,
  type WorkspaceRole,
  withMessageMarkup,
  describeBlockRiskExclusion,
  hourLabel,
} from '@nudgely/core';
import { currentBrandMarkupTerms } from './agency-markup';
import { templateCommerceNeeds, emailCommerceNeeds } from '@nudgely/core';
import { commerceValues, emailCards, emailCommerceFields, type CommerceValues } from './commerce-values';
import { blockRiskReasons, bestTimeSpread, campaignBlockRiskDefault, scheduleRunAtBestTimes } from './engagement-scores';
import { accountHeldOutSql, assignAccountHoldout, marketingGateWhen } from './holdouts';
import { groupMarketingForContactSql } from './wa-group-billing';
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
import { maxPricePlanIn, recordMessageCostIn } from './max-price';
import { LIVE_CONTACT, segmentAudienceWhere } from './segments';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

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
function classified(where: string, gate = ''): string {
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
        ${gate}
      end as skip
    from m)`;
}

/** True when the contact already had the most marketing messages allowed in 24 hours or 7 days. */
const capSql = (contactExpr: string, dayParam: string, weekParam: string, excludeExpr = 'null', channel: 'whatsapp' | 'email' = 'whatsapp') =>
  `coalesce((select (${dayParam}::int > 0 and count(*) filter (where g.created_at > now() - interval '24 hours') >= ${dayParam}::int)
                 or (${weekParam}::int > 0 and count(*) >= ${weekParam}::int)
      from (select g.created_at from messages g where g.contact_id = ${contactExpr} and g.channel = '${channel}'
      and g.purpose = 'marketing' and g.status in ('sending', 'sent', 'delivered', 'read')
      and g.created_at > now() - interval '7 days' and g.id is distinct from ${excludeExpr}
      ${channel === 'whatsapp' ? `union all ${groupMarketingForContactSql(contactExpr)}` : ''}) g), false)`;

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------
export interface AbInput {
  variantTemplateId: string | null;
  percent: number;
  metric: AbMetric;
  waitHours: number;
}

export interface CampaignInput {
  name: string;
  segmentId: string | null;
  templateId: string | null;
  /** 'now' sends as soon as scheduled; 'later' at scheduledAt; 'repeat' on the recurrence. */
  sendAt: 'now' | 'later' | 'repeat';
  scheduledAt: string | null;
  /** Repeating campaigns: the schedule, and whether each person gets it only once. */
  recurrence?: Recurrence | null;
  oncePerContact?: boolean;
  /** WhatsApp A/B test: a second template and how the winner is chosen. */
  ab?: AbInput | null;
  /** WhatsApp follow-up messages to the same recipients, days later. */
  dripSteps?: DripStep[];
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
    // G6: leave out people likely to block by default only while a number's quality is yellow/red.
    const skipBlockRisk = input.channel !== 'email' && (await campaignBlockRiskDefault(db));
    const r = await db.query<{ id: string }>(
      `insert into campaigns (workspace_id, name, channel, segment_id, created_by, skip_block_risk)
       values ($1, $2, $5::channel_type, (select id from segments where id = $3 and archived_at is null), $4, $6) returning id`,
      [actor.workspaceId, name, segmentId, actor.userId, input.channel === 'email' ? 'email' : 'whatsapp', skipBlockRisk],
    );
    const id = r.rows[0]!.id;
    await audit(db, actor, 'campaign.created', id, { name, channel: input.channel ?? 'whatsapp' });
    return id;
  });
}

/** Workspace time zone for recurring schedules. */
async function workspaceZone(db: Queryable): Promise<string> {
  const r = await db.query<{ tz: string | null }>(`select timezone as tz from workspaces where id = nullif(current_setting('app.workspace_id', true), '')::uuid`);
  return r.rows[0]?.tz || 'Asia/Kolkata';
}

/** The campaign's plan from the editor: one of repeat, A/B test or follow-ups (or none). */
function cleanPlan(input: CampaignInput): { recurrence: Recurrence | null; oncePerContact: boolean; ab: AbInput | null; drip: DripStep[] } {
  try {
    const recurrence = input.sendAt === 'repeat' ? validateRecurrence(input.recurrence ?? ({} as Recurrence), new Date().toISOString().slice(0, 10)) : null;
    const drip = validateDripSteps(input.dripSteps ?? []);
    let ab: AbInput | null = null;
    if (input.ab) {
      const a = input.ab;
      if (!isUuid(a.variantTemplateId)) throw new CampaignError('invalid', 'Choose the template for version B.');
      if (a.variantTemplateId === input.templateId) throw new CampaignError('invalid', 'Version B needs a different template from version A.');
      if (!(AB_TEST_PERCENTS as readonly number[]).includes(a.percent)) throw new CampaignError('invalid', 'Choose how many people are in the test.');
      if (!(AB_METRICS as readonly string[]).includes(a.metric)) throw new CampaignError('invalid', 'Choose how the winner is picked.');
      if (!(AB_WAIT_HOURS as readonly number[]).includes(a.waitHours)) throw new CampaignError('invalid', 'Choose how long the test runs.');
      ab = a;
    }
    if ([recurrence, ab, drip.length ? drip : null].filter(Boolean).length > 1)
      throw new CampaignError('invalid', 'A campaign can repeat, run an A/B test or have follow-up messages, one at a time.');
    return { recurrence, oncePerContact: !!input.oncePerContact, ab, drip };
  } catch (err) {
    if (err instanceof RecurrenceError) throw new CampaignError('invalid', err.message);
    throw err;
  }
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
  const plan = cleanPlan(input);
  await withWorkspace(pool, ctx(actor), async (db) => {
    const cur = await db.query<{ status: string; quiet_hours_override: boolean; channel: string; parent_campaign_id: string | null }>(
      `select status, quiet_hours_override, channel::text as channel, parent_campaign_id from campaigns where id = $1 for update`,
      [id],
    );
    const c = cur.rows[0];
    if (!c) throw new CampaignError('not_found', 'Campaign not found.');
    // Editing a campaign that waits for approval takes it back to draft (it must be asked again).
    if (c.status !== 'draft' && c.status !== 'pending_approval') throw new CampaignError('locked', 'Only drafts can be edited. Unschedule it first.');
    if (c.channel === 'email' && (plan.ab || plan.drip.length)) throw new CampaignError('invalid', 'A/B tests and follow-up messages are for WhatsApp campaigns.');
    if (c.parent_campaign_id && (plan.ab || plan.drip.length || plan.recurrence))
      throw new CampaignError('invalid', 'A follow-up message cannot repeat, test or have follow-ups of its own.');
    if (plan.recurrence) {
      const tz = await workspaceZone(db);
      if (!nextOccurrence(plan.recurrence, new Date(), tz)) throw new CampaignError('invalid', 'This schedule has no sends left. Move the end date.');
      scheduledAt = nextOccurrence(plan.recurrence, new Date(), tz);
    }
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
              kind = $10, recurrence_rule = $11, recur_once_per_contact = $12,
              variant_template_id = (select id from templates where id = $13 and channel = 'whatsapp'),
              ab_test_percent = $14, ab_metric = $15, ab_wait_hours = $16, drip_steps = $17,
              status = 'draft', approval_requested_by = null, approval_requested_key = null, approval_requested_grant = null, approval_requested_at = null,
              updated_at = now()
        where id = $1`,
      [
        id, name, segmentId, templateId, scheduledAt, override, override && canOverrideQuietHours(actor.role) ? actor.userId : null, linkUrl, emailTemplateId,
        plan.recurrence ? 'recurring' : 'one_time', plan.recurrence ? recurrenceToRule(plan.recurrence) : null, !!plan.recurrence && plan.oncePerContact,
        plan.ab?.variantTemplateId ?? null, plan.ab?.percent ?? null, plan.ab?.metric ?? null, plan.ab?.waitHours ?? null, JSON.stringify(plan.drip),
      ],
    );
    if (c.status === 'pending_approval') await audit(db, actor, 'campaign.approval_withdrawn', id, { name, reason: 'edited' });
  });
}

export async function duplicateCampaign(pool: Pool, actor: Actor, id: string): Promise<string> {
  assertCan(actor.role, 'campaigns.write');
  if (!isUuid(id)) throw new CampaignError('not_found', 'Campaign not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; name: string }>(
      `insert into campaigns (workspace_id, name, channel, segment_id, template_id, link_url, email_template_id, created_by,
                              kind, recurrence_rule, recur_once_per_contact, variant_template_id, ab_test_percent, ab_metric, ab_wait_hours, drip_steps,
                              send_time_mode, skip_block_risk)
       select workspace_id, left('Copy of ' || name, 100), channel, segment_id, template_id, link_url, email_template_id, $2,
              kind, recurrence_rule, recur_once_per_contact, variant_template_id, ab_test_percent, ab_metric, ab_wait_hours, drip_steps,
              send_time_mode, skip_block_risk
         from campaigns where id = $1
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
  /** The estimate includes the agency's messaging service (billed by the agency, not Meta). */
  costIncludesAgency?: boolean;
  category: TemplateCategory | null;
  sendAt: Date | null;
  deferredTo: Date | null;
  quietHours: QuietHours;
  frequencyCap: number;
  weeklyCap: number;
  largeSend: boolean;
  account: { id: string; name: string; sandbox: boolean } | null;
  /** What happens beyond one send (repeat, A/B test, follow-ups), in plain words. */
  plan: string[];
  problems: string[];
  warnings: string[];
  /** G1: people in the account holdout (in the audience, sent nothing on purpose). */
  heldOut?: number;
  /** G6: people left out as likely to block, and the main reasons. */
  blockRisk?: { leftOut: number; reasons: Array<{ label: string; n: number }> } | null;
  /** G5: sending at each person's best time, and how the best hours spread (IST, 24 counts). */
  sendTime?: { mode: 'fixed' | 'best_time'; distribution: number[]; brandBestHour: number; ownData: number } | null;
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
  kind: string;
  recurrence_rule: string | null;
  recur_once_per_contact: boolean;
  variant_template_id: string | null;
  ab_test_percent: number | null;
  ab_metric: AbMetric | null;
  ab_wait_hours: number | null;
  ab_winner: 'a' | 'b' | null;
  drip_steps: DripStep[];
  parent_campaign_id: string | null;
  send_time_mode?: 'fixed' | 'best_time';
  skip_block_risk?: boolean;
  /** G2: each recipient gets a code from this pool. */
  discount_pool_id?: string | null;
}

/**
 * The audience condition (contacts alias c): the segment, minus people this campaign already
 * reached when it repeats "once per person".
 */
async function campaignAudienceWhere(db: Queryable, c: CampaignRow, params: unknown[]): Promise<{ where: string } | null> {
  const aud = await segmentAudienceWhere(db, c.segment_id!, params);
  if (!aud) return null;
  if (!c.recur_once_per_contact) return aud;
  params.push(c.id);
  return {
    where: `(${aud.where}) and not exists (select 1 from messages pm where pm.campaign_id = $${params.length} and pm.contact_id = c.id
                                             and pm.status in ('queued', 'sending', 'sent', 'delivered', 'read'))`,
  };
}

/** Problems with a second template (A/B version B or a follow-up) next to the main one. */
async function extraTemplateProblems(
  db: Queryable,
  templateId: string | null,
  label: string,
  main: ApprovedTemplate | null,
  c: CampaignRow,
): Promise<{ problems: string[]; warnings: string[]; approved: ApprovedTemplate | null }> {
  const problems: string[] = [];
  const warnings: string[] = [];
  if (!templateId) return { problems: [`Choose the template for ${label}.`], warnings, approved: null };
  const t = await approvedTemplate(db, templateId);
  if (!t) return { problems: [`The template for ${label} was deleted. Choose another.`], warnings, approved: null };
  if (!t.approved) return { problems: [`Template ${t.name} (${label}) is not approved yet (${t.status}).`], warnings, approved: null };
  if (main && t.approved.channelAccountId !== main.channelAccountId) problems.push(`Template ${t.name} (${label}) was approved on a different WhatsApp number.`);
  const missing = broadcastBindingProblems(t.approved.draft, { discountPool: Boolean(c.discount_pool_id) });
  if (missing.length) problems.push(`Template ${t.name} (${label}) has variables a broadcast cannot fill (${missing.join(', ')}).`);
  if (usesTrackedLink(t.approved.draft) && !c.link_url) problems.push(`Template ${t.name} (${label}) has a tracked link. Add the page it should open.`);
  if (main && t.approved.category !== main.category)
    warnings.push(`${label} is a ${t.approved.category} template and version A is ${main.category}: they are priced differently.`);
  return { problems, warnings, approved: t.approved };
}

/** Review, plus the billing state: campaigns wait while a plan is unpaid (doc 13 §5.2, §9.3). */
async function reviewIn(db: Queryable, c: CampaignRow, now: Date): Promise<FullReview> {
  const out = await reviewChannelIn(db, c, now);
  out.plan = await planLines(db, c, out);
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

type FullReview = CampaignReview & { approved: ApprovedTemplate | null; approvedB?: ApprovedTemplate | null };

async function reviewChannelIn(db: Queryable, c: CampaignRow, now: Date): Promise<FullReview> {
  const pol = await messagingPolicies(db);
  const problems: string[] = [];
  const warnings: string[] = [];
  if (c.channel === 'email') return { ...(await reviewEmailIn(db, c, now)), approved: null };
  const out: FullReview = {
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
    plan: [],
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
      const missing = broadcastBindingProblems(t.approved.draft, { discountPool: Boolean(c.discount_pool_id) });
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

  if (c.ab_test_percent) {
    const b = await extraTemplateProblems(db, c.variant_template_id, 'version B', out.approved, c);
    problems.push(...b.problems);
    warnings.push(...b.warnings);
    out.approvedB = b.approved;
  }
  for (const [i, step] of (c.drip_steps ?? []).entries()) {
    const d = await extraTemplateProblems(db, step.templateId, `follow-up ${i + 1}`, out.approved, c);
    problems.push(...d.problems);
  }

  if (!c.segment_id) problems.push('Choose an audience segment.');
  else {
    const params: unknown[] = [];
    const aud = await campaignAudienceWhere(db, c, params);
    if (!aud) problems.push('The segment was deleted. Choose another.');
    else {
      params.push(pol.cap, pol.weeklyCap);
      const capP = `$${params.length - 1}`;
      const weekP = `$${params.length}`;
      const r = await db.query<Record<string, string>>(
        `${classified(aud.where, marketingGateWhen({ blockRisk: !!c.skip_block_risk }))}
         select count(*) as total,
                count(*) filter (where skip = 'invalid_recipient') as no_phone,
                count(*) filter (where skip = 'suppressed') as suppressed,
                count(*) filter (where skip = 'no_consent') as no_consent,
                count(*) filter (where skip = 'held_out') as held_out,
                count(*) filter (where skip = 'block_risk') as block_risk,
                count(*) filter (where skip is null and ${capSql('x.id', capP, weekP)}) as capped
           from x`,
        params,
      );
      const n = (k: string) => Number(r.rows[0]?.[k] ?? 0);
      out.audience = n('total');
      out.excluded = { noPhone: n('no_phone'), noConsent: n('no_consent'), suppressed: n('suppressed'), frequencyCap: n('capped') };
      out.heldOut = n('held_out');
      out.sendable = out.audience - out.excluded.noPhone - out.excluded.noConsent - out.excluded.suppressed - out.excluded.frequencyCap - out.heldOut - n('block_risk');
      if (c.skip_block_risk) {
        out.blockRisk = { leftOut: n('block_risk'), reasons: n('block_risk') ? await blockRiskReasons(db, aud.where, params.slice(0, -2)) : [] };
        const line = describeBlockRiskExclusion(out.blockRisk.leftOut, out.blockRisk.reasons);
        if (line) warnings.push(line);
      }
      if (out.heldOut) warnings.push(`${out.heldOut.toLocaleString('en-IN')} people are in your holdout group: they stay in the audience but get nothing, so the lift report can show what your messages add.`);
      if (c.send_time_mode === 'best_time') out.sendTime = await bestTimeSpread(db, aud.where, params.slice(0, -2));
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
  if (out.category) {
    // A brand managed by an agency sees the agency's per-message price (E6).
    const pct = (await currentBrandMarkupTerms(db)).messagePercent;
    out.estimatedCost = withMessageMarkup(estimateWhatsAppCost(out.category, out.sendable), pct);
    if (pct > 0) out.costIncludesAgency = true;
  }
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
    frequencyCap: pol.cap, weeklyCap: pol.weeklyCap, largeSend: false, account: null, plan: [], problems, warnings,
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
    const aud = await campaignAudienceWhere(db, c, params);
    if (!aud) problems.push('The segment was deleted. Choose another.');
    else {
      params.push(pol.cap, pol.weeklyCap);
      const capP = `$${params.length - 1}`;
      const weekP = `$${params.length}`;
      const r = await db.query<Record<string, string>>(
        `${classifiedEmail(aud.where, LIVE_CONTACT, marketingGateWhen({ blockRisk: false }))}
         select count(*) as total,
                count(*) filter (where skip = 'invalid_recipient') as no_email,
                count(*) filter (where skip = 'suppressed') as suppressed,
                count(*) filter (where skip = 'no_consent') as no_consent,
                count(*) filter (where skip = 'held_out') as held_out,
                count(*) filter (where skip is null and ${capSql('x.id', capP, weekP, 'null', 'email')}) as capped
           from x`,
        params,
      );
      const n = (k: string) => Number(r.rows[0]?.[k] ?? 0);
      out.audience = n('total');
      out.excluded = { noPhone: n('no_email'), noConsent: n('no_consent'), suppressed: n('suppressed'), frequencyCap: n('capped') };
      out.heldOut = n('held_out');
      out.sendable = out.audience - out.excluded.noPhone - out.excluded.noConsent - out.excluded.suppressed - out.excluded.frequencyCap - out.heldOut;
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

const CAMPAIGN_COLS = `id, name, status, segment_id, template_id, scheduled_at, quiet_hours_override, channel_account_id, link_url, channel::text as channel, email_template_id,
  kind, recurrence_rule, recur_once_per_contact, variant_template_id, ab_test_percent, ab_metric, ab_wait_hours, ab_winner, drip_steps, parent_campaign_id,
  send_time_mode, skip_block_risk, discount_pool_id`;

const n0 = (n: number) => n.toLocaleString('en-IN');

/** The plan in plain words for the review screen. */
async function planLines(db: Queryable, c: CampaignRow, review: FullReview): Promise<string[]> {
  const out: string[] = [];
  const rec = c.kind === 'recurring' ? ruleToRecurrence(c.recurrence_rule) : null;
  if (rec) {
    const next = nextOccurrence(rec, new Date(Date.now() - 60_000), await workspaceZone(db));
    out.push(`Repeats: ${describeRecurrence(rec)}. Each send goes to the segment as it is at that time.`);
    if (c.recur_once_per_contact) out.push('Each person gets it only once, however many times it repeats.');
    if (!next && c.status === 'draft') review.problems.push('This schedule has no sends left. Move the end date.');
  }
  if (c.ab_test_percent) {
    const metric = c.ab_metric ?? 'read';
    const what = metric === 'read' ? 'more people read' : metric === 'clicked' ? 'more people tapped' : 'got more orders';
    if (c.ab_test_percent === 100) out.push(`A/B test: everyone is split evenly between version A and version B. Results show which ${what}.`);
    else {
      const test = Math.ceil((review.sendable * c.ab_test_percent) / 100);
      out.push(
        `A/B test: ${c.ab_test_percent}% of the audience (about ${n0(test)} people) gets version A or B. After ${c.ab_wait_hours ?? 4} hour${(c.ab_wait_hours ?? 4) === 1 ? '' : 's'}, the version ${what} goes to the other ${n0(Math.max(review.sendable - test, 0))}.`,
      );
    }
  }
  for (const [i, s] of (c.drip_steps ?? []).entries())
    out.push(`Follow-up ${i + 1}: ${s.delayDays} day${s.delayDays === 1 ? '' : 's'} after the first message, to ${DRIP_RULE_LABELS[s.rule].toLowerCase()}.`);
  if (c.send_time_mode === 'best_time' && review.sendTime)
    out.push(
      `Best time: each person gets it at their own best hour within 24 hours of the start (outside quiet hours, and before any offer ends). People with little history get your store's best hour, ${hourLabel(review.sendTime.brandBestHour)}.`,
    );
  if (c.skip_block_risk) out.push('People likely to block or report you are left out to protect your quality rating.');
  return out;
}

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

/**
 * Who changes a campaign: a member, or a public API key (no role: approval rules treat a key
 * like a marketer). Used for scheduling, approvals and state changes.
 */
export interface CampaignWho {
  workspaceId: string;
  userId: string | null;
  role: WorkspaceRole | null;
  apiKeyId?: string | null;
  /** An MCP app signed in with OAuth (oauth_grants.id): stored as who asked for approval. */
  oauthGrantId?: string | null;
  /** Shown in the audit log for a key, e.g. "API key pk_live_ab12cd34". */
  label?: string | null;
}

/**
 * Who asked for approval, in plain words: the member, "<App> via MCP, connected by <person>" for
 * an app signed in with OAuth, or "API key pk_…". Columns: by_user, by_key, grant_app, grant_person.
 */
const REQUESTER_COLS = `coalesce(u.name, u.email::text) as by_user, k.key_prefix as by_key, og.client_name as grant_app,
  coalesce(gu.name, gu.email::text) as grant_person`;
const REQUESTER_JOINS = `left join users u on u.id = c.approval_requested_by
  left join api_keys k on k.id = c.approval_requested_key
  left join oauth_grants og on og.id = c.approval_requested_grant
  left join users gu on gu.id = og.user_id`;
type RequesterRow = { by_user: string | null; by_key: string | null; grant_app: string | null; grant_person: string | null };
export function requesterLabel(x: RequesterRow): string | null {
  if (x.by_user) return x.by_user;
  if (x.grant_app) return `${x.grant_app} via MCP${x.grant_person ? `, connected by ${x.grant_person}` : ''}`;
  return x.by_key ? `API key ${x.by_key}` : null;
}
const whoOf = (a: Actor): CampaignWho => ({ workspaceId: a.workspaceId, userId: a.userId, role: a.role });
const isApprover = (role: WorkspaceRole | null) => role === 'owner' || role === 'admin';

async function auditWho(db: Queryable, who: CampaignWho, action: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, $2::actor_type, $3, case when $2 = 'user' then (select email::text from users where id = $3) else $4 end, $5, 'campaigns', $6, $7)`,
    [who.workspaceId, who.userId ? 'user' : 'api_key', who.userId ?? who.apiKeyId ?? null, who.label ?? 'API key', action, id, after],
  );
}

export interface ApprovalRule {
  required: boolean;
  /** Only campaigns to more than this many people need approval; null = every campaign. */
  minRecipients: number | null;
}

export async function campaignApprovalRule(db: Queryable): Promise<ApprovalRule> {
  const r = await db.query<{ required: boolean; min: number | null }>(
    `select campaign_approval_required as required, campaign_approval_min_recipients as min from workspace_settings limit 1`,
  );
  return { required: r.rows[0]?.required ?? false, minRecipients: r.rows[0]?.min ?? null };
}

export function needsApproval(rule: ApprovalRule, role: WorkspaceRole | null, recipients: number): boolean {
  if (!rule.required || isApprover(role)) return false;
  return rule.minRecipients === null || recipients > rule.minRecipients;
}

export interface ScheduleResult {
  /** 'pending_approval' when an owner or admin must approve it first. */
  status: 'scheduled' | 'pending_approval';
  scheduledAt: Date;
  deferred: boolean;
  sendable: number;
}

/**
 * Schedule (or send now) inside the caller's transaction. Runs the review checks; large sends
 * need the sendable count typed back (FR-CMP-008). When the brand requires approval, the
 * campaign waits for an owner or admin instead (`approving` is that approval).
 */
export async function scheduleCampaignIn(
  db: Queryable,
  who: CampaignWho,
  id: string,
  opts: { confirm?: number | null; approving?: boolean; requireApproval?: boolean } = {},
): Promise<ScheduleResult> {
  if (!isUuid(id)) throw new CampaignError('not_found', 'Campaign not found.');
  const r = await db.query<CampaignRow & { confirmed_audience: number | null; approval_requested_by: string | null; approval_requested_key: string | null; requires_human_approval: boolean }>(
    `select ${CAMPAIGN_COLS}, confirmed_audience, approval_requested_by, approval_requested_key, requires_human_approval from campaigns where id = $1 for update`,
    [id],
  );
  const c = r.rows[0];
  if (!c) throw new CampaignError('not_found', 'Campaign not found.');
  if (opts.approving ? c.status !== 'pending_approval' : c.status !== 'draft')
    throw new CampaignError('locked', opts.approving ? 'This campaign is not waiting for approval.' : c.status === 'pending_approval' ? 'This campaign is already waiting for approval.' : 'This campaign is already scheduled or sent.');
  const now = new Date();
  // Approved after the time it was meant to go: send it now instead of failing.
  if (opts.approving && c.scheduled_at && c.scheduled_at.getTime() < now.getTime()) c.scheduled_at = null;
  const requestedAt = c.scheduled_at;
  if (c.kind === 'recurring') {
    const rec = ruleToRecurrence(c.recurrence_rule);
    const next = rec ? nextOccurrence(rec, now, await workspaceZone(db)) : null;
    if (!next) throw new CampaignError('blocked', 'This schedule has no sends left. Move the end date.');
    c.scheduled_at = next;
  }
  const review = await reviewIn(db, c, now);
  if (review.problems.length) throw new CampaignError('blocked', review.problems[0]!);
  // A person must approve it in Nudgely (A3): asked for (MCP), or a draft made through MCP that a
  // key (not a member) tries to schedule. Not even an approval setting of "off" skips this.
  const forced = !opts.approving && (opts.requireApproval === true || (!who.userId && c.requires_human_approval));
  const confirmed = opts.confirm === review.sendable || (opts.approving && c.confirmed_audience === review.sendable);
  // When forced, the approver types the number instead (confirmed_audience stays empty).
  if (review.largeSend && !confirmed && !forced) {
    throw new CampaignError('confirm_needed', `This sends to ${review.sendable.toLocaleString('en-IN')} people. Type that number to confirm.`);
  }
  if (forced || (!opts.approving && needsApproval(await campaignApprovalRule(db), who.role, review.sendable))) {
    // Keep the requested time (null = now); it is worked out again when approved.
    await db.query(
      `update campaigns set status = 'pending_approval', channel_account_id = $2, estimated_audience = $3, estimated_cost = $4,
              confirmed_audience = $5, approval_requested_by = $6, approval_requested_key = $7, approval_requested_grant = $8, approval_requested_at = now(),
              status_reason = null, updated_at = now() where id = $1`,
      [
        id, review.account!.id, review.sendable, review.estimatedCost, review.largeSend && confirmed ? review.sendable : null, who.userId,
        who.userId || who.oauthGrantId ? null : (who.apiKeyId ?? null), who.userId ? null : (who.oauthGrantId ?? null),
      ],
    );
    await auditWho(db, who, 'campaign.approval_requested', id, {
      name: c.name,
      sendable: review.sendable,
      send_at: requestedAt ? requestedAt.toISOString() : 'now',
      ...(forced ? { human_approval_required: true } : {}),
    });
    const by = who.userId
      ? (await db.query<{ e: string | null }>(`select coalesce(name, email::text) as e from users where id = $1`, [who.userId])).rows[0]?.e
      : who.oauthGrantId
        ? requesterLabel(
            (await db.query<RequesterRow>(`select ${REQUESTER_COLS} from campaigns c ${REQUESTER_JOINS} where c.id = $1`, [id])).rows[0] ??
              { by_user: null, by_key: null, grant_app: null, grant_person: null },
          ) ?? who.label
        : who.label;
    await db.query(
      `insert into notifications (workspace_id, user_id, type, payload)
       select workspace_id, user_id, 'campaign_approval_requested', $2 from workspace_members
        where workspace_id = $1 and role in ('owner', 'admin') and user_id is distinct from $3::uuid`,
      [who.workspaceId, { campaign_id: id, name: c.name, by: by ?? null, recipients: review.sendable }, who.userId],
    );
    return { status: 'pending_approval', scheduledAt: requestedAt ?? review.deferredTo ?? c.scheduled_at ?? now, deferred: !!review.deferredTo, sendable: review.sendable };
  }
  const scheduledAt = review.deferredTo ?? c.scheduled_at ?? now;
  await db.query(
    `update campaigns set status = 'scheduled', scheduled_at = $2, channel_account_id = $3, estimated_audience = $4,
            estimated_cost = $5, confirmed_audience = $6, status_reason = null,
            approval_requested_by = null, approval_requested_key = null, approval_requested_grant = null, approval_requested_at = null, updated_at = now() where id = $1`,
    [id, scheduledAt, review.account!.id, review.sendable, review.estimatedCost, review.largeSend ? review.sendable : null],
  );
  await auditWho(db, who, 'campaign.scheduled', id, {
    name: c.name,
    sendable: review.sendable,
    scheduled_at: scheduledAt.toISOString(),
    deferred: !!review.deferredTo,
    quiet_hours_override: c.quiet_hours_override,
    ...(opts.approving ? { approved: true } : {}),
  });
  return { status: 'scheduled', scheduledAt, deferred: !!review.deferredTo, sendable: review.sendable };
}

/** Schedule (or send now), or ask for approval when the brand requires it. */
export async function scheduleCampaign(
  pool: Pool,
  actor: Actor,
  id: string,
  opts: { confirm?: number | null } = {},
): Promise<ScheduleResult> {
  assertCan(actor.role, 'campaigns.send');
  if (!isUuid(id)) throw new CampaignError('not_found', 'Campaign not found.');
  return withWorkspace(pool, ctx(actor), (db) => scheduleCampaignIn(db, whoOf(actor), id, { confirm: opts.confirm ?? null }));
}

/** Owners and admins who could decide; a requester cannot approve their own campaign unless they are the only one. */
async function decideCheck(db: Queryable, actor: Actor, requestedBy: string | null) {
  if (!isApprover(actor.role)) throw new CampaignError('forbidden', 'Only an owner or admin can approve or reject campaigns.');
  if (requestedBy && requestedBy === actor.userId) {
    const n = await db.query<{ n: number }>(`select count(*)::int as n from workspace_members where role in ('owner', 'admin')`);
    if (!(actor.role === 'owner' && n.rows[0]!.n <= 1)) throw new CampaignError('forbidden', 'Someone else must approve a campaign you asked to send.');
  }
}

async function notifyRequester(db: Queryable, workspaceId: string, userId: string | null, type: string, payload: Record<string, unknown>) {
  if (!userId) return;
  await db.query(
    `insert into notifications (workspace_id, user_id, type, payload)
     select workspace_id, user_id, $3, $4 from workspace_members where workspace_id = $1 and user_id = $2`,
    [workspaceId, userId, type, payload],
  );
}

/** Approve a waiting campaign: it is checked again, then scheduled or sent as first asked. */
export async function approveCampaign(pool: Pool, actor: Actor, id: string, opts: { confirm?: number | null } = {}): Promise<ScheduleResult> {
  assertCan(actor.role, 'campaigns.send');
  if (!isUuid(id)) throw new CampaignError('not_found', 'Campaign not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ status: string; name: string; approval_requested_by: string | null }>(
      `select status, name, approval_requested_by from campaigns where id = $1 for update`,
      [id],
    );
    const c = r.rows[0];
    if (!c) throw new CampaignError('not_found', 'Campaign not found.');
    if (c.status !== 'pending_approval') throw new CampaignError('locked', 'This campaign is not waiting for approval.');
    await decideCheck(db, actor, c.approval_requested_by);
    const res = await scheduleCampaignIn(db, whoOf(actor), id, { confirm: opts.confirm ?? null, approving: true });
    await audit(db, actor, 'campaign.approved', id, { name: c.name, requested_by: c.approval_requested_by, sendable: res.sendable });
    const by = (await db.query<{ e: string | null }>(`select coalesce(name, email::text) as e from users where id = $1`, [actor.userId])).rows[0]?.e ?? null;
    await notifyRequester(db, actor.workspaceId, c.approval_requested_by, 'campaign_approved', { campaign_id: id, name: c.name, by });
    return res;
  });
}

/** The approval setting for Settings → Sending rules. */
export async function getApprovalSettings(pool: Pool, actor: Actor): Promise<ApprovalRule> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), (db) => campaignApprovalRule(db));
}

/** Owners and admins only. The table's audit trigger records the change. */
export async function saveApprovalSettings(pool: Pool, actor: Actor, input: ApprovalRule): Promise<ApprovalRule> {
  assertCan(actor.role, 'workspace.settings.edit');
  const min = input.minRecipients;
  if (min !== null && (!Number.isInteger(min) || min < 1 || min > 10_000_000))
    throw new CampaignError('invalid', 'The number of people must be a whole number from 1 to 1,00,00,000.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `insert into workspace_settings (workspace_id, campaign_approval_required, campaign_approval_min_recipients, updated_by)
       values ($1, $2, $3, $4)
       on conflict (workspace_id) do update set campaign_approval_required = excluded.campaign_approval_required,
              campaign_approval_min_recipients = excluded.campaign_approval_min_recipients, updated_by = excluded.updated_by
        where (workspace_settings.campaign_approval_required, workspace_settings.campaign_approval_min_recipients)
              is distinct from (excluded.campaign_approval_required, excluded.campaign_approval_min_recipients)`,
      [actor.workspaceId, !!input.required, input.required ? min : null, actor.userId],
    );
    return campaignApprovalRule(db);
  });
}

/** Campaigns waiting for approval, oldest first (the list on the campaigns page). */
export async function pendingApprovals(pool: Pool, actor: Actor): Promise<Array<{ id: string; name: string; requestedBy: string | null; requestedAt: Date; recipients: number | null; mine: boolean }>> {
  assertCan(actor.role, 'campaigns.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<RequesterRow & { id: string; name: string; at: Date; n: number | null; by_id: string | null }>(
      `select c.id, c.name, ${REQUESTER_COLS}, c.approval_requested_at as at,
              c.estimated_audience as n, c.approval_requested_by as by_id
         from campaigns c ${REQUESTER_JOINS}
        where c.status = 'pending_approval' order by c.approval_requested_at limit 100`,
    );
    return r.rows.map((x) => ({
      id: x.id,
      name: x.name,
      requestedBy: requesterLabel(x),
      requestedAt: x.at,
      recipients: x.n,
      mine: x.by_id === actor.userId,
    }));
  });
}

export const APPROVAL_NOTE_MAX = 280;

/** Reject a waiting campaign: back to draft, with the note shown on the campaign. */
export async function rejectCampaign(pool: Pool, actor: Actor, id: string, note: string): Promise<void> {
  assertCan(actor.role, 'campaigns.send');
  if (!isUuid(id)) throw new CampaignError('not_found', 'Campaign not found.');
  const clean = note.trim().replace(/\s+/g, ' ');
  if (!clean) throw new CampaignError('invalid', 'Write a short note so they know what to change.');
  if (clean.length > APPROVAL_NOTE_MAX) throw new CampaignError('invalid', `Keep the note under ${APPROVAL_NOTE_MAX} characters.`);
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ status: string; name: string; approval_requested_by: string | null }>(
      `select status, name, approval_requested_by from campaigns where id = $1 for update`,
      [id],
    );
    const c = r.rows[0];
    if (!c) throw new CampaignError('not_found', 'Campaign not found.');
    if (c.status !== 'pending_approval') throw new CampaignError('locked', 'This campaign is not waiting for approval.');
    if (!isApprover(actor.role)) throw new CampaignError('forbidden', 'Only an owner or admin can approve or reject campaigns.');
    await db.query(
      `update campaigns set status = 'draft', status_reason = $2, approval_requested_by = null, approval_requested_key = null, approval_requested_grant = null,
              approval_requested_at = null, updated_at = now() where id = $1`,
      [id, `Not approved: ${clean}`],
    );
    await audit(db, actor, 'campaign.approval_rejected', id, { name: c.name, note: clean, requested_by: c.approval_requested_by });
    await notifyRequester(db, actor.workspaceId, c.approval_requested_by, 'campaign_rejected', { campaign_id: id, name: c.name, note: clean });
  });
}

export interface CampaignApproval {
  requestedBy: string | null;
  requestedAt: Date;
  requestedByMe: boolean;
  /** This member may approve or reject it now. */
  canDecide: boolean;
}

/** Who asked for approval of a waiting campaign, and whether this member may decide. */
export async function campaignApproval(pool: Pool, actor: Actor, id: string): Promise<CampaignApproval | null> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(id)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<RequesterRow & { at: Date; approval_requested_by: string | null }>(
      `select ${REQUESTER_COLS}, c.approval_requested_at as at, c.approval_requested_by
         from campaigns c ${REQUESTER_JOINS}
        where c.id = $1 and c.status = 'pending_approval'`,
      [id],
    );
    const x = r.rows[0];
    if (!x) return null;
    let canDecide = true;
    try {
      await decideCheck(db, actor, x.approval_requested_by);
    } catch {
      canDecide = false;
    }
    return {
      requestedBy: requesterLabel(x),
      requestedAt: x.at,
      requestedByMe: x.approval_requested_by === actor.userId,
      canDecide,
    };
  });
}

export type CampaignTransition = 'unschedule' | 'withdraw' | 'pause' | 'resume' | 'cancel';
type Transition = CampaignTransition;
const TRANSITIONS: Record<Transition, { from: CampaignStatus[]; to: CampaignStatus; perm: 'campaigns.write' | 'campaigns.send' }> = {
  unschedule: { from: ['scheduled'], to: 'draft', perm: 'campaigns.write' },
  /** Take back a request for approval (back to draft). */
  withdraw: { from: ['pending_approval'], to: 'draft', perm: 'campaigns.write' },
  pause: { from: ['running'], to: 'paused', perm: 'campaigns.send' },
  resume: { from: ['paused'], to: 'running', perm: 'campaigns.send' },
  cancel: { from: ['pending_approval', 'scheduled', 'running', 'paused'], to: 'cancelled', perm: 'campaigns.send' },
};

const PAST: Record<Transition, string> = { unschedule: 'unscheduled', withdraw: 'approval_withdrawn', pause: 'paused', resume: 'resumed', cancel: 'cancelled' };
const STATUS_WORDS: Partial<Record<CampaignStatus, string>> = { pending_approval: 'waiting', draft: 'draft' };

/** Unschedule, withdraw, pause, resume or cancel (FR-CMP-004). Cancel stops every message not yet sent. */
export async function changeCampaignState(pool: Pool, actor: Actor, id: string, action: Transition): Promise<CampaignStatus> {
  assertCan(actor.role, TRANSITIONS[action].perm);
  if (!isUuid(id)) throw new CampaignError('not_found', 'Campaign not found.');
  return withWorkspace(pool, ctx(actor), (db) => changeCampaignStateIn(db, whoOf(actor), id, action));
}

/** The state change inside the caller's transaction (permission already checked). */
export async function changeCampaignStateIn(db: Queryable, who: CampaignWho, id: string, action: Transition): Promise<CampaignStatus> {
  const t = TRANSITIONS[action];
  if (!isUuid(id)) throw new CampaignError('not_found', 'Campaign not found.');
  const r = await db.query<{ status: CampaignStatus; name: string }>(`select status, name from campaigns where id = $1 for update`, [id]);
  const c = r.rows[0];
  if (!c) throw new CampaignError('not_found', 'Campaign not found.');
  if (!t.from.includes(c.status))
    throw new CampaignError('locked', `A ${STATUS_WORDS[c.status] ?? c.status} campaign cannot be ${PAST[action].replace('approval_withdrawn', 'withdrawn')}.`);
  await db.query(
    `update campaigns set status = $2, status_reason = null, approval_requested_by = null, approval_requested_key = null,
            approval_requested_grant = null, approval_requested_at = null, updated_at = now() where id = $1`,
    [id, t.to],
  );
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
  await auditWho(db, who, `campaign.${PAST[action]}`, id, { name: c.name, ...(action === 'cancel' ? { messages_cancelled: cancelled } : {}) });
  return t.to;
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
  /** Beyond one send: repeats, an A/B test, follow-up messages, or a follow-up of another. */
  plan: 'repeat' | 'ab' | 'drip' | 'follow_up' | null;
}

export async function listCampaigns(pool: Pool, actor: Actor): Promise<CampaignListItem[]> {
  assertCan(actor.role, 'campaigns.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string; name: string; status: CampaignStatus; segment_name: string | null; template_name: string | null;
      scheduled_at: Date | null; sent: number | null; audience: number | null; updated_at: Date; channel: 'whatsapp' | 'email'; plan: CampaignListItem['plan'];
    }>(
      `select c.id, c.name, c.status, c.channel::text as channel, s.name as segment_name, coalesce(t.name, et.name) as template_name, c.scheduled_at, c.updated_at,
              case when c.kind = 'recurring' then 'repeat' when c.ab_test_percent is not null then 'ab'
                   when jsonb_array_length(c.drip_steps) > 0 then 'drip' when c.parent_campaign_id is not null then 'follow_up' end as plan,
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
      scheduledAt: x.scheduled_at, sent: x.sent ?? 0, audience: x.audience, updatedAt: x.updated_at, plan: x.plan,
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
  /** Repeating campaigns: the schedule and earlier sends. */
  recurrence: Recurrence | null;
  recurrenceText: string | null;
  oncePerContact: boolean;
  runs: Array<{ runNumber: number; status: string; startedAt: Date | null; audience: number; sent: number; skipped: number }>;
  /** A/B test settings (drafts) and results (once sending). */
  ab: { variantTemplateId: string | null; percent: number; metric: AbMetric; waitHours: number } | null;
  abResult: AbResult | null;
  /** Follow-up steps, with the child campaign once created. */
  dripSteps: Array<DripStep & { templateName: string | null; campaignId: string | null; campaignStatus: CampaignStatus | null; dueAt: Date | null }>;
  parent: { id: string; name: string; step: number } | null;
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
      kind: string; recurrence_rule: string | null; recur_once_per_contact: boolean; variant_template_id: string | null;
      ab_test_percent: number | null; ab_metric: AbMetric | null; ab_wait_hours: number | null; drip_steps: DripStep[];
      parent_campaign_id: string | null; drip_step: number | null; parent_name: string | null;
    }>(
      `select c.id, c.name, c.status, c.status_reason, c.segment_id, s.name as segment_name, c.template_id, coalesce(t.name, et.name) as template_name,
              c.channel::text as channel, c.email_template_id,
              c.kind, c.recurrence_rule, c.recur_once_per_contact, c.variant_template_id, c.ab_test_percent, c.ab_metric, c.ab_wait_hours, c.drip_steps,
              c.parent_campaign_id, c.drip_step, (select name from campaigns pc where pc.id = c.parent_campaign_id) as parent_name,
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
      ...(await planDetail(db, c)),
    };
  });
}

/** Repeat, A/B and follow-up details for the campaign page. */
async function planDetail(
  db: Queryable,
  c: {
    id: string; kind: string; recurrence_rule: string | null; recur_once_per_contact: boolean; variant_template_id: string | null;
    ab_test_percent: number | null; ab_metric: AbMetric | null; ab_wait_hours: number | null; drip_steps: DripStep[];
    parent_campaign_id: string | null; drip_step: number | null; parent_name: string | null;
  },
): Promise<Pick<CampaignDetail, 'recurrence' | 'recurrenceText' | 'oncePerContact' | 'runs' | 'ab' | 'abResult' | 'dripSteps' | 'parent'>> {
  const recurrence = c.kind === 'recurring' ? ruleToRecurrence(c.recurrence_rule) : null;
  const runs = await db.query<{ run_number: number; status: string; started_at: Date | null; audience_count: number; sent_count: number; suppressed_count: number }>(
    `select run_number, status, started_at, audience_count, sent_count, suppressed_count from campaign_runs where campaign_id = $1 order by run_number desc limit 30`,
    [c.id],
  );
  const steps = c.drip_steps ?? [];
  let dripSteps: CampaignDetail['dripSteps'] = [];
  if (steps.length) {
    const names = await db.query<{ id: string; name: string }>(`select id, name from templates where id = any($1::uuid[])`, [steps.map((x) => x.templateId)]);
    const kids = await db.query<{ id: string; status: CampaignStatus; drip_step: number }>(`select id, status, drip_step from campaigns where parent_campaign_id = $1`, [c.id]);
    const first = await db.query<{ started_at: Date | null }>(`select started_at from campaign_runs where campaign_id = $1 and run_number = 1`, [c.id]);
    const start = first.rows[0]?.started_at ?? null;
    dripSteps = steps.map((x, i) => {
      const kid = kids.rows.find((k) => k.drip_step === i + 1);
      return {
        ...x,
        templateName: names.rows.find((n) => n.id === x.templateId)?.name ?? null,
        campaignId: kid?.id ?? null,
        campaignStatus: kid?.status ?? null,
        dueAt: start ? new Date(start.getTime() + x.delayDays * 86_400_000) : null,
      };
    });
  }
  return {
    recurrence,
    recurrenceText: recurrence ? describeRecurrence(recurrence) : null,
    oncePerContact: c.recur_once_per_contact,
    runs: runs.rows.map((r) => ({ runNumber: r.run_number, status: r.status, startedAt: r.started_at, audience: r.audience_count, sent: r.sent_count, skipped: r.suppressed_count })),
    ab: c.ab_test_percent
      ? { variantTemplateId: c.variant_template_id, percent: c.ab_test_percent, metric: c.ab_metric ?? 'read', waitHours: c.ab_wait_hours ?? 4 }
      : null,
    abResult: c.ab_test_percent ? await abResultIn(db, c.id) : null,
    dripSteps,
    parent: c.parent_campaign_id && c.drip_step ? { id: c.parent_campaign_id, name: c.parent_name ?? 'Campaign', step: c.drip_step } : null,
  };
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
 * A run has nothing left to send. A repeating campaign is scheduled for its next send; an A/B
 * test keeps running until the winner goes out; anything else is completed.
 */
async function afterRunFinished(db: Queryable, campaignId: string, reason: string | null = null): Promise<void> {
  const r = await db.query<{ status: CampaignStatus; kind: string; recurrence_rule: string | null; ab_test_percent: number | null; ab_winner: string | null; ab_wait_hours: number | null; runs: number }>(
    `select status, kind, recurrence_rule, ab_test_percent, ab_winner, ab_wait_hours,
            (select count(*)::int from campaign_runs where campaign_id = c.id) as runs
       from campaigns c where id = $1 for update`,
    [campaignId],
  );
  const c = r.rows[0];
  if (!c || !['scheduled', 'running'].includes(c.status)) return; // paused or cancelled meanwhile
  if (c.ab_test_percent && c.ab_test_percent < 100 && !c.ab_winner && c.runs === 1 && !reason) {
    await finishCampaign(db, campaignId, 'running', `Testing: the winner is picked ${c.ab_wait_hours ?? 4} hours after the test started, then sent to everyone else.`);
    return;
  }
  const rec = c.kind === 'recurring' ? ruleToRecurrence(c.recurrence_rule) : null;
  const next = rec ? nextOccurrence(rec, new Date(), await workspaceZone(db)) : null;
  if (next) {
    await db.query(`update campaigns set status = 'scheduled', scheduled_at = $2, status_reason = $3, updated_at = now() where id = $1`, [
      campaignId,
      next,
      reason ? `Last send: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}` : null,
    ]);
    return;
  }
  await finishCampaign(db, campaignId, 'completed', reason);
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
    if (c.ab_test_percent) return startAbTestRun(db, workspaceId, c, review);
    const approved = review.approved!;
    const run = await db.query<{ id: string }>(
      `insert into campaign_runs (workspace_id, campaign_id, run_number, status, started_at)
       values ($1, $2, coalesce((select max(run_number) from campaign_runs where campaign_id = $2), 0) + 1, 'snapshotting', now())
       returning id`,
      [workspaceId, campaignId],
    );
    const runId = run.rows[0]!.id;
    const params: unknown[] = [];
    const aud = (await campaignAudienceWhere(db, c, params))!;
    await assignAccountHoldout(db, aud.where, params);
    params.push(workspaceId, approved.channelAccountId, approved.templateId, approved.versionId, campaignId, runId);
    const p = (k: number) => `$${params.length - 6 + k}`;
    const ins = await db.query<{ queued: number; skipped: number }>(
      `${classified(aud.where, marketingGateWhen({ blockRisk: !!c.skip_block_risk }))},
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
    // G5: each message waits for its contact's best hour within the next 24 hours.
    if (queued && c.send_time_mode === 'best_time')
      await scheduleRunAtBestTimes(db, runId, { now, quiet: (await messagingPolicies(db)).quiet, quietOverride: c.quiet_hours_override, templateId: approved.templateId, campaignId });
    await db.query(
      `update campaign_runs set status = $2, audience_count = $3, queued_count = $4, suppressed_count = $5,
              finished_at = case when $2 = 'completed' then now() end where id = $1`,
      [runId, queued ? 'sending' : 'completed', queued + skipped, queued, skipped],
    );
    if (queued) await finishCampaign(db, campaignId, 'running', null);
    else await afterRunFinished(db, campaignId, queued + skipped ? 'Nobody in the audience could be messaged at send time.' : 'The segment was empty at send time.');
    return queued ? runId : null;
  });
}

/** Inserts a run's messages from the classified audience; returns queued and skipped counts. */
async function insertRunMessages(
  db: Queryable,
  where: string,
  params: unknown[],
  v: { workspaceId: string; accountId: string; campaignId: string; runId: string; a: ApprovedTemplate; b: ApprovedTemplate | null; percent: number | null; skipBlockRisk?: boolean },
): Promise<{ queued: number; skipped: number }> {
  params.push(v.workspaceId, v.accountId, v.campaignId, v.runId, v.a.templateId, v.a.versionId, v.b?.templateId ?? v.a.templateId, v.b?.versionId ?? v.a.versionId, v.percent ?? 100, !!v.b);
  const p = (k: number) => `$${params.length - 10 + k}`;
  // Test runs (percent < 100) take a random share of the people who can be messaged, split
  // evenly between A and B; everyone else waits for the winner. Otherwise the whole audience.
  const r = await db.query<{ queued: number; skipped: number }>(
    `${classified(where, marketingGateWhen({ blockRisk: v.skipBlockRisk === true }))},
     pick as (select x.id, x.phone, x.skip, row_number() over (order by md5(x.id::text || ${p(4)}::text)) as rn, count(*) over () as n
                from x where x.skip is null),
     chosen as (
       select id, phone, skip, rn from pick where rn <= ceil(n * ${p(9)}::int / 100.0)
       union all select id, phone, skip, 1 from x where x.skip is not null and ${p(9)}::int = 100),
     ins as (
       insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, template_id,
                             template_version_id, campaign_id, campaign_run_id, idempotency_key, status, skip_reason)
       select ${p(1)}::uuid, 'whatsapp', ${p(2)}::uuid, ch.id, ch.phone, 'marketing',
              case when ${p(10)}::boolean and ch.skip is null and ch.rn % 2 = 0 then ${p(7)}::uuid else ${p(5)}::uuid end,
              case when ${p(10)}::boolean and ch.skip is null and ch.rn % 2 = 0 then ${p(8)}::uuid else ${p(6)}::uuid end,
              ${p(3)}::uuid, ${p(4)}::uuid, 'campaign:' || ${p(4)}::uuid::text || ':' || ch.id::text,
              case when ch.skip is null then 'queued' else 'skipped' end::message_status, ch.skip
         from chosen ch
       returning status, id, created_at, skip_reason
     ),
     ev as (
       insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, skip_reason)
       select ${p(1)}::uuid, now(), id, created_at, case when status = 'skipped' then 'skipped' else 'queued' end::message_event_type, skip_reason from ins
     )
     select count(*) filter (where status = 'queued')::int as queued, count(*) filter (where status = 'skipped')::int as skipped from ins`,
    params,
  );
  return r.rows[0]!;
}

async function newRun(db: Queryable, workspaceId: string, campaignId: string): Promise<string> {
  const run = await db.query<{ id: string }>(
    `insert into campaign_runs (workspace_id, campaign_id, run_number, status, started_at)
     values ($1, $2, coalesce((select max(run_number) from campaign_runs where campaign_id = $2), 0) + 1, 'snapshotting', now())
     returning id`,
    [workspaceId, campaignId],
  );
  return run.rows[0]!.id;
}

async function closeSnapshot(db: Queryable, runId: string, queued: number, skipped: number) {
  await db.query(
    `update campaign_runs set status = $2, audience_count = $3, queued_count = $4, suppressed_count = $5,
            finished_at = case when $2 = 'completed' then now() end where id = $1`,
    [runId, queued ? 'sending' : 'completed', queued + skipped, queued, skipped],
  );
}

/** A/B test run: the test group (or everyone, at 100%) split between versions A and B. */
async function startAbTestRun(db: Queryable, workspaceId: string, c: CampaignRow, review: FullReview): Promise<string | null> {
  const a = review.approved!;
  const b = review.approvedB!;
  const runId = await newRun(db, workspaceId, c.id);
  const params: unknown[] = [];
  const aud = (await campaignAudienceWhere(db, c, params))!;
  await assignAccountHoldout(db, aud.where, params);
  const { queued, skipped } = await insertRunMessages(db, aud.where, params, {
    workspaceId, accountId: a.channelAccountId!, campaignId: c.id, runId, a, b, percent: c.ab_test_percent, skipBlockRisk: !!c.skip_block_risk,
  });
  await closeSnapshot(db, runId, queued, skipped);
  if (queued) await finishCampaign(db, c.id, 'running', null);
  else await finishCampaign(db, c.id, 'completed', 'Nobody in the audience could be messaged at send time.');
  return queued ? runId : null;
}

// ---------------------------------------------------------------------------
// A/B results and the winner
// ---------------------------------------------------------------------------
export interface AbResult {
  metric: AbMetric;
  percent: number;
  waitHours: number;
  winner: 'a' | 'b' | null;
  decidedAt: Date | null;
  /** When the winner is picked automatically (test start + wait), once the test has started. */
  decideAt: Date | null;
  a: AbVariantStats & { templateId: string | null; templateName: string | null; rate: number };
  b: AbVariantStats & { templateId: string | null; templateName: string | null; rate: number };
}

async function abStats(db: Queryable, campaignId: string, aId: string | null, bId: string | null): Promise<{ a: AbVariantStats; b: AbVariantStats }> {
  const r = await db.query<{ template_id: string; sent: number; read: number; clicked: number; ordered: number }>(
    `select m.template_id,
            count(*) filter (where m.status in ('sent', 'delivered', 'read'))::int as sent,
            count(*) filter (where m.read_at is not null)::int as read,
            count(*) filter (where m.first_clicked_at is not null)::int as clicked,
            count(*) filter (where m.sent_at is not null and exists (
              select 1 from orders o where o.contact_id = m.contact_id and o.placed_at >= m.sent_at))::int as ordered
       from messages m join campaign_runs r on r.id = m.campaign_run_id and r.run_number = 1
      where m.campaign_id = $1
      group by 1`,
    [campaignId],
  );
  const zero = { sent: 0, read: 0, clicked: 0, ordered: 0 };
  const pick = (id: string | null) => {
    const x = r.rows.find((row) => row.template_id === id);
    return x ? { sent: x.sent, read: x.read, clicked: x.clicked, ordered: x.ordered } : { ...zero };
  };
  return { a: pick(aId), b: pick(bId) };
}

/** A/B results for the campaign page (null when the campaign is not a test). */
async function abResultIn(db: Queryable, campaignId: string): Promise<AbResult | null> {
  const r = await db.query<{
    template_id: string | null; variant_template_id: string | null; ab_test_percent: number | null; ab_metric: AbMetric | null; ab_wait_hours: number | null;
    ab_winner: 'a' | 'b' | null; ab_decided_at: Date | null; a_name: string | null; b_name: string | null; started_at: Date | null;
  }>(
    `select c.template_id, c.variant_template_id, c.ab_test_percent, c.ab_metric, c.ab_wait_hours, c.ab_winner, c.ab_decided_at,
            ta.name as a_name, tb.name as b_name,
            (select started_at from campaign_runs where campaign_id = c.id and run_number = 1) as started_at
       from campaigns c left join templates ta on ta.id = c.template_id left join templates tb on tb.id = c.variant_template_id
      where c.id = $1`,
    [campaignId],
  );
  const c = r.rows[0];
  if (!c?.ab_test_percent) return null;
  const metric = c.ab_metric ?? 'read';
  const st = await abStats(db, campaignId, c.template_id, c.variant_template_id);
  const wait = c.ab_wait_hours ?? 4;
  return {
    metric,
    percent: c.ab_test_percent,
    waitHours: wait,
    winner: c.ab_winner,
    decidedAt: c.ab_decided_at,
    decideAt: c.started_at && c.ab_test_percent < 100 ? new Date(c.started_at.getTime() + wait * 3_600_000) : null,
    a: { ...st.a, templateId: c.template_id, templateName: c.a_name, rate: abRate(st.a, metric) },
    b: { ...st.b, templateId: c.variant_template_id, templateName: c.b_name, rate: abRate(st.b, metric) },
  };
}

/**
 * Pick the A/B winner (automatically after the wait, or by hand with `choose`) and send it to
 * the rest of the segment: everyone not in the test. Returns the new run id, if any.
 */
async function decideAbWinnerIn(db: Queryable, workspaceId: string, campaignId: string, choose: 'a' | 'b' | null, by: string): Promise<{ winner: 'a' | 'b'; runId: string | null }> {
  const r = await db.query<CampaignRow>(`select ${CAMPAIGN_COLS} from campaigns where id = $1 for update`, [campaignId]);
  const c = r.rows[0];
  if (!c) throw new CampaignError('not_found', 'Campaign not found.');
  if (!c.ab_test_percent || c.ab_test_percent === 100) throw new CampaignError('invalid', 'This campaign has no winner to pick.');
  if (c.ab_winner) throw new CampaignError('locked', 'The winner was already picked.');
  if (!['running', 'paused'].includes(c.status)) throw new CampaignError('locked', 'The test is not running.');
  const test = await db.query<{ id: string; status: string }>(`select id, status from campaign_runs where campaign_id = $1 and run_number = 1`, [campaignId]);
  if (test.rows[0]?.status !== 'completed') throw new CampaignError('locked', 'Wait until the test messages have all gone out.');
  const metric = c.ab_metric ?? 'read';
  const st = await abStats(db, campaignId, c.template_id, c.variant_template_id);
  const winner = choose ?? pickAbWinner(st.a, st.b, metric);
  await db.query(`update campaigns set ab_winner = $2, ab_decided_at = now(), ab_results = $3, updated_at = now() where id = $1`, [
    campaignId,
    winner,
    JSON.stringify({ metric, a: st.a, b: st.b, by }),
  ]);
  const tpl = await approvedTemplate(db, winner === 'a' ? c.template_id! : c.variant_template_id!);
  if (!tpl?.approved) {
    await finishCampaign(db, campaignId, 'failed', `Version ${winner.toUpperCase()} won, but its template is not approved any more, so the rest was not sent.`);
    return { winner, runId: null };
  }
  const runId = await newRun(db, workspaceId, campaignId);
  const params: unknown[] = [];
  const aud = await campaignAudienceWhere(db, c, params);
  if (!aud) {
    await finishCampaign(db, campaignId, 'failed', 'The segment was deleted before the winner could be sent.');
    return { winner, runId: null };
  }
  params.push(campaignId);
  const where = `(${aud.where}) and not exists (select 1 from messages tm join campaign_runs tr on tr.id = tm.campaign_run_id and tr.run_number = 1
                                                where tm.campaign_id = $${params.length} and tm.contact_id = c.id)`;
  await assignAccountHoldout(db, where, params);
  const { queued, skipped } = await insertRunMessages(db, where, params, {
    workspaceId, accountId: tpl.approved.channelAccountId!, campaignId, runId, a: tpl.approved, b: null, percent: 100, skipBlockRisk: !!c.skip_block_risk,
  });
  await closeSnapshot(db, runId, queued, skipped);
  if (queued) await finishCampaign(db, campaignId, c.status === 'paused' ? 'paused' : 'running', null);
  else await finishCampaign(db, campaignId, 'completed', `Version ${winner.toUpperCase()} won. Nobody else in the segment could be messaged.`);
  return { winner, runId: queued ? runId : null };
}

/** Worker: pick the winner for a test whose wait is over. */
export async function decideAbWinner(pool: Pool, workspaceId: string, campaignId: string): Promise<{ winner: 'a' | 'b'; runId: string | null } | null> {
  if (!isUuid(campaignId)) return null;
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    try {
      return await decideAbWinnerIn(db, workspaceId, campaignId, null, 'auto');
    } catch (err) {
      if (err instanceof CampaignError) return null;
      throw err;
    }
  });
}

/** A person picks the winner before the wait is over. */
export async function chooseAbWinner(pool: Pool, actor: Actor, campaignId: string, winner: 'a' | 'b'): Promise<{ runId: string | null }> {
  assertCan(actor.role, 'campaigns.send');
  if (!isUuid(campaignId)) throw new CampaignError('not_found', 'Campaign not found.');
  if (winner !== 'a' && winner !== 'b') throw new CampaignError('invalid', 'Choose version A or B.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await decideAbWinnerIn(db, actor.workspaceId, campaignId, winner, 'user');
    await audit(db, actor, 'campaign.ab_winner', campaignId, { winner });
    return { runId: r.runId };
  });
}

/** Campaigns whose A/B wait is over. */
export async function campaignsAwaitingAbWinner(pool: Pool, limit = 100): Promise<Array<{ workspaceId: string; campaignId: string }>> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string; out_campaign_id: string }>(`select * from app.campaigns_awaiting_ab_winner($1)`, [limit]);
    return r.rows.map((x) => ({ workspaceId: x.out_workspace_id, campaignId: x.out_campaign_id }));
  });
}

// ---------------------------------------------------------------------------
// Drip follow-ups: each step becomes a scheduled child campaign when it is due
// ---------------------------------------------------------------------------
const DRIP_WHERE: Record<DripRule, string> = {
  all: `m.status in ('sent', 'delivered', 'read')`,
  not_read: `m.status in ('sent', 'delivered') and m.read_at is null`,
  not_clicked: `m.status in ('sent', 'delivered', 'read') and m.first_clicked_at is null`,
  not_ordered: `m.status in ('sent', 'delivered', 'read') and not exists (
                  select 1 from orders o where o.contact_id = m.contact_id and o.placed_at >= m.sent_at)`,
};

/** Follow-up steps that are due. */
export async function dueDripSteps(pool: Pool, limit = 100): Promise<Array<{ workspaceId: string; campaignId: string; step: number }>> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string; out_campaign_id: string; out_step: number }>(`select * from app.due_drip_steps($1)`, [limit]);
    return r.rows.map((x) => ({ workspaceId: x.out_workspace_id, campaignId: x.out_campaign_id, step: x.out_step }));
  });
}

/**
 * Create follow-up `step` (1-based) of a campaign: a static segment of the first message's
 * recipients who match the step's rule, and a child campaign scheduled now with the step's
 * template. It then starts like any scheduled campaign (review, quiet hours, gate).
 */
export async function startDripStep(pool: Pool, workspaceId: string, campaignId: string, step: number): Promise<string | null> {
  if (!isUuid(campaignId)) return null;
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ name: string; status: CampaignStatus; drip_steps: DripStep[]; link_url: string | null; created_by: string | null; quiet_hours_override: boolean }>(
      `select name, status, drip_steps, link_url, created_by, quiet_hours_override from campaigns where id = $1 for update`,
      [campaignId],
    );
    const c = r.rows[0];
    const def = c?.drip_steps?.[step - 1];
    if (!c || !def || !['running', 'completed'].includes(c.status)) return null;
    const taken = await db.query(`select 1 from campaigns where parent_campaign_id = $1 and drip_step = $2`, [campaignId, step]);
    if (taken.rowCount) return null;
    const label = `${c.name} · follow-up ${step}`.slice(0, 100);
    const seg = await db.query<{ id: string }>(
      `insert into segments (workspace_id, name, description, kind, definition, created_by)
       values ($1, left($2, 100) || ' (' || to_char(now() at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') || ')', $3, 'static', '{"op": "and", "rules": []}', $4) returning id`,
      [workspaceId, label, `Recipients of “${c.name}”: ${DRIP_RULE_LABELS[def.rule].toLowerCase()}. A snapshot for follow-up ${step}.`, c.created_by],
    );
    const segmentId = seg.rows[0]!.id;
    await db.query(
      `insert into segment_members (workspace_id, segment_id, contact_id)
       select $1, $2, m.contact_id from messages m join contacts ct on ct.id = m.contact_id and ct.deleted_at is null
        where m.campaign_id = $3 and m.contact_id is not null and ${DRIP_WHERE[def.rule]}
       on conflict do nothing`,
      [workspaceId, segmentId, campaignId],
    );
    const members = (await db.query<{ n: number }>(`select count(*)::int as n from segment_members where segment_id = $1`, [segmentId])).rows[0]!.n;
    await db.query(`update segments set member_count = $2, last_computed_at = now() where id = $1`, [segmentId, members]);
    const tpl = await approvedTemplate(db, def.templateId);
    const why = !tpl?.approved ? 'The follow-up template is not approved, so this follow-up was not sent.' : !members ? 'Nobody matched this follow-up.' : null;
    const child = await db.query<{ id: string }>(
      `insert into campaigns (workspace_id, name, channel, segment_id, template_id, link_url, created_by, parent_campaign_id, drip_step,
                              status, scheduled_at, channel_account_id, quiet_hours_override, estimated_audience, status_reason)
       values ($1, $2, 'whatsapp', $3, $4, $5, $6, $7, $8, $9, now(), $10, $11, $12, $13) returning id`,
      [
        workspaceId, label, segmentId, def.templateId, c.link_url, c.created_by, campaignId, step,
        why ? 'cancelled' : 'scheduled', tpl?.approved?.channelAccountId ?? null, c.quiet_hours_override, members, why,
      ],
    );
    return why ? null : child.rows[0]!.id;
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
  const aud = (await campaignAudienceWhere(db, c, params))!;
  await assignAccountHoldout(db, aud.where, params);
  params.push(workspaceId, review.account!.id, c.email_template_id, c.id, runId);
  const p = (k: number) => `$${params.length - 5 + k}`;
  const ins = await db.query<{ queued: number; skipped: number }>(
    `${classifiedEmail(aud.where, LIVE_CONTACT, marketingGateWhen({ blockRisk: false }))},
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
  else await afterRunFinished(db, c.id, queued + skipped ? 'Nobody in the audience could be emailed at send time.' : 'The segment was empty at send time.');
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
  /** G11 max price: per_message_bid_multiplier (Marketing Messages API only). */
  bidMultiplier?: number;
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
  opts: { limit?: number; concurrency?: number } = {},
): Promise<BatchResult> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const empty = { sent: 0, failed: 0, skipped: 0, remaining: 0 };
  if (!isUuid(runId)) return { state: 'stopped', ...empty };

  const claim = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<{ campaign_id: string; run_status: string; status: CampaignStatus; quiet_hours_override: boolean; template_id: string | null; account_status: string | null; provider: string | null; link_url: string | null; name: string; discount_pool_id: string | null }>(
      `select r.campaign_id, r.status as run_status, c.status, c.quiet_hours_override,
              case when c.ab_winner = 'b' then c.variant_template_id else c.template_id end as template_id,
              a.status as account_status, a.provider, c.link_url, c.name, c.discount_pool_id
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
    const claimed = await db.query<{ id: string; contact_id: string | null; template_id: string | null }>(
      `with c as (
         select workspace_id, id, created_at from messages where campaign_run_id = $1 and status = 'queued'
            and (scheduled_at is null or scheduled_at <= now())
          order by id limit $2 for update skip locked)
       update messages m set status = 'sending', updated_at = now()
         from c where m.workspace_id = c.workspace_id and m.id = c.id and m.created_at = c.created_at
       returning m.id, m.contact_id, m.template_id`,
      [runId, limit],
    );
    const ids = claimed.rows.map((x) => x.id);
    const tpls = new Map<string, ApprovedTemplate>([[tpl.approved.templateId, tpl.approved]]);
    if (!ids.length) {
      // G5 best-time runs: everything left waits for a later hour.
      const later = await db.query<{ at: Date | null }>(
        `select min(scheduled_at) as at from messages where campaign_run_id = $1 and status = 'queued' and scheduled_at > now()`,
        [runId],
      );
      if (later.rows[0]?.at) return { defer: later.rows[0].at, campaignId: run.campaign_id };
    }
    if (!ids.length) return { ids: [], todo: [], skipped: 0, tpls, provider: run.provider, campaignId: run.campaign_id, links: new Map<string, string>() };
    // A/B test runs hold a second template; a message whose template lost approval is skipped.
    for (const tid of new Set(claimed.rows.map((x) => x.template_id).filter((x): x is string => !!x && !tpls.has(x)))) {
      const t = await approvedTemplate(db, tid);
      if (t?.approved) tpls.set(tid, t.approved);
    }
    const lost = claimed.rows.filter((x) => !x.template_id || !tpls.has(x.template_id)).map((x) => x.id);
    if (lost.length)
      await db.query(
        `with u as (update messages set status = 'skipped', skip_reason = 'template_not_approved', updated_at = now()
                     where id = any($1::uuid[]) and status = 'sending' returning id, created_at)
         insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, skip_reason)
         select $2, now(), id, created_at, 'skipped', 'template_not_approved' from u`,
        [lost, workspaceId],
      );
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
             when coalesce((select k.status::text from consents k where k.contact_id = c.id and k.channel = 'whatsapp' and k.purpose = 'marketing' and (k.expires_at is null or k.expires_at > now())), '') <> 'granted' then 'no_consent'
             when ${accountHeldOutSql('c.id')} then 'held_out'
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
    const skippedIds = new Set([...gated.rows.map((x) => x.id), ...lost]);
    const todo = await db.query<{ id: string; to_address: string; first_name: string | null; last_name: string | null; template_id: string; contact_id: string }>(
      `select m.id, m.to_address, c.first_name, c.last_name, m.template_id, m.contact_id from messages m join contacts c on c.id = m.contact_id
        where m.id = any($1::uuid[]) and m.status = 'sending'`,
      [ids.filter((x) => !skippedIds.has(x))],
    );
    const shop = await db.query<{ name: string }>(`select name from workspaces where id = $1`, [workspaceId]);
    // One short link per message for a tracked-link button (reused if the message is retried).
    const links = new Map<string, string>();
    const linked = todo.rows.filter((m) => usesTrackedLink(tpls.get(m.template_id)!.draft));
    if (run.link_url && linked.length) {
      const todoIds = linked.map((m) => m.id);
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
    // G2/G4: each person's code from the campaign's pool, and products picked for them.
    const shopValues = new Map<string, CommerceValues['values']>();
    for (const m of todo.rows) {
      const needs = templateCommerceNeeds(tpls.get(m.template_id)!.draft);
      if (!(needs.discount && run.discount_pool_id) && !needs.recs) continue;
      const v = await commerceValues(db, {
        workspaceId,
        contactId: m.contact_id,
        message: { id: m.id },
        needs: { discount: needs.discount, recs: needs.recs, reorder: false, recButtons: needs.recButtons },
        poolId: run.discount_pool_id,
        source: { type: 'campaign', id: run.campaign_id },
        utm: { source: 'whatsapp', medium: 'nudgely_campaign', campaign: utmSlug(run.name), id: runId.slice(-12) },
        channel: 'whatsapp',
      });
      shopValues.set(m.id, v.values);
    }
    // G11 max price: the cap per message (and skips where Meta does not offer it).
    const maxPrice = await maxPricePlanIn(db, { workspaceId, campaignId: run.campaign_id, provider: run.provider, messages: todo.rows });
    const priced = maxPrice.skipped.length ? todo.rows.filter((m) => !maxPrice.skipped.includes(m.id)) : todo.rows;
    return { ids, todo: priced, skipped: skippedIds.size + maxPrice.skipped.length, tpls, provider: run.provider, campaignId: run.campaign_id, shopName: shop.rows[0]?.name ?? '', links, maxPrice: maxPrice.capped, shopValues };
  });

  if ('stop' in claim) return { state: 'stopped', ...empty };
  if ('defer' in claim) return { state: 'deferred', ...empty, deferUntil: claim.defer, campaignId: claim.campaignId };

  // Provider calls run in parallel (up to opts.concurrency at once): one at a time, a 200 ms
  // round trip to Meta would cap a campaign at 5 messages a second. Outcomes keep claim order.
  const outcomes: Array<{ id: string; out: SendOutcome }> = new Array(claim.todo.length);
  const bidOf = (id: string) => ('maxPrice' in claim ? claim.maxPrice?.get(id)?.multiplier : undefined);
  const sendOne = async (i: number) => {
    const m = claim.todo[i]!;
    const t = claim.tpls.get(m.template_id)!;
    const { components, missing } = buildSendComponents(t.draft, {
      ...('shopValues' in claim ? claim.shopValues?.get(m.id) : undefined),
      firstName: m.first_name,
      fullName: [m.first_name, m.last_name].filter(Boolean).join(' '),
      shopName: 'shopName' in claim ? claim.shopName : '',
      linkCode: claim.links.get(m.id) ?? null,
    });
    if (missing.length) {
      outcomes[i] = { id: m.id, out: { ok: false, errorKind: 'bad_request', errorCode: 'missing_variable' } };
      return;
    }
    try {
      outcomes[i] = {
        id: m.id,
        out: await send(claim.provider, {
          messageId: m.id, to: m.to_address, templateName: t.name, language: t.language, components, category: t.category,
          ...(bidOf(m.id) ? { bidMultiplier: bidOf(m.id)! } : {}),
        }),
      };
    } catch (err) {
      outcomes[i] = { id: m.id, out: { ok: false, errorKind: 'unknown', errorCode: String((err as Error)?.message ?? err).slice(0, 60) } };
    }
  };
  const lanes = Math.min(Math.max(opts.concurrency ?? 1, 1), 32, claim.todo.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      while (next < claim.todo.length) await sendOne(next++);
    }),
  );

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
      if (done.rowCount) await afterRunFinished(db, claim.campaignId);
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
    const r = await db.query<{ campaign_id: string; run_status: string; status: CampaignStatus; quiet_hours_override: boolean; email_template_id: string | null; name: string; discount_pool_id: string | null }>(
      `select r.campaign_id, r.status as run_status, c.status, c.quiet_hours_override, c.email_template_id, c.name, c.discount_pool_id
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
      // G2/G4: their code from the campaign's pool and product cards, when the email uses them.
      const needs = emailCommerceNeeds(tpl);
      const shop =
        (needs.discount && run.discount_pool_id) || needs.recs
          ? await commerceValues(db, {
              workspaceId,
              contactId: m.contact_id!,
              message: { id: m.id },
              needs: { discount: needs.discount, recs: needs.recs, reorder: false },
              poolId: run.discount_pool_id,
              source: { type: 'campaign', id: run.campaign_id },
              utm: { source: 'email', medium: 'nudgely_campaign', campaign: utmSlug(run.name), id: runId.slice(-12) },
              channel: 'email',
            })
          : null;
      const rendered = await prepareEmail(db, workspaceId, { id: m.id, contactId: m.contact_id!, to: m.to_address! }, tpl, { first_name: g!.firstName, ...(shop ? emailCommerceFields(shop.values) : {}) }, {
        linkBase,
        utm: { medium: 'nudgely_campaign', campaign: utmSlug(run.name), id: runId.slice(-12) },
        ...(shop ? { products: emailCards(shop.recommendations) } : {}),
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
    pricing?: { category: string; billable: boolean; type?: string; cost?: { amount: number; currency: string } };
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
      // G11: max price sends report what the message actually cost.
      if (ev.pricing.cost) await recordMessageCostIn(db, ev.providerMessageId, ev.pricing.cost);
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

/** Point a draft at a segment, e.g. the list just made from an uploaded file. */
export async function setCampaignSegment(pool: Pool, actor: Actor, campaignId: string, segmentId: string): Promise<{ name: string }> {
  assertCan(actor.role, 'campaigns.write');
  if (!isUuid(campaignId) || !isUuid(segmentId)) throw new CampaignError('not_found', 'Campaign not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ name: string }>(
      `update campaigns set segment_id = s.id, updated_at = now() from segments s
        where campaigns.id = $1 and campaigns.status = 'draft' and s.id = $2 and s.archived_at is null
       returning campaigns.name`,
      [campaignId, segmentId],
    );
    if (!r.rows[0]) throw new CampaignError('locked', 'Only a draft campaign can take a new list.');
    return r.rows[0];
  });
}

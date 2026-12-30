import {
  BLOCK_RISK_INFO,
  BLOCK_RISK_REASON_LABELS,
  DEFAULT_QUIET_HOURS,
  assertCan,
  bestAllowedHour,
  bestHourDistribution,
  bestTimeDeadline,
  bestTimeSlot,
  blockRiskDefaultOn,
  brandCurve,
  contactSendTime,
  hourHistogram,
  scoreBlockRisk,
  type BlockRiskFactor,
  type BlockRiskFeatures,
  type BlockRiskLevel,
  type EngagementEvent,
  type HourHistogram,
  type QuietHours,
  type WorkspaceRole,
} from '@nudgely/core';
import { LIVE_CONTACT, refreshSegmentAsSystem, segmentAudienceWhere } from './segments';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Send-time optimisation (G5) and block risk (G6), migration 094.
 *
 * Nightly, per brand (`engagement-scores` job):
 * 1. Read the last 90 days of engagement per contact: WhatsApp reads and email opens (read_at,
 *    with sent/delivered times for the read-delay correction), link clicks, inbound messages,
 *    and at which IST hours each contact got marketing (for the inverse send-hour weighting).
 * 2. Build each contact's bias-corrected hour histogram and the brand curve (core/send-time),
 *    then each contact's best hour, smoothed toward the brand curve.
 * 3. Work out block-risk features from the brand's own data and score them (core/block-risk).
 * 4. Write both on contacts (only rows that change), store the brand profile, refresh dynamic
 *    segments that filter on block risk.
 *
 * Campaigns read the stored values: the review shows the spread of best hours and how many people
 * likely to block are left out; a best-time run sets messages.scheduled_at per message.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const CHUNK = 5000;
const DAY = 86_400_000;

export class EngagementError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'locked',
    message: string,
  ) {
    super(message);
    this.name = 'EngagementError';
  }
}

// ---------------------------------------------------------------------------
// Brand profile
// ---------------------------------------------------------------------------
export interface EngagementProfile {
  curve: number[];
  bestHour: number;
  contactsWithData: number;
  contactsScored: number;
  blockRiskCounts: Record<BlockRiskLevel, number>;
  computedAt: Date | null;
}

/** The brand's stored curve, or the default India curve before the first run. */
export async function engagementProfile(db: Queryable, quiet: QuietHours = DEFAULT_QUIET_HOURS): Promise<EngagementProfile> {
  const r = await db.query<{ hour_curve: number[]; best_hour: number; contacts_with_data: number; contacts_scored: number; block_risk_counts: Record<string, number>; computed_at: Date }>(
    `select hour_curve, best_hour, contacts_with_data, contacts_scored, block_risk_counts, computed_at from engagement_profiles limit 1`,
  );
  const row = r.rows[0];
  const counts = { low: 0, medium: 0, high: 0, ...(row?.block_risk_counts ?? {}) } as Record<BlockRiskLevel, number>;
  if (row) return { curve: row.hour_curve.map(Number), bestHour: row.best_hour, contactsWithData: row.contacts_with_data, contactsScored: row.contacts_scored, blockRiskCounts: counts, computedAt: row.computed_at };
  const curve = brandCurve([]).curve;
  return { curve, bestHour: bestAllowedHour(curve, quiet), contactsWithData: 0, contactsScored: 0, blockRiskCounts: counts, computedAt: null };
}

// ---------------------------------------------------------------------------
// Used by campaigns
// ---------------------------------------------------------------------------
/** G6 default for a new campaign: on while any connected WhatsApp number is yellow or red. */
export async function campaignBlockRiskDefault(db: Queryable): Promise<boolean> {
  const r = await db.query<{ q: string | null }>(`select quality_rating as q from channel_accounts where channel = 'whatsapp' and status = 'active'`);
  return blockRiskDefaultOn(r.rows.map((x) => x.q));
}

/** The main reason (top factor) of each high-risk contact in an audience (alias c), most common first. */
export async function blockRiskReasons(db: Queryable, where: string, params: unknown[]): Promise<Array<{ label: string; n: number }>> {
  const r = await db.query<{ key: string | null; n: number }>(
    `select c.block_risk_factors->0->>'key' as key, count(*)::int as n from contacts c
      where ${LIVE_CONTACT} and (${where}) and c.block_risk_level = 'high'
      group by 1 order by 2 desc, 1 limit 5`,
    params,
  );
  return r.rows.map((x) => ({ label: BLOCK_RISK_REASON_LABELS[x.key ?? ''] ?? 'Low engagement', n: x.n }));
}

/** How an audience's best hours spread (24 counts; people without data at the brand's best hour). */
export async function bestTimeSpread(db: Queryable, where: string, params: unknown[]): Promise<{ mode: 'best_time'; distribution: number[]; brandBestHour: number; ownData: number }> {
  const quiet = await quietHours(db);
  const prof = await engagementProfile(db, quiet);
  const brandBest = bestAllowedHour(prof.curve, quiet);
  const r = await db.query<{ h: number | null; n: number; own: number }>(
    `select c.best_send_hour as h, count(*)::int as n, count(*) filter (where c.send_time_source = 'contact')::int as own
       from contacts c where ${LIVE_CONTACT} and (${where}) group by 1`,
    params,
  );
  const hours: Array<number | null> = [];
  let own = 0;
  for (const x of r.rows) {
    for (let i = 0; i < x.n; i++) hours.push(x.h);
    own += x.own;
  }
  return { mode: 'best_time', distribution: bestHourDistribution(hours, brandBest), brandBestHour: brandBest, ownData: own };
}

async function quietHours(db: Queryable): Promise<QuietHours> {
  const r = await db.query<{ q: { start?: string; end?: string } | null }>(`select quiet_hours->'marketing' as q from messaging_policies limit 1`);
  const q = r.rows[0]?.q;
  const ok = (t?: string) => typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
  return q && ok(q.start) && ok(q.end) ? { start: q.start!, end: q.end! } : DEFAULT_QUIET_HOURS;
}

/**
 * Sets messages.scheduled_at for every queued message of a best-time run: each contact's best
 * hour (or the brand's), within 24 h, outside quiet hours, before the template validity or the
 * campaign's offer end. Frequency caps are still checked when each message goes.
 */
export async function scheduleRunAtBestTimes(
  db: Queryable,
  runId: string,
  o: { now: Date; quiet: QuietHours; quietOverride: boolean; templateId: string; campaignId: string },
): Promise<number> {
  const meta = await db.query<{ ttl: number | null; offer_ends_at: Date | null }>(
    `select (select message_ttl_seconds from templates where id = $1) as ttl, (select offer_ends_at from campaigns where id = $2) as offer_ends_at`,
    [o.templateId, o.campaignId],
  );
  const deadline = bestTimeDeadline({ now: o.now, templateTtlSeconds: meta.rows[0]?.ttl ?? null, offerEndsAt: meta.rows[0]?.offer_ends_at ?? null });
  const prof = await engagementProfile(db, o.quiet);
  const brandBest = bestAllowedHour(prof.curve, o.quiet);
  const rows = await db.query<{ id: string; contact_id: string; h: number | null }>(
    `select m.id, m.contact_id, c.best_send_hour as h from messages m join contacts c on c.id = m.contact_id
      where m.campaign_run_id = $1 and m.status = 'queued'`,
    [runId],
  );
  let n = 0;
  for (let i = 0; i < rows.rows.length; i += CHUNK) {
    const part = rows.rows.slice(i, i + CHUNK);
    const ats = part.map((m) => {
      const best = m.h ?? brandBest;
      // Rank other hours by the brand curve, the best hour first, for when it doesn't fit.
      const curve = prof.curve.map((x, h) => (h === best ? 1 + x : x));
      return bestTimeSlot({ now: o.now, contactId: m.contact_id, bestHour: best, curve, quiet: o.quiet, quietOverride: o.quietOverride, deadline });
    });
    const u = await db.query(
      `update messages m set scheduled_at = v.at from unnest($1::uuid[], $2::timestamptz[]) as v(id, at)
        where m.id = v.id and m.campaign_run_id = $3 and m.status = 'queued' and v.at > now()`,
      [part.map((m) => m.id), ats, runId],
    );
    n += u.rowCount ?? 0;
  }
  return n;
}

// ---------------------------------------------------------------------------
// Campaign and journey options (G5, G6)
// ---------------------------------------------------------------------------
export interface CampaignAudienceOptions {
  channel: 'whatsapp' | 'email';
  editable: boolean;
  sendTimeMode: 'fixed' | 'best_time';
  skipBlockRisk: boolean;
  /** Whether the quality rating makes "leave out" the recommended default now. */
  blockRiskRecommended: boolean;
  /** Best hours across the campaign's segment (null when no segment). */
  spread: { distribution: number[]; brandBestHour: number; ownData: number } | null;
  /** High-risk people in the segment and the main reasons. */
  highRisk: { n: number; reasons: Array<{ label: string; n: number }> } | null;
}

async function segmentWhere(db: Queryable, segmentId: string | null, params: unknown[]): Promise<string | null> {
  if (!segmentId) return null;
  const aud = await segmentAudienceWhere(db, segmentId, params);
  return aud?.where ?? null;
}

export async function getCampaignAudienceOptions(pool: Pool, actor: Actor, campaignId: string): Promise<CampaignAudienceOptions | null> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(campaignId)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ channel: 'whatsapp' | 'email'; status: string; send_time_mode: 'fixed' | 'best_time'; skip_block_risk: boolean; segment_id: string | null }>(
      `select channel::text as channel, status, send_time_mode, skip_block_risk, segment_id from campaigns where id = $1`,
      [campaignId],
    );
    const c = r.rows[0];
    if (!c) return null;
    const params: unknown[] = [];
    const where = await segmentWhere(db, c.segment_id, params);
    let spread: CampaignAudienceOptions['spread'] = null;
    let highRisk: CampaignAudienceOptions['highRisk'] = null;
    if (where) {
      const s = await bestTimeSpread(db, where, params);
      spread = { distribution: s.distribution, brandBestHour: s.brandBestHour, ownData: s.ownData };
      const reasons = await blockRiskReasons(db, where, params);
      highRisk = { n: reasons.reduce((a, b) => a + b.n, 0), reasons };
    }
    return {
      channel: c.channel,
      editable: c.status === 'draft' || c.status === 'pending_approval',
      sendTimeMode: c.send_time_mode,
      skipBlockRisk: c.skip_block_risk,
      blockRiskRecommended: await campaignBlockRiskDefault(db),
      spread,
      highRisk,
    };
  });
}

/** Draft campaigns only (editing a campaign waiting for approval takes it back to draft). */
export async function saveCampaignAudienceOptions(
  pool: Pool,
  actor: Actor,
  campaignId: string,
  input: { sendTimeMode: 'fixed' | 'best_time'; skipBlockRisk: boolean },
): Promise<void> {
  assertCan(actor.role, 'campaigns.write');
  if (!isUuid(campaignId)) throw new EngagementError('not_found', 'Campaign not found.');
  if (input.sendTimeMode !== 'fixed' && input.sendTimeMode !== 'best_time') throw new EngagementError('invalid', 'Choose when to send.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ status: string; channel: string; ab_test_percent: number | null; send_time_mode: string; skip_block_risk: boolean; name: string }>(
      `select status, channel::text as channel, ab_test_percent, send_time_mode, skip_block_risk, name from campaigns where id = $1 for update`,
      [campaignId],
    );
    const c = r.rows[0];
    if (!c) throw new EngagementError('not_found', 'Campaign not found.');
    if (c.status !== 'draft' && c.status !== 'pending_approval') throw new EngagementError('locked', 'Only drafts can be edited. Unschedule it first.');
    if (input.sendTimeMode === 'best_time' && c.channel !== 'whatsapp') throw new EngagementError('invalid', 'Best-time sending is for WhatsApp campaigns.');
    if (input.sendTimeMode === 'best_time' && c.ab_test_percent) throw new EngagementError('invalid', 'An A/B test sends both versions at the same time. Turn off the test to send at each person’s best time.');
    const skip = c.channel === 'whatsapp' && input.skipBlockRisk;
    if (c.send_time_mode === input.sendTimeMode && c.skip_block_risk === skip) return;
    await db.query(
      `update campaigns set send_time_mode = $2, skip_block_risk = $3,
              status = 'draft', approval_requested_by = null, approval_requested_key = null, approval_requested_grant = null, approval_requested_at = null, updated_at = now()
        where id = $1`,
      [campaignId, input.sendTimeMode, skip],
    );
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, before, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'campaign.audience_options_changed', 'campaigns', $3, $4, $5)`,
      [actor.workspaceId, actor.userId, campaignId, { send_time_mode: c.send_time_mode, skip_block_risk: c.skip_block_risk }, { send_time_mode: input.sendTimeMode, skip_block_risk: skip }],
    );
    if (c.status === 'pending_approval')
      await db.query(
        `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
         values ($1, 'user', $2, (select email::text from users where id = $2), 'campaign.approval_withdrawn', 'campaigns', $3, $4)`,
        [actor.workspaceId, actor.userId, campaignId, { name: c.name, reason: 'edited' }],
      );
  });
}

/** Journey option: leave out high-risk contacts from its marketing steps. */
export async function setJourneySkipBlockRisk(pool: Pool, actor: Actor, journeyId: string, on: boolean): Promise<void> {
  assertCan(actor.role, 'journeys.publish');
  if (!isUuid(journeyId)) throw new EngagementError('not_found', 'Journey not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ skip_block_risk: boolean; name: string }>(`select skip_block_risk, name from journeys where id = $1 for update`, [journeyId]);
    const j = r.rows[0];
    if (!j) throw new EngagementError('not_found', 'Journey not found.');
    if (j.skip_block_risk === on) return;
    await db.query(`update journeys set skip_block_risk = $2, updated_at = now() where id = $1`, [journeyId, on]);
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, before, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'journey.block_risk_changed', 'journeys', $3, $4, $5)`,
      [actor.workspaceId, actor.userId, journeyId, { skip_block_risk: j.skip_block_risk }, { skip_block_risk: on, name: j.name }],
    );
  });
}

// ---------------------------------------------------------------------------
// Contact card
// ---------------------------------------------------------------------------
export interface ContactEngagement {
  bestHour: number | null;
  source: 'contact' | 'brand' | null;
  events: number;
  brandBestHour: number;
  blockRisk: { score: number; level: BlockRiskLevel; label: string; hint: string; factors: BlockRiskFactor[] } | null;
  scoredAt: Date | null;
}

export async function contactEngagement(pool: Pool, actor: Actor, contactId: string): Promise<ContactEngagement | null> {
  assertCan(actor.role, 'timeline.read');
  if (!isUuid(contactId)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ best_send_hour: number | null; send_time_source: 'contact' | 'brand' | null; send_time_events: number | null; block_risk: string | null; block_risk_level: BlockRiskLevel | null; block_risk_factors: BlockRiskFactor[] | null; engagement_scored_at: Date | null }>(
      `select best_send_hour, send_time_source, send_time_events, block_risk::text, block_risk_level, block_risk_factors, engagement_scored_at
         from contacts c where c.id = $1 and ${LIVE_CONTACT}`,
      [contactId],
    );
    const x = r.rows[0];
    if (!x) return null;
    const quiet = await quietHours(db);
    const prof = await engagementProfile(db, quiet);
    return {
      bestHour: x.best_send_hour,
      source: x.send_time_source,
      events: x.send_time_events ?? 0,
      brandBestHour: bestAllowedHour(prof.curve, quiet),
      blockRisk:
        x.block_risk_level && x.block_risk != null
          ? { score: Number(x.block_risk), level: x.block_risk_level, ...BLOCK_RISK_INFO[x.block_risk_level], factors: x.block_risk_factors ?? [] }
          : null,
      scoredAt: x.engagement_scored_at,
    };
  });
}

// ---------------------------------------------------------------------------
// Nightly computation
// ---------------------------------------------------------------------------
export interface EngagementRunResult {
  contactsScored: number;
  contactsWithData: number;
  contactsChanged: number;
  bestHour: number;
  blockRiskCounts: Record<BlockRiskLevel, number>;
  segmentsRefreshed: number;
  durationMs: number;
}

/** Live dynamic segments filtering on block risk (refreshed after a run). */
export async function blockRiskSegmentIds(db: Queryable): Promise<string[]> {
  const r = await db.query<{ id: string }>(
    `select id from segments where kind = 'dynamic' and archived_at is null and jsonb_path_exists(definition, '$.** ? (@.field == "block_risk")')`,
  );
  return r.rows.map((x) => x.id);
}

/** Brands with messages in the last 90 days (for the nightly job). */
export async function workspacesWithEngagement(pool: Pool, after: string | null, limit = 500): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>('select * from app.workspaces_with_engagement($1, $2)', [after, limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

type Feat = BlockRiskFeatures & { id: string };

async function readEvents(db: Queryable, now: Date): Promise<{ events: Map<string, EngagementEvent[]>; sendHours: Map<string, number[]> }> {
  const events = new Map<string, EngagementEvent[]>();
  const push = (id: string, e: EngagementEvent) => {
    const l = events.get(id);
    if (l) l.push(e);
    else events.set(id, [e]);
  };
  const since = new Date(now.getTime() - 90 * DAY);
  const m = await db.query<{ contact_id: string; read_at: Date | null; clicked: Date | null; sent_at: Date | null; delivered_at: Date | null }>(
    `select m.contact_id, m.read_at, m.first_clicked_at as clicked, m.sent_at, m.delivered_at
       from messages m join contacts c on c.id = m.contact_id and ${LIVE_CONTACT}
      where m.created_at > $1 and m.created_at <= $2 and (m.read_at is not null or m.first_clicked_at is not null)`,
    [since, now],
  );
  for (const x of m.rows) {
    if (x.read_at) push(x.contact_id, { kind: 'read', at: x.read_at, sentAt: x.sent_at, deliveredAt: x.delivered_at });
    if (x.clicked) push(x.contact_id, { kind: 'click', at: x.clicked, sentAt: x.sent_at, deliveredAt: x.delivered_at });
  }
  const inbound = await db.query<{ contact_id: string; received_at: Date; intent: string }>(
    `select i.contact_id, i.received_at, i.intent from inbound_messages i join contacts c on c.id = i.contact_id and ${LIVE_CONTACT}
      where i.received_at > $1 and i.received_at <= $2 and i.intent <> 'stop'`,
    [since, now],
  );
  for (const x of inbound.rows)
    // A tapped button answers our message (prompted); free text the person chose to send.
    push(x.contact_id, x.intent === 'button_reply' || x.intent === 'quick_reply' ? { kind: 'click', at: x.received_at, sentAt: null } : { kind: 'reply', at: x.received_at });
  const sh = await db.query<{ contact_id: string; h: number; n: number }>(
    `select m.contact_id, extract(hour from m.sent_at at time zone 'Asia/Kolkata')::int as h, count(*)::int as n
       from messages m where m.created_at > $1 and m.created_at <= $2 and m.purpose = 'marketing' and m.sent_at is not null and m.contact_id is not null
      group by 1, 2`,
    [since, now],
  );
  const sendHours = new Map<string, number[]>();
  for (const x of sh.rows) {
    let a = sendHours.get(x.contact_id);
    if (!a) sendHours.set(x.contact_id, (a = new Array<number>(24).fill(0)));
    a[x.h] = x.n;
  }
  return { events, sendHours };
}

async function readFeatures(db: Queryable, now: Date): Promise<Feat[]> {
  const r = await db.query<{
    id: string; m7: number; m30: number; m90: number; r90: number; streak: number; last_engaged: Date | null; stops: number;
    elsewhere: boolean; e131050: number; e131049: number; ordered: boolean;
  }>(
    `with mk as (
       select m.contact_id, m.created_at, m.read_at, m.status, m.error_code, m.error_message
         from messages m
        where m.created_at > $1::timestamptz - interval '180 days' and m.created_at <= $1 and m.purpose = 'marketing' and m.contact_id is not null),
     agg as (
       select contact_id,
              count(*) filter (where status in ('sent', 'delivered', 'read') and created_at > $1::timestamptz - interval '7 days')::int as m7,
              count(*) filter (where status in ('sent', 'delivered', 'read') and created_at > $1::timestamptz - interval '30 days')::int as m30,
              count(*) filter (where status in ('sent', 'delivered', 'read') and created_at > $1::timestamptz - interval '90 days')::int as m90,
              count(*) filter (where read_at is not null and created_at > $1::timestamptz - interval '90 days')::int as r90,
              count(*) filter (where '131050' in (error_code, error_message) and created_at > $1::timestamptz - interval '90 days')::int as e131050,
              count(*) filter (where '131049' in (error_code, error_message) and created_at > $1::timestamptz - interval '90 days')::int as e131049,
              max(read_at) as last_read
         from mk group by contact_id),
     streak as (
       select contact_id, count(*) filter (where not seen)::int as streak from (
         select contact_id, bool_or(read_at is not null) over (partition by contact_id order by created_at desc rows between unbounded preceding and current row) as seen
           from mk where status in ('delivered', 'read')) s
        group by contact_id),
     inb as (
       select contact_id, max(received_at) filter (where intent <> 'stop') as last_in, count(*) filter (where intent = 'stop')::int as stops
         from inbound_messages where contact_id is not null and received_at <= $1 group by contact_id),
     clicks as (
       select contact_id, max(first_clicked_at) as last_click from messages
        where created_at > $1::timestamptz - interval '365 days' and created_at <= $1 and first_clicked_at is not null and contact_id is not null group by contact_id),
     who as (select contact_id from agg union select contact_id from inb)
     select c.id, coalesce(a.m7, 0) as m7, coalesce(a.m30, 0) as m30, coalesce(a.m90, 0) as m90, coalesce(a.r90, 0) as r90,
            coalesce(s.streak, 0) as streak, greatest(a.last_read, i.last_in, k.last_click) as last_engaged, coalesce(i.stops, 0) as stops,
            exists (select 1 from consents q where q.contact_id = c.id and q.status = 'withdrawn')
              or exists (select 1 from email_unsubscribes u where u.contact_id = c.id and u.unsubscribed_at is not null) as elsewhere,
            coalesce(a.e131050, 0) as e131050, coalesce(a.e131049, 0) as e131049, coalesce(c.total_orders, 0) > 0 as ordered
       from who w join contacts c on c.id = w.contact_id and ${LIVE_CONTACT}
       left join agg a on a.contact_id = c.id left join streak s on s.contact_id = c.id
       left join inb i on i.contact_id = c.id left join clicks k on k.contact_id = c.id`,
    [now],
  );
  return r.rows.map((x) => ({
    id: x.id,
    marketing7d: x.m7,
    marketing30d: x.m30,
    marketing90d: x.m90,
    read90d: x.r90,
    unreadStreak: x.streak,
    daysSinceEngaged: x.last_engaged ? Math.max(0, Math.floor((now.getTime() - new Date(x.last_engaged).getTime()) / DAY)) : null,
    stopReplies: x.stops,
    optedOutElsewhere: x.elsewhere,
    stoppedMarketingErrors: x.e131050,
    marketingLimitErrors: x.e131049,
    everOrdered: x.ordered,
  }));
}

/** Worker entry point (`engagement-scores`): best hours and block risk for one brand. */
export async function computeEngagementScores(pool: Pool, workspaceId: string, opts: { now?: Date } = {}): Promise<EngagementRunResult> {
  const now = opts.now ?? new Date();
  const started = Date.now();
  const out = await withWorkspace(pool, sys(workspaceId), async (db) => {
    await db.query(`select pg_advisory_xact_lock(hashtext('engagement-scores'), hashtext($1))`, [workspaceId]);
    const quiet = await quietHours(db);
    const { events, sendHours } = await readEvents(db, now);
    const hists = new Map<string, HourHistogram>();
    for (const [id, ev] of events) hists.set(id, hourHistogram({ events: ev, sendHours: sendHours.get(id) }, now));
    const brand = brandCurve([...hists.values()]);
    const brandBest = bestAllowedHour(brand.curve, quiet);
    const feats = await readFeatures(db, now);
    const ids = new Set<string>([...hists.keys(), ...feats.map((f) => f.id)]);
    const featById = new Map(feats.map((f) => [f.id, f]));
    const counts: Record<BlockRiskLevel, number> = { low: 0, medium: 0, high: 0 };
    const rows: Array<{ id: string; hour: number | null; events: number; source: 'contact' | 'brand' | null; risk: number | null; level: BlockRiskLevel | null; factors: BlockRiskFactor[] | null }> = [];
    let withData = 0;
    for (const id of ids) {
      const h = hists.get(id);
      const t = h ? contactSendTime(h, brand.curve, quiet) : null;
      if (t?.source === 'contact') withData++;
      const f = featById.get(id);
      const s = f ? scoreBlockRisk(f) : null;
      if (s) counts[s.level]++;
      rows.push({
        id,
        hour: t?.source === 'contact' ? t.bestHour : null,
        events: t?.events ?? 0,
        source: t ? t.source : null,
        risk: s?.score ?? null,
        level: s?.level ?? null,
        factors: s ? s.factors : null,
      });
    }
    let changed = 0;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const part = rows.slice(i, i + CHUNK);
      const u = await db.query(
        `with v as (
           select * from unnest($1::uuid[], $2::smallint[], $3::int[], $4::text[], $5::numeric[], $6::text[], $7::jsonb[])
             as t(id, hour, events, source, risk, level, factors))
         update contacts c set best_send_hour = v.hour, send_time_events = v.events, send_time_source = v.source,
                block_risk = v.risk, block_risk_level = v.level, block_risk_factors = v.factors, engagement_scored_at = $8
           from v where c.id = v.id and ${LIVE_CONTACT}
            and (c.best_send_hour, c.send_time_events, c.send_time_source, c.block_risk, c.block_risk_level, c.block_risk_factors)
                is distinct from (v.hour, v.events, v.source, v.risk, v.level, v.factors)`,
        [
          part.map((x) => x.id),
          part.map((x) => x.hour),
          part.map((x) => x.events),
          part.map((x) => x.source),
          part.map((x) => x.risk),
          part.map((x) => x.level),
          part.map((x) => (x.factors ? JSON.stringify(x.factors) : null)),
          now,
        ],
      );
      changed += u.rowCount ?? 0;
    }
    // Contacts with no activity left in the window: nothing to go on.
    const cleared = await db.query(
      `update contacts c set best_send_hour = null, send_time_events = null, send_time_source = null,
              block_risk = null, block_risk_level = null, block_risk_factors = null, engagement_scored_at = $2
        where ${LIVE_CONTACT} and (c.block_risk_level is not null or c.best_send_hour is not null or c.send_time_source is not null)
          and not (c.id = any($1::uuid[]))`,
      [[...ids], now],
    );
    changed += cleared.rowCount ?? 0;
    const durationMs = Date.now() - started;
    await db.query(
      `insert into engagement_profiles (workspace_id, hour_curve, best_hour, contacts_with_data, contacts_scored, block_risk_counts, duration_ms, computed_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (workspace_id) do update set hour_curve = excluded.hour_curve, best_hour = excluded.best_hour,
         contacts_with_data = excluded.contacts_with_data, contacts_scored = excluded.contacts_scored,
         block_risk_counts = excluded.block_risk_counts, duration_ms = excluded.duration_ms, computed_at = excluded.computed_at`,
      [workspaceId, JSON.stringify(brand.curve.map((x) => Math.round(x * 1e6) / 1e6)), brandBest, withData, feats.length, counts, durationMs, now],
    );
    const segments = await blockRiskSegmentIds(db);
    return { contactsScored: feats.length, contactsWithData: withData, contactsChanged: changed, bestHour: brandBest, blockRiskCounts: counts, segments, durationMs };
  });
  let segmentsRefreshed = 0;
  for (const id of out.segments) if ((await refreshSegmentAsSystem(pool, workspaceId, id)) !== null) segmentsRefreshed++;
  const { segments: _s, ...rest } = out;
  void _s;
  return { ...rest, segmentsRefreshed };
}

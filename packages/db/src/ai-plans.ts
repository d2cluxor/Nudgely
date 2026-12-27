import { assertCan, withMessageMarkup, type WorkspaceRole } from '@nudgely/core';
import { currentBrandMarkupTerms } from './agency-markup';
import { AB_METRICS, AB_TEST_PERCENTS, AB_WAIT_HOURS } from '@nudgely/core/campaign-plans';
import {
  PlanError,
  describePlanForHistory,
  estimatePlanCostInr,
  parseMarketingPlan,
  planIssues,
  planSendAt,
  planToJourneyDefinition,
  planToSegmentDefinition,
  planToTemplateDraft,
  plannerContext,
  plannerSystemPrompt,
  type BrandContext,
  type MarketingPlan,
  type PlanKind,
} from '@nudgely/core/marketing-plan';
import { AiProviderError, type MarketingPlanner, type PlannerTurn } from '@nudgely/core/ports';
import { describeRule, isGroup, type SegmentGroup, type SegmentRule } from '@nudgely/core/segments';
import { CampaignError, createCampaign, messagingPolicies, updateCampaign } from './campaigns';
import { createBlankJourney, saveJourneyDraft } from './journey-editor';
import { JourneyError } from './journeys';
import { createSegment, previewSegment, SegmentError } from './segments';
import { createTemplate, saveTemplate, TemplateError } from './templates';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * AI marketing agent (BUILD-PLAN C9). A marketer describes a goal; the planner (Claude, or the demo
 * planner without an AI key) drafts a campaign or journey from the brand's own data. Our checks
 * (segment rules, template lint, audience size, timing) run on every draft and, when they find
 * problems, the planner gets one chance to fix them. Applying a plan only creates drafts: a
 * dynamic segment, WhatsApp templates (not submitted to Meta) and a campaign draft or a switched-off
 * journey. Nothing is sent, submitted or switched on here.
 */

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const userCtx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** Planner calls a workspace may make a day (first drafts, automatic fixes and refines). */
export const AI_PLAN_DAILY_LIMIT = 40;
const TEXT_MAX = 600;
const MAX_TURNS = 24;
/** An apply that has been "in progress" this long crashed; it may be retried. */
const STALE_APPLY_MS = 5 * 60_000;

export class AiPlanError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'limit' | 'provider' | 'locked' | 'forbidden',
    message: string,
  ) {
    super(message);
    this.name = 'AiPlanError';
  }
}

export interface AiPlanTurn {
  from: 'marketer' | 'planner';
  text: string;
  at: string;
}
export interface AiPlanApplied {
  segmentId: string | null;
  templateIds: string[];
  campaignId: string | null;
  journeyId: string | null;
}
export interface AiPlanView {
  id: string;
  kind: PlanKind;
  goal: string;
  status: 'draft' | 'applied' | 'discarded';
  plan: MarketingPlan;
  issues: string[];
  audienceCount: number | null;
  estimatedCostInr: number | null;
  turns: AiPlanTurn[];
  model: string;
  createdAt: string;
  createdBy: string | null;
  applied: AiPlanApplied | null;
  /** The audience rules in plain words. */
  segmentPreview: string[];
}
export interface AiPlanSummary {
  id: string;
  kind: PlanKind;
  title: string;
  goal: string;
  status: AiPlanView['status'];
  createdAt: string;
  createdBy: string | null;
}

function assertKind(actor: Actor, kind: PlanKind) {
  assertCan(actor.role, 'campaigns.write');
  if (kind === 'journey') assertCan(actor.role, 'journeys.write');
}

function cleanText(text: unknown, what: string): string {
  const t = typeof text === 'string' ? text.trim().replace(/\s+/g, ' ') : '';
  if (t.length < 3) throw new AiPlanError('invalid', `Tell the agent ${what} in a few words.`);
  if (t.length > TEXT_MAX) throw new AiPlanError('invalid', `Keep it under ${TEXT_MAX} characters.`);
  return t;
}

async function workspaceZone(db: Queryable): Promise<string> {
  const r = await db.query<{ tz: string | null }>(
    `select timezone as tz from workspaces where id = nullif(current_setting('app.workspace_id', true), '')::uuid`,
  );
  return r.rows[0]?.tz || 'Asia/Kolkata';
}

const localToday = (tz: string, at = new Date()) => {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  } catch {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(at);
  }
};

async function callsToday(db: Queryable, tz: string): Promise<number> {
  const r = await db.query<{ n: number }>(
    `select count(*)::int as n from ai_plan_calls
      where created_at >= (date_trunc('day', now() at time zone $1) at time zone $1)`,
    [tz],
  );
  return r.rows[0]?.n ?? 0;
}

const oneLine = (t: string, max: number) => t.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// ---------------------------------------------------------------------------
// Brand context: what the planner knows about this brand (aggregates only, no personal data)
// ---------------------------------------------------------------------------
async function brandContext(db: Queryable): Promise<BrandContext> {
  const tz = await workspaceZone(db);
  const ws = await db.query<{ name: string }>(
    `select name from workspaces where id = nullif(current_setting('app.workspace_id', true), '')::uuid`,
  );
  const live = `c.deleted_at is null and c.pseudonymised_at is null`;
  const counts = await db.query<{ contacts: number; wa: number; em: number; churn: number; due: number }>(
    `select count(*)::int as contacts,
            count(*) filter (where exists (select 1 from consents k where k.contact_id = c.id and k.channel = 'whatsapp'
                                            and k.purpose = 'marketing' and k.status = 'granted') and c.phone_e164 is not null)::int as wa,
            count(*) filter (where exists (select 1 from consents k where k.contact_id = c.id and k.channel = 'email'
                                            and k.purpose = 'marketing' and k.status = 'granted') and c.email is not null)::int as em,
            count(*) filter (where c.churn_risk = 'high')::int as churn,
            count(*) filter (where c.next_order_on is not null and c.next_order_on <= (now() at time zone $1)::date + 7)::int as due
       from contacts c where ${live}`,
    [tz],
  );
  const cohorts = await db.query<{ cohort: string; count: number }>(
    `select c.rfm_segment as cohort, count(*)::int as count from contacts c
      where ${live} and c.rfm_segment is not null group by 1 order by 2 desc limit 12`,
  );
  const cities = await db.query<{ city: string; count: number }>(
    `select initcap(trim(c.city)) as city, count(*)::int as count from contacts c
      where ${live} and coalesce(trim(c.city), '') <> '' group by 1 having count(*) >= 3 order by 2 desc limit 8`,
  );
  const orders = await db.query<{ cod: string | null; median: string | null }>(
    `select (count(*) filter (where payment_method = 'cod'))::numeric / nullif(count(*), 0) as cod,
            percentile_cont(0.5) within group (order by total) as median
       from orders where placed_at > now() - interval '90 days' and cancelled_at is null`,
  );
  const products = await db.query<{ title: string; price: string | null }>(
    `select p.title, p.price_min::text as price from products p
      where p.status = 'active' order by p.updated_at desc limit 15`,
  );
  const campaigns = await db.query<{
    name: string; sent_at: Date | null; sent: number; delivered: number; read: number; clicked: number; orders: number; revenue: string | null;
  }>(
    `with recent as (
       select c.id, c.name, max(r.started_at) as sent_at from campaigns c
         join campaign_runs r on r.campaign_id = c.id
        where r.sent_count > 0
        group by c.id, c.name order by max(r.started_at) desc nulls last limit 8)
     select recent.name, recent.sent_at,
            count(m.id) filter (where m.status in ('sent', 'delivered', 'read'))::int as sent,
            count(m.id) filter (where m.delivered_at is not null or m.read_at is not null)::int as delivered,
            count(m.id) filter (where m.read_at is not null)::int as read,
            count(m.id) filter (where m.first_clicked_at is not null)::int as clicked,
            (select count(*)::int from conversions v join attribution_touches t on t.id = v.attributed_touch_id
               join messages mm on mm.id = t.message_id and mm.created_at = t.message_created_at
              where mm.campaign_id = recent.id) as orders,
            (select sum(v.revenue)::text from conversions v join attribution_touches t on t.id = v.attributed_touch_id
               join messages mm on mm.id = t.message_id and mm.created_at = t.message_created_at
              where mm.campaign_id = recent.id) as revenue
       from recent left join messages m on m.campaign_id = recent.id
      group by recent.id, recent.name, recent.sent_at order by recent.sent_at desc nulls last`,
  );
  const templates = await db.query<{ name: string; category: string; status: string }>(
    `select name, category::text as category, status::text as status from templates
      where channel = 'whatsapp' order by updated_at desc limit 30`,
  );
  const journeys = await db.query<{ trigger_type: string }>(
    `select distinct trigger_type from journeys where status = 'active'`,
  );
  const pol = await messagingPolicies(db);
  const c = counts.rows[0]!;
  const rate = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 1000) / 1000 : null);
  return {
    brandName: ws.rows[0]?.name ?? 'the brand',
    timezone: tz,
    today: localToday(tz),
    currency: 'INR',
    contacts: c.contacts,
    whatsappMarketing: c.wa,
    emailMarketing: c.em,
    cohorts: cohorts.rows,
    churnHigh: c.churn,
    orderDueNext7: c.due,
    codShare: orders.rows[0]?.cod != null ? Math.round(Number(orders.rows[0].cod) * 100) / 100 : null,
    medianOrderValue: orders.rows[0]?.median != null ? Math.round(Number(orders.rows[0].median)) : null,
    // Cities are typed by shoppers: keep only ones that look like place names.
    topCities: cities.rows.filter((x) => /^[\p{L}][\p{L} .'-]{1,39}$/u.test(x.city)),
    products: products.rows.map((p) => ({ title: oneLine(p.title, 80), price: p.price != null ? Number(p.price) : null })),
    recentCampaigns: campaigns.rows.map((x) => ({
      name: x.name,
      sentAt: x.sent_at ? x.sent_at.toISOString().slice(0, 10) : null,
      sent: x.sent,
      readRate: rate(x.read, x.delivered),
      clickRate: rate(x.clicked, x.delivered),
      orders: x.orders,
      revenue: x.revenue != null ? Math.round(Number(x.revenue)) : 0,
    })),
    templates: templates.rows,
    liveJourneys: journeys.rows.map((j) => j.trigger_type),
    quietHours: pol.quiet ? { start: pol.quiet.start, end: pol.quiet.end } : null,
  };
}

// ---------------------------------------------------------------------------
// Drafting: planner call -> parse -> checks -> (one automatic fix)
// ---------------------------------------------------------------------------
interface Draft {
  plan: MarketingPlan;
  raw: unknown;
  issues: string[];
  audienceCount: number | null;
  model: string;
  input: number;
  output: number;
  calls: number;
  callIds: string[];
}

async function audienceCount(pool: Pool, actor: Actor, plan: MarketingPlan): Promise<number | null> {
  if (plan.kind !== 'campaign' || !plan.audience) return null;
  try {
    const def = planToSegmentDefinition(plan.audience);
    const { counts } = await previewSegment(pool, actor, def);
    return counts.whatsapp.sendable;
  } catch {
    return null;
  }
}

/**
 * Reserves up to `want` planner calls against today's limit before any call is made, under a
 * per-workspace lock, so parallel requests cannot go past the limit. Reserved rows (ok = null)
 * count towards the limit; unused ones are released.
 */
async function reserveCalls(pool: Pool, actor: Actor, want: number): Promise<string[]> {
  return withWorkspace(pool, userCtx(actor), async (db) => {
    await db.query(`select pg_advisory_xact_lock(hashtext('aiplan:' || $1::text))`, [actor.workspaceId]);
    const left = AI_PLAN_DAILY_LIMIT - (await callsToday(db, await workspaceZone(db)));
    if (left <= 0) throw new AiPlanError('limit', `You have used today's ${AI_PLAN_DAILY_LIMIT} AI drafts. Try again tomorrow.`);
    const r = await db.query<{ id: string }>(
      `insert into ai_plan_calls (workspace_id, user_id, model, ok)
       select $1, $2, 'reserved', null from generate_series(1, $3) returning id`,
      [actor.workspaceId, actor.userId, Math.min(want, left)],
    );
    return r.rows.map((x) => x.id);
  });
}

async function finishCall(pool: Pool, actor: Actor, id: string, model: string, input: number, output: number, ok: boolean) {
  await withWorkspace(pool, userCtx(actor), (db) =>
    db.query(`update ai_plan_calls set model = $2, input_tokens = $3, output_tokens = $4, ok = $5 where id = $1`, [id, model.slice(0, 100), input, output, ok]),
  );
}

async function releaseCalls(pool: Pool, actor: Actor, ids: string[]) {
  if (!ids.length) return;
  await withWorkspace(pool, userCtx(actor), (db) => db.query(`delete from ai_plan_calls where id = any($1::uuid[]) and ok is null`, [ids]));
}

function providerMessage(err: unknown): string {
  if (err instanceof AiProviderError) {
    if (err.kind === 'auth') return 'The AI key was rejected. Check the AI settings for this server.';
    if (err.kind === 'rate_limited') return 'The AI service is busy. Try again in a minute.';
    if (err.kind === 'refused') return 'The AI declined this request. Try rewording the goal.';
    return 'The AI service did not answer. Try again in a minute.';
  }
  return 'The AI service did not answer. Try again in a minute.';
}

const URL_RE = /https?:\/\/[^\s"'<>]+/gi;
const hostOf = (u: string) => {
  try {
    return new URL(u).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
};

/** Hosts a button link may point to: ones the marketer typed, the store's and its products'. */
async function allowedHosts(pool: Pool, actor: Actor, history: PlannerTurn[]): Promise<Set<string>> {
  const hosts = new Set<string>();
  for (const t of history) if (t.from === 'marketer') for (const m of t.text.match(URL_RE) ?? []) hosts.add(hostOf(m));
  const r = await withWorkspace(pool, userCtx(actor), (db) =>
    db.query<{ h: string | null }>(
      `select shop_domain as h from stores union select substring(url from '^https?://([^/]+)') from (select url from products where url is not null limit 50) p`,
    ),
  );
  for (const x of r.rows) if (x.h) hosts.add(x.h.toLowerCase().replace(/^www\./, ''));
  hosts.delete('');
  return hosts;
}

/** Button links the marketer did not give (the model may have made them up, or been told to). */
function linkIssues(plan: MarketingPlan, hosts: Set<string>): string[] {
  const out: string[] = [];
  plan.messages.forEach((m, i) => {
    for (const b of m.buttons) {
      if (b.type !== 'url' || !b.url) continue;
      const h = hostOf(b.url);
      if (!h || ![...hosts].some((x) => h === x || h.endsWith(`.${x}`)))
        out.push(`Message ${i + 1}: the button link ${b.url} is not one you gave. Ask for the link you want (for example "link to https://yourstore.com/sale").`);
    }
  });
  return out;
}

/** Leave time for saving the result inside the web request's limit. */
const SECOND_CALL_BEFORE_MS = 55_000;

async function draft(
  pool: Pool,
  actor: Actor,
  planner: MarketingPlanner,
  kind: PlanKind,
  history: PlannerTurn[],
  previous: unknown,
  planId: string | null,
): Promise<Draft> {
  const reserved = await reserveCalls(pool, actor, 2);
  const used: string[] = [];
  try {
    const started = Date.now();
    const { context, tz, quiet } = await withWorkspace(pool, userCtx(actor), async (db) => {
      const b = await brandContext(db);
      return { context: plannerContext(b), tz: b.timezone, quiet: b.quietHours };
    });
    const hosts = await allowedHosts(pool, actor, history);
    const system = plannerSystemPrompt();
    let best: Draft | null = null;
    let feedback: string[] | null = null;
    let prev: unknown = previous;
    let input = 0;
    let output = 0;
    let model = planner.name;
    let lastError: unknown = null;
    for (const callId of reserved) {
      if (used.length && Date.now() - started > SECOND_CALL_BEFORE_MS) break;
      used.push(callId);
      let res;
      try {
        res = await planner.plan({ kind, system, context, history, feedback, previous: prev });
      } catch (err) {
        lastError = err;
        await finishCall(pool, actor, callId, planner.name, 0, 0, false);
        break;
      }
      input += res.usage.input;
      output += res.usage.output;
      model = res.model;
      let plan: MarketingPlan;
      try {
        plan = parseMarketingPlan(res.plan, kind);
      } catch (err) {
        await finishCall(pool, actor, callId, res.model, res.usage.input, res.usage.output, false);
        feedback = [err instanceof PlanError ? err.message : 'The plan did not match the required shape.'];
        prev = res.plan;
        continue;
      }
      await finishCall(pool, actor, callId, res.model, res.usage.input, res.usage.output, true);
      const count = await audienceCount(pool, actor, plan);
      const issues = [...planIssues(plan, { audienceCount: count, now: new Date(), timezone: tz, quietHours: quiet }), ...linkIssues(plan, hosts)];
      const d: Draft = { plan, raw: res.plan, issues, audienceCount: count, model: res.model, input, output, calls: 0, callIds: [] };
      if (!best || issues.length <= best.issues.length) best = d;
      if (!issues.length) break;
      feedback = issues;
      prev = res.plan;
    }
    if (!best) {
      if (lastError) throw new AiPlanError('provider', providerMessage(lastError));
      throw new AiPlanError('provider', 'The agent could not write a usable plan. Try rewording the goal.');
    }
    if (planId) await withWorkspace(pool, userCtx(actor), (db) => db.query(`update ai_plan_calls set plan_id = $1 where id = any($2::uuid[])`, [planId, used]));
    return { ...best, input, output, calls: used.length, model, callIds: used };
  } finally {
    await releaseCalls(pool, actor, reserved.filter((id) => !used.includes(id)));
  }
}

const turn = (from: AiPlanTurn['from'], text: string): AiPlanTurn => ({ from, text, at: new Date().toISOString() });

async function audit(db: Queryable, actor: Actor, action: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'ai_plans', $4, $5)`,
    [actor.workspaceId, actor.userId, action, id, after],
  );
}

export async function createAiPlan(
  pool: Pool,
  actor: Actor,
  input: { kind: PlanKind; goal: string },
  planner: MarketingPlanner,
): Promise<AiPlanView> {
  if (input.kind !== 'campaign' && input.kind !== 'journey') throw new AiPlanError('invalid', 'Choose a campaign or a journey.');
  assertKind(actor, input.kind);
  const goal = cleanText(input.goal, 'your goal');
  const d = await draft(pool, actor, planner, input.kind, [{ from: 'marketer', text: goal }], null, null);
  const turns = [turn('marketer', goal), turn('planner', describePlanForHistory(d.plan))];
  const id = await withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ id: string }>(
      `insert into ai_plans (workspace_id, kind, goal, plan, issues, turns, audience_count, model, input_tokens, output_tokens, calls, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
      [actor.workspaceId, input.kind, goal, JSON.stringify(d.plan), JSON.stringify(d.issues), JSON.stringify(turns), d.audienceCount, d.model.slice(0, 100), d.input, d.output, d.calls, actor.userId],
    );
    const planId = r.rows[0]!.id;
    // Calls made while drafting belong to this plan.
    await db.query(`update ai_plan_calls set plan_id = $1 where id = any($2::uuid[])`, [planId, d.callIds]);
    await audit(db, actor, 'ai_plan.created', planId, { kind: input.kind, model: d.model, issues: d.issues.length });
    return planId;
  });
  return (await getAiPlan(pool, actor, id))!;
}

/** What Apply has done so far. Steps are marked done only once complete, so a retry finishes them. */
interface ApplyProgress extends AiPlanApplied {
  /** A template created but not yet saved with its content. */
  pendingTemplateId?: string | null;
  campaignReady?: boolean;
  journeyReady?: boolean;
}

interface PlanRow {
  id: string;
  kind: PlanKind;
  goal: string;
  status: 'draft' | 'applying' | 'applied' | 'discarded';
  plan: MarketingPlan;
  issues: string[];
  turns: AiPlanTurn[];
  audience_count: number | null;
  model: string;
  created_at: Date;
  updated_at: Date;
  created_by_name: string | null;
  applied: ApplyProgress | null;
}

async function loadRow(db: Queryable, id: string, lock = false): Promise<PlanRow | null> {
  if (!isUuid(id)) return null;
  const r = await db.query<PlanRow>(
    `select p.id, p.kind, p.goal, p.status, p.plan, p.issues, p.turns, p.audience_count, p.model, p.created_at, p.updated_at,
            coalesce(u.name, u.email::text) as created_by_name, p.applied
       from ai_plans p left join users u on u.id = p.created_by
      where p.id = $1 ${lock ? 'for update of p' : ''}`,
    [id],
  );
  return r.rows[0] ?? null;
}

const PARTLY_APPLIED = 'Some drafts from this plan were already created. Press Apply again to finish them, or start a new plan.';

export async function refineAiPlan(pool: Pool, actor: Actor, id: string, message: string, planner: MarketingPlanner): Promise<AiPlanView> {
  const text = cleanText(message, 'what to change');
  const row = await withWorkspace(pool, userCtx(actor), (db) => loadRow(db, id));
  if (!row) throw new AiPlanError('not_found', 'Plan not found.');
  assertKind(actor, row.kind);
  if (row.status !== 'draft') throw new AiPlanError('locked', 'This plan was already applied or discarded. Start a new one.');
  if (row.applied) throw new AiPlanError('locked', PARTLY_APPLIED);
  if (row.turns.length >= MAX_TURNS) throw new AiPlanError('limit', 'This plan has had many changes. Start a new plan with the full goal.');
  const history: PlannerTurn[] = [...row.turns.map((t) => ({ from: t.from, text: t.text })), { from: 'marketer', text }];
  const d = await draft(pool, actor, planner, row.kind, history, row.plan, row.id);
  const turns = [...row.turns, turn('marketer', text), turn('planner', describePlanForHistory(d.plan))];
  await withWorkspace(pool, userCtx(actor), async (db) => {
    // Only if nobody else changed, applied or discarded the plan meanwhile.
    const r = await db.query(
      `update ai_plans set plan = $2, issues = $3, turns = $4, audience_count = $5, model = $6,
              input_tokens = input_tokens + $7, output_tokens = output_tokens + $8, calls = calls + $9, updated_at = now()
        where id = $1 and status = 'draft' and applied is null and date_trunc('milliseconds', updated_at) = $10`,
      [row.id, JSON.stringify(d.plan), JSON.stringify(d.issues), JSON.stringify(turns), d.audienceCount, d.model.slice(0, 100), d.input, d.output, d.calls, row.updated_at],
    );
    if (!r.rowCount) throw new AiPlanError('locked', 'Someone changed, applied or discarded this plan while the agent was working. Reload to see it.');
  });
  return (await getAiPlan(pool, actor, row.id))!;
}

export async function discardAiPlan(pool: Pool, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, 'campaigns.write');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const row = await loadRow(db, id, true);
    if (!row) throw new AiPlanError('not_found', 'Plan not found.');
    if (row.kind === 'journey') assertCan(actor.role, 'journeys.write');
    if (row.status !== 'draft') throw new AiPlanError('locked', 'Only plans that have not been applied can be discarded.');
    await db.query(`update ai_plans set status = 'discarded', updated_at = now() where id = $1`, [row.id]);
    await audit(db, actor, 'ai_plan.discarded', row.id, {});
  });
}

// ---------------------------------------------------------------------------
// Apply: create the drafts. Everything that can be checked is checked before anything is created;
// each step is recorded once complete, so a retry after a failure finishes where it stopped.
// ---------------------------------------------------------------------------
async function uniqueName<T>(base: string, make: (name: string) => Promise<T>, taken: (err: unknown) => boolean, slug = false): Promise<T> {
  for (let i = 1; i <= 20; i++) {
    const name = i === 1 ? base : slug ? `${base.slice(0, 500)}_${i}` : `${base.slice(0, 70)} (${i})`;
    try {
      return await make(name);
    } catch (err) {
      if (!taken(err) || i === 20) throw err;
    }
  }
  throw new AiPlanError('invalid', 'Could not find a free name.');
}

/** Errors from the draft-making functions carry messages written for people; others do not. */
function userMessage(err: unknown): string {
  if (err instanceof PlanError || err instanceof SegmentError || err instanceof TemplateError || err instanceof CampaignError || err instanceof JourneyError)
    return err.message;
  return 'Something went wrong while creating them.';
}

const PLACEHOLDER_ID = '00000000-0000-4000-8000-000000000000';

export async function applyAiPlan(pool: Pool, actor: Actor, id: string): Promise<AiPlanApplied> {
  assertCan(actor.role, 'campaigns.write');
  assertCan(actor.role, 'templates.write');
  // Claim the plan, so two people pressing Apply do not create everything twice.
  const { row, tz, quiet } = await withWorkspace(pool, userCtx(actor), async (db) => {
    const row = await loadRow(db, id, true);
    if (!row) throw new AiPlanError('not_found', 'Plan not found.');
    if (row.kind === 'journey') assertCan(actor.role, 'journeys.write');
    else assertCan(actor.role, 'segments.write');
    if (row.status === 'applied') throw new AiPlanError('locked', 'This plan was already applied.');
    if (row.status === 'discarded') throw new AiPlanError('locked', 'This plan was discarded.');
    if (row.status === 'applying' && Date.now() - row.updated_at.getTime() < STALE_APPLY_MS)
      throw new AiPlanError('locked', 'This plan is being applied. Wait a moment and reload.');
    const tz = await workspaceZone(db);
    const pol = await messagingPolicies(db);
    return { row, tz, quiet: pol.quiet ? { start: pol.quiet.start, end: pol.quiet.end } : null };
  });
  const plan = row.plan;
  // Check before creating anything: the stored problems, and the send time again (it may have passed).
  const fresh = planIssues(plan, { audienceCount: row.audience_count, now: new Date(), timezone: tz, quietHours: quiet });
  const problems = [...new Set([...row.issues, ...fresh])];
  if (problems.length && !row.applied)
    throw new AiPlanError('invalid', `Fix these first by asking the agent for a change: ${problems.slice(0, 3).join(' ')}`);
  let sendAt: Date | null = null;
  try {
    plan.messages.forEach((m) => planToTemplateDraft(m));
    if (plan.kind === 'campaign') {
      if (plan.audience) planToSegmentDefinition(plan.audience);
      if (plan.timing?.sendAt === 'later') {
        sendAt = planSendAt(plan.timing, tz);
        if (!sendAt || sendAt.getTime() < Date.now() + 5 * 60_000)
          throw new AiPlanError('invalid', 'The planned send time has passed. Ask the agent for a new time, then apply.');
      }
    } else planToJourneyDefinition(plan, plan.messages.map(() => PLACEHOLDER_ID));
  } catch (err) {
    if (err instanceof AiPlanError) throw err;
    throw new AiPlanError('invalid', `This plan cannot be turned into drafts: ${userMessage(err)}`);
  }
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query(`update ai_plans set status = 'applying', updated_at = now() where id = $1 and status in ('draft', 'applying')`, [row.id]);
    if (!r.rowCount) throw new AiPlanError('locked', 'This plan changed. Reload and try again.');
  });
  const done: ApplyProgress = row.applied ?? { segmentId: null, templateIds: [], campaignId: null, journeyId: null };
  const save = (status: 'applying' | 'applied' | 'draft') =>
    withWorkspace(pool, userCtx(actor), async (db) => {
      await db.query(
        `update ai_plans set applied = $2, status = $3, updated_at = now(), applied_at = case when $3 = 'applied' then now() else applied_at end where id = $1`,
        [row.id, JSON.stringify(done), status],
      );
      if (status === 'applied') await audit(db, actor, 'ai_plan.applied', row.id, { ...publicApplied(done) });
    });
  try {
    // Templates (drafts; the team submits them to Meta after review).
    for (let i = done.templateIds.length; i < plan.messages.length; i++) {
      const draftTpl = planToTemplateDraft(plan.messages[i]!);
      if (!done.pendingTemplateId) {
        const t = await uniqueName(
          draftTpl.name,
          (name) => createTemplate(pool, actor, { name, category: draftTpl.category, language: draftTpl.language }),
          (e) => e instanceof TemplateError && e.code === 'name_taken',
          true,
        );
        done.pendingTemplateId = t.id;
        await save('applying');
      }
      const name = await withWorkspace(pool, userCtx(actor), async (db) => (await db.query<{ name: string }>(`select name from templates where id = $1`, [done.pendingTemplateId])).rows[0]?.name);
      await saveTemplate(pool, actor, done.pendingTemplateId!, { ...draftTpl, name: name ?? draftTpl.name });
      done.templateIds.push(done.pendingTemplateId!);
      done.pendingTemplateId = null;
      await save('applying');
    }
    if (plan.kind === 'campaign') {
      if (!done.segmentId && plan.audience) {
        const def = planToSegmentDefinition(plan.audience);
        const s = await uniqueName(
          plan.audience.name,
          (name) => createSegment(pool, actor, { name, description: plan.audience!.why, kind: 'dynamic', definition: def }),
          (e) => e instanceof SegmentError && e.code === 'name_taken',
        );
        done.segmentId = s.id;
        await save('applying');
      }
      if (!done.campaignId) {
        done.campaignId = await createCampaign(pool, actor, { name: plan.title, segmentId: done.segmentId, channel: 'whatsapp' });
        await save('applying');
      }
      if (!done.campaignReady) {
        const ab = plan.abTest && done.templateIds[1]
          ? {
              variantTemplateId: done.templateIds[1],
              percent: (AB_TEST_PERCENTS as readonly number[]).includes(20) ? 20 : AB_TEST_PERCENTS[0],
              metric: (AB_METRICS as readonly string[]).includes('clicked') ? ('clicked' as const) : AB_METRICS[0],
              waitHours: (AB_WAIT_HOURS as readonly number[]).includes(4) ? 4 : AB_WAIT_HOURS[0],
            }
          : null;
        await updateCampaign(pool, actor, done.campaignId, {
          name: plan.title,
          segmentId: done.segmentId,
          templateId: done.templateIds[0] ?? null,
          sendAt: sendAt ? 'later' : 'now',
          scheduledAt: sendAt ? sendAt.toISOString() : null,
          ab,
          quietHoursOverride: false,
        });
        done.campaignReady = true;
      }
    } else {
      if (!done.journeyId) {
        done.journeyId = await createBlankJourney(pool, actor, { name: plan.title, triggerType: plan.journey!.trigger });
        await save('applying');
      }
      if (!done.journeyReady) {
        await saveJourneyDraft(pool, actor, done.journeyId, { definition: planToJourneyDefinition(plan, done.templateIds), baseVersion: 1 });
        done.journeyReady = true;
      }
    }
    await save('applied');
    return publicApplied(done);
  } catch (err) {
    await save('draft');
    if (err instanceof AiPlanError) throw err;
    throw new AiPlanError('invalid', `Could not finish creating the drafts: ${userMessage(err)} Press Apply again to finish.`);
  }
}

function publicApplied(p: ApplyProgress): AiPlanApplied {
  return { segmentId: p.segmentId, templateIds: p.templateIds, campaignId: p.campaignId, journeyId: p.journeyId };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------
function ruleLines(plan: MarketingPlan): string[] {
  if (!plan.audience) return [];
  let def: SegmentGroup;
  try {
    def = planToSegmentDefinition(plan.audience);
  } catch {
    return plan.audience.rules.map((r) => `${r.field} ${r.op} ${String(r.value ?? '')}`.trim());
  }
  const out: string[] = [];
  const walk = (g: SegmentGroup, depth: number) => {
    for (const r of g.rules) {
      if (isGroup(r)) {
        out.push(`${'  '.repeat(depth)}${r.match === 'all' ? 'All of:' : 'Any of:'}`);
        walk(r, depth + 1);
      } else out.push(`${'  '.repeat(depth)}${describeRule(r as SegmentRule)}`);
    }
  };
  if (def.match === 'any') out.push('Any of:');
  walk(def, def.match === 'any' ? 1 : 0);
  return out;
}

/** `messagePercent`: the brand's agency markup on message charges (E6), 0 without an agency. */
function toView(row: PlanRow, messagePercent = 0): AiPlanView {
  return {
    id: row.id,
    kind: row.kind,
    goal: row.goal,
    // An apply in progress shows as a draft (its Apply button reports "being applied").
    status: row.status === 'applying' ? 'draft' : row.status,
    plan: row.plan,
    issues: row.issues,
    audienceCount: row.audience_count,
    estimatedCostInr: row.kind === 'campaign' && row.audience_count != null ? withMessageMarkup(estimatePlanCostInr(row.plan, row.audience_count), messagePercent) : null,
    turns: row.turns,
    model: row.model,
    createdAt: row.created_at.toISOString(),
    createdBy: row.created_by_name,
    applied: row.applied ? publicApplied(row.applied) : null,
    segmentPreview: ruleLines(row.plan),
  };
}

export async function getAiPlan(pool: Pool, actor: Actor, id: string): Promise<AiPlanView | null> {
  assertCan(actor.role, 'campaigns.read');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const row = await loadRow(db, id);
    return row ? toView(row, (await currentBrandMarkupTerms(db)).messagePercent) : null;
  });
}

export async function listAiPlans(pool: Pool, actor: Actor, opts: { limit?: number } = {}): Promise<AiPlanSummary[]> {
  assertCan(actor.role, 'campaigns.read');
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 20), 1), 100);
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ id: string; kind: PlanKind; title: string | null; goal: string; status: PlanRow['status']; created_at: Date; created_by_name: string | null }>(
      `select p.id, p.kind, p.plan->>'title' as title, p.goal, p.status, p.created_at, coalesce(u.name, u.email::text) as created_by_name
         from ai_plans p left join users u on u.id = p.created_by
        where p.status <> 'discarded'
        order by p.created_at desc limit $1`,
      [limit],
    );
    return r.rows.map((x) => ({
      id: x.id,
      kind: x.kind,
      title: x.title || x.goal.slice(0, 60),
      goal: x.goal,
      status: x.status === 'applying' ? 'draft' : x.status,
      createdAt: x.created_at.toISOString(),
      createdBy: x.created_by_name,
    }));
  });
}

export async function aiPlannerUsage(pool: Pool, actor: Actor): Promise<{ usedToday: number; dailyLimit: number }> {
  assertCan(actor.role, 'campaigns.read');
  return withWorkspace(pool, userCtx(actor), async (db) => ({
    usedToday: await callsToday(db, await workspaceZone(db)),
    dailyLimit: AI_PLAN_DAILY_LIMIT,
  }));
}

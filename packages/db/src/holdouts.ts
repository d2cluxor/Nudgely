import {
  HOLDOUT_LIMITS,
  LIFT_WINDOWS,
  assertCan,
  cleanHoldoutPercent,
  liftReport,
  type HoldoutScope,
  type LiftReport,
  type WorkspaceRole,
} from '@nudgely/core';
import { LIVE_CONTACT } from './segments';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Holdout groups and the lift report (G1; migration 094).
 *
 * - One optional account-wide holdout and one optional holdout per journey, 0–20 %.
 * - A contact's group is stored the first time it is considered for marketing (campaign
 *   snapshot, journey entry or a marketing journey step) and never changes: the percentage only
 *   applies to contacts not yet assigned. app.holdout_bucket() in SQL = holdoutBucket() in core.
 * - The send path checks the account holdout for every marketing campaign message (snapshot and
 *   again right before the provider call) and both holdouts for marketing journey steps. Order
 *   updates and other transactional or service messages are never held out.
 * - The lift report is intent-to-treat: everyone assigned counts in their group, and revenue is
 *   all of their Shopify orders in the window after assignment (cancelled and test orders left
 *   out, the top 1 % of per-contact revenue capped).
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export class HoldoutError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'HoldoutError';
  }
}

const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export interface HoldoutInfo {
  id: string;
  scope: HoldoutScope;
  journeyId: string | null;
  enabled: boolean;
  percent: number;
  /** First assignment; from then on groups are locked. */
  startedAt: Date | null;
  assigned: number;
  heldOut: number;
}

type HoldoutRow = { id: string; scope: HoldoutScope; journey_id: string | null; enabled: boolean; percent: string; started_at: Date | null; assigned?: number; held_out?: number };
const toInfo = (r: HoldoutRow): HoldoutInfo => ({
  id: r.id,
  scope: r.scope,
  journeyId: r.journey_id,
  enabled: r.enabled,
  percent: Number(r.percent),
  startedAt: r.started_at,
  assigned: r.assigned ?? 0,
  heldOut: r.held_out ?? 0,
});
const HOLDOUT_COLS = `h.id, h.scope, h.journey_id, h.enabled, h.percent::text, h.started_at,
  (select count(*)::int from holdout_assignments a where a.workspace_id = h.workspace_id and a.holdout_id = h.id) as assigned,
  (select count(*)::int from holdout_assignments a where a.workspace_id = h.workspace_id and a.holdout_id = h.id and a.held_out) as held_out`;

// ---------------------------------------------------------------------------
// SQL used by the send paths
// ---------------------------------------------------------------------------
/**
 * True when the contact (SQL expression) is in an enabled ACCOUNT holdout: the stored group, or
 * for someone not assigned yet the group the hash would give (so a campaign preview counts the
 * same people the snapshot will hold out).
 */
export const accountHeldOutSql = (contactExpr: string) =>
  `exists (select 1 from holdouts h where h.scope = 'account' and h.enabled
             and coalesce((select ha.held_out from holdout_assignments ha
                            where ha.workspace_id = h.workspace_id and ha.holdout_id = h.id and ha.contact_id = ${contactExpr}),
                          app.holdout_bucket(${contactExpr}, h.salt) < round(h.percent * 100)))`;

/** Extra `when … then` lines for a marketing audience's skip reason (contacts alias m.id). */
export function marketingGateWhen(opts: { blockRisk: boolean }): string {
  const lines = [`when ${accountHeldOutSql('m.id')} then 'held_out'`];
  if (opts.blockRisk) lines.push(`when exists (select 1 from contacts br where br.id = m.id and br.block_risk_level = 'high') then 'block_risk'`);
  return lines.join('\n        ');
}

/**
 * Stores the account holdout group of every live contact matching `where` (alias c) that has no
 * group yet. Run before a campaign snapshot so the lift report knows who was eligible and when.
 */
export async function assignAccountHoldout(db: Queryable, where: string, params: unknown[]): Promise<number> {
  const h = await db.query<{ id: string }>(`select id from holdouts where scope = 'account' and enabled and percent >= 0 limit 1`);
  const id = h.rows[0]?.id;
  if (!id) return 0;
  const p = [...params, id];
  const r = await db.query(
    `insert into holdout_assignments (workspace_id, holdout_id, contact_id, held_out, bucket, percent)
     select h.workspace_id, h.id, c.id, app.holdout_bucket(c.id, h.salt) < round(h.percent * 100), app.holdout_bucket(c.id, h.salt), h.percent
       from holdouts h join contacts c on c.workspace_id = h.workspace_id
      where h.id = $${p.length} and ${LIVE_CONTACT} and (${where})
     on conflict do nothing`,
    p,
  );
  const n = r.rowCount ?? 0;
  if (n) await db.query(`update holdouts set started_at = coalesce(started_at, now()) where id = $1`, [id]);
  return n;
}

export interface HoldoutStatus {
  heldOut: boolean;
  /** Which holdout held the contact out. */
  scope: HoldoutScope | null;
}

/**
 * The contact's holdout status for marketing from a journey: assigns the contact to the account
 * holdout and to this journey's holdout (when enabled and not yet assigned), then answers from
 * the stored groups. Call at journey entry and before each marketing step.
 */
export async function journeyHoldoutStatus(db: Queryable, contactId: string, journeyId: string | null): Promise<HoldoutStatus> {
  const r = await db.query<{ scope: HoldoutScope; held_out: boolean }>(
    `with hs as (
       select h.* from holdouts h
        where h.enabled and (h.scope = 'account' or (h.scope = 'journey' and h.journey_id = $2::uuid))),
     ins as (
       insert into holdout_assignments (workspace_id, holdout_id, contact_id, held_out, bucket, percent)
       select hs.workspace_id, hs.id, $1::uuid, app.holdout_bucket($1::uuid, hs.salt) < round(hs.percent * 100), app.holdout_bucket($1::uuid, hs.salt), hs.percent
         from hs where exists (select 1 from contacts c where c.id = $1::uuid and ${LIVE_CONTACT})
       on conflict do nothing
       returning holdout_id, held_out),
     st as (update holdouts h set started_at = now() from ins where h.id = ins.holdout_id and h.started_at is null returning h.id)
     select hs.scope, coalesce(ins.held_out, ha.held_out, false) as held_out
       from hs left join ins on ins.holdout_id = hs.id
       left join holdout_assignments ha on ha.workspace_id = hs.workspace_id and ha.holdout_id = hs.id and ha.contact_id = $1::uuid
      order by (hs.scope = 'account') desc`,
    [contactId, journeyId],
  );
  const hit = r.rows.find((x) => x.held_out);
  return hit ? { heldOut: true, scope: hit.scope } : { heldOut: false, scope: null };
}

/**
 * G1 for marketing sent outside a campaign snapshot or a journey step: automatic resends,
 * SMS/email/RCS backups and fallbacks, inbox retries of a marketing template, review asks with a
 * marketing template. True when the contact is in the account holdout or, for a message that came
 * from a journey, that journey's holdout (assigns the contact like journeyHoldoutStatus).
 */
export async function marketingHeldOut(db: Queryable, contactId: string, journeyId: string | null = null): Promise<boolean> {
  return (await journeyHoldoutStatus(db, contactId, journeyId)).heldOut;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
export interface HoldoutSettings {
  account: HoldoutInfo | null;
  journeys: Array<{ journeyId: string; name: string; status: string; holdout: HoldoutInfo | null; skipBlockRisk: boolean }>;
}

export async function getHoldoutSettings(pool: Pool, actor: Actor): Promise<HoldoutSettings> {
  assertCan(actor.role, 'analytics.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const a = await db.query<HoldoutRow>(`select ${HOLDOUT_COLS} from holdouts h where h.scope = 'account'`);
    const j = await db.query<HoldoutRow & { jid: string; name: string; status: string; skip_block_risk: boolean; hid: string | null }>(
      `select j.id as jid, j.name, j.status::text as status, j.skip_block_risk, h.id as hid, ${HOLDOUT_COLS.replace(/^h\.id, /, '')}
         from journeys j left join holdouts h on h.scope = 'journey' and h.journey_id = j.id
        where j.status <> 'archived' order by j.name, j.id`,
    );
    return {
      account: a.rows[0] ? toInfo(a.rows[0]) : null,
      journeys: j.rows.map((x) => ({
        journeyId: x.jid,
        name: x.name,
        status: x.status,
        skipBlockRisk: x.skip_block_risk,
        holdout: x.hid ? toInfo({ ...x, id: x.hid, journey_id: x.jid, scope: 'journey' }) : null,
      })),
    };
  });
}

/**
 * Turns a holdout on or off and sets its percentage. Owners and admins for the account holdout;
 * whoever may publish journeys for a journey's. Changing the percentage never moves anyone who
 * already has a group (they are locked); turning it off lets held-out people receive messages
 * again (and ends the comparison).
 */
export async function saveHoldout(
  pool: Pool,
  actor: Actor,
  input: { scope: HoldoutScope; journeyId?: string | null; enabled: boolean; percent: unknown },
): Promise<HoldoutInfo> {
  assertCan(actor.role, input.scope === 'account' ? 'workspace.settings.edit' : 'journeys.publish');
  const percent = cleanHoldoutPercent(input.percent);
  if (percent === null) throw new HoldoutError('invalid', `Choose a holdout between ${HOLDOUT_LIMITS.minPercent}% and ${HOLDOUT_LIMITS.maxPercent}%.`);
  if (input.scope === 'journey' && !isUuid(input.journeyId)) throw new HoldoutError('not_found', 'Journey not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    if (input.scope === 'journey') {
      const j = await db.query(`select 1 from journeys where id = $1`, [input.journeyId]);
      if (!j.rowCount) throw new HoldoutError('not_found', 'Journey not found.');
    }
    const journeyId = input.scope === 'journey' ? input.journeyId! : null;
    const existing = await db.query<{ id: string }>(
      input.scope === 'account' ? `select id from holdouts where scope = 'account' for update` : `select id from holdouts where scope = 'journey' and journey_id = $1 for update`,
      input.scope === 'account' ? [] : [journeyId],
    );
    let id = existing.rows[0]?.id;
    if (id) {
      await db.query(`update holdouts set enabled = $2, percent = $3, updated_at = now() where id = $1`, [id, input.enabled, percent]);
    } else {
      const ins = await db.query<{ id: string }>(
        `insert into holdouts (workspace_id, scope, journey_id, enabled, percent, created_by) values ($1, $2, $3, $4, $5, $6) returning id`,
        [actor.workspaceId, input.scope, journeyId, input.enabled, percent, actor.userId],
      );
      id = ins.rows[0]!.id;
    }
    const r = await db.query<HoldoutRow>(`select ${HOLDOUT_COLS} from holdouts h where h.id = $1`, [id]);
    return toInfo(r.rows[0]!);
  });
}

// ---------------------------------------------------------------------------
// The lift report
// ---------------------------------------------------------------------------
export interface LiftReportResult extends LiftReport {
  holdout: LiftReport['holdout'];
  scope: HoldoutScope;
  journeyId: string | null;
  journeyName: string | null;
  settings: HoldoutInfo | null;
  /** Top per-contact revenue cap used (rupees), null when nobody bought. */
  revenueCap: number | null;
  /** Revenue before the cap, per group (rupees). */
  rawRevenue: { treatment: number; holdout: number };
}

const cleanWindow = (d: unknown): number => ((LIFT_WINDOWS as readonly number[]).includes(Number(d)) ? Number(d) : 14);

/** Reads the two groups' numbers for one holdout and window (in the current workspace). */
export async function liftNumbers(db: Queryable, holdoutId: string, windowDays: number) {
  const r = await db.query<{ held_out: boolean; n: number; conv: number; s: string; ss: string; raw: string; pct: string | null; cap: string | null }>(
    `with a as (
       select contact_id, held_out, percent, assigned_at from holdout_assignments
        where holdout_id = $1 and assigned_at <= now() - make_interval(days => $2)),
     rev as (
       select a.contact_id, a.held_out, a.percent, coalesce(sum(o.total), 0)::numeric as revenue, count(o.id) as orders
         from a left join orders o on o.contact_id = a.contact_id and o.placed_at > a.assigned_at
                                  and o.placed_at <= a.assigned_at + make_interval(days => $2)
                                  and o.cancelled_at is null and not o.is_test
        group by 1, 2, 3),
     cap as (select percentile_disc(0.99) within group (order by revenue) as cap from rev where revenue > 0),
     capped as (select rev.*, least(rev.revenue, coalesce((select cap from cap), rev.revenue)) as r from rev)
     select held_out, count(*)::int as n, count(*) filter (where orders > 0)::int as conv,
            coalesce(sum(r), 0)::text as s, coalesce(sum(r * r), 0)::text as ss, coalesce(sum(revenue), 0)::text as raw,
            avg(percent)::text as pct, (select cap from cap)::text as cap
       from capped group by held_out`,
    [holdoutId, windowDays],
  );
  const maturing = await db.query<{ n: number }>(
    `select count(*)::int as n from holdout_assignments where holdout_id = $1 and assigned_at > now() - make_interval(days => $2)`,
    [holdoutId, windowDays],
  );
  const g = (held: boolean) => r.rows.find((x) => x.held_out === held);
  const group = (held: boolean) => {
    const x = g(held);
    return { contacts: x?.n ?? 0, converters: x?.conv ?? 0, revenue: { sum: Number(x?.s ?? 0), sumSq: Number(x?.ss ?? 0) } };
  };
  const total = r.rows.reduce((s, x) => s + x.n, 0);
  // Expected share: the percentage each contact was assigned under, averaged over everyone.
  const expected = total ? r.rows.reduce((s, x) => s + x.n * Number(x.pct ?? 0), 0) / total / 100 : 0;
  return {
    treatment: group(false),
    holdout: group(true),
    expectedHoldoutShare: expected,
    maturing: maturing.rows[0]?.n ?? 0,
    cap: r.rows[0]?.cap != null ? Number(r.rows[0].cap) : null,
    raw: { treatment: Number(g(false)?.raw ?? 0), holdout: Number(g(true)?.raw ?? 0) },
  };
}

/** The lift report for the account holdout or one journey's holdout. */
export async function getLiftReport(
  pool: Pool,
  actor: Actor,
  input: { scope: HoldoutScope; journeyId?: string | null; windowDays?: number },
): Promise<LiftReportResult> {
  assertCan(actor.role, 'analytics.read');
  const windowDays = cleanWindow(input.windowDays);
  if (input.scope === 'journey' && !isUuid(input.journeyId)) throw new HoldoutError('not_found', 'Journey not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    let journeyName: string | null = null;
    if (input.scope === 'journey') {
      const j = await db.query<{ name: string }>(`select name from journeys where id = $1`, [input.journeyId]);
      if (!j.rows[0]) throw new HoldoutError('not_found', 'Journey not found.');
      journeyName = j.rows[0].name;
    }
    const h = await db.query<HoldoutRow>(
      input.scope === 'account'
        ? `select ${HOLDOUT_COLS} from holdouts h where h.scope = 'account'`
        : `select ${HOLDOUT_COLS} from holdouts h where h.scope = 'journey' and h.journey_id = $1`,
      input.scope === 'account' ? [] : [input.journeyId],
    );
    const settings = h.rows[0] ? toInfo(h.rows[0]) : null;
    const nums = settings
      ? await liftNumbers(db, settings.id, windowDays)
      : { treatment: { contacts: 0, converters: 0, revenue: { sum: 0, sumSq: 0 } }, holdout: { contacts: 0, converters: 0, revenue: { sum: 0, sumSq: 0 } }, expectedHoldoutShare: 0, maturing: 0, cap: null, raw: { treatment: 0, holdout: 0 } };
    const report = liftReport({ treatment: nums.treatment, holdout: nums.holdout, expectedHoldoutShare: nums.expectedHoldoutShare, windowDays, maturing: nums.maturing });
    return {
      ...report,
      scope: input.scope,
      journeyId: input.scope === 'journey' ? input.journeyId! : null,
      journeyName,
      settings,
      revenueCap: nums.cap,
      rawRevenue: nums.raw,
    };
  });
}

/** Journey step types that send something to the customer. */
const SEND_STEPS = new Set(['send_whatsapp', 'send_email', 'send_sms']);

/** True when a journey send step sends marketing (order updates and replies never are). */
async function stepIsMarketing(db: Queryable, nodeType: string, config: Record<string, unknown>): Promise<boolean> {
  if (nodeType === 'send_whatsapp') {
    if (typeof config.session_text === 'string' || !isUuid(config.template_id)) return false;
    const r = await db.query<{ category: string }>(`select category::text from templates where id = $1`, [config.template_id]);
    return r.rows[0]?.category === 'marketing';
  }
  if (nodeType === 'send_email') {
    if (!isUuid(config.email_template_id)) return false;
    const r = await db.query<{ purpose: string }>(`select purpose::text from email_templates where id = $1`, [config.email_template_id]);
    return r.rows[0]?.purpose === 'marketing';
  }
  if (nodeType === 'send_sms') {
    if (!isUuid(config.sms_template_id)) return false;
    const r = await db.query<{ purpose: string }>(`select purpose::text from sms_templates where id = $1`, [config.sms_template_id]);
    return r.rows[0]?.purpose === 'marketing';
  }
  return false;
}

/**
 * G1/G6 gate for a journey step that is about to send: 'held_out' when the contact is in the
 * account or this journey's holdout, 'block_risk' when the journey leaves out people likely to
 * block and this contact is high risk; null to send. Only marketing steps are gated.
 */
export async function journeyStepGate(
  db: Queryable,
  s: { contactId: string; journeyId: string; nodeType: string; config: Record<string, unknown> },
): Promise<'held_out' | 'block_risk' | null> {
  if (!SEND_STEPS.has(s.nodeType)) return null;
  if (!(await stepIsMarketing(db, s.nodeType, s.config))) return null;
  const h = await journeyHoldoutStatus(db, s.contactId, s.journeyId);
  if (h.heldOut) return 'held_out';
  const r = await db.query(
    `select 1 from journeys j join contacts c on c.id = $2 where j.id = $1 and j.skip_block_risk and c.block_risk_level = 'high'`,
    [s.journeyId, s.contactId],
  );
  return r.rowCount ? 'block_risk' : null;
}

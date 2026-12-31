import {
  HEALTH_ALERT_KINDS,
  alertSettingsProblems,
  alertTemplateFit,
  assertCan,
  brakeConditions,
  canResumeBraked,
  connectionConditions,
  evaluateBrake,
  failureSpikeCondition,
  healthAlertCopy,
  isHealthAlertKind,
  numberConditions,
  reconcileAlerts,
  sanitizeAlertSettings,
  sendingStoppedCondition,
  templateConditions,
  tierRank,
  webhookSilenceConditions,
  type AlertCopy,
  type AlertSettings,
  type BlockedTemplate,
  type BrakeDecision,
  type BrakeReason,
  type BrakeStats,
  type BrokenConnection,
  type HealthAlertKind,
  type HealthCondition,
  type HealthEvent,
  type HealthSeverity,
  type NumberState,
  type WorkspaceRole,
} from '@nudgely/core';
import { approvedTemplate } from './campaigns';
import { withRole, withUser, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Health alerts and the campaign safety brake (F3, migration 091). Rules and words live in
 * @nudgely/core (health-alerts.ts, safety-brake.ts); this file reads the brand's state, keeps
 * the alert rows, writes the in-app notifications and queues the email, push and WhatsApp
 * notices that the worker sends.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const userCtx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });

export class HealthAlertError extends Error {
  constructor(
    public readonly code: 'invalid' | 'forbidden' | 'not_found' | 'locked',
    message: string,
  ) {
    super(message);
    this.name = 'HealthAlertError';
  }
}

// ---------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------

export interface AlertTemplateOption {
  id: string;
  name: string;
  language: string;
  bodyVariable: boolean;
}

export interface AlertSettingsView {
  settings: AlertSettings;
  updatedAt: Date | null;
  updatedBy: string | null;
  /** Approved utility templates that can carry an alert. */
  templates: AlertTemplateOption[];
  /** A connected WhatsApp number to send from (sandbox numbers count). */
  hasNumber: boolean;
  lastCheckedAt: Date | null;
}

async function readSettings(db: Queryable): Promise<{ settings: AlertSettings; updatedAt: Date | null; updatedBy: string | null }> {
  const r = await db.query<{ settings: Record<string, unknown>; alert_phone: string | null; alert_template_id: string | null; updated_at: Date; by: string | null }>(
    `select s.settings, s.alert_phone, s.alert_template_id, s.updated_at, u.email::text as by
       from health_alert_settings s left join users u on u.id = s.updated_by limit 1`,
  );
  const row = r.rows[0];
  if (!row) return { settings: sanitizeAlertSettings({}), updatedAt: null, updatedBy: null };
  return {
    settings: sanitizeAlertSettings({ ...row.settings, alertPhone: row.alert_phone, alertTemplateId: row.alert_template_id }),
    updatedAt: row.updated_at,
    updatedBy: row.by,
  };
}

async function alertTemplateOptions(db: Queryable): Promise<AlertTemplateOption[]> {
  const t = await db.query<{ id: string }>(
    `select id from templates where channel = 'whatsapp' and category = 'utility' and status in ('approved', 'submitted')
      order by name limit 100`,
  );
  const out: AlertTemplateOption[] = [];
  for (const row of t.rows) {
    const a = await approvedTemplate(db, row.id);
    if (!a?.approved) continue;
    const fit = alertTemplateFit(a.approved.draft);
    if (fit.ok) out.push({ id: row.id, name: a.approved.name, language: a.approved.language, bodyVariable: fit.bodyVariable });
  }
  return out;
}

export async function getAlertSettings(pool: Pool, actor: Actor): Promise<AlertSettingsView> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const s = await readSettings(db);
    const templates = await alertTemplateOptions(db);
    const n = await db.query<{ n: number }>(
      `select count(*)::int as n from channel_accounts where channel = 'whatsapp' and status = 'active'`,
    );
    const st = await db.query<{ last_checked_at: Date | null }>(`select last_checked_at from health_check_state limit 1`);
    return { ...s, templates, hasNumber: n.rows[0]!.n > 0, lastCheckedAt: st.rows[0]?.last_checked_at ?? null };
  });
}

export interface AlertSettingsInput {
  email: boolean;
  push: boolean;
  whatsapp: boolean;
  alertPhone: string;
  alertTemplateId: string | null;
  muted: string[];
  thresholds: Record<string, unknown>;
  brake: Record<string, unknown>;
}

/** Owners and admins change Settings → Alerts. Numbers out of range are brought into range. */
export async function saveAlertSettings(pool: Pool, actor: Actor, input: AlertSettingsInput): Promise<AlertSettings> {
  assertCan(actor.role, 'workspace.settings.edit');
  const templateId = isUuid(input.alertTemplateId) ? input.alertTemplateId : null;
  const problems = alertSettingsProblems({ whatsapp: input.whatsapp, alertPhoneRaw: input.alertPhone ?? '', alertTemplateId: templateId });
  if (problems.length) throw new HealthAlertError('invalid', problems.join(' '));
  const clean = sanitizeAlertSettings({ ...input, alertPhone: input.alertPhone, alertTemplateId: templateId });
  return withWorkspace(pool, userCtx(actor), async (db) => {
    if (clean.alertTemplateId && !(await alertTemplateOptions(db)).some((t) => t.id === clean.alertTemplateId))
      throw new HealthAlertError('invalid', 'That template cannot carry alerts. Choose an approved utility template with at most one value in the text.');
    const { alertPhone, alertTemplateId, ...rest } = clean;
    await db.query(
      `insert into health_alert_settings (workspace_id, settings, alert_phone, alert_template_id, updated_by, updated_at)
       values ($1, $2, $3, $4, $5, now())
       on conflict (workspace_id) do update set settings = excluded.settings, alert_phone = excluded.alert_phone,
         alert_template_id = excluded.alert_template_id, updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, rest, alertPhone, alertTemplateId, actor.userId],
    );
    await requestCheckIn(db, actor.workspaceId);
    return clean;
  });
}

// ---------------------------------------------------------------------------------------------
// Alert history
// ---------------------------------------------------------------------------------------------

export interface HealthAlertRow {
  id: string;
  kind: HealthAlertKind;
  objectKey: string;
  severity: HealthSeverity;
  status: 'open' | 'resolved';
  details: Record<string, unknown>;
  copy: AlertCopy;
  openedAt: Date;
  lastSeenAt: Date;
  lastNotifiedAt: Date;
  reminders: number;
  acknowledgedAt: Date | null;
  acknowledgedBy: string | null;
  resolvedAt: Date | null;
  notices: { sent: number; skipped: number; failed: number; pending: number };
}

export async function listHealthAlerts(
  pool: Pool,
  actor: Actor,
  opts: { status?: 'open' | 'all'; limit?: number } = {},
): Promise<HealthAlertRow[]> {
  assertCan(actor.role, 'workspace.settings.read');
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{
      id: string; kind: HealthAlertKind; object_key: string; severity: HealthSeverity; status: 'open' | 'resolved';
      details: Record<string, unknown>; opened_at: Date; last_seen_at: Date; last_notified_at: Date; reminders: number;
      acknowledged_at: Date | null; ack_by: string | null; resolved_at: Date | null;
      sent: number; skipped: number; failed: number; pending: number;
    }>(
      `select a.id, a.kind, a.object_key, a.severity, a.status, a.details, a.opened_at, a.last_seen_at, a.last_notified_at,
              a.reminders, a.acknowledged_at, u.email::text as ack_by, a.resolved_at,
              count(d.id) filter (where d.status = 'sent')::int as sent,
              count(d.id) filter (where d.status = 'skipped')::int as skipped,
              count(d.id) filter (where d.status = 'failed')::int as failed,
              count(d.id) filter (where d.status in ('pending', 'sending'))::int as pending
         from health_alerts a
         left join users u on u.id = a.acknowledged_by
         left join health_alert_deliveries d on d.alert_id = a.id
        where ($1::text = 'all' or a.status = 'open')
        group by a.id, u.email
        order by a.status = 'open' desc, a.opened_at desc
        limit $2`,
      [opts.status ?? 'all', limit],
    );
    return r.rows.map((x) => ({
      id: x.id,
      kind: x.kind,
      objectKey: x.object_key,
      severity: x.severity,
      status: x.status,
      details: x.details,
      copy: healthAlertCopy(x.kind, x.details, x.status === 'resolved' ? 'resolved' : 'opened'),
      openedAt: x.opened_at,
      lastSeenAt: x.last_seen_at,
      lastNotifiedAt: x.last_notified_at,
      reminders: x.reminders,
      acknowledgedAt: x.acknowledged_at,
      acknowledgedBy: x.ack_by,
      resolvedAt: x.resolved_at,
      notices: { sent: x.sent, skipped: x.skipped, failed: x.failed, pending: x.pending },
    }));
  });
}

/**
 * "I'm on it": no more daily reminders for this alert (it still resolves by itself). For a
 * lowered WhatsApp limit it also accepts the new limit, so the alert closes at the next check.
 */
export async function acknowledgeHealthAlert(pool: Pool, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, 'workspace.settings.edit');
  if (!isUuid(id)) throw new HealthAlertError('not_found', 'Alert not found.');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ kind: HealthAlertKind; details: Record<string, unknown> }>(
      `update health_alerts set acknowledged_at = coalesce(acknowledged_at, now()), acknowledged_by = coalesce(acknowledged_by, $2)
        where id = $1 and status = 'open' returning kind, details`,
      [id, actor.userId],
    );
    const a = r.rows[0];
    if (!a) throw new HealthAlertError('not_found', 'This alert is already closed.');
    if (a.kind === 'limit_reduced' && isUuid(a.details.accountId) && typeof a.details.tier === 'string') {
      await ensureState(db, actor.workspaceId);
      await db.query(
        `update health_check_state set watch = jsonb_set(watch, array[$1::text], jsonb_build_object('tier', $2::text), true)`,
        [a.details.accountId, a.details.tier],
      );
      await requestCheckIn(db, actor.workspaceId);
    }
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, action, target_type, target_id, after)
       values ($1, 'user', $2, 'health_alert.acknowledged', 'health_alerts', $3, $4)`,
      [actor.workspaceId, actor.userId, id, { kind: a.kind }],
    );
  });
}

/** Open alerts for the dashboard banner (any member who can read settings). */
export async function openHealthAlertCount(pool: Pool, actor: Actor): Promise<{ open: number; danger: number }> {
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ open: number; danger: number }>(
      `select count(*)::int as open, count(*) filter (where severity = 'danger')::int as danger from health_alerts where status = 'open'`,
    );
    return r.rows[0]!;
  });
}

// ---------------------------------------------------------------------------------------------
// Checks (worker)
// ---------------------------------------------------------------------------------------------

async function ensureState(db: Queryable, workspaceId: string): Promise<void> {
  await db.query(`insert into health_check_state (workspace_id) values ($1) on conflict (workspace_id) do nothing`, [workspaceId]);
}

async function requestCheckIn(db: Queryable, workspaceId: string): Promise<void> {
  await db.query(
    `insert into health_check_state (workspace_id, check_requested_at) values ($1, now())
     on conflict (workspace_id) do update set check_requested_at = coalesce(health_check_state.check_requested_at, now())`,
    [workspaceId],
  );
}

/**
 * Ask for a check soon (the minute sweep picks it up): webhook handlers call this when Meta says
 * a number, its quality or limit, or a template changed.
 */
export async function requestHealthCheck(pool: Pool, workspaceId: string): Promise<void> {
  if (!isUuid(workspaceId)) return;
  await withWorkspace(pool, sys(workspaceId), (db) => requestCheckIn(db, workspaceId));
}

/** Brands whose check is due (asked for, never done, older than 5 minutes, or notices waiting). */
export async function healthChecksDue(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>('select out_workspace_id from app.health_checks_due($1)', [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

/** Failures that do not hurt the number and are not the brand's doing. */
const NOT_COUNTED = `('account_suspended', '131049')`;
const REASON_SQL = `coalesce(case when error_message ~ '^[0-9]{3,6}$' then error_message end, error_code, 'unknown')`;

interface Collected {
  conditions: HealthCondition[];
  watch: Record<string, { tier: string }>;
}

async function collectConditions(db: Queryable, settings: AlertSettings, watch: Record<string, { tier?: string }>, now: Date): Promise<Collected> {
  const t = settings.thresholds;
  const conditions: HealthCondition[] = [];

  // Failure spike: the last hour, all channels.
  const f = await db.query<{ attempts: number; failed: number }>(
    `select count(*)::int as attempts,
            count(*) filter (where status = 'failed' and coalesce(${REASON_SQL}, '') not in ${NOT_COUNTED})::int as failed
       from messages
      where created_at > now() - interval '26 hours'
        and ((sent_at > now() - interval '1 hour' and status in ('sent', 'delivered', 'read', 'failed'))
             or (status = 'failed' and failed_at > now() - interval '1 hour'))
        and coalesce(${REASON_SQL}, '') not in ${NOT_COUNTED}`,
  );
  const fs = f.rows[0]!;
  if (fs.attempts >= t.failureMinAttempts) {
    const reasons = await db.query<{ code: string; n: number }>(
      `select ${REASON_SQL} as code, count(*)::int as n from messages
        where created_at > now() - interval '26 hours' and status = 'failed' and failed_at > now() - interval '1 hour'
          and coalesce(${REASON_SQL}, '') not in ${NOT_COUNTED}
        group by 1 order by 2 desc limit 5`,
    );
    const c = failureSpikeCondition({ ...fs, reasons: reasons.rows }, t);
    if (c) conditions.push(c);
  }

  // Sending stopped.
  const live = await db.query<{ journeys: number; campaigns: number }>(
    `select (select count(*)::int from journeys where status = 'active') as journeys,
            (select count(*)::int from campaigns where status = 'running') as campaigns`,
  );
  const lv = live.rows[0]!;
  if (lv.journeys + lv.campaigns > 0) {
    const last = await db.query<{ sent_at: Date }>(
      `select sent_at from messages where created_at > now() - interval '30 days' and sent_at is not null
        order by id desc limit 1`,
    );
    const lastSentAt = last.rows[0]?.sent_at ?? null;
    if (!lastSentAt || now.getTime() - lastSentAt.getTime() >= t.stoppedHours * 3_600_000) {
      const prev = await db.query<{ n: number }>(
        `select count(*)::int as n from messages
          where created_at > now() - make_interval(hours => $1 + 8 * 24)
            and sent_at between now() - make_interval(hours => $1 + 7 * 24) and now() - make_interval(hours => $1)`,
        [t.stoppedHours],
      );
      const waiting = await db.query<{ n: number; oldest: Date | null }>(
        `select count(*)::int as n, min(coalesce(m.scheduled_at, m.created_at)) as oldest from messages m
          where m.created_at > now() - interval '14 days' and m.status = 'queued'
            and coalesce(m.scheduled_at, m.created_at) < now() - interval '30 minutes'
            and (m.campaign_id is null or exists (select 1 from campaigns c where c.id = m.campaign_id and c.status = 'running'))`,
      );
      const c = sendingStoppedCondition(
        {
          liveJourneys: lv.journeys,
          liveCampaigns: lv.campaigns,
          lastSentAt,
          sentPrev7d: prev.rows[0]!.n,
          waiting: waiting.rows[0]!.n,
          oldestWaitingAt: waiting.rows[0]!.oldest,
        },
        t,
        now,
      );
      if (c) conditions.push(c);
    }
  }

  // Broken connections.
  const broken = await db.query<{ what: BrokenConnection['what']; id: string; label: string | null; error: string | null }>(
    `select 'whatsapp' as what, id, coalesce(phone_e164, display_name) as label, config->>'last_error' as error
       from channel_accounts where channel = 'whatsapp' and status = 'error'
     union all
     select 'email', id, coalesce(email_domain::text, display_name), config->>'last_error'
       from channel_accounts where channel = 'email' and status = 'error'
     union all
     select 'sms', a.id, coalesce(a.sms_header, a.display_name), coalesce(a.config->>'last_error', 'provider_errors')
       from channel_accounts a where a.channel = 'sms' and a.status <> 'disconnected'
        and (a.status = 'error' or (
              (select count(*) from messages m where m.channel_account_id = a.id and m.created_at > now() - interval '1 day'
                  and m.status = 'failed' and m.failed_at > now() - interval '2 hours') >= 10
          and not exists (select 1 from messages m where m.channel_account_id = a.id and m.created_at > now() - interval '1 day'
                  and m.sent_at > now() - interval '2 hours')))
     union all
     select 'shopify', id, shop_domain::text, null from stores where status = 'error'
     union all
     select 'payment_gateway', id, provider, last_error from payment_gateways where status = 'error'
     union all
     select 'data_export', id, name, last_error from warehouse_exports where status = 'active' and consecutive_failures >= alert_after_failures`,
  );
  conditions.push(...connectionConditions(broken.rows.map((x) => ({ what: x.what, objectId: x.id, label: x.label, error: x.error }))));

  // WhatsApp numbers: restricted, quality, lowered limit (against the highest tier seen).
  const nums = await db.query<{ id: string; phone: string | null; status: string; quality: string | null; tier: string | null }>(
    `select id, phone_e164 as phone, status, quality_rating as quality, messaging_limit_tier as tier
       from channel_accounts where channel = 'whatsapp' and status in ('active', 'restricted')`,
  );
  const nextWatch: Record<string, { tier: string }> = {};
  const states: NumberState[] = [];
  for (const n of nums.rows) {
    const was = watch[n.id]?.tier ?? null;
    states.push({ accountId: n.id, phone: n.phone, status: n.status, quality: n.quality, tier: n.tier, baselineTier: was });
    const keep = tierRank(n.tier) > tierRank(was) ? n.tier : (was ?? n.tier);
    if (keep) nextWatch[n.id] = { tier: keep };
  }
  conditions.push(...numberConditions(states));

  // Templates that live journeys or campaigns use but Meta paused, disabled or rejected.
  const tpl = await db.query<{ id: string; name: string; status: string; reason: string | null; journeys: Array<{ id: string; name: string }>; campaigns: Array<{ id: string; name: string }> }>(
    `select t.id, t.name, t.status, t.rejection_reason as reason,
            coalesce((select jsonb_agg(distinct jsonb_build_object('id', j.id, 'name', j.name))
                        from journeys j join journey_versions v on v.id = j.active_version_id
                        cross join lateral jsonb_array_elements(coalesce(v.definition->'nodes', '[]')) n
                       where j.status = 'active' and n->'config'->>'template_id' = t.id::text), '[]') as journeys,
            coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name))
                        from campaigns c
                       where c.status in ('scheduled', 'running', 'pending_approval')
                         and t.id in (c.template_id, c.variant_template_id)), '[]') as campaigns
       from templates t where t.channel = 'whatsapp' and t.status in ('paused', 'disabled', 'rejected')`,
  );
  conditions.push(
    ...templateConditions(
      tpl.rows.map((x): BlockedTemplate => ({ templateId: x.id, name: x.name, status: x.status, reason: x.reason, journeys: x.journeys, campaigns: x.campaigns })),
    ),
  );

  // No updates from Meta while messages went out (real Meta numbers only).
  const silent = await db.query<{ id: string; phone: string | null; sent: number; last: Date | null }>(
    `select a.id, a.phone_e164 as phone,
            (select count(*)::int from messages m where m.channel_account_id = a.id
                and m.created_at > now() - make_interval(hours => $1 + 24)
                and m.sent_at between now() - make_interval(hours => $1) and now() - interval '15 minutes') as sent,
            (select max(e.received_at) from inbound_events e where e.provider = 'meta_whatsapp'
                and e.received_at > now() - interval '7 days'
                and e.external_account_id in (a.phone_number_id, a.waba_id)) as last
       from channel_accounts a where a.channel = 'whatsapp' and a.provider = 'meta_cloud' and a.status = 'active'`,
    [t.webhookSilenceHours],
  );
  conditions.push(
    ...webhookSilenceConditions(
      silent.rows.map((x) => ({ accountId: x.id, phone: x.phone, sent: x.sent, lastWebhookAt: x.last })),
      t,
      now,
    ),
  );

  // Campaigns the safety brake paused and nobody has resumed or cancelled yet.
  const braked = await db.query<{ id: string; name: string; brake: { reason: string; text: string; detail?: Record<string, unknown> } }>(
    `select id, name, brake from campaigns where status = 'paused' and brake is not null and not (brake ? 'resumedAt')`,
  );
  conditions.push(
    ...brakeConditions(
      braked.rows.map((x) => ({ campaignId: x.id, name: x.name, reason: x.brake.reason, text: x.brake.text, detail: x.brake.detail ?? {} })),
    ),
  );

  return { conditions, watch: nextWatch };
}

export interface HealthCheckSummary {
  conditions: number;
  opened: number;
  reopened: number;
  reminded: number;
  resolved: number;
  queued: number;
}

/** Evaluates every condition for one brand and opens, reminds or resolves its alerts. */
export async function runHealthCheck(pool: Pool, workspaceId: string, now = new Date()): Promise<HealthCheckSummary> {
  if (!isUuid(workspaceId)) throw new Error('runHealthCheck: workspaceId must be a uuid');
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    await ensureState(db, workspaceId);
    const st = await db.query<{ watch: Record<string, { tier?: string }>; check_requested_at: Date | null }>(
      `select watch, check_requested_at from health_check_state for update`,
    );
    const requestedAt = st.rows[0]?.check_requested_at ?? null;
    const { settings } = await readSettings(db);
    const { conditions, watch } = await collectConditions(db, settings, st.rows[0]?.watch ?? {}, now);

    const open = await db.query<{ id: string; kind: HealthAlertKind; object_key: string; severity: HealthSeverity; last_notified_at: Date; acknowledged_at: Date | null }>(
      `select id, kind, object_key, severity, last_notified_at, acknowledged_at from health_alerts where status = 'open'`,
    );
    const recent = await db.query<{ id: string; kind: HealthAlertKind; object_key: string; resolved_at: Date }>(
      `select distinct on (kind, object_key) id, kind, object_key, resolved_at from health_alerts
        where status = 'resolved' and resolved_at > now() - interval '2 hours' order by kind, object_key, resolved_at desc`,
    );
    const plan = reconcileAlerts(
      open.rows.map((a) => ({ id: a.id, kind: a.kind, objectKey: a.object_key, severity: a.severity, lastNotifiedAt: a.last_notified_at, acknowledgedAt: a.acknowledged_at })),
      conditions,
      { now, scope: HEALTH_ALERT_KINDS, recentlyResolved: recent.rows.map((r) => ({ id: r.id, kind: r.kind, objectKey: r.object_key, resolvedAt: r.resolved_at })) },
    );
    const sum: HealthCheckSummary = { conditions: conditions.length, opened: 0, reopened: 0, reminded: 0, resolved: 0, queued: 0 };
    const people = await recipients(db);
    for (const c of plan.open) {
      const r = await openAlert(db, workspaceId, c, settings, people);
      sum.opened += r.opened ? 1 : 0;
      sum.queued += r.queued;
    }
    for (const { id, condition } of plan.reopen) {
      const r = await db.query(
        `update health_alerts set status = 'open', resolved_at = null, severity = $2, details = $3, last_seen_at = now()
          where id = $1 and status = 'resolved'
            and not exists (select 1 from health_alerts o where o.status = 'open' and o.kind = $4 and o.object_key = $5)`,
        [id, condition.severity, condition.details, condition.kind, condition.objectKey],
      );
      sum.reopened += r.rowCount ?? 0;
    }
    for (const { id, condition } of plan.remind) {
      const r = await db.query<{ reminders: number }>(
        `update health_alerts set severity = $2, details = $3, last_seen_at = now(), last_notified_at = now(), reminders = reminders + 1
          where id = $1 and status = 'open' returning reminders`,
        [id, condition.severity, condition.details],
      );
      if (!r.rows[0]) continue;
      sum.reminded++;
      sum.queued += await notifyEvent(db, workspaceId, { id, kind: condition.kind, details: condition.details }, 'reminder', r.rows[0].reminders, settings, people);
    }
    for (const { id, condition } of plan.update)
      await db.query(`update health_alerts set severity = $2, details = $3, last_seen_at = now() where id = $1`, [id, condition.severity, condition.details]);
    for (const a of plan.resolve) {
      const r = await db.query<{ details: Record<string, unknown> }>(
        `update health_alerts set status = 'resolved', resolved_at = now() where id = $1 and status = 'open' returning details`,
        [a.id],
      );
      if (!r.rows[0]) continue;
      sum.resolved++;
      sum.queued += await notifyEvent(db, workspaceId, { id: a.id, kind: a.kind, details: r.rows[0].details }, 'resolved', 0, settings, people);
    }
    await db.query(
      `update health_check_state set watch = $1, last_checked_at = now(), last_error = null,
              check_requested_at = case when check_requested_at is not distinct from $2::timestamptz then null else check_requested_at end`,
      [watch, requestedAt],
    );
    return sum;
  });
}

/** Owners and admins (active members) get alerts. */
async function recipients(db: Queryable): Promise<string[]> {
  const r = await db.query<{ user_id: string }>(
    `select user_id from workspace_members where role::text in ('owner', 'admin') and status = 'active' order by role, created_at`,
  );
  return r.rows.map((x) => x.user_id);
}

async function openAlert(
  db: Queryable,
  workspaceId: string,
  c: HealthCondition,
  settings: AlertSettings,
  people: string[],
): Promise<{ id: string; opened: boolean; queued: number }> {
  const r = await db.query<{ id: string }>(
    `insert into health_alerts (workspace_id, kind, object_key, severity, details) values ($1, $2, $3, $4, $5)
     on conflict (workspace_id, kind, object_key) where status = 'open' do nothing returning id`,
    [workspaceId, c.kind, c.objectKey, c.severity, c.details],
  );
  if (r.rows[0]) {
    const queued = await notifyEvent(db, workspaceId, { id: r.rows[0].id, kind: c.kind, details: c.details }, 'opened', 0, settings, people);
    return { id: r.rows[0].id, opened: true, queued };
  }
  // Already open (another check got there first): refresh it and remind if the reminder is due.
  const u = await db.query<{ id: string; reminded: boolean; reminders: number }>(
    `with a as (select id, last_notified_at, acknowledged_at from health_alerts
                 where status = 'open' and kind = $1 and object_key = $2 for update)
     update health_alerts h set severity = $3, details = $4, last_seen_at = now(),
            last_notified_at = case when a.acknowledged_at is null and a.last_notified_at < now() - interval '24 hours' then now() else h.last_notified_at end,
            reminders = h.reminders + case when a.acknowledged_at is null and a.last_notified_at < now() - interval '24 hours' then 1 else 0 end
       from a where h.id = a.id
     returning h.id, (a.acknowledged_at is null and a.last_notified_at < now() - interval '24 hours') as reminded, h.reminders`,
    [c.kind, c.objectKey, c.severity, c.details],
  );
  const row = u.rows[0];
  if (!row) return { id: '', opened: false, queued: 0 };
  const queued = row.reminded
    ? await notifyEvent(db, workspaceId, { id: row.id, kind: c.kind, details: c.details }, 'reminder', row.reminders, settings, people)
    : 0;
  return { id: row.id, opened: false, queued };
}

/**
 * The in-app notification for every owner and admin, and the email, push and WhatsApp notices
 * (unless the kind is muted). Returns how many notices were queued.
 */
async function notifyEvent(
  db: Queryable,
  workspaceId: string,
  a: { id: string; kind: HealthAlertKind; details: Record<string, unknown> },
  event: HealthEvent,
  seq: number,
  settings: AlertSettings,
  people: string[],
): Promise<number> {
  if (people.length)
    await db.query(
      `insert into notifications (workspace_id, user_id, type, payload)
       select $1, u, 'health_alert', $3 from unnest($2::uuid[]) as u`,
      [workspaceId, people, { alert_id: a.id, kind: a.kind, event, details: a.details }],
    );
  if (settings.muted.includes(a.kind)) return 0;
  const rows: Array<{ channel: 'email' | 'push' | 'whatsapp'; user: string | null }> = [];
  for (const u of people) {
    if (settings.email) rows.push({ channel: 'email', user: u });
    if (settings.push) rows.push({ channel: 'push', user: u });
  }
  if (settings.whatsapp && settings.alertPhone) rows.push({ channel: 'whatsapp', user: null });
  if (!rows.length) return 0;
  const r = await db.query(
    `insert into health_alert_deliveries (workspace_id, alert_id, event, seq, channel, user_id)
     select $1, $2, $3, $4, x.channel, x.user_id from unnest($5::text[], $6::uuid[]) as x(channel, user_id)
     on conflict do nothing`,
    [workspaceId, a.id, event, seq, rows.map((x) => x.channel), rows.map((x) => x.user)],
  );
  return r.rowCount ?? 0;
}

// ---------------------------------------------------------------------------------------------
// Notices (worker)
// ---------------------------------------------------------------------------------------------

export interface HealthDeliveryClaim {
  id: string;
  alertId: string;
  kind: HealthAlertKind;
  event: HealthEvent;
  channel: 'email' | 'push' | 'whatsapp';
  userId: string | null;
  email: string | null;
  name: string | null;
  brandName: string;
  brandSlug: string;
  copy: AlertCopy;
}

export interface HealthDeliveryResult {
  id: string;
  status: 'sent' | 'skipped' | 'failed';
  reason?: string;
}

/** Takes up to `limit` notices to send (and ends ones a crashed worker left half-sent). */
export async function claimHealthDeliveries(pool: Pool, workspaceId: string, limit = 50): Promise<HealthDeliveryClaim[]> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    await db.query(
      `update health_alert_deliveries set status = 'failed', reason = 'interrupted'
        where status = 'sending' and claimed_at < now() - interval '10 minutes'`,
    );
    const r = await db.query<{
      id: string; alert_id: string; event: HealthEvent; channel: 'email' | 'push' | 'whatsapp'; user_id: string | null;
      kind: HealthAlertKind; details: Record<string, unknown>; email: string | null; name: string | null; brand: string; slug: string;
    }>(
      `with c as (select id from health_alert_deliveries where status = 'pending' order by created_at, id
                   limit $1 for update skip locked),
       u as (update health_alert_deliveries d set status = 'sending', claimed_at = now() from c where d.id = c.id
              returning d.id, d.alert_id, d.event, d.channel, d.user_id)
       select u.id, u.alert_id, u.event, u.channel, u.user_id, a.kind, a.details, us.email::text as email, us.name,
              w.name as brand, w.slug
         from u join health_alerts a on a.id = u.alert_id join workspaces w on w.id = a.workspace_id
         left join users us on us.id = u.user_id`,
      [Math.min(Math.max(limit, 1), 200)],
    );
    return r.rows.map((x) => ({
      id: x.id,
      alertId: x.alert_id,
      kind: x.kind,
      event: x.event,
      channel: x.channel,
      userId: x.user_id,
      email: x.email,
      name: x.name,
      brandName: x.brand,
      brandSlug: x.slug,
      copy: healthAlertCopy(x.kind, x.details, x.event),
    }));
  });
}

export async function recordHealthDeliveries(pool: Pool, workspaceId: string, results: HealthDeliveryResult[]): Promise<number> {
  if (!results.length) return 0;
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query(
      `update health_alert_deliveries d set status = x.status, reason = left(nullif(x.reason, ''), 120),
              sent_at = case when x.status = 'sent' then now() end
         from jsonb_to_recordset($1::jsonb) as x(id uuid, status text, reason text)
        where d.id = x.id and d.status = 'sending' and x.status in ('sent', 'skipped', 'failed')`,
      [JSON.stringify(results)],
    );
    return r.rowCount ?? 0;
  });
}

export type HealthWhatsAppTarget =
  | { ok: true; phone: string; accountId: string; provider: string; templateName: string; language: string; bodyVariable: boolean }
  | { ok: false; reason: string };

/**
 * Where a WhatsApp alert goes and how: the alert phone, the chosen utility template (still
 * approved and still fitting) and a connected number to send from. Otherwise why it is skipped.
 */
export async function healthWhatsAppTarget(pool: Pool, workspaceId: string): Promise<HealthWhatsAppTarget> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const { settings } = await readSettings(db);
    if (!settings.whatsapp) return { ok: false, reason: 'whatsapp_alerts_off' };
    if (!settings.alertPhone) return { ok: false, reason: 'no_alert_phone' };
    if (!settings.alertTemplateId) return { ok: false, reason: 'no_utility_template' };
    const t = await approvedTemplate(db, settings.alertTemplateId);
    if (!t?.approved) return { ok: false, reason: 'template_not_approved' };
    const fit = alertTemplateFit(t.approved.draft);
    if (!fit.ok) return { ok: false, reason: 'template_does_not_fit' };
    const acc = await db.query<{ id: string; provider: string }>(
      `select id, provider from channel_accounts where channel = 'whatsapp' and status = 'active'
        order by (id = $1) desc, created_at limit 1`,
      [t.approved.channelAccountId],
    );
    const a = acc.rows[0];
    if (!a) return { ok: false, reason: 'no_connected_number' };
    return {
      ok: true,
      phone: settings.alertPhone,
      accountId: a.id,
      provider: a.provider,
      templateName: t.approved.name,
      language: t.approved.language,
      bodyVariable: fit.bodyVariable,
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Safety brake
// ---------------------------------------------------------------------------------------------

export interface BrakeCheck {
  tripped: boolean;
  campaignId?: string;
  reason?: BrakeReason;
  text?: string;
}

/**
 * Called by the sender after a batch: reads the latest attempts of the run and, when a warning
 * sign shows up, pauses the campaign ("paused by the safety brake"), records why with the
 * numbers, and alerts owners and admins. Never resumes anything.
 */
export async function checkCampaignBrake(pool: Pool, workspaceId: string, runId: string): Promise<BrakeCheck> {
  if (!isUuid(runId) || !isUuid(workspaceId)) return { tripped: false };
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const c = await db.query<{ campaign_id: string; name: string; status: string; resumed_at: Date | null; started_at: Date | null; channel: string; account_status: string | null; quality: string | null }>(
      `select c.id as campaign_id, c.name, c.status, c.brake_resumed_at as resumed_at, r.started_at, c.channel::text as channel,
              a.status as account_status, a.quality_rating as quality
         from campaign_runs r join campaigns c on c.id = r.campaign_id
         left join channel_accounts a on a.id = c.channel_account_id
        where r.id = $1`,
      [runId],
    );
    const run = c.rows[0];
    if (!run || run.status !== 'running') return { tripped: false };
    const { settings } = await readSettings(db);
    const b = settings.brake;
    if (!b.enabled) return { tripped: false };
    const since = run.resumed_at;
    const w = await db.query<{ attempts: number; failed: number; blocked: number; spam: number }>(
      `with a as (
         select status, ${REASON_SQL} as code from messages
          where campaign_run_id = $1 and status in ('sent', 'delivered', 'read', 'failed')
            and ($2::timestamptz is null or updated_at >= $2)
          order by updated_at desc limit $3)
       select count(*) filter (where code not in ${NOT_COUNTED} or status <> 'failed')::int as attempts,
              count(*) filter (where status = 'failed' and code not in ${NOT_COUNTED})::int as failed,
              count(*) filter (where status = 'failed' and code in ('131050', 'not_opted_in'))::int as blocked,
              count(*) filter (where status = 'failed' and code in ('131048', '368', 'quality_paused'))::int as spam
         from a`,
      [runId, since, b.window],
    );
    const reach = await db.query<{ reached: number; opt_outs: number }>(
      `with r as (select distinct contact_id from messages where campaign_run_id = $1 and status in ('sent', 'delivered', 'read')
                    and contact_id is not null and ($2::timestamptz is null or updated_at >= $2))
       select (select count(*)::int from r) as reached,
              (select count(distinct e.contact_id)::int from consent_events e join r on r.contact_id = e.contact_id
                where e.action = 'withdraw' and e.purpose = 'marketing' and e.channel::text = $3
                  and e.occurred_at >= greatest(coalesce($2::timestamptz, '-infinity'), coalesce($4::timestamptz, '-infinity'))) as opt_outs`,
      [runId, since, run.channel, run.started_at],
    );
    const s = w.rows[0]!;
    const stats: BrakeStats = {
      attempts: s.attempts,
      failed: s.failed,
      blocked: s.blocked,
      spamLimited: s.spam,
      reached: reach.rows[0]!.reached,
      optOuts: reach.rows[0]!.opt_outs,
      quality: run.channel === 'whatsapp' ? run.quality : null,
      accountStatus: run.account_status,
    };
    const d: BrakeDecision = evaluateBrake(stats, b);
    if (!d.trip) return { tripped: false };
    const brake = { reason: d.reason, text: d.text, detail: d.detail, trippedAt: new Date().toISOString(), runId };
    const p = await db.query(
      `update campaigns set status = 'paused', status_reason = $2, brake = $3, updated_at = now() where id = $1 and status = 'running'`,
      [run.campaign_id, `Paused by the safety brake: ${d.text}`.slice(0, 300), brake],
    );
    if (!p.rowCount) return { tripped: false };
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, action, target_type, target_id, after)
       values ($1, 'system', 'campaign.safety_brake', 'campaigns', $2, $3)`,
      [workspaceId, run.campaign_id, { name: run.name, ...brake, stats }],
    );
    const people = await recipients(db);
    await openAlert(
      db,
      workspaceId,
      {
        kind: 'safety_brake',
        objectKey: `campaign:${run.campaign_id}`,
        severity: 'danger',
        details: { campaignId: run.campaign_id, name: run.name, reason: d.reason, text: d.text, ...d.detail },
      },
      settings,
      people,
    );
    return { tripped: true, campaignId: run.campaign_id, reason: d.reason, text: d.text };
  });
}

export interface CampaignBrakeView {
  reason: BrakeReason;
  text: string;
  detail: Record<string, unknown>;
  trippedAt: string;
  /** Still paused by the brake (not resumed or cancelled). */
  active: boolean;
  resumedAt: string | null;
  resumedBy: string | null;
  canResume: boolean;
}

export async function campaignBrake(pool: Pool, actor: Actor, campaignId: string): Promise<CampaignBrakeView | null> {
  assertCan(actor.role, 'campaigns.read');
  if (!isUuid(campaignId)) return null;
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ status: string; brake: Record<string, unknown> | null; by: string | null }>(
      `select c.status, c.brake, u.email::text as by from campaigns c
         left join users u on u.id::text = c.brake->>'resumedBy' where c.id = $1`,
      [campaignId],
    );
    const row = r.rows[0];
    if (!row?.brake) return null;
    const b = row.brake;
    const resumedAt = typeof b.resumedAt === 'string' ? b.resumedAt : null;
    const active = row.status === 'paused' && !resumedAt;
    return {
      reason: b.reason as BrakeReason,
      text: String(b.text ?? ''),
      detail: (b.detail as Record<string, unknown>) ?? {},
      trippedAt: String(b.trippedAt ?? ''),
      active,
      resumedAt,
      resumedBy: row.by,
      canResume: active && canResumeBraked(actor.role),
    };
  });
}

/**
 * Owners and admins resume a campaign the brake paused, after confirming. From now on only new
 * attempts count for the brake; the alert closes with a "back to normal" note.
 */
export async function resumeBrakedCampaign(pool: Pool, actor: Actor, campaignId: string, opts: { confirm: boolean }): Promise<void> {
  if (!canResumeBraked(actor.role)) throw new HealthAlertError('forbidden', 'Only an owner or admin can resume a campaign the safety brake paused.');
  if (!isUuid(campaignId)) throw new HealthAlertError('not_found', 'Campaign not found.');
  if (!opts.confirm) throw new HealthAlertError('invalid', 'Tick the box to confirm you checked the reason, then resume.');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ status: string; brake: Record<string, unknown> | null; name: string }>(
      `select status, brake, name from campaigns where id = $1 for update`,
      [campaignId],
    );
    const c = r.rows[0];
    if (!c) throw new HealthAlertError('not_found', 'Campaign not found.');
    if (c.status !== 'paused' || !c.brake || 'resumedAt' in c.brake)
      throw new HealthAlertError('locked', 'This campaign is not paused by the safety brake.');
    await db.query(
      `update campaigns set status = 'running', status_reason = null, brake_resumed_at = now(), updated_at = now(),
              brake = brake || jsonb_build_object('resumedAt', now(), 'resumedBy', $2::text)
        where id = $1`,
      [campaignId, actor.userId],
    );
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, action, target_type, target_id, after)
       values ($1, 'user', $2, 'campaign.brake_resumed', 'campaigns', $3, $4)`,
      [actor.workspaceId, actor.userId, campaignId, { name: c.name, reason: c.brake.reason }],
    );
    const a = await db.query<{ id: string; details: Record<string, unknown> }>(
      `update health_alerts set status = 'resolved', resolved_at = now()
        where status = 'open' and kind = 'safety_brake' and object_key = $1 returning id, details`,
      [`campaign:${campaignId}`],
    );
    if (a.rows[0]) {
      const { settings } = await readSettings(db);
      await notifyEvent(db, actor.workspaceId, { id: a.rows[0].id, kind: 'safety_brake', details: a.rows[0].details }, 'resolved', 0, settings, await recipients(db));
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Console (staff, read-only)
// ---------------------------------------------------------------------------------------------

export interface StaffAlertBrand {
  workspaceId: string;
  name: string;
  slug: string;
  status: string;
  owner: string | null;
  danger: number;
  open: number;
  oldest: string;
  lastCheckedAt: string | null;
  alerts: Array<{
    id: string;
    kind: HealthAlertKind;
    severity: HealthSeverity;
    openedAt: string;
    lastSeenAt: string;
    reminders: number;
    acknowledged: boolean;
    details: Record<string, unknown>;
    title: string;
  }>;
}

/** Brands with open alerts, most serious first (every staff level; sales see their brands). */
export async function staffOpenHealthAlerts(pool: Pool, userId: string): Promise<StaffAlertBrand[]> {
  const rows = await withUser(pool, userId, async (db) => {
    const r = await db.query<{ v: Array<Omit<StaffAlertBrand, 'alerts'> & { alerts: Array<Omit<StaffAlertBrand['alerts'][number], 'title'>> }> }>(
      'select app.ha_console($1) as v',
      [userId],
    );
    return r.rows[0]!.v;
  });
  return rows.map((b) => ({
    ...b,
    alerts: b.alerts
      .filter((a) => isHealthAlertKind(a.kind))
      .map((a) => ({ ...a, title: healthAlertCopy(a.kind, a.details).title })),
  }));
}


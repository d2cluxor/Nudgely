import { assertCan, type WorkspaceRole } from '@nudgely/core';
import { STAFF_LEVELS, StaffError, listStaff, removeStaff, setStaff, type StaffLevel } from './staff';
import { changeMemberRole, removeMember } from './workspaces';
import { withRole, withUser, withWorkspace, type Pool } from './with-workspace';

/**
 * Security programme for ISO 27001 / SOC 2 (migration 078, BUILD-PLAN C11).
 *
 * Console (owner and developer staff): recurring compliance tasks with evidence, staff access
 * reviews, the security incident register, retention runs and evidence export. Platform tables are
 * reached only through SECURITY DEFINER functions that check the caller's staff level.
 *
 * Brands: an owner or admin reviews their own team (tenant tables, RLS).
 */

export class SecurityProgramError extends Error {
  constructor(
    public readonly code: 'forbidden' | 'not_found' | 'invalid' | 'undecided' | 'open_review',
    message: string,
  ) {
    super(message);
    this.name = 'SecurityProgramError';
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function mapError(err: unknown): never {
  const { code, message } = err as { code?: string; message?: string };
  if (code === '42501' && message === 'not allowed') throw new SecurityProgramError('forbidden', 'You do not have access to that.');
  if (code === 'P0002') throw new SecurityProgramError('not_found', 'Not found.');
  if (code === '23514' || code === '22P02' || code === '22007' || code === '22008')
    throw new SecurityProgramError('invalid', 'Some details are missing or not valid. Check the form and try again.');
  throw err;
}

async function call<T>(pool: Pool, userId: string, sql: string, params: unknown[]): Promise<T> {
  try {
    return await withUser(pool, userId, async (db) => {
      const r = await db.query<{ v: T }>(`select ${sql} as v`, [userId, ...params]);
      return r.rows[0]!.v;
    });
  } catch (err) {
    mapError(err);
  }
}

function text(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

// ---------------------------------------------------------------------------
// Overview and tasks
// ---------------------------------------------------------------------------

export interface ComplianceTask {
  key: string;
  title: string;
  description: string;
  everyDays: number;
  frameworks: string;
  lastDone: string | null; // yyyy-mm-dd
  lastBy: string | null;
  lastNotes: string | null;
  lastEvidenceUrl: string | null;
  dueOn: string; // yyyy-mm-dd
}

export interface SecurityOverview {
  staff: number;
  staffWithTwoFactor: number;
  tasks: ComplianceTask[];
  openIncidents: number;
  /** CERT-In reportable incidents not reported within 6 hours. */
  certInOverdue: number;
  lastRetention: { at: string; finishedAt: string | null; removed: Record<string, number>; error: string | null } | null;
  openStaffReview: string | null;
  lastStaffReview: string | null;
}

export type TaskState = 'overdue' | 'due_soon' | 'ok';

/** Overdue on or after the due date; due soon within 14 days (or a tenth of the cycle). */
export function taskState(dueOn: string, today: string): TaskState {
  if (dueOn <= today) return 'overdue';
  const days = (Date.parse(`${dueOn}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000;
  return days <= 14 ? 'due_soon' : 'ok';
}

export function securityOverview(pool: Pool, userId: string): Promise<SecurityOverview> {
  return call(pool, userId, 'app.sec_overview($1)', []);
}

export interface TaskRun {
  id: string;
  taskKey: string;
  title: string;
  doneOn: string;
  by: string;
  notes: string;
  evidenceUrl: string | null;
  at: string;
}

export async function recordTaskDone(
  pool: Pool,
  userId: string,
  input: { key?: unknown; doneOn?: unknown; notes?: unknown; evidenceUrl?: unknown },
  today = new Date().toISOString().slice(0, 10),
): Promise<string> {
  const key = text(input.key, 40);
  const doneOn = text(input.doneOn, 10) || today;
  const notes = text(input.notes, 4000);
  const url = text(input.evidenceUrl, 500);
  if (!/^[a-z0-9_]{2,40}$/.test(key)) throw new SecurityProgramError('not_found', 'Unknown task.');
  if (!DATE_RE.test(doneOn) || doneOn > today || doneOn < '2020-01-01')
    throw new SecurityProgramError('invalid', 'Pick the date it was done (not in the future).');
  if (notes.length < 3) throw new SecurityProgramError('invalid', 'Write what was done and what you found.');
  if (url && !/^https:\/\/\S+$/.test(url))
    throw new SecurityProgramError('invalid', 'The evidence link must start with https://.');
  return call(pool, userId, 'app.sec_task_done($1, $2, $3::date, $4, $5)', [key, doneOn, notes, url || null]);
}

export function taskHistory(pool: Pool, userId: string, key: string | null, limit = 100): Promise<TaskRun[]> {
  return call(pool, userId, 'app.sec_task_history($1, $2, $3)', [key, limit]);
}

// ---------------------------------------------------------------------------
// Staff access reviews
// ---------------------------------------------------------------------------

export type AccessDecision = 'keep' | 'remove' | 'change';
export const ACCESS_DECISIONS: AccessDecision[] = ['keep', 'remove', 'change'];

export interface StaffReviewItem {
  adminUserId: string;
  email: string;
  level: StaffLevel;
  twoFactor: boolean;
  lastSignIn: string | null;
  decision: AccessDecision | null;
  newLevel: StaffLevel | null;
  note: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
  me: boolean;
}

export interface StaffReview {
  id: string;
  startedAt: string;
  startedBy: string;
  completedAt: string | null;
  completedBy: string | null;
  notes: string | null;
  items: StaffReviewItem[];
}

export interface StaffReviewSummary {
  id: string;
  startedAt: string;
  completedAt: string | null;
  people: number;
  removed: number;
  changed: number;
}

/** Starts a review (or returns the open one). Owner staff only. */
export function startStaffReview(pool: Pool, userId: string): Promise<string> {
  return call(pool, userId, 'app.sec_staff_review_start($1)', []);
}

/** The given review, or the open one, or the latest. */
export function staffReview(pool: Pool, userId: string, reviewId?: string): Promise<StaffReview | null> {
  if (reviewId && !UUID_RE.test(reviewId)) return Promise.resolve(null);
  return call(pool, userId, 'app.sec_staff_review($1, $2)', [reviewId ?? null]);
}

export function staffReviews(pool: Pool, userId: string): Promise<StaffReviewSummary[]> {
  return call(pool, userId, 'app.sec_staff_reviews($1)', []);
}

/**
 * Records a decision and applies it straight away: "remove" takes away console access, "change"
 * sets the new level. Both use the normal staff functions, so their rules still hold (for example
 * you cannot change your own level).
 */
export async function decideStaffAccess(
  pool: Pool,
  userId: string,
  input: { reviewId?: unknown; adminUserId?: unknown; decision?: unknown; newLevel?: unknown; note?: unknown },
): Promise<void> {
  const reviewId = text(input.reviewId, 40);
  const adminUserId = text(input.adminUserId, 40);
  const decision = text(input.decision, 10) as AccessDecision;
  const newLevel = decision === 'change' ? (text(input.newLevel, 20) as StaffLevel) : null;
  const note = text(input.note, 1000);
  if (!UUID_RE.test(reviewId) || !UUID_RE.test(adminUserId)) throw new SecurityProgramError('not_found', 'Not found.');
  if (!ACCESS_DECISIONS.includes(decision)) throw new SecurityProgramError('invalid', 'Choose keep, remove or change.');
  if (decision === 'change' && !STAFF_LEVELS.includes(newLevel!))
    throw new SecurityProgramError('invalid', 'Choose the new level.');
  if (decision !== 'keep' && note.length < 3)
    throw new SecurityProgramError('invalid', 'Write a short reason for removing or changing access.');

  const review = await staffReview(pool, userId, reviewId);
  const item = review?.items.find((i) => i.adminUserId === adminUserId);
  if (!review || review.completedAt || !item) throw new SecurityProgramError('not_found', 'That review is not open.');
  if (item.me && decision !== 'keep')
    throw new SecurityProgramError('forbidden', 'You cannot remove or change your own access. Ask another owner.');
  if (decision === 'change' && newLevel === item.level)
    throw new SecurityProgramError('invalid', 'That is already their level. Choose keep instead.');

  // Someone removed on the team page after the review started: "remove" just records it, and
  // "change" must not quietly bring them back.
  const stillStaff = (await listStaff(pool, userId)).some((x) => x.id === adminUserId);
  if (decision === 'change' && !stillStaff)
    throw new SecurityProgramError('invalid', 'That person no longer has console access. Choose remove.');
  try {
    if (decision === 'remove' && stillStaff && !(await removeStaff(pool, userId, adminUserId)))
      throw new SecurityProgramError('invalid', 'Could not remove that person. They may be the last owner.');
    if (decision === 'change') await setStaff(pool, userId, item.email, newLevel!);
  } catch (err) {
    if (err instanceof StaffError) throw new SecurityProgramError('forbidden', err.message);
    throw err;
  }
  const ok = await call<boolean>(pool, userId, 'app.sec_staff_review_decide($1, $2, $3, $4, $5, $6)', [
    reviewId,
    adminUserId,
    decision,
    newLevel,
    note,
  ]);
  if (!ok) throw new SecurityProgramError('not_found', 'That review is not open.');
}

export async function completeStaffReview(pool: Pool, userId: string, reviewId: string, notes: string): Promise<void> {
  if (!UUID_RE.test(reviewId)) throw new SecurityProgramError('not_found', 'Not found.');
  const r = await call<'ok' | 'not_found' | 'undecided'>(pool, userId, 'app.sec_staff_review_complete($1, $2, $3)', [
    reviewId,
    notes.trim().slice(0, 4000),
  ]);
  if (r === 'not_found') throw new SecurityProgramError('not_found', 'That review is not open.');
  if (r === 'undecided') throw new SecurityProgramError('undecided', 'Decide keep, remove or change for everyone first.');
}

// ---------------------------------------------------------------------------
// Incidents
// ---------------------------------------------------------------------------

export const INCIDENT_SEVERITIES = ['sev1', 'sev2', 'sev3', 'sev4'] as const;
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];
export const INCIDENT_STATUSES = ['open', 'contained', 'resolved', 'closed'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export const SEVERITY_INFO: Record<IncidentSeverity, { label: string; description: string }> = {
  sev1: { label: 'Critical', description: 'Customer data exposed or the service is down for everyone.' },
  sev2: { label: 'High', description: 'A real attack or leak risk, or a major feature down for many brands.' },
  sev3: { label: 'Medium', description: 'Limited impact, contained quickly, no data known to be exposed.' },
  sev4: { label: 'Low', description: 'A near miss or a weakness found before anyone used it.' },
};

export interface SecurityIncident {
  id: string;
  ref: string;
  title: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  detectedAt: string;
  summary: string;
  personalData: boolean;
  certInReportable: boolean;
  certInReportedAt: string | null;
  certInDueAt: string | null;
  dpdpNotifiedAt: string | null;
  brandsAffected: number | null;
  rootCause: string | null;
  actions: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  reportedBy: string;
  updates?: { at: string; status: IncidentStatus | null; note: string; by: string }[];
}

export interface IncidentInput {
  title?: unknown;
  severity?: unknown;
  status?: unknown;
  detectedAt?: unknown;
  summary?: unknown;
  personalData?: unknown;
  certInReportable?: unknown;
  certInReportedAt?: unknown;
  dpdpNotifiedAt?: unknown;
  brandsAffected?: unknown;
  rootCause?: unknown;
  actions?: unknown;
}

function isoOrNull(v: unknown, label: string, now: number): string | null {
  const s = text(v, 40);
  if (!s) return null;
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new SecurityProgramError('invalid', `${label} is not a valid date and time.`);
  if (t > now + 5 * 60_000) throw new SecurityProgramError('invalid', `${label} cannot be in the future.`);
  return new Date(t).toISOString();
}

const bool = (v: unknown) => v === true || v === 'true' || v === 'on' || v === '1';

/** Checks and normalises an incident form. Exported for tests. */
export function cleanIncident(input: IncidentInput, now = Date.now()) {
  const title = text(input.title, 200);
  const summary = text(input.summary, 4000);
  const severity = text(input.severity, 10) as IncidentSeverity;
  const status = (text(input.status, 20) || 'open') as IncidentStatus;
  if (title.length < 3) throw new SecurityProgramError('invalid', 'Give the incident a short title.');
  if (summary.length < 3) throw new SecurityProgramError('invalid', 'Describe what happened.');
  if (!INCIDENT_SEVERITIES.includes(severity)) throw new SecurityProgramError('invalid', 'Choose a severity.');
  if (!INCIDENT_STATUSES.includes(status)) throw new SecurityProgramError('invalid', 'Choose a status.');
  const detectedAt = isoOrNull(input.detectedAt, 'Detected at', now);
  if (!detectedAt) throw new SecurityProgramError('invalid', 'Enter when the incident was detected.');
  const certInReportedAt = isoOrNull(input.certInReportedAt, 'Reported to CERT-In at', now);
  const dpdpNotifiedAt = isoOrNull(input.dpdpNotifiedAt, 'DPDP notice sent at', now);
  for (const [at, label] of [
    [certInReportedAt, 'Reported to CERT-In at'],
    [dpdpNotifiedAt, 'DPDP notice sent at'],
  ] as const)
    if (at && at < detectedAt) throw new SecurityProgramError('invalid', `${label} cannot be before it was detected.`);
  const rawBrands = text(String(input.brandsAffected ?? ''), 10);
  const brandsAffected = rawBrands === '' ? null : Number(rawBrands);
  if (brandsAffected !== null && (!Number.isInteger(brandsAffected) || brandsAffected < 0 || brandsAffected > 1_000_000))
    throw new SecurityProgramError('invalid', 'Brands affected must be a whole number.');
  const rootCause = text(input.rootCause, 4000);
  if (status === 'closed' && rootCause.length < 3)
    throw new SecurityProgramError('invalid', 'Write the root cause before closing the incident.');
  return {
    title,
    severity,
    status,
    detectedAt,
    summary,
    personalData: bool(input.personalData),
    certInReportable: bool(input.certInReportable),
    certInReportedAt,
    dpdpNotifiedAt,
    brandsAffected,
    rootCause,
    actions: text(input.actions, 4000),
  };
}

export function saveIncident(pool: Pool, userId: string, id: string | null, input: IncidentInput): Promise<string> {
  if (id !== null && !UUID_RE.test(id)) throw new SecurityProgramError('not_found', 'Not found.');
  return call(pool, userId, 'app.sec_incident_save($1, $2, $3)', [id, JSON.stringify(cleanIncident(input))]);
}

export async function addIncidentNote(pool: Pool, userId: string, id: string, note: string): Promise<void> {
  const n = note.trim().slice(0, 4000);
  if (!UUID_RE.test(id)) throw new SecurityProgramError('not_found', 'Not found.');
  if (!n) throw new SecurityProgramError('invalid', 'Write the update first.');
  if (!(await call<boolean>(pool, userId, 'app.sec_incident_note($1, $2, $3)', [id, n])))
    throw new SecurityProgramError('not_found', 'Not found.');
}

export function listIncidents(pool: Pool, userId: string): Promise<SecurityIncident[]> {
  return call(pool, userId, 'app.sec_incidents($1, null)', []);
}

export function getIncident(pool: Pool, userId: string, id: string): Promise<SecurityIncident | null> {
  if (!UUID_RE.test(id)) return Promise.resolve(null);
  return call(pool, userId, 'app.sec_incidents($1, $2)', [id]);
}

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

export interface RetentionRun {
  id: string;
  at: string;
  finishedAt: string | null;
  removed: Record<string, number>;
  error: string | null;
}

export function retentionRuns(pool: Pool, userId: string, limit = 60): Promise<RetentionRun[]> {
  return call(pool, userId, 'app.sec_retention_runs($1, $2)', [limit]);
}

/** Worker: deletes expired data (doc 10 §17 fixed limits) and records the run. A failed run
 * removes nothing and returns `{ error }`. */
export function runRetention(pool: Pool, batch = 5000): Promise<Record<string, number> & { error?: string }> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ v: Record<string, number> & { error?: string } }>('select app.sec_retention_run($1) as v', [batch]);
    return r.rows[0]!.v;
  });
}

/** What the nightly clean-up removes, for the console and the public Security page. */
export const RETENTION_RULES: { data: string; keptFor: string }[] = [
  { data: 'Raw webhook payloads from Meta, Shopify and others', keptFor: '7 days after processing (30 days if processing failed)' },
  { data: 'Webhook duplicate-check keys', keptFor: '30 days' },
  { data: 'Webhooks we could not match to a brand', keptFor: '7 days' },
  { data: 'Finished deliveries to your own webhook endpoints', keptFor: '30 days' },
  { data: 'Failed deliveries kept for replay', keptFor: 'Until their replay window ends' },
  { data: 'Expired sign-in sessions', keptFor: '7 days after they expire' },
  { data: 'Used or expired email codes and links', keptFor: '1 day after they expire' },
  { data: 'Phone app sign-ins and pairing codes', keptFor: 'Until they expire' },
];

// ---------------------------------------------------------------------------
// Evidence export
// ---------------------------------------------------------------------------

export const EVIDENCE_KINDS = ['tasks', 'access_reviews', 'incidents', 'findings', 'retention', 'staff', 'console_audit'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export const EVIDENCE_INFO: Record<EvidenceKind, { label: string; description: string }> = {
  tasks: { label: 'Compliance tasks done', description: 'Every recurring task marked done, with notes and links.' },
  access_reviews: { label: 'Staff access reviews', description: 'Each person reviewed and the decision taken.' },
  incidents: { label: 'Security incidents', description: 'The incident register with CERT-In and DPDP dates.' },
  findings: { label: 'Audit findings', description: 'Every finding, its owner, due date, fix and status.' },
  retention: { label: 'Data clean-up runs', description: 'Each nightly run and how many rows it removed.' },
  staff: { label: 'Current staff list', description: 'Who has console access today, two-step sign-in and last sign-in.' },
  console_audit: { label: 'Console audit log', description: 'Every action Nudgely staff took in the console.' },
};

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  // Spreadsheet formula injection: a cell starting with these is read as a formula.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Column order of each export (the database returns keys in its own order). */
export const EVIDENCE_COLUMNS: Record<EvidenceKind, string[]> = {
  tasks: ['task', 'done_on', 'by', 'notes', 'evidence_url', 'recorded_at'],
  access_reviews: ['review_started', 'review_completed', 'person', 'level', 'two_factor', 'last_sign_in', 'decision', 'new_level', 'note', 'decided_at', 'decided_by'],
  incidents: ['ref', 'title', 'severity', 'status', 'detected_at', 'personal_data', 'cert_in_reportable', 'cert_in_reported_at', 'dpdp_notified_at', 'brands_affected', 'root_cause', 'actions', 'closed_at'],
  findings: ['ref', 'title', 'source', 'source_ref', 'control', 'severity', 'status', 'owner', 'due_on', 'created_at', 'closed_at', 'remediation', 'risk_acceptance', 'evidence_url'],
  retention: ['started_at', 'finished_at', 'removed', 'error'],
  staff: ['email', 'level', 'since', 'two_factor', 'last_sign_in'],
  console_audit: ['at', 'staff', 'action', 'target_type', 'target_id', 'workspace_id', 'reason'],
};

/** Rows to CSV; the header is `columns` or the first row's keys. Exported for tests. */
export function toCsv(rows: Record<string, unknown>[], columns?: string[]): string {
  if (!rows.length) return columns ? columns.join(',') + '\n' : 'no rows\n';
  const cols = columns ?? Object.keys(rows[0]!);
  return [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\n') + '\n';
}

/** Owner staff only; every export is written to the console audit log. */
export async function exportEvidence(
  pool: Pool,
  userId: string,
  kind: string,
  from: string,
  to: string,
): Promise<{ filename: string; csv: string; rows: number }> {
  if (!(EVIDENCE_KINDS as readonly string[]).includes(kind)) throw new SecurityProgramError('not_found', 'Unknown export.');
  if (!DATE_RE.test(from) || !DATE_RE.test(to) || from > to) throw new SecurityProgramError('invalid', 'Choose a valid date range.');
  const rows =
    kind === 'findings'
      ? await call<Record<string, unknown>[]>(pool, userId, 'app.sec_findings_export($1, $2::date, $3::date)', [from, to])
      : await call<Record<string, unknown>[]>(pool, userId, 'app.sec_export($1, $2, $3::date, $4::date)', [kind, from, to]);
  return { filename: `nudgely-${kind.replace(/_/g, '-')}-${from}-to-${to}.csv`, csv: toCsv(rows, EVIDENCE_COLUMNS[kind as EvidenceKind]), rows: rows.length };
}

// ---------------------------------------------------------------------------
// Brand team access reviews (tenant)
// ---------------------------------------------------------------------------

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });

export interface TeamReviewItem {
  userId: string;
  email: string;
  role: WorkspaceRole;
  twoFactor: boolean;
  lastSignIn: string | null;
  decision: AccessDecision | null;
  newRole: WorkspaceRole | null;
  note: string | null;
  decidedAt: string | null;
  me: boolean;
}

export interface TeamReview {
  id: string;
  startedAt: string;
  completedAt: string | null;
  notes: string | null;
  items: TeamReviewItem[];
}

export const TEAM_REVIEW_EVERY_DAYS = 91;

export interface TeamReviewState {
  open: TeamReview | null;
  lastCompletedAt: string | null;
  history: { id: string; startedAt: string; completedAt: string | null; people: number; removed: number; changed: number }[];
}

export async function teamReviewState(pool: Pool, actor: Actor): Promise<TeamReviewState> {
  assertCan(actor.role, 'members.manage');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const reviews = await db.query<{ id: string; started_at: Date; completed_at: Date | null; notes: string | null; people: number; removed: number; changed: number }>(
      `select r.id, r.started_at, r.completed_at, r.notes,
              (select count(*)::int from workspace_access_review_items i where i.review_id = r.id) as people,
              (select count(*)::int from workspace_access_review_items i where i.review_id = r.id and i.decision = 'remove') as removed,
              (select count(*)::int from workspace_access_review_items i where i.review_id = r.id and i.decision = 'change') as changed
         from workspace_access_reviews r order by r.started_at desc limit 20`,
    );
    const openRow = reviews.rows.find((r) => !r.completed_at) ?? null;
    let open: TeamReview | null = null;
    if (openRow) {
      const items = await db.query<{ user_id: string; email: string; role: WorkspaceRole; two_factor: boolean; last_sign_in: Date | null; decision: AccessDecision | null; new_role: WorkspaceRole | null; note: string | null; decided_at: Date | null }>(
        `select user_id, email, role, two_factor, last_sign_in, decision, new_role, note, decided_at
           from workspace_access_review_items where review_id = $1
          order by array_position(array['owner','admin','marketer','analyst','support','developer'], role), email`,
        [openRow.id],
      );
      open = {
        id: openRow.id,
        startedAt: openRow.started_at.toISOString(),
        completedAt: null,
        notes: openRow.notes,
        items: items.rows.map((i) => ({
          userId: i.user_id,
          email: i.email,
          role: i.role,
          twoFactor: i.two_factor,
          lastSignIn: i.last_sign_in?.toISOString() ?? null,
          decision: i.decision,
          newRole: i.new_role,
          note: i.note,
          decidedAt: i.decided_at?.toISOString() ?? null,
          me: i.user_id === actor.userId,
        })),
      };
    }
    const done = reviews.rows.find((r) => r.completed_at);
    return {
      open,
      lastCompletedAt: done?.completed_at?.toISOString() ?? null,
      history: reviews.rows.map((r) => ({
        id: r.id,
        startedAt: r.started_at.toISOString(),
        completedAt: r.completed_at?.toISOString() ?? null,
        people: r.people,
        removed: r.removed,
        changed: r.changed,
      })),
    };
  });
}

/** Starts a review of the brand's active members (or returns the open one). Owner or admin. */
export async function startTeamReview(pool: Pool, actor: Actor): Promise<string> {
  assertCan(actor.role, 'members.manage');
  return withWorkspace(pool, ctx(actor), async (db) => {
    // One open review per brand; a second click at the same moment waits here.
    await db.query(`select pg_advisory_xact_lock(hashtext('team_review:' || $1))`, [actor.workspaceId]);
    const open = await db.query<{ id: string }>('select id from workspace_access_reviews where completed_at is null');
    if (open.rows[0]) return open.rows[0].id;
    const r = await db.query<{ id: string }>(
      'insert into workspace_access_reviews (workspace_id, started_by) values ($1, $2) returning id',
      [actor.workspaceId, actor.userId],
    );
    const id = r.rows[0]!.id;
    await db.query(
      `insert into workspace_access_review_items (workspace_id, review_id, user_id, email, role, two_factor, last_sign_in)
       select $1, $2, m.user_id, u.email, m.role, coalesce(f.two_factor, false), f.last_sign_in
         from workspace_members m join users u on u.id = m.user_id
         left join app.review_sign_in_facts(array[m.user_id]) f on true
        where m.workspace_id = $1 and m.status = 'active' and not m.platform_staff`,
      [actor.workspaceId, id],
    );
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, action, target_type, target_id, metadata)
       values ($1, 'user', $2, 'team.access_review_started', 'workspace_access_review', $3, '{}')`,
      [actor.workspaceId, actor.userId, id],
    );
    return id;
  });
}

const CHANGEABLE_ROLES: Exclude<WorkspaceRole, 'owner'>[] = ['admin', 'marketer', 'analyst', 'support', 'developer'];

/** Records a decision and applies it at once (remove from the brand, or change role). */
export async function decideTeamAccess(
  pool: Pool,
  actor: Actor,
  input: { reviewId?: unknown; userId?: unknown; decision?: unknown; newRole?: unknown; note?: unknown },
): Promise<void> {
  assertCan(actor.role, 'members.manage');
  const reviewId = text(input.reviewId, 40);
  const target = text(input.userId, 40);
  const decision = text(input.decision, 10) as AccessDecision;
  const newRole = decision === 'change' ? (text(input.newRole, 20) as Exclude<WorkspaceRole, 'owner'>) : null;
  const note = text(input.note, 1000);
  if (!UUID_RE.test(reviewId) || !UUID_RE.test(target)) throw new SecurityProgramError('not_found', 'Not found.');
  if (!ACCESS_DECISIONS.includes(decision)) throw new SecurityProgramError('invalid', 'Choose keep, remove or change.');
  if (decision === 'change' && !CHANGEABLE_ROLES.includes(newRole!)) throw new SecurityProgramError('invalid', 'Choose the new role.');

  const item = await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ role: WorkspaceRole }>(
      `select i.role from workspace_access_review_items i join workspace_access_reviews r on r.id = i.review_id
        where i.review_id = $1 and i.user_id = $2 and r.completed_at is null`,
      [reviewId, target],
    );
    return r.rows[0] ?? null;
  });
  if (!item) throw new SecurityProgramError('not_found', 'That review is not open.');
  if (decision !== 'keep') {
    if (target === actor.userId) throw new SecurityProgramError('forbidden', 'You cannot remove or change your own access here.');
    if (item.role === 'owner') throw new SecurityProgramError('forbidden', "The owner's access can't be removed or changed here. Transfer ownership first.");
    if (note.length < 3) throw new SecurityProgramError('invalid', 'Write a short reason for removing or changing access.');
    if (decision === 'change' && newRole === item.role) throw new SecurityProgramError('invalid', 'That is already their role. Choose keep instead.');
    // Already gone (left or removed since the review started) counts as removed.
    try {
      if (decision === 'remove') await removeMember(pool, actor, target);
      else await changeMemberRole(pool, actor, target, newRole!);
    } catch (err) {
      if (!(decision === 'remove' && (err as { code?: string }).code === 'not_found')) throw err;
    }
  }
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `update workspace_access_review_items set decision = $3, new_role = $4, note = nullif($5, ''),
              decided_by = $6, decided_at = now()
        where review_id = $1 and user_id = $2`,
      [reviewId, target, decision, newRole, note, actor.userId],
    );
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, action, target_type, target_id, metadata)
       values ($1, 'user', $2, 'team.access_review_decision', 'user', $3, $4)`,
      [actor.workspaceId, actor.userId, target, JSON.stringify({ review: reviewId, decision, new_role: newRole, note: note || null })],
    );
  });
}

export async function completeTeamReview(pool: Pool, actor: Actor, reviewId: string, notes: string): Promise<void> {
  assertCan(actor.role, 'members.manage');
  if (!UUID_RE.test(reviewId)) throw new SecurityProgramError('not_found', 'Not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const open = await db.query('select 1 from workspace_access_reviews where id = $1 and completed_at is null', [reviewId]);
    if (!open.rowCount) throw new SecurityProgramError('not_found', 'That review is not open.');
    const left = await db.query('select 1 from workspace_access_review_items where review_id = $1 and decision is null limit 1', [reviewId]);
    if (left.rowCount) throw new SecurityProgramError('undecided', 'Decide keep, remove or change for everyone first.');
    await db.query(
      `update workspace_access_reviews set completed_at = now(), completed_by = $2, notes = nullif($3, '') where id = $1`,
      [reviewId, actor.userId, notes.trim().slice(0, 4000)],
    );
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, action, target_type, target_id, metadata)
       values ($1, 'user', $2, 'team.access_review_completed', 'workspace_access_review', $3, '{}')`,
      [actor.workspaceId, actor.userId, reviewId],
    );
  });
}

import { createHmac, randomBytes } from 'node:crypto';
import {
  MAX_WAREHOUSE_EXPORTS,
  EXPORT_MAX_ROWS_PER_RUN,
  WAREHOUSE_ALERT_AFTER,
  parseAlertAfterFailures,
  EXPORT_PAGE_ROWS,
  WAREHOUSE_TABLES,
  WAREHOUSE_TABLE_NAMES,
  WarehouseInputError,
  advanceWatermark,
  assertCan,
  can,
  friendlyExportError,
  isWarehouseDestination,
  isWarehouseTableName,
  nextRunAfterFailure,
  nextScheduledRun,
  pageIsLast,
  parseBigQueryConfig,
  parseS3Config,
  parseS3Credentials,
  parseServiceAccountKey,
  settledUntil,
  shouldAlertExport,
  toExportRow,
  watermarkParams,
  type BigQueryConfig,
  type S3Config,
  type Watermark,
  type WarehouseDestination,
  type WarehouseSchedule,
  type WarehouseTableName,
  type WorkspaceRole,
} from '@nudgely/core';
import { WarehouseError, type WarehouseTarget, type WarehouseWriterFactory } from '@nudgely/core/ports';
import type { CredentialVault } from './credentials';
import { requestHealthCheck } from './health-alerts';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Data warehouse export (H4, migration 107). Rules and table definitions live in
 * @nudgely/core (warehouse.ts); destinations in @nudgely/adapters (warehouse.ts).
 *
 * - Connect: owner, admin or developer (`data_export.manage`); including personal data needs
 *   `contacts.export_pii` (owner, admin). The destination key is checked with one small write or
 *   read, then kept in the credential vault (envelope encryption). A random HMAC key for hashing
 *   phone and email is made and vaulted too; it is shown once so the brand can hash its own
 *   lists the same way.
 * - Run (worker): claims the export, reads each table after its watermark in pages, writes each
 *   page, then moves the watermark (so a failure never skips rows, and a re-written page has the
 *   same file name / MERGE key). Failures back off and, after three in a row, raise a health
 *   alert (F3, "connection broken: data export").
 * - Web actions must use requireRealMembership: view-as staff never configure exports (and the
 *   database view-as guard refuses writes to these tables in any staff session).
 */

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const userCtx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

export class WarehouseExportError extends Error {
  constructor(
    readonly code: 'invalid' | 'rejected' | 'unavailable' | 'not_found' | 'limit' | 'forbidden',
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = 'WarehouseExportError';
  }
}

async function audit(db: Queryable, actor: Actor, action: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'warehouse_exports', $4, $5)`,
    [actor.workspaceId, actor.userId, action, id, after],
  );
}

// ---------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------

export interface WarehouseExportView {
  id: string;
  destination: WarehouseDestination;
  name: string;
  status: 'active' | 'paused' | 'disconnected';
  config: Record<string, unknown>;
  schedule: WarehouseSchedule;
  includePii: boolean;
  tables: WarehouseTableName[];
  nextRunAt: Date | null;
  running: boolean;
  consecutiveFailures: number;
  /** Failed runs in a row that raise the health alert (1–10, default 3). */
  alertAfterFailures: number;
  lastRunAt: Date | null;
  lastSuccessAt: Date | null;
  lastError: string | null;
  createdAt: Date;
  /** Per table: rows copied so far and the watermark time. */
  progress: Array<{ table: WarehouseTableName; rows: number; watermarkAt: Date | null; backfilledAt: Date | null }>;
}

export interface WarehouseRunView {
  id: string;
  trigger: 'schedule' | 'manual' | 'retry';
  status: 'running' | 'succeeded' | 'partial' | 'failed';
  attempt: number;
  backfill: boolean;
  rowCounts: Record<string, number>;
  files: number;
  errors: Record<string, string>;
  error: string | null;
  startedAt: Date;
  finishedAt: Date | null;
}

interface ExportRow {
  id: string;
  destination: WarehouseDestination;
  name: string;
  status: 'active' | 'paused' | 'disconnected';
  config: Record<string, unknown>;
  schedule: WarehouseSchedule;
  include_pii: boolean;
  tables: string[];
  credential_id: string | null;
  hash_credential_id: string | null;
  next_run_at: Date | null;
  running_since: Date | null;
  run_requested_at: Date | null;
  consecutive_failures: number;
  alert_after_failures?: number;
  last_run_at: Date | null;
  last_success_at: Date | null;
  last_error: string | null;
  created_at: Date;
}

const RUNNING_STALE_MS = 2 * 3_600_000;

function view(r: ExportRow, progress: WarehouseExportView['progress']): WarehouseExportView {
  return {
    id: r.id,
    destination: r.destination,
    name: r.name,
    status: r.status,
    config: r.config,
    schedule: r.schedule,
    includePii: r.include_pii,
    tables: r.tables.filter(isWarehouseTableName),
    nextRunAt: r.next_run_at,
    running: !!r.running_since && Date.now() - r.running_since.getTime() < RUNNING_STALE_MS,
    consecutiveFailures: r.consecutive_failures,
    alertAfterFailures: r.alert_after_failures ?? WAREHOUSE_ALERT_AFTER.default,
    lastRunAt: r.last_run_at,
    lastSuccessAt: r.last_success_at,
    lastError: r.last_error,
    createdAt: r.created_at,
    progress,
  };
}

/** Connected exports (not disconnected ones), with per-table progress. Never a key. */
export async function listWarehouseExports(pool: Pool, actor: Actor): Promise<WarehouseExportView[]> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<ExportRow>(`select * from warehouse_exports where status <> 'disconnected' order by created_at`);
    const w = await db.query<{ export_id: string; table_name: WarehouseTableName; rows_total: string; watermark_at: Date | null; backfilled_at: Date | null }>(
      `select export_id, table_name, rows_total::text, watermark_at, backfilled_at from warehouse_export_watermarks`,
    );
    return r.rows.map((x) =>
      view(
        x,
        x.tables.filter(isWarehouseTableName).map((t) => {
          const m = w.rows.find((y) => y.export_id === x.id && y.table_name === t);
          return { table: t, rows: Number(m?.rows_total ?? 0), watermarkAt: m?.watermark_at ?? null, backfilledAt: m?.backfilled_at ?? null };
        }),
      ),
    );
  });
}

/** Run history of one export, newest first. */
export async function warehouseExportRuns(pool: Pool, actor: Actor, exportId: string, limit = 20): Promise<WarehouseRunView[]> {
  assertCan(actor.role, 'workspace.settings.read');
  if (!isUuid(exportId)) return [];
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{
      id: string;
      trigger: WarehouseRunView['trigger'];
      status: WarehouseRunView['status'];
      attempt: number;
      backfill: boolean;
      row_counts: Record<string, number>;
      files: number;
      errors: Record<string, string>;
      error: string | null;
      started_at: Date;
      finished_at: Date | null;
    }>(`select * from warehouse_export_runs where export_id = $1 order by started_at desc limit $2`, [exportId, Math.min(Math.max(limit, 1), 100)]);
    return r.rows.map((x) => ({
      id: x.id,
      trigger: x.trigger,
      status: x.status,
      attempt: x.attempt,
      backfill: x.backfill,
      rowCounts: x.row_counts,
      files: x.files,
      errors: x.errors,
      error: x.error,
      startedAt: x.started_at,
      finishedAt: x.finished_at,
    }));
  });
}

// ---------------------------------------------------------------------------------------------
// Connect, change, disconnect
// ---------------------------------------------------------------------------------------------

export interface CreateWarehouseExportInput {
  destination: string;
  name?: string;
  schedule?: string;
  includePii?: boolean;
  tables?: string[];
  /** s3 */
  bucket?: string;
  prefix?: string;
  region?: string;
  endpoint?: string;
  format?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  /** bigquery */
  projectId?: string;
  dataset?: string;
  location?: string;
  serviceAccountJson?: string;
}

function cleanTables(v: string[] | undefined): WarehouseTableName[] {
  if (!v || !v.length) return [...WAREHOUSE_TABLE_NAMES];
  const out = WAREHOUSE_TABLE_NAMES.filter((t) => v.includes(t));
  if (!out.length) throw new WarehouseExportError('invalid', 'Choose at least one table to export.', 'tables');
  // Erasure tombstones always go along with contacts.
  if (out.includes('contacts') && !out.includes('erasures')) out.push('erasures');
  return out;
}

function mapVerifyError(err: unknown, where: string): never {
  if (err instanceof WarehouseError) {
    if (err.retryable) throw new WarehouseExportError('unavailable', `${where} could not be reached just now. Try again in a minute.`);
    throw new WarehouseExportError('rejected', friendlyExportError(err.code === 'bad_request' ? 'forbidden' : err.code));
  }
  throw err;
}

/**
 * Connect a destination. Checks the key with one small write (S3) or a dataset read (BigQuery)
 * before saving. Returns the export id and the hash key (shown once).
 */
export async function createWarehouseExport(
  pool: Pool,
  vault: CredentialVault,
  writerFor: WarehouseWriterFactory,
  actor: Actor,
  input: CreateWarehouseExportInput,
): Promise<{ id: string; hashKey: string }> {
  assertCan(actor.role, 'data_export.manage');
  if (!isWarehouseDestination(input.destination)) throw new WarehouseExportError('invalid', 'Choose BigQuery or Amazon S3.');
  const includePii = !!input.includePii;
  if (includePii && !can(actor.role, 'contacts.export_pii'))
    throw new WarehouseExportError('forbidden', 'Only the owner or an admin can include phone numbers and emails.', 'includePii');
  const schedule: WarehouseSchedule = input.schedule === 'hourly' ? 'hourly' : 'daily';
  const tables = cleanTables(input.tables);
  const name = (input.name ?? '').trim().slice(0, 80) || (input.destination === 's3' ? 'Amazon S3' : 'BigQuery');

  let target: WarehouseTarget;
  let config: Record<string, unknown>;
  let secret: string;
  try {
    if (input.destination === 's3') {
      const cfg: S3Config = parseS3Config(input);
      const creds = parseS3Credentials(input.accessKeyId, input.secretAccessKey);
      target = { destination: 's3', config: cfg, credentials: creds };
      config = { ...cfg, accessKeyHint: `…${creds.accessKeyId.slice(-4)}` };
      secret = JSON.stringify(creds);
    } else {
      const cfg: BigQueryConfig = parseBigQueryConfig(input);
      const sa = parseServiceAccountKey(input.serviceAccountJson ?? '');
      target = { destination: 'bigquery', config: cfg, credentials: sa };
      config = { ...cfg, serviceAccount: sa.client_email };
      secret = JSON.stringify(sa);
    }
  } catch (err) {
    if (err instanceof WarehouseInputError) throw new WarehouseExportError('invalid', err.message, err.field);
    throw err;
  }

  const count = await withWorkspace(pool, userCtx(actor), async (db) =>
    Number((await db.query<{ n: string }>(`select count(*) as n from warehouse_exports where status <> 'disconnected'`)).rows[0]!.n),
  );
  if (count >= MAX_WAREHOUSE_EXPORTS) throw new WarehouseExportError('limit', `You can connect up to ${MAX_WAREHOUSE_EXPORTS} exports. Disconnect one first.`);

  try {
    await writerFor(target).verify();
  } catch (err) {
    mapVerifyError(err, input.destination === 's3' ? 'The bucket' : 'BigQuery');
  }

  const hashKey = randomBytes(32).toString('hex');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const cred = await vault.store(db, actor.workspaceId, { provider: `warehouse_${input.destination}`, purpose: 'export_credentials', secret });
    const hk = await vault.store(db, actor.workspaceId, { provider: 'warehouse', purpose: 'export_hash_key', secret: hashKey });
    const r = await db.query<{ id: string }>(
      `insert into warehouse_exports (workspace_id, destination, name, config, schedule, include_pii, tables,
                                      credential_id, hash_credential_id, next_run_at, run_requested_at, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, now(), now(), $10) returning id`,
      [actor.workspaceId, input.destination, name, config, schedule, includePii, tables, cred.id, hk.id, actor.userId],
    );
    const id = r.rows[0]!.id;
    await audit(db, actor, 'warehouse_export.connected', id, { destination: input.destination, schedule, includePii, tables, ...publicConfig(config) });
    return { id, hashKey };
  });
}

function publicConfig(c: Record<string, unknown>): Record<string, unknown> {
  const { bucket, prefix, region, endpoint, format, projectId, dataset, location } = c;
  return Object.fromEntries(Object.entries({ bucket, prefix, region, endpoint, format, projectId, dataset, location }).filter(([, v]) => v !== undefined));
}

export interface UpdateWarehouseExportInput {
  schedule?: string;
  includePii?: boolean;
  tables?: string[];
  status?: 'active' | 'paused';
  /** Failed runs in a row before the health alert (1–10). */
  alertAfterFailures?: number | string;
}

/** Change schedule, tables, personal data, or pause / resume. */
export async function updateWarehouseExport(pool: Pool, actor: Actor, exportId: string, input: UpdateWarehouseExportInput): Promise<void> {
  assertCan(actor.role, 'data_export.manage');
  if (!isUuid(exportId)) throw new WarehouseExportError('not_found', 'Export not found.');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const cur = (await db.query<ExportRow>(`select * from warehouse_exports where id = $1 and status <> 'disconnected' for update`, [exportId])).rows[0];
    if (!cur) throw new WarehouseExportError('not_found', 'Export not found.');
    const schedule: WarehouseSchedule = input.schedule === undefined ? cur.schedule : input.schedule === 'hourly' ? 'hourly' : 'daily';
    const includePii = input.includePii === undefined ? cur.include_pii : !!input.includePii;
    if (includePii !== cur.include_pii && !can(actor.role, 'contacts.export_pii'))
      throw new WarehouseExportError('forbidden', 'Only the owner or an admin can change whether phone numbers and emails are included.', 'includePii');
    const tables = input.tables === undefined ? cur.tables : cleanTables(input.tables);
    const status = input.status ?? cur.status;
    const curAlert = cur.alert_after_failures ?? WAREHOUSE_ALERT_AFTER.default;
    let alertAfter = curAlert;
    if (input.alertAfterFailures !== undefined && input.alertAfterFailures !== '') {
      const n = parseAlertAfterFailures(input.alertAfterFailures);
      if (n === null)
        throw new WarehouseExportError(
          'invalid',
          `Alert after a whole number of failed runs from ${WAREHOUSE_ALERT_AFTER.min} to ${WAREHOUSE_ALERT_AFTER.max}.`,
          'alertAfterFailures',
        );
      alertAfter = n;
    }
    const resumed = cur.status === 'paused' && status === 'active';
    const nextRun = status !== 'active' ? cur.next_run_at : resumed || schedule !== cur.schedule ? nextScheduledRun(schedule, new Date()) : cur.next_run_at;
    await db.query(
      `update warehouse_exports set schedule = $2, include_pii = $3, tables = $4, status = $5, next_run_at = $6,
              consecutive_failures = case when $7 then 0 else consecutive_failures end, alert_after_failures = $8
        where id = $1`,
      [exportId, schedule, includePii, tables, status, nextRun, resumed, alertAfter],
    );
    // Turning personal data on: copy contacts again so the warehouse gets the plain values.
    if (includePii && !cur.include_pii) await db.query(`delete from warehouse_export_watermarks where export_id = $1 and table_name = 'contacts'`, [exportId]);
    await audit(db, actor, 'warehouse_export.changed', exportId, {
      before: { schedule: cur.schedule, includePii: cur.include_pii, tables: cur.tables, status: cur.status, alertAfterFailures: curAlert },
      after: { schedule, includePii, tables, status, alertAfterFailures: alertAfter },
    });
  });
}

/** Run now (the worker picks it up within a few minutes). */
export async function requestWarehouseExportRun(pool: Pool, actor: Actor, exportId: string): Promise<void> {
  assertCan(actor.role, 'data_export.manage');
  if (!isUuid(exportId)) throw new WarehouseExportError('not_found', 'Export not found.');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query(`update warehouse_exports set next_run_at = now(), run_requested_at = now() where id = $1 and status = 'active'`, [exportId]);
    if (!r.rowCount) throw new WarehouseExportError('not_found', 'Export not found or paused.');
    await audit(db, actor, 'warehouse_export.run_requested', exportId, {});
  });
}

/** Copy everything again from the start (for example after the warehouse tables were dropped). */
export async function resetWarehouseExport(pool: Pool, actor: Actor, exportId: string): Promise<void> {
  assertCan(actor.role, 'data_export.manage');
  if (!isUuid(exportId)) throw new WarehouseExportError('not_found', 'Export not found.');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query(`update warehouse_exports set next_run_at = now(), run_requested_at = now() where id = $1 and status = 'active'`, [exportId]);
    if (!r.rowCount) throw new WarehouseExportError('not_found', 'Export not found or paused.');
    await db.query(`delete from warehouse_export_watermarks where export_id = $1`, [exportId]);
    await audit(db, actor, 'warehouse_export.reset', exportId, {});
  });
}

/** Disconnect: stops runs and destroys the stored keys. History stays. */
export async function disconnectWarehouseExport(pool: Pool, vault: CredentialVault, actor: Actor, exportId: string): Promise<void> {
  assertCan(actor.role, 'data_export.manage');
  if (!isUuid(exportId)) throw new WarehouseExportError('not_found', 'Export not found.');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const cur = (await db.query<ExportRow>(`select * from warehouse_exports where id = $1 and status <> 'disconnected' for update`, [exportId])).rows[0];
    if (!cur) throw new WarehouseExportError('not_found', 'Export not found.');
    for (const c of [cur.credential_id, cur.hash_credential_id]) if (c) await vault.revoke(db, c);
    await db.query(`update warehouse_exports set status = 'disconnected', next_run_at = null where id = $1`, [exportId]);
    await audit(db, actor, 'warehouse_export.disconnected', exportId, { destination: cur.destination });
  });
}

// ---------------------------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------------------------

/** Exports due a run, across brands. */
export async function warehouseExportsDue(pool: Pool, limit = 100): Promise<Array<{ workspaceId: string; exportId: string }>> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string; out_export_id: string }>('select * from app.warehouse_exports_due($1)', [limit]);
    return r.rows.map((x) => ({ workspaceId: x.out_workspace_id, exportId: x.out_export_id }));
  });
}

/** A watermark plus its exact database text (microseconds). */
export type StoredWatermark = Watermark & { raw?: string | null };

interface Source {
  from: string;
  select: string;
  at: string;
  id: string;
  where?: string;
}

/** SQL per table. Personal fields appear only in contacts; toExportRow decides what leaves. */
const SOURCES: Record<WarehouseTableName, Source> = {
  contacts: {
    from: 'contacts',
    select: `id, first_name, last_name, phone_e164 as phone, email::text as email, city, country_code, tags, source,
             total_orders, total_spent, first_order_at, last_order_at, rfm_segment, pseudonymised_at is not null as erased,
             pseudonymised_at as erased_at, deleted_at, created_at, updated_at`,
    at: 'updated_at',
    id: 'id',
  },
  consents: {
    from: 'consents',
    select: 'id, contact_id, channel, purpose, status, source, notice_version, captured_at, withdrawn_at, updated_at',
    at: 'updated_at',
    id: 'id',
  },
  consent_events: {
    from: 'consent_events',
    select: 'id, contact_id, channel, purpose, action, source, notice_version, actor_type, occurred_at, created_at',
    at: 'created_at',
    id: 'id',
  },
  messages: {
    from: 'messages',
    select: `id, contact_id, channel, purpose, status, template_id, campaign_id, campaign_run_id, journey_id, journey_enrollment_id,
             pricing_category, error_code, skip_reason, cost_amount, cost_currency, scheduled_at, sent_at, delivered_at, read_at,
             failed_at, first_clicked_at, created_at, updated_at`,
    at: 'updated_at',
    id: 'id',
  },
  message_events: {
    from: 'message_events',
    select: 'id, message_id, event_type, provider_status, error_code, occurred_at, created_at',
    at: 'created_at',
    id: 'id',
  },
  campaigns: {
    from: 'campaigns',
    select: 'id, name, channel, kind, purpose, status, template_id, segment_id, estimated_audience, scheduled_at, created_at, updated_at',
    at: 'updated_at',
    id: 'id',
  },
  campaign_runs: {
    from: 'campaign_runs',
    select: `id, campaign_id, run_number, status, audience_count, queued_count, sent_count, failed_count, suppressed_count,
             started_at, finished_at, created_at, updated_at`,
    at: 'updated_at',
    id: 'id',
  },
  journeys: {
    from: 'journeys',
    select: 'id, name, status, trigger_type, playbook_key, created_at, updated_at',
    at: 'updated_at',
    id: 'id',
  },
  journey_enrollments: {
    from: 'journey_enrollments',
    select: `id, journey_id, journey_version_id, contact_id, trigger_ref_type, trigger_ref_id, status, current_node_id,
             exit_reason, entered_at, exited_at, updated_at`,
    at: 'updated_at',
    id: 'id',
  },
  orders: {
    from: 'orders',
    select: `id, store_id, order_number, contact_id, currency, subtotal, discount_total, tax_total, shipping_total, total,
             payment_method, financial_status, fulfillment_status, cod_status, source_name, utm, is_test, placed_at,
             cancelled_at, created_at, updated_at`,
    at: 'updated_at',
    id: 'id',
  },
  attribution: {
    from: 'conversions',
    select: `id, order_id, contact_id, model, window_hours, channel, campaign_id, journey_id, match_method, revenue, currency,
             converted_at, computed_at`,
    at: 'computed_at',
    id: 'id',
  },
  link_clicks: {
    from: 'link_clicks',
    select: 'id, short_link_id, bot_suspected, occurred_at',
    at: 'occurred_at',
    id: 'id',
  },
  conversations: {
    from: 'conversation_labels',
    select: `id, contact_id, handled_by, topic, sentiment, resolved, agent_user_id, customer_turns, ai_turns, agent_turns,
             first_reply_seconds, started_at, ended_at, updated_at`,
    at: 'updated_at',
    id: 'id',
  },
  erasures: {
    from: 'contacts',
    select: 'id as contact_id, pseudonymised_at as erased_at',
    at: 'pseudonymised_at',
    id: 'id',
    where: 'pseudonymised_at is not null',
  },
};

/** One page of a table after the watermark (exported for tests). */
export async function readExportPage(
  db: Queryable,
  table: WarehouseTableName,
  after: StoredWatermark,
  until: Date,
  limit: number,
): Promise<Array<Record<string, unknown> & { _at: Date; _at_raw: string; _id: string }>> {
  const s = SOURCES[table];
  const p = watermarkParams(after);
  const r = await db.query<Record<string, unknown> & { _at: Date; _at_raw: string; _id: string }>(
    `select ${s.select}, ${s.at} as _at, ${s.at}::text as _at_raw, ${s.id}::text as _id from ${s.from}
      where ${s.where ? `${s.where} and ` : ''}(${s.at}, ${s.id}) > ($1::timestamptz, $2::uuid) and ${s.at} <= $3
      order by ${s.at}, ${s.id} limit $4`,
    // The stored text keeps Postgres' microseconds (a JS Date would cut them to milliseconds and
    // copy the last row again on every run).
    [after.raw ?? p.at, p.id, until, limit],
  );
  return r.rows;
}

export interface WarehouseRunSummary {
  status: 'skipped' | 'succeeded' | 'partial' | 'failed';
  runId: string | null;
  rows: Record<string, number>;
  files: number;
  errors: Record<string, string>;
  /** Some table hit the per-run cap: the next run starts soon. */
  more: boolean;
  alerted: boolean;
}

/**
 * One export run (worker). Never throws for destination problems: they are recorded on the run
 * and the export backs off.
 */
export async function runWarehouseExport(
  pool: Pool,
  vault: CredentialVault,
  writerFor: WarehouseWriterFactory,
  workspaceId: string,
  exportId: string,
  opts: { now?: Date; pageRows?: number; maxRowsPerRun?: number; lagMs?: number } = {},
): Promise<WarehouseRunSummary> {
  const skipped: WarehouseRunSummary = { status: 'skipped', runId: null, rows: {}, files: 0, errors: {}, more: false, alerted: false };
  if (!isUuid(workspaceId) || !isUuid(exportId)) return skipped;
  const now = opts.now ?? new Date();
  const pageRows = opts.pageRows ?? EXPORT_PAGE_ROWS;
  const maxRows = opts.maxRowsPerRun ?? EXPORT_MAX_ROWS_PER_RUN;
  const until = settledUntil(now, opts.lagMs);

  // Claim, load keys and watermarks, open the run.
  const claimed = await withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query<ExportRow>(
      `select * from warehouse_exports
        where id = $1 and status = 'active' and (running_since is null or running_since < now() - interval '2 hours')
        for update skip locked`,
      [exportId],
    );
    const e = r.rows[0];
    if (!e) return null;
    await db.query(`update warehouse_exports set running_since = now(), last_run_at = now(), run_requested_at = null where id = $1`, [exportId]);
    let target: WarehouseTarget | null = null;
    let hashKey: string | null = null;
    try {
      if (e.credential_id)
        target = await vault.use(db, workspaceId, e.credential_id, async (buf) => {
          const creds = JSON.parse(buf.toString('utf8'));
          return e.destination === 's3'
            ? { destination: 's3' as const, config: e.config as unknown as S3Config, credentials: creds }
            : { destination: 'bigquery' as const, config: e.config as unknown as BigQueryConfig, credentials: creds };
        });
      if (e.hash_credential_id) hashKey = await vault.use(db, workspaceId, e.hash_credential_id, async (buf) => buf.toString('utf8'));
    } catch {
      target = null;
    }
    const wm = await db.query<{ table_name: WarehouseTableName; watermark_at: Date | null; raw: string | null; watermark_id: string | null }>(
      `select table_name, watermark_at, watermark_at::text as raw, watermark_id::text from warehouse_export_watermarks where export_id = $1`,
      [exportId],
    );
    const tables = e.tables.filter(isWarehouseTableName);
    const watermarks = new Map<WarehouseTableName, StoredWatermark>(
      wm.rows.map((x) => [x.table_name, { at: x.watermark_at, id: x.watermark_id, raw: x.raw }]),
    );
    const backfill = tables.some((t) => !watermarks.get(t)?.at);
    const trigger = e.run_requested_at ? 'manual' : e.consecutive_failures > 0 ? 'retry' : 'schedule';
    const run = await db.query<{ id: string }>(
      `insert into warehouse_export_runs (workspace_id, export_id, trigger, attempt, backfill, window_until)
       values ($1, $2, $3, $4, $5, $6) returning id`,
      [workspaceId, exportId, trigger, e.consecutive_failures + 1, backfill, until],
    );
    return { e, target, hashKey, tables, watermarks, runId: run.rows[0]!.id };
  });
  if (!claimed) return skipped;
  const { e, target, hashKey, tables, watermarks, runId } = claimed;

  const rows: Record<string, number> = {};
  const errors: Record<string, string> = {};
  let files = 0;
  let more = false;
  let fatal: string | null = null;

  if (!target || !hashKey) {
    fatal = 'credential';
  } else {
    const writer = writerFor(target);
    const hash = (v: string) => createHmac('sha256', hashKey).update(v).digest('hex');
    for (const name of tables) {
      if (fatal) break;
      const table = WAREHOUSE_TABLES[name];
      let w: StoredWatermark = watermarks.get(name) ?? { at: null, id: null, raw: null };
      let copied = 0;
      try {
        for (;;) {
          const page = await withWorkspace(pool, sys(workspaceId), (db) => readExportPage(db, name, w, until, pageRows));
          if (page.length) {
            const out = page.map((r) => toExportRow(table, r, { includePii: e.include_pii, hash }));
            await writer.write({ table, rows: out, after: { at: w.at, id: w.id }, firstAt: page[0]!._at });
            files++;
            copied += page.length;
          }
          const moved = advanceWatermark(w, page.map((r) => ({ at: r._at, id: r._id })), until);
          const next: StoredWatermark =
            moved === w ? w : { ...moved, raw: page.find((r) => r._id === moved.id)?._at_raw ?? null };
          const last = pageIsLast(page.length, pageRows);
          await withWorkspace(pool, sys(workspaceId), (db) =>
            db.query(
              `insert into warehouse_export_watermarks (workspace_id, export_id, table_name, watermark_at, watermark_id, rows_total, backfilled_at, updated_at)
               values ($1, $2, $3, $4, $5, $6, case when $7 then now() end, now())
               on conflict (workspace_id, export_id, table_name) do update set
                 watermark_at = coalesce(excluded.watermark_at, warehouse_export_watermarks.watermark_at),
                 watermark_id = coalesce(excluded.watermark_id, warehouse_export_watermarks.watermark_id),
                 rows_total = warehouse_export_watermarks.rows_total + $6,
                 backfilled_at = coalesce(warehouse_export_watermarks.backfilled_at, excluded.backfilled_at),
                 updated_at = now()`,
              [workspaceId, exportId, name, next.raw ?? next.at, next.id, page.length, last],
            ),
          );
          w = next;
          if (last) break;
          if (copied >= maxRows) {
            more = true;
            break;
          }
        }
      } catch (err) {
        const code = err instanceof WarehouseError ? err.code : 'unknown';
        errors[name] = code;
        if (err instanceof WarehouseError && (code === 'auth' || code === 'forbidden' || code === 'not_found')) fatal = code;
        if (!(err instanceof WarehouseError)) fatal = fatal ?? 'unknown';
      }
      rows[name] = copied;
    }
  }

  const failedTables = Object.keys(errors).length;
  const status: WarehouseRunSummary['status'] = fatal || (failedTables && failedTables >= tables.length) ? 'failed' : failedTables ? 'partial' : 'succeeded';
  const errorCode = fatal ?? Object.values(errors)[0] ?? null;
  const failures = status === 'succeeded' ? 0 : e.consecutive_failures + 1;
  const alerted = status !== 'succeeded' && shouldAlertExport(failures, e.alert_after_failures ?? WAREHOUSE_ALERT_AFTER.default);
  const nextRun =
    status === 'succeeded'
      ? more
        ? new Date(now.getTime() + 60_000)
        : nextScheduledRun(e.schedule, now)
      : nextRunAfterFailure(e.schedule, failures, now);

  await withWorkspace(pool, sys(workspaceId), async (db) => {
    await db.query(
      `update warehouse_export_runs set status = $2, row_counts = $3, files = $4, errors = $5, error = $6, finished_at = now() where id = $1`,
      [runId, status, rows, files, errors, errorCode ? friendlyExportError(errorCode) : null],
    );
    await db.query(
      `update warehouse_exports set running_since = null, consecutive_failures = $2, next_run_at = case when status = 'active' then $3 else next_run_at end,
              last_success_at = case when $4 then now() else last_success_at end, last_error = $5
        where id = $1`,
      [exportId, failures, nextRun, status === 'succeeded', errorCode && status !== 'succeeded' ? friendlyExportError(errorCode) : null],
    );
    // Keep 90 days of run history.
    await db.query(`delete from warehouse_export_runs where export_id = $1 and started_at < now() - interval '90 days'`, [exportId]);
  });
  if (alerted) await requestHealthCheck(pool, workspaceId);
  return { status, runId, rows, files, errors, more, alerted };
}

import {
  DIRECT_EXPORT_MAX_ROWS,
  EXPORT_DELETE_DAYS,
  EXPORT_LINK_HOURS,
  EXPORT_RATE,
  can,
  cleanExportColumns,
  exportCsvHeader,
  exportCsvLine,
  exportFileName,
  type ExportColumn,
  type ExportContact,
  type WorkspaceRole,
} from '@nudgely/core';
import { hitRateLimit } from './rate-limit';
import { LIVE_CONTACT } from './segments';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Segment export (E8). A segment's members as a CSV with the columns the brand picks.
 *
 * - Who: `contacts.export_pii` (owner, admin) gets real phones and emails; `analytics.export`
 *   without it (marketer, analyst, developer) gets phones and emails masked as on screen.
 * - Up to DIRECT_EXPORT_MAX_ROWS rows the file is built in the request; larger segments are
 *   queued, built by the worker into data_exports, downloadable by the person who asked for
 *   EXPORT_LINK_HOURS and deleted after EXPORT_DELETE_DAYS.
 * - Members are the stored membership (what the segment page shows: as of the last refresh for a
 *   dynamic segment, the snapshot for a static one).
 * - Every export is audit-logged with its row count and columns (never the data), and limited per
 *   person per hour and per workspace per day.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export class ExportError extends Error {
  constructor(
    public readonly code: 'forbidden' | 'not_found' | 'empty' | 'rate_limited' | 'expired',
    message: string,
  ) {
    super(message);
    this.name = 'ExportError';
  }
}

/** Whether this role may export, and whether phones/emails are masked. */
export function exportAccess(role: WorkspaceRole): { allowed: boolean; masked: boolean } {
  if (can(role, 'contacts.export_pii')) return { allowed: true, masked: false };
  if (can(role, 'analytics.export') && can(role, 'segments.read')) return { allowed: true, masked: true };
  return { allowed: false, masked: true };
}

const PAGE = 2_000;

/** One page of members after `afterId` (keyset on contact id). */
async function memberPage(db: Queryable, segmentId: string, afterId: string | null, limit = PAGE): Promise<ExportContact[]> {
  const r = await db.query<{
    id: string; first_name: string | null; last_name: string | null; phone_e164: string | null; email: string | null; city: string | null;
    country_code: string | null; locale: string | null; tags: string[]; source: string | null; created_at: Date; consents: Record<string, string>;
    total_orders: number; total_spent: string; first_order_at: Date | null; last_order_at: Date | null; rfm_segment: string | null;
    churn_risk: string | null; predicted_value: string | null; birthday: string | null;
  }>(
    `select c.id, c.first_name, c.last_name, c.phone_e164, c.email::text as email, c.city, c.country_code, c.locale, c.tags, c.source, c.created_at,
            coalesce((select jsonb_object_agg(k.channel::text || ':' || k.purpose::text, k.status::text) from consents k where k.contact_id = c.id), '{}') as consents,
            c.total_orders, c.total_spent::text as total_spent, c.first_order_at, c.last_order_at, c.rfm_segment, c.churn_risk,
            c.predicted_value::text as predicted_value, c.attributes ->> 'birthday' as birthday
       from segment_members sm join contacts c on c.id = sm.contact_id
      where sm.segment_id = $1 and ${LIVE_CONTACT} and ($2::uuid is null or c.id > $2)
      order by c.id limit $3`,
    [segmentId, afterId, limit],
  );
  return r.rows.map((x) => ({
    id: x.id, firstName: x.first_name, lastName: x.last_name, phone: x.phone_e164, email: x.email, city: x.city, countryCode: x.country_code,
    locale: x.locale, tags: x.tags, source: x.source, createdAt: x.created_at, consents: x.consents, totalOrders: x.total_orders,
    totalSpent: x.total_spent, firstOrderAt: x.first_order_at, lastOrderAt: x.last_order_at, rfmSegment: x.rfm_segment, churnRisk: x.churn_risk,
    predictedValue: x.predicted_value, birthday: x.birthday,
  }));
}

async function buildCsv(db: Queryable, segmentId: string, columns: ExportColumn[], masked: boolean): Promise<{ csv: string; rows: number }> {
  const parts = [exportCsvHeader(columns)];
  let after: string | null = null;
  let rows = 0;
  for (;;) {
    const page = await memberPage(db, segmentId, after);
    for (const c of page) parts.push(exportCsvLine(c, columns, { masked }));
    rows += page.length;
    if (page.length < PAGE) break;
    after = page[page.length - 1]!.id;
  }
  // BOM so Excel reads names in Hindi, Tamil, ... correctly.
  return { csv: '\uFEFF' + parts.join(''), rows };
}

async function audit(db: Queryable, actor: Actor, action: string, exportId: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'data_exports', $4, $5)`,
    [actor.workspaceId, actor.userId, action, exportId, after],
  );
}

export type StartExportResult =
  | { delivery: 'direct'; exportId: string; fileName: string; csv: string; rows: number }
  | { delivery: 'file'; exportId: string; rows: number };

/**
 * Starts an export. Small segments come back as the CSV itself; larger ones are queued for the
 * worker (the result says which). `opts.rateLimit` is off only in tests.
 */
export async function startSegmentExport(
  pool: Pool,
  actor: Actor,
  segmentId: string,
  input: { columns?: readonly unknown[] },
  opts: { rateLimit?: boolean; directMax?: number } = {},
): Promise<StartExportResult> {
  const access = exportAccess(actor.role);
  if (!access.allowed) throw new ExportError('forbidden', 'Your role cannot export contacts. Ask an owner or admin.');
  if (!isUuid(segmentId)) throw new ExportError('not_found', 'Segment not found.');
  const columns = cleanExportColumns(input.columns);
  if (opts.rateLimit !== false) {
    const person = await hitRateLimit(pool, 'segment-export:user', `${actor.workspaceId}:${actor.userId}`, { limit: EXPORT_RATE.perUserHour, windowSeconds: 3600 });
    const workspace = await hitRateLimit(pool, 'segment-export:workspace', actor.workspaceId, { limit: EXPORT_RATE.perWorkspaceDay, windowSeconds: 86_400 });
    if (!person.allowed || !workspace.allowed) {
      const mins = Math.ceil(Math.max(person.allowed ? 0 : person.resetSeconds, workspace.allowed ? 0 : workspace.resetSeconds) / 60);
      throw new ExportError('rate_limited', `Too many exports just now. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`);
    }
  }
  const directMax = opts.directMax ?? DIRECT_EXPORT_MAX_ROWS;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const s = await db.query<{ name: string }>(`select name from segments where id = $1 and archived_at is null`, [segmentId]);
    const name = s.rows[0]?.name;
    if (!name) throw new ExportError('not_found', 'Segment not found.');
    const n = await db.query<{ n: number }>(
      `select count(*)::int as n from segment_members sm join contacts c on c.id = sm.contact_id where sm.segment_id = $1 and ${LIVE_CONTACT}`,
      [segmentId],
    );
    const total = n.rows[0]!.n;
    if (!total) throw new ExportError('empty', 'This segment has no members to export.');
    const fileName = exportFileName(name);
    if (total <= directMax) {
      const { csv, rows } = await buildCsv(db, segmentId, columns, access.masked);
      const e = await db.query<{ id: string }>(
        `insert into data_exports (workspace_id, segment_id, segment_name, columns, masked, delivery, status, row_count, file_name, size_bytes,
                                   created_by, started_at, finished_at)
         values ($1, $2, $3, $4, $5, 'direct', 'done', $6, $7, $8, $9, now(), now()) returning id`,
        [actor.workspaceId, segmentId, name, columns, access.masked, rows, fileName, Buffer.byteLength(csv), actor.userId],
      );
      const exportId = e.rows[0]!.id;
      await audit(db, actor, 'segment.exported', exportId, { segment_id: segmentId, segment: name, rows, columns, masked: access.masked, delivery: 'direct' });
      return { delivery: 'direct', exportId, fileName, csv, rows };
    }
    const e = await db.query<{ id: string }>(
      `insert into data_exports (workspace_id, segment_id, segment_name, columns, masked, delivery, status, row_count, file_name, created_by)
       values ($1, $2, $3, $4, $5, 'file', 'queued', $6, $7, $8) returning id`,
      [actor.workspaceId, segmentId, name, columns, access.masked, total, fileName, actor.userId],
    );
    const exportId = e.rows[0]!.id;
    await audit(db, actor, 'segment.export_requested', exportId, { segment_id: segmentId, segment: name, rows: total, columns, masked: access.masked, delivery: 'file' });
    return { delivery: 'file', exportId, rows: total };
  });
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

/** Workspaces with exports to build or files to delete, or move-in files to process. */
export async function workspacesWithExportImportWork(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ out_workspace_id: string }>(`select out_workspace_id from app.workspaces_with_export_import_work($1)`, [limit]);
    return r.rows.map((x) => x.out_workspace_id);
  });
}

/** Builds this workspace's queued exports and deletes expired files. Returns how many were built. */
export async function runQueuedExports(pool: Pool, workspaceId: string, maxJobs = 5): Promise<number> {
  await withWorkspace(pool, sys(workspaceId), (db) =>
    db.query(`update data_exports set file_bytes = null, status = 'deleted' where file_bytes is not null and delete_after < now()`),
  );
  let built = 0;
  for (let i = 0; i < maxJobs; i++) {
    const job = await withWorkspace(pool, sys(workspaceId), async (db) => {
      const r = await db.query<{ id: string; segment_id: string | null; columns: string[]; masked: boolean; created_by: string; attempts: number }>(
        `update data_exports set status = 'running', started_at = now(), attempts = attempts + 1
          where id = (select id from data_exports
                       where status = 'queued' or (status = 'running' and started_at < now() - interval '30 minutes')
                       order by created_at limit 1 for update skip locked)
          returning id, segment_id, columns, masked, created_by, attempts`,
      );
      return r.rows[0] ?? null;
    });
    if (!job) break;
    try {
      if (job.attempts > 3) throw new Error('Gave up after 3 tries.');
      if (!job.segment_id) throw new Error('The segment was deleted.');
      await withWorkspace(pool, sys(workspaceId), async (db) => {
        // The exporter's role is checked again: someone removed meanwhile gets nothing.
        const m = await db.query<{ role: WorkspaceRole }>(`select role::text as role from workspace_members where user_id = $1 and workspace_id = $2 and status = 'active'`, [job.created_by, workspaceId]);
        const role = m.rows[0]?.role;
        const access = role ? exportAccess(role) : { allowed: false, masked: true };
        if (!access.allowed) throw new Error('The person who asked can no longer export contacts.');
        const { csv, rows } = await buildCsv(db, job.segment_id!, cleanExportColumns(job.columns), job.masked || access.masked);
        const bytes = Buffer.from(csv, 'utf8');
        await db.query(
          `update data_exports set status = 'done', file_bytes = $2, size_bytes = $3, row_count = $4, finished_at = now(), error = null,
                  download_expires_at = now() + make_interval(hours => $5), delete_after = now() + make_interval(days => $6)
            where id = $1`,
          [job.id, bytes, bytes.length, rows, EXPORT_LINK_HOURS, EXPORT_DELETE_DAYS],
        );
      });
      built++;
    } catch (err) {
      await withWorkspace(pool, sys(workspaceId), (db) =>
        db.query(`update data_exports set status = 'failed', finished_at = now(), error = $2 where id = $1`, [
          job.id,
          (err instanceof Error ? err.message : 'Could not build the file.').slice(0, 300),
        ]),
      );
    }
  }
  return built;
}

// ---------------------------------------------------------------------------
// History + download
// ---------------------------------------------------------------------------
export interface ExportSummary {
  id: string;
  segmentId: string | null;
  segmentName: string;
  delivery: 'direct' | 'file';
  status: 'queued' | 'running' | 'done' | 'failed' | 'deleted';
  rows: number | null;
  masked: boolean;
  columns: string[];
  fileName: string | null;
  sizeBytes: number | null;
  error: string | null;
  by: string | null;
  mine: boolean;
  /** True while the person who asked can still download it. */
  downloadable: boolean;
  downloadExpiresAt: Date | null;
  createdAt: Date;
}

export async function listSegmentExports(pool: Pool, actor: Actor, opts: { segmentId?: string; limit?: number } = {}): Promise<ExportSummary[]> {
  if (!exportAccess(actor.role).allowed) return [];
  const seg = opts.segmentId && isUuid(opts.segmentId) ? opts.segmentId : null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string; segment_id: string | null; segment_name: string; delivery: 'direct' | 'file'; status: ExportSummary['status']; row_count: number | null;
      masked: boolean; columns: string[]; file_name: string | null; size_bytes: number | null; error: string | null; by: string | null; created_by: string;
      download_expires_at: Date | null; has_file: boolean; created_at: Date;
    }>(
      `select e.id, e.segment_id, e.segment_name, e.delivery, e.status, e.row_count, e.masked, e.columns, e.file_name, e.size_bytes, e.error,
              u.email::text as by, e.created_by, e.download_expires_at, (e.file_bytes is not null) as has_file, e.created_at
         from data_exports e left join users u on u.id = e.created_by
        where ($1::uuid is null or e.segment_id = $1)
        order by e.created_at desc limit $2`,
      [seg, Math.min(Math.max(opts.limit ?? 20, 1), 100)],
    );
    const now = Date.now();
    return r.rows.map((x) => ({
      id: x.id, segmentId: x.segment_id, segmentName: x.segment_name, delivery: x.delivery, status: x.status, rows: x.row_count, masked: x.masked,
      columns: x.columns, fileName: x.file_name, sizeBytes: x.size_bytes, error: x.error, by: x.by, mine: x.created_by === actor.userId,
      downloadable: x.created_by === actor.userId && x.has_file && !!x.download_expires_at && x.download_expires_at.getTime() > now,
      downloadExpiresAt: x.download_expires_at, createdAt: x.created_at,
    }));
  });
}

/**
 * The file of a finished background export. Only the person who asked, while they may still
 * export, within EXPORT_LINK_HOURS of it being ready. Each download is audit-logged.
 */
export async function downloadSegmentExport(pool: Pool, actor: Actor, exportId: string): Promise<{ fileName: string; bytes: Buffer; rows: number }> {
  if (!exportAccess(actor.role).allowed) throw new ExportError('forbidden', 'Your role cannot export contacts.');
  if (!isUuid(exportId)) throw new ExportError('not_found', 'Export not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ file_name: string; file_bytes: Buffer | null; row_count: number; created_by: string; masked: boolean; expired: boolean }>(
      `select file_name, file_bytes, row_count, created_by, masked, (download_expires_at is null or download_expires_at <= now()) as expired
         from data_exports where id = $1 and delivery = 'file' and status = 'done'`,
      [exportId],
    );
    const e = r.rows[0];
    if (!e || e.created_by !== actor.userId) throw new ExportError('not_found', 'Export not found.');
    // A file built unmasked is not handed to someone whose role now only allows masked exports.
    if (!e.masked && exportAccess(actor.role).masked) throw new ExportError('forbidden', 'Your role can no longer download this file.');
    if (e.expired || !e.file_bytes) throw new ExportError('expired', 'This download link has expired. Export the segment again.');
    await db.query(`update data_exports set downloads = downloads + 1 where id = $1`, [exportId]);
    await audit(db, actor, 'segment.export_downloaded', exportId, { rows: e.row_count, file_name: e.file_name });
    return { fileName: e.file_name, bytes: e.file_bytes, rows: e.row_count };
  });
}

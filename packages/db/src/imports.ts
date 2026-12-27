import { createHash } from 'node:crypto';
import {
  CONSENT_METHODS,
  IMPORT_FIELDS,
  IMPORT_MAX_ROWS,
  assertCan,
  normalizeEmail,
  normalizePhone,
  formatBirthday,
  parseBirthday,
  parseCsv,
  splitFullName,
  combinePhone,
  importedMarketingConsent,
  parseOptIn,
  type ConsentMethod,
  type ImportMapping,
  type RowProblem,
  type WorkspaceRole,
} from '@nudgely/core';
export { PROBLEM_TEXT, type RowProblem } from '@nudgely/core';
import {
  prepareContact,
  upsertPrepared,
  type ContactInput,
  type IdentityLookup,
  type IdentityType,
  type PreparedContact,
} from './contacts';
import type { IdentityHasher } from './identity-hasher';
import { liveNotice, type NoticeChannel } from './compliance';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * CSV contact import (FR-CON-005/006, doc 07 §8.5, doc 09 C3).
 *
 * - Preview is a dry run: same parsing and checks, no writes.
 * - Marketing consent is granted only for channels the uploader declared, with a method, the
 *   wording customers saw, a date and an attestation. Without a declaration contacts stay
 *   "unknown" (FR-CON-006). An import never overrides an opt-out and never re-grants.
 * - Rows are processed in batches of 500, one transaction each. P1 runs in the request
 *   (≤ 25,000 rows); the async job path replaces this for larger files (doc 04 §8).
 */
const BATCH = 500;
const MAX_STORED_ERRORS = 10_000;


export interface ConsentDeclaration {
  channel: 'whatsapp' | 'email';
  method: ConsentMethod;
  /** What customers were told when they agreed. */
  noticeText: string;
  /** YYYY-MM-DD; when the list was collected (latest date if spread out). */
  collectedOn: string;
  attested: boolean;
  /** Where the proof of consent is kept (move-in from another provider), stored with each grant. */
  proofNote?: string;
}

export interface ImportRequest {
  fileName: string;
  csvText: string;
  mapping: ImportMapping;
  declarations: ConsentDeclaration[];
  /** Extra tag added to every imported contact, e.g. "diwali-fair-2026". */
  tag?: string;
  /** Also save the file's contacts as a list (a static segment) with this name, e.g. to send a campaign to. */
  listName?: string;
  /**
   * Moving in from another provider (move-in.ts): a yes/no "opted in" column. Declarations then
   * apply only to rows that say yes, and a clear no is kept as an opt-out (importedMarketingConsent).
   */
  optInColumn?: number;
  /** A separate country code column joined onto the mobile number. */
  countryCodeColumn?: number;
  /** Other columns kept as contact details (attributes). */
  attributeColumns?: Array<{ column: number; key: string }>;
  /** Saved on every contact's details, e.g. { moved_from: 'wati' }. */
  extraAttributes?: Record<string, string>;
  /** Contact source for new contacts (default 'import'). */
  source?: string;
  /** Row limit (default IMPORT_MAX_ROWS; background jobs allow more). */
  maxRows?: number;
  /** Called after each batch (background jobs record progress). */
  onProgress?: (processed: number, total: number) => Promise<void>;
}

export interface RowIssue {
  /** Line number in the file as a spreadsheet shows it (header = 1). */
  row: number;
  problem: RowProblem;
  /** Which column, when it helps (never the value). */
  field?: string;
}

export class ImportError extends Error {
  constructor(
    public readonly code: 'bad_file' | 'bad_mapping' | 'bad_declaration' | 'too_large',
    message: string,
  ) {
    super(message);
    this.name = 'ImportError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

// ---------------------------------------------------------------------------
// Parsing + row mapping (shared by preview and run)
// ---------------------------------------------------------------------------
interface MappedRow {
  row: number;
  input: ContactInput;
  issues: RowIssue[];
  /** The row's opted-in cell when an opt-in column is mapped (null = unclear or none). */
  optIn: boolean | null;
}

function parseAndMap(req: ImportRequest): { headers: string[]; rows: MappedRow[] } {
  let parsed;
  try {
    parsed = parseCsv(req.csvText, { maxRows: req.maxRows ?? IMPORT_MAX_ROWS });
  } catch (err) {
    const tooMany = err instanceof Error && /more than/.test(err.message);
    throw new ImportError(tooMany ? 'too_large' : 'bad_file', err instanceof Error ? err.message : 'Could not read the file.');
  }
  const m = req.mapping;
  for (const [field, idx] of Object.entries(m)) {
    if (!(IMPORT_FIELDS as readonly string[]).includes(field) || !Number.isInteger(idx) || idx! < 0 || idx! >= parsed.headers.length) {
      throw new ImportError('bad_mapping', 'The column choices do not match this file. Choose them again.');
    }
  }
  if (m.phone === undefined && m.email === undefined && m.shopify_customer_id === undefined) {
    throw new ImportError('bad_mapping', 'Choose the column with mobile numbers or emails.');
  }
  const okCol = (i: number | undefined) => i === undefined || (Number.isInteger(i) && i >= 0 && i < parsed.headers.length);
  if (!okCol(req.optInColumn) || !okCol(req.countryCodeColumn) || (req.attributeColumns ?? []).some((a) => !okCol(a.column) || !/^[a-z0-9_]{1,40}$/.test(a.key))) {
    throw new ImportError('bad_mapping', 'The column choices do not match this file. Choose them again.');
  }
  const raw = (r: string[], i: number | undefined) => (i === undefined ? '' : (r[i] ?? '').trim());
  const extraTag = req.tag?.trim().toLowerCase().slice(0, 50);
  const cell = (r: string[], f: keyof ImportMapping) => (m[f] === undefined ? '' : (r[m[f]!] ?? '').trim());

  const rows = parsed.rows.map((r, i): MappedRow => {
    const issues: RowIssue[] = [];
    const row = i + 2;
    const phoneRaw = req.countryCodeColumn === undefined ? cell(r, 'phone') : combinePhone(raw(r, req.countryCodeColumn), cell(r, 'phone'));
    const emailRaw = cell(r, 'email');
    if (phoneRaw) {
      const p = normalizePhone(phoneRaw);
      if (!p.ok) issues.push({ row, problem: 'invalid_phone', field: 'phone' });
    }
    if (emailRaw && !normalizeEmail(emailRaw)) issues.push({ row, problem: 'invalid_email', field: 'email' });
    const birthdayRaw = cell(r, 'birthday');
    const birthday = birthdayRaw ? parseBirthday(birthdayRaw) : null;
    if (birthdayRaw && !birthday) issues.push({ row, problem: 'invalid_birthday', field: 'birthday' });
    let { firstName, lastName } = { firstName: cell(r, 'first_name') || null, lastName: cell(r, 'last_name') || null };
    if (!firstName && !lastName && cell(r, 'full_name')) ({ firstName, lastName } = splitFullName(cell(r, 'full_name')));
    const tags = cell(r, 'tags')
      .split(/[,;]/)
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 20);
    if (extraTag) tags.push(extraTag);
    const attributes: Record<string, unknown> = { ...(req.extraAttributes ?? {}) };
    for (const a of req.attributeColumns ?? []) {
      const v = raw(r, a.column).slice(0, 500);
      if (v) attributes[a.key] = v;
    }
    if (birthday) attributes.birthday = formatBirthday(birthday);
    const optIn = req.optInColumn === undefined ? null : parseOptIn(raw(r, req.optInColumn));
    return {
      row,
      issues,
      optIn,
      input: {
        phone: phoneRaw || null,
        email: emailRaw && normalizeEmail(emailRaw) ? emailRaw : null,
        shopifyCustomerId: cell(r, 'shopify_customer_id') || null,
        firstName: firstName?.slice(0, 100) ?? null,
        lastName: lastName?.slice(0, 100) ?? null,
        tags,
        source: req.source ?? 'import',
        ...(Object.keys(attributes).length ? { attributes } : {}),
      },
    };
  });
  return { headers: parsed.headers, rows };
}

function validateDeclarations(decls: ConsentDeclaration[]): void {
  const seen = new Set<string>();
  const today = new Date().toISOString().slice(0, 10);
  for (const d of decls) {
    if (!['whatsapp', 'email'].includes(d.channel) || seen.has(d.channel)) {
      throw new ImportError('bad_declaration', 'Each channel can be declared once.');
    }
    seen.add(d.channel);
    if (!(CONSENT_METHODS as readonly string[]).includes(d.method)) {
      throw new ImportError('bad_declaration', 'Choose how these customers gave consent.');
    }
    if (d.noticeText.trim().length < 10) {
      throw new ImportError('bad_declaration', 'Write what customers were told when they agreed (at least 10 characters).');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.collectedOn) || Number.isNaN(Date.parse(d.collectedOn)) || d.collectedOn > today) {
      throw new ImportError('bad_declaration', 'Enter the date the consent was collected (not in the future).');
    }
    if (d.attested !== true) {
      throw new ImportError('bad_declaration', 'Confirm you can show proof of this consent.');
    }
  }
}

/** Per-batch identity cache: one query for the batch instead of one per identity. */
async function batchLookup(db: Queryable, preps: PreparedContact[]): Promise<IdentityLookup> {
  const map = new Map<string, string>();
  const key = (t: string, h: Buffer) => `${t}:${h.toString('hex')}`;
  const all = preps.flatMap((p) => (p.ok ? p.hashed : []));
  if (all.length) {
    const r = await db.query<{ type: string; value_hmac: Buffer; contact_id: string }>(
      'select type::text, value_hmac, contact_id from contact_identities where value_hmac = any($1::bytea[])',
      [all.map((i) => i.hmac)],
    );
    for (const x of r.rows) map.set(key(x.type, x.value_hmac), x.contact_id);
  }
  return {
    async get(_db, type: IdentityType, hmac) {
      return map.get(key(type, hmac));
    },
    added(type, hmac, contactId) {
      map.set(key(type, hmac), contactId);
    },
  };
}

// ---------------------------------------------------------------------------
// Preview (dry run)
// ---------------------------------------------------------------------------
export interface ImportPreview {
  headers: string[];
  totalRows: number;
  willCreate: number;
  willUpdate: number;
  willSkip: number;
  issueCounts: Partial<Record<RowProblem, number>>;
  issues: RowIssue[];
  sample: Array<{ row: number; name: string | null; phone: string | null; email: string | null }>;
}

export async function previewImport(pool: Pool, hasher: IdentityHasher, actor: Actor, req: ImportRequest): Promise<ImportPreview> {
  assertCan(actor.role, 'contacts.import');
  if (req.declarations.length) assertCan(actor.role, 'consents.opt_in');
  validateDeclarations(req.declarations); // fail before the user reaches the Import button
  const { headers, rows } = parseAndMap(req);
  const preps = await Promise.all(rows.map((r) => prepareContact(hasher, actor.workspaceId, r.input)));

  const existing = await withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' as const }, (db) => batchLookup(db, preps));
  let willCreate = 0;
  let willUpdate = 0;
  let willSkip = 0;
  const issues: RowIssue[] = [];
  const seenInFile = new Map<string, number>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const p = preps[i]!;
    issues.push(...r.issues);
    if (!p.ok) {
      willSkip++;
      issues.push({ row: r.row, problem: 'no_identity' });
      continue;
    }
    const keys = p.hashed.map((h) => `${h.type}:${h.hmac.toString('hex')}`);
    const earlier = keys.map((k) => seenInFile.get(k)).find((v) => v !== undefined);
    let inDb = false;
    for (const h of p.hashed) if (await existing.get(pool, h.type, h.hmac)) inDb = true;
    if (earlier !== undefined) issues.push({ row: r.row, problem: 'duplicate_in_file' });
    else if (inDb) willUpdate++;
    else willCreate++;
    for (const k of keys) if (!seenInFile.has(k)) seenInFile.set(k, r.row);
  }
  issues.sort((a, b) => a.row - b.row);
  const issueCounts: ImportPreview['issueCounts'] = {};
  for (const x of issues) issueCounts[x.problem] = (issueCounts[x.problem] ?? 0) + 1;
  return {
    headers,
    totalRows: rows.length,
    willCreate,
    willUpdate,
    willSkip,
    issueCounts,
    issues: issues.slice(0, 200),
    sample: preps.slice(0, 5).map((p, i) => ({
      row: rows[i]!.row,
      name: [rows[i]!.input.firstName, rows[i]!.input.lastName].filter(Boolean).join(' ') || null,
      phone: p.ok ? p.phone : null,
      email: p.ok ? p.email : null,
    })),
  };
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------
export interface ImportResult {
  importId: string;
  totalRows: number;
  created: number;
  updated: number;
  skipped: number;
  consentGranted: number;
  consentKeptWithdrawn: number;
  /** Rows whose opted-in column said no, kept as WhatsApp opt-outs. */
  optedOut: number;
  issueCounts: Partial<Record<RowProblem, number>>;
  /** The list made from the file, when one was asked for. */
  segmentId?: string;
}

export async function runImport(pool: Pool, hasher: IdentityHasher, actor: Actor, req: ImportRequest): Promise<ImportResult> {
  assertCan(actor.role, 'contacts.import');
  if (req.declarations.length) assertCan(actor.role, 'consents.opt_in');
  validateDeclarations(req.declarations);
  const { rows } = parseAndMap(req);
  const fileName = req.fileName.trim().slice(0, 255) || 'contacts.csv';
  const ctx = { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' as const };

  const job = await withWorkspace(pool, ctx, async (db) => {
    const r = await db.query<{ id: string }>(
      `insert into import_jobs (workspace_id, file_name, file_sha256, mapping, declaration, total_rows, created_by)
       values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [
        actor.workspaceId,
        fileName,
        createHash('sha256').update(req.csvText).digest(),
        req.mapping,
        JSON.stringify(req.declarations.map((d) => ({ ...d, noticeText: d.noticeText.trim() }))),
        rows.length,
        actor.userId,
      ],
    );
    return r.rows[0]!.id;
  });

  // A declaration quoting the live notice word for word records that version; anything else
  // is kept as the declared text under 'import'.
  const noticeVersion: Record<string, string> = {};
  await withWorkspace(pool, ctx, async (db) => {
    for (const d of req.declarations) {
      const n = await liveNotice(db, d.channel as NoticeChannel, 'marketing');
      noticeVersion[d.channel] = n && n.text.trim() === d.noticeText.trim() ? String(n.version) : 'import';
    }
  });
  const counts = { created: 0, updated: 0, skipped: 0, consentGranted: 0, consentKeptWithdrawn: 0, optedOut: 0 };
  const hasOptInColumn = req.optInColumn !== undefined;
  const issues: RowIssue[] = [];
  const touched = new Set<string>();
  try {
    for (let start = 0; start < rows.length; start += BATCH) {
      const batch = rows.slice(start, start + BATCH);
      const preps = await Promise.all(batch.map((r) => prepareContact(hasher, actor.workspaceId, r.input)));
      await withWorkspace(pool, ctx, async (db) => {
        const lookup = await batchLookup(db, preps);
        for (let i = 0; i < batch.length; i++) {
          const r = batch[i]!;
          const p = preps[i]!;
          issues.push(...r.issues);
          if (!p.ok) {
            counts.skipped++;
            issues.push({ row: r.row, problem: 'no_identity' });
            continue;
          }
          const res = await upsertPrepared(db, actor.workspaceId, p, lookup);
          if (res.conflicts.length) issues.push({ row: r.row, problem: 'conflict', field: res.conflicts.map((c) => c.type).join(' ') });
          const repeat = touched.has(res.contactId);
          if (repeat) issues.push({ row: r.row, problem: 'duplicate_in_file' });
          else if (res.created) counts.created++;
          else counts.updated++;
          touched.add(res.contactId);
          // A contact created by this row has no consent yet: skip the lookup.
          const fresh = res.created && !repeat;

          // A clear "no" in the old provider's opted-in column: keep it as a WhatsApp opt-out,
          // unless this contact already has a consent record here (ours is newer or as good).
          if (hasOptInColumn && p.phone && importedMarketingConsent({ brandConfirmed: false, hasOptInColumn, rowOptIn: r.optIn }) === 'withdraw') {
            const has = fresh
              ? false
              : ((await db.query(`select 1 from consents where contact_id = $1 and channel = 'whatsapp' and purpose = 'marketing'`, [res.contactId])).rowCount ?? 0) > 0;
            if (!has) {
              await db.query(
                `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source,
                                             actor_type, actor_id, evidence)
                 values ($1, $2, 'whatsapp', 'marketing', 'withdraw', 'import', 'csv_import_opt_out', 'user', $3,
                         jsonb_build_object('import_id', $4::uuid, 'row', $5::int, 'actor_email', (select email::text from users where id = $3)))`,
                [actor.workspaceId, res.contactId, actor.userId, job, r.row],
              );
              counts.optedOut++;
            }
          }
          for (const d of req.declarations) {
            if ((d.channel === 'whatsapp' && !p.phone) || (d.channel === 'email' && !p.email)) continue;
            if (importedMarketingConsent({ brandConfirmed: true, hasOptInColumn, rowOptIn: r.optIn }) !== 'grant') continue;
            const status = fresh
              ? undefined
              : (
                  await db.query<{ status: string }>(
                    `select status::text from consents where contact_id = $1 and channel = $2 and purpose = 'marketing'`,
                    [res.contactId, d.channel],
                  )
                ).rows[0]?.status;
            if (status === 'withdrawn') {
              counts.consentKeptWithdrawn++;
              continue;
            }
            if (status) continue; // already granted: keep the original evidence
            await db.query(
              `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source,
                                           actor_type, actor_id, occurred_at, evidence)
               values ($1, $2, $3, 'marketing', 'grant', $10, 'csv_import_declared', 'user', $4, ($5::date)::timestamp at time zone 'Asia/Kolkata',
                       jsonb_build_object('import_id', $6::uuid, 'row', $7::int, 'method', $8::text,
                                          'notice_text', $9::text, 'actor_email', (select email::text from users where id = $4))
                       || case when $11::text is null then '{}'::jsonb else jsonb_build_object('proof_note', $11::text) end)`,
              [actor.workspaceId, res.contactId, d.channel, actor.userId, d.collectedOn, job, r.row, d.method, d.noticeText.trim(), noticeVersion[d.channel] ?? 'import', d.proofNote?.trim().slice(0, 500) || null],
            );
            counts.consentGranted++;
          }
        }
      });
      await req.onProgress?.(Math.min(start + BATCH, rows.length), rows.length);
    }
  } catch (err) {
    await withWorkspace(pool, ctx, (db) =>
      db.query(
        `update import_jobs set status = 'failed', failure = $2, completed_at = now(),
                created_count = $3, updated_count = $4, skipped_count = $5 where id = $1`,
        [job, err instanceof Error ? err.message.slice(0, 500) : 'unknown error', counts.created, counts.updated, counts.skipped],
      ),
    );
    throw err;
  }

  issues.sort((a, b) => a.row - b.row);
  const issueCounts: ImportResult['issueCounts'] = {};
  for (const x of issues) issueCounts[x.problem] = (issueCounts[x.problem] ?? 0) + 1;
  await withWorkspace(pool, ctx, async (db) => {
    await db.query(
      `update import_jobs set status = 'done', completed_at = now(), created_count = $2, updated_count = $3,
              skipped_count = $4, consent_granted = $5, consent_kept_withdrawn = $6, errors = $7 where id = $1`,
      [job, counts.created, counts.updated, counts.skipped, counts.consentGranted, counts.consentKeptWithdrawn, JSON.stringify(issues.slice(0, MAX_STORED_ERRORS))],
    );
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'contacts.import', 'import_jobs', $3,
               jsonb_build_object('file_name', $4::text, 'rows', $5::int, 'created', $6::int, 'updated', $7::int,
                                  'skipped', $8::int, 'consent_granted', $9::int, 'channels', $10::text[], 'opted_out', $11::int))`,
      [actor.workspaceId, actor.userId, job, fileName, rows.length, counts.created, counts.updated, counts.skipped, counts.consentGranted, req.declarations.map((d) => d.channel), counts.optedOut],
    );
  });
  let segmentId: string | undefined;
  const listName = req.listName?.trim().replace(/\s+/g, ' ').slice(0, 100);
  if (listName && touched.size) {
    assertCan(actor.role, 'segments.write');
    segmentId = await withWorkspace(pool, ctx, async (db) => {
      const taken = await db.query<{ name: string }>(`select name from segments where name like $1 || '%'`, [listName]);
      const names = new Set(taken.rows.map((x) => x.name));
      let name = listName;
      for (let i = 2; names.has(name); i++) name = `${listName} (${i})`;
      const seg = await db.query<{ id: string }>(
        `insert into segments (workspace_id, name, description, kind, definition, created_by, member_count, last_computed_at)
         values ($1, $2, $3, 'static', '{"op": "and", "rules": []}', $4, $5, now()) returning id`,
        [actor.workspaceId, name, `The ${touched.size} contacts in ${fileName}, imported ${new Date().toISOString().slice(0, 10)}.`, actor.userId, touched.size],
      );
      const id = seg.rows[0]!.id;
      await db.query(`insert into segment_members (workspace_id, segment_id, contact_id) select $1, $2, unnest($3::uuid[]) on conflict do nothing`, [
        actor.workspaceId,
        id,
        [...touched],
      ]);
      return id;
    });
  }
  return { importId: job, totalRows: rows.length, ...counts, issueCounts, ...(segmentId ? { segmentId } : {}) };
}

// ---------------------------------------------------------------------------
// History + error report
// ---------------------------------------------------------------------------
export interface ImportSummary {
  id: string;
  fileName: string;
  status: 'running' | 'done' | 'failed';
  totalRows: number;
  created: number;
  updated: number;
  skipped: number;
  consentGranted: number;
  consentKeptWithdrawn: number;
  channels: string[];
  issueCount: number;
  by: string | null;
  createdAt: Date;
}

export async function listImports(pool: Pool, actor: Actor, limit = 20): Promise<ImportSummary[]> {
  assertCan(actor.role, 'contacts.import');
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' as const }, async (db) => {
    const r = await db.query<{
      id: string; file_name: string; status: ImportSummary['status']; total_rows: number; created_count: number; updated_count: number;
      skipped_count: number; consent_granted: number; consent_kept_withdrawn: number; channels: string[] | null; issue_count: number;
      by: string | null; created_at: Date;
    }>(
      `select j.id, j.file_name, j.status, j.total_rows, j.created_count, j.updated_count, j.skipped_count, j.consent_granted,
              j.consent_kept_withdrawn, array(select jsonb_array_elements(j.declaration) ->> 'channel') as channels,
              jsonb_array_length(j.errors) as issue_count, u.email::text as by, j.created_at
         from import_jobs j left join users u on u.id = j.created_by
        order by j.created_at desc limit $1`,
      [Math.min(Math.max(limit, 1), 100)],
    );
    return r.rows.map((x) => ({
      id: x.id, fileName: x.file_name, status: x.status, totalRows: x.total_rows, created: x.created_count, updated: x.updated_count,
      skipped: x.skipped_count, consentGranted: x.consent_granted, consentKeptWithdrawn: x.consent_kept_withdrawn,
      channels: x.channels ?? [], issueCount: x.issue_count, by: x.by, createdAt: x.created_at,
    }));
  });
}

export async function getImportIssues(pool: Pool, actor: Actor, importId: string): Promise<{ fileName: string; issues: RowIssue[] } | null> {
  assertCan(actor.role, 'contacts.import');
  if (!/^[0-9a-f-]{36}$/i.test(importId)) return null;
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' as const }, async (db) => {
    const r = await db.query<{ file_name: string; errors: RowIssue[] }>('select file_name, errors from import_jobs where id = $1', [importId]);
    return r.rows[0] ? { fileName: r.rows[0].file_name, issues: r.rows[0].errors } : null;
  });
}

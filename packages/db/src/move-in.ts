import { createHash } from 'node:crypto';
import {
  CONSENT_METHODS,
  MOVE_IN_MAX_BYTES,
  MOVE_IN_MAX_ROWS,
  MOVE_IN_PROVIDERS,
  ChatExportError,
  assertCan,
  can,
  chatTitleFromFileName,
  checkMoveInPlan,
  cleanMime,
  guessParties,
  normalizePhone,
  parseChatExport,
  parseCsv,
  phoneFromLabel,
  safeFilename,
  toImportMapping,
  type ChatMediaKind,
  type ConsentMethod,
  type MoveInPlan,
  type MoveInProvider,
  type WorkspaceRole,
} from '@nudgely/core';
import { prepareContact, upsertPrepared } from './contacts';
import type { IdentityHasher } from './identity-hasher';
import { ImportError, runImport, type ConsentDeclaration, type ImportRequest } from './imports';
import { MEDIA_JSON, mediaRefFrom, type MediaRef } from './media';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';
import { ZipError, isZip, readZip } from './zip';

/**
 * Moving in from another WhatsApp provider or from the WhatsApp Business app (E8).
 *
 * - Contacts: a provider's CSV export, mapped with an editable preset (core move-in.ts), runs as a
 *   background job through the normal contact import (runImport): deduped by phone, a row report
 *   of skipped rows, and consent only as importedMarketingConsent allows — the brand must confirm
 *   they collected marketing consent, say how and where the proof is; a row whose opted-in column
 *   says yes then gets WhatsApp marketing consent, a clear no is kept as an opt-out, the rest
 *   arrive without marketing consent.
 * - Chats: a WhatsApp "Export chat" .txt or .zip. Uploaded as a draft, the brand confirms which
 *   author is the business and the customer's number, then the worker attaches the messages to
 *   that contact as imported history (imported_chat_messages): never sent, never billed, never in
 *   analytics. Media from a .zip is kept as files on the messages when the export included it.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest();

export class MoveInError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'too_large' | 'group_chat',
    message: string,
  ) {
    super(message);
    this.name = 'MoveInError';
  }
}

async function audit(db: Queryable, actor: Actor, action: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'move_in_jobs', $4, $5)`,
    [actor.workspaceId, actor.userId, action, id, after],
  );
}

// ---------------------------------------------------------------------------
// Contacts from another provider
// ---------------------------------------------------------------------------
export interface MoveInConsent {
  method: ConsentMethod;
  /** What customers were told when they agreed. */
  noticeText: string;
  /** YYYY-MM-DD. */
  collectedOn: string;
  /** Where the proof is kept, e.g. "WATI opt-in widget on our site; screenshots in our Drive". */
  proofNote: string;
  attested: boolean;
}

export interface MoveInContactsRequest {
  fileName: string;
  csvText: string;
  provider: MoveInProvider;
  plan: MoveInPlan;
  /** Only when the brand confirms they collected WhatsApp marketing consent. */
  consent?: MoveInConsent | null;
  tag?: string;
  listName?: string;
}

function checkConsent(c: MoveInConsent): void {
  const today = new Date().toISOString().slice(0, 10);
  if (!(CONSENT_METHODS as readonly string[]).includes(c.method)) throw new MoveInError('invalid', 'Choose how these customers gave consent.');
  if (c.noticeText.trim().length < 10) throw new MoveInError('invalid', 'Write what customers were told when they agreed (at least 10 characters).');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(c.collectedOn) || Number.isNaN(Date.parse(c.collectedOn)) || c.collectedOn > today) {
    throw new MoveInError('invalid', 'Enter the date the consent was collected (not in the future).');
  }
  if (c.proofNote.trim().length < 5) throw new MoveInError('invalid', 'Say where the proof of consent is kept.');
  if (c.attested !== true) throw new MoveInError('invalid', 'Confirm you collected this consent and can show proof.');
}

/** Checks the file and queues it. The worker imports it; progress shows on the move-in page. */
export async function queueMoveInContacts(pool: Pool, actor: Actor, req: MoveInContactsRequest): Promise<{ jobId: string; rows: number }> {
  assertCan(actor.role, 'contacts.import');
  if (req.consent) {
    assertCan(actor.role, 'consents.opt_in');
    checkConsent(req.consent);
  }
  if (!(MOVE_IN_PROVIDERS as readonly string[]).includes(req.provider)) throw new MoveInError('invalid', 'Choose the provider you are moving from.');
  if (Buffer.byteLength(req.csvText) > MOVE_IN_MAX_BYTES) throw new MoveInError('too_large', 'The file is larger than 16 MB. Split it into smaller files.');
  let parsed;
  try {
    parsed = parseCsv(req.csvText, { maxRows: MOVE_IN_MAX_ROWS });
  } catch (err) {
    throw new MoveInError('invalid', err instanceof Error ? err.message : 'Could not read the file.');
  }
  const problem = checkMoveInPlan(req.plan, parsed.headers.length);
  if (problem) throw new MoveInError('invalid', problem);
  if (!parsed.rows.length) throw new MoveInError('invalid', 'The file has no rows.');
  const fileName = req.fileName.trim().slice(0, 255) || 'contacts.csv';
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string }>(
      `insert into move_in_jobs (workspace_id, kind, provider, file_name, file_sha256, file_bytes, options, total, created_by)
       values ($1, 'contacts', $2, $3, $4, $5, $6, $7, $8) returning id`,
      [
        actor.workspaceId,
        req.provider,
        fileName,
        sha(req.csvText),
        Buffer.from(req.csvText, 'utf8'),
        { plan: req.plan, consent: req.consent ?? null, tag: req.tag?.trim().slice(0, 50) || null, listName: req.listName?.trim().slice(0, 100) || null },
        parsed.rows.length,
        actor.userId,
      ],
    );
    const jobId = r.rows[0]!.id;
    await audit(db, actor, 'move_in.contacts_queued', jobId, {
      file_name: fileName,
      provider: req.provider,
      rows: parsed.rows.length,
      consent_confirmed: !!req.consent,
      opt_in_column: req.plan.mapping.opted_in !== undefined,
    });
    return { jobId, rows: parsed.rows.length };
  });
}

/** The import request the worker runs for a queued contacts job (exported for tests). */
export function moveInImportRequest(
  job: { fileName: string; provider: MoveInProvider; options: { plan: MoveInPlan; consent: MoveInConsent | null; tag: string | null; listName: string | null } },
  csvText: string,
): ImportRequest {
  const { plan, consent } = job.options;
  const declarations: ConsentDeclaration[] = consent
    ? [{ channel: 'whatsapp', method: consent.method, noticeText: consent.noticeText, collectedOn: consent.collectedOn, attested: consent.attested, proofNote: consent.proofNote }]
    : [];
  const attributeColumns = [...plan.attributes];
  if (plan.mapping.created_at !== undefined) attributeColumns.push({ column: plan.mapping.created_at, key: 'provider_created_at' });
  return {
    fileName: job.fileName,
    csvText,
    mapping: toImportMapping(plan.mapping),
    declarations,
    tag: job.options.tag ?? `moved-from-${job.provider}`,
    ...(job.options.listName ? { listName: job.options.listName } : {}),
    ...(plan.mapping.opted_in !== undefined ? { optInColumn: plan.mapping.opted_in } : {}),
    ...(plan.mapping.country_code !== undefined ? { countryCodeColumn: plan.mapping.country_code } : {}),
    attributeColumns,
    extraAttributes: { moved_from: job.provider },
    maxRows: MOVE_IN_MAX_ROWS,
  };
}

// ---------------------------------------------------------------------------
// WhatsApp chat exports
// ---------------------------------------------------------------------------
export interface ChatPreview {
  jobId: string;
  fileName: string;
  title: string | null;
  authors: string[];
  messages: number;
  firstAt: string | null;
  lastAt: string | null;
  mediaInFile: number;
  business: string | null;
  customer: string | null;
  /** Suggested customer number (from the chat name or the author), E.164. */
  suggestedPhone: string | null;
}

interface ChatFile {
  text: string;
  media: Map<string, Buffer>;
}

function readChatFile(fileName: string, bytes: Buffer): ChatFile {
  if (isZip(bytes)) {
    let entries;
    try {
      entries = readZip(bytes);
    } catch (err) {
      throw new MoveInError('invalid', err instanceof ZipError ? err.message : 'Could not open the .zip file.');
    }
    const txt = entries.filter((e) => /\.txt$/i.test(e.name));
    if (txt.length !== 1) throw new MoveInError('invalid', 'The .zip should hold one chat (one .txt file). Upload each chat separately.');
    return { text: txt[0]!.bytes.toString('utf8'), media: new Map(entries.filter((e) => !/\.txt$/i.test(e.name)).map((e) => [e.name, e.bytes])) };
  }
  if (!/\.txt$/i.test(fileName) && bytes.includes(0)) throw new MoveInError('invalid', 'Upload the .txt or .zip file from WhatsApp’s Export chat.');
  return { text: bytes.toString('utf8'), media: new Map() };
}

function parseChat(file: ChatFile) {
  try {
    return parseChatExport(file.text);
  } catch (err) {
    throw new MoveInError('invalid', err instanceof ChatExportError ? err.message : 'Could not read the chat.');
  }
}

/** Saves an uploaded chat export as a draft and says what is in it. */
export async function uploadChatExport(pool: Pool, actor: Actor, input: { fileName: string; bytes: Uint8Array }): Promise<ChatPreview> {
  assertCan(actor.role, 'contacts.import');
  assertCan(actor.role, 'inbox.reply');
  const bytes = Buffer.from(input.bytes);
  if (bytes.length > MOVE_IN_MAX_BYTES) throw new MoveInError('too_large', 'The file is larger than 16 MB. Export the chat without media, or a shorter period.');
  const fileName = safeFilename(input.fileName, 'chat.txt').slice(0, 255);
  const file = readChatFile(fileName, bytes);
  const p = parseChat(file);
  if (p.authors.length > 2) throw new MoveInError('group_chat', 'This looks like a group chat. Only one-to-one chats with a customer can be imported.');
  const title = chatTitleFromFileName(fileName);
  const parties = guessParties(p.authors, title);
  const raw = phoneFromLabel(parties.customer) ?? phoneFromLabel(title);
  const norm = raw ? normalizePhone(raw) : null;
  const preview: Omit<ChatPreview, 'jobId'> = {
    fileName,
    title,
    authors: p.authors,
    messages: p.messages.length,
    firstAt: p.messages[0]?.at.toISOString() ?? null,
    lastAt: p.messages.at(-1)?.at.toISOString() ?? null,
    mediaInFile: file.media.size,
    business: parties.business,
    customer: parties.customer,
    suggestedPhone: norm?.ok ? norm.e164 : null,
  };
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string }>(
      `insert into move_in_jobs (workspace_id, kind, provider, status, file_name, file_sha256, file_bytes, total, result, created_by)
       values ($1, 'chats', 'whatsapp_app', 'draft', $2, $3, $4, $5, $6, $7) returning id`,
      [actor.workspaceId, fileName, sha(bytes), bytes, p.messages.length, { preview }, actor.userId],
    );
    return { jobId: r.rows[0]!.id, ...preview };
  });
}

/** The brand says who is who; the worker then imports the chat. */
export async function confirmChatImport(
  pool: Pool,
  actor: Actor,
  jobId: string,
  input: { businessAuthor: string; customerPhone: string; customerName?: string },
): Promise<void> {
  assertCan(actor.role, 'contacts.import');
  assertCan(actor.role, 'inbox.reply');
  if (!isUuid(jobId)) throw new MoveInError('not_found', 'Upload not found.');
  const phone = normalizePhone(input.customerPhone);
  if (!phone.ok) throw new MoveInError('invalid', 'Enter the customer’s mobile number with the country code.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ result: { preview?: { authors?: string[] } } }>(
      `select result from move_in_jobs where id = $1 and kind = 'chats' and status = 'draft' and created_by = $2 for update`,
      [jobId, actor.userId],
    );
    const job = r.rows[0];
    if (!job) throw new MoveInError('not_found', 'Upload not found. Upload the chat again.');
    const authors = job.result.preview?.authors ?? [];
    if (!authors.includes(input.businessAuthor) && !(authors.length === 1 && input.businessAuthor === '')) {
      throw new MoveInError('invalid', 'Choose which name in the chat is your business.');
    }
    await db.query(`update move_in_jobs set status = 'queued', options = $2 where id = $1`, [
      jobId,
      { businessAuthor: input.businessAuthor, customerPhone: phone.e164, customerName: input.customerName?.trim().slice(0, 100) || null },
    ]);
    await audit(db, actor, 'move_in.chat_confirmed', jobId, { authors: authors.length });
  });
}

/** Removes a draft upload the brand does not want. */
export async function discardChatUpload(pool: Pool, actor: Actor, jobId: string): Promise<void> {
  assertCan(actor.role, 'contacts.import');
  if (!isUuid(jobId)) return;
  await withWorkspace(pool, ctx(actor), (db) =>
    db.query(`update move_in_jobs set status = 'failed', file_bytes = null, error = 'Discarded', finished_at = now() where id = $1 and status = 'draft' and created_by = $2`, [
      jobId,
      actor.userId,
    ]),
  );
}

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  mp4: 'video/mp4', '3gp': 'video/3gpp', mov: 'video/quicktime', opus: 'audio/ogg', ogg: 'audio/ogg', m4a: 'audio/mp4',
  mp3: 'audio/mpeg', aac: 'audio/aac', amr: 'audio/amr', pdf: 'application/pdf', vcf: 'text/vcard',
};
const mediaKind = (k: ChatMediaKind) => (k === 'image' || k === 'video' || k === 'audio' || k === 'sticker' ? k : 'document');

/** Finds the customer by number, or adds them (needs the hasher). */
async function contactForPhone(db: Queryable, workspaceId: string, hasher: IdentityHasher, phone: string, name: string | null): Promise<string | null> {
  const r = await db.query<{ id: string }>(
    `select id from contacts where phone_e164 = $1 and deleted_at is null and pseudonymised_at is null order by created_at limit 1`,
    [phone],
  );
  if (r.rows[0]) return r.rows[0].id;
  const [first, ...rest] = (name ?? '').split(/\s+/).filter(Boolean);
  const p = await prepareContact(hasher, workspaceId, {
    phone,
    firstName: first?.slice(0, 100) ?? null,
    lastName: rest.join(' ').slice(0, 100) || null,
    source: 'whatsapp_export',
    tags: ['whatsapp-export'],
  });
  if (!p.ok) return null;
  return (await upsertPrepared(db, workspaceId, p)).contactId;
}

interface ClaimedJob {
  id: string;
  kind: 'contacts' | 'chats';
  provider: MoveInProvider | 'whatsapp_app' | null;
  file_name: string;
  file_bytes: Buffer;
  options: Record<string, unknown>;
  created_by: string;
  attempts: number;
}

async function finish(pool: Pool, workspaceId: string, jobId: string, ok: boolean, patch: { result?: Record<string, unknown>; issues?: unknown[]; error?: string; importJobId?: string }) {
  await withWorkspace(pool, sys(workspaceId), (db) =>
    db.query(
      `update move_in_jobs set status = $2::text, file_bytes = null, finished_at = now(), progress = case when $2::text = 'done' then 100 else progress end,
              result = result || $3::jsonb, issues = $4::jsonb, error = $5, import_job_id = coalesce($6, import_job_id)
        where id = $1`,
      [jobId, ok ? 'done' : 'failed', patch.result ?? {}, JSON.stringify((patch.issues ?? []).slice(0, 10_000)), patch.error?.slice(0, 500) ?? null, patch.importJobId ?? null],
    ),
  );
}

async function progress(pool: Pool, workspaceId: string, jobId: string, processed: number, total: number) {
  await withWorkspace(pool, sys(workspaceId), (db) =>
    db.query(`update move_in_jobs set processed = $2::int, total = $3::int, progress = least(99, ($2::int * 100 / greatest($3::int, 1))) where id = $1`, [jobId, processed, total]),
  );
}

async function processChatJob(pool: Pool, workspaceId: string, hasher: IdentityHasher, job: ClaimedJob): Promise<void> {
  const opts = job.options as { businessAuthor?: string; customerPhone?: string; customerName?: string | null };
  const file = readChatFile(job.file_name, job.file_bytes);
  const p = parseChat(file);
  const issues: Array<{ message: number; problem: string }> = [];
  const contactId = await withWorkspace(pool, sys(workspaceId), (db) =>
    contactForPhone(db, workspaceId, hasher, String(opts.customerPhone), opts.customerName ?? (p.authors.find((a) => a !== opts.businessAuthor) ?? null)),
  );
  if (!contactId) throw new Error('The customer’s number is not valid.');
  let inserted = 0;
  let duplicates = 0;
  let media = 0;
  const seen = new Map<string, number>();
  const BATCH = 500;
  for (let start = 0; start < p.messages.length; start += BATCH) {
    const batch = p.messages.slice(start, start + BATCH);
    await withWorkspace(pool, sys(workspaceId), async (db) => {
      for (const m of batch) {
        // Same time, author and text seen n times before → the n-th copy (a longer re-export dedupes).
        const base = `${m.at.toISOString()}\u0000${m.author ?? ''}\u0000${m.text}\u0000${m.media?.filename ?? m.media?.kind ?? ''}`;
        const n = seen.get(base) ?? 0;
        seen.set(base, n + 1);
        const direction = m.system ? 'system' : m.author === opts.businessAuthor ? 'out' : 'in';
        let mediaFileId: string | null = null;
        const fname = m.media?.filename ?? null;
        if (fname) {
          const bytes = file.media.get(fname);
          if (bytes) {
            const ext = fname.split('.').pop()?.toLowerCase() ?? '';
            const f = await db.query<{ id: string }>(
              `insert into media_files (workspace_id, contact_id, direction, kind, mime, filename, size_bytes, sha256, bytes, status, created_by, stored_at)
               values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'stored', $10, now()) returning id`,
              [
                workspaceId,
                contactId,
                direction === 'out' ? 'out' : 'in',
                mediaKind(m.media!.kind),
                cleanMime(MIME_BY_EXT[ext] ?? null),
                safeFilename(fname, 'file'),
                bytes.length,
                createHash('sha256').update(bytes).digest('hex'),
                bytes,
                job.created_by,
              ],
            );
            mediaFileId = f.rows[0]!.id;
          } else if (file.media.size) issues.push({ message: m.index + 1, problem: `File ${fname.slice(0, 80)} was not in the .zip (or was larger than 16 MB)` });
        }
        const r = await db.query(
          `insert into imported_chat_messages (workspace_id, contact_id, move_in_job_id, direction, author, body, sent_at, media_filename, media_file_id, dedupe_key)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           on conflict (workspace_id, contact_id, dedupe_key) do nothing`,
          [
            workspaceId,
            contactId,
            job.id,
            direction,
            m.author?.slice(0, 200) ?? null,
            m.text || (m.deleted ? 'This message was deleted' : null),
            m.at,
            fname?.slice(0, 200) ?? (m.media ? `${m.media.kind} (not included in the export)` : null),
            mediaFileId,
            sha(`${base}\u0000${n}`),
          ],
        );
        if (r.rowCount) {
          inserted++;
          if (mediaFileId) media++;
        } else {
          duplicates++;
          if (mediaFileId) await db.query(`delete from media_files where id = $1`, [mediaFileId]);
        }
      }
    });
    await progress(pool, workspaceId, job.id, Math.min(start + BATCH, p.messages.length), p.messages.length);
  }
  await withWorkspace(pool, sys(workspaceId), (db) =>
    db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'move_in.chat_imported', 'contacts', $3, $4)`,
      [workspaceId, job.created_by, contactId, { job_id: job.id, messages: inserted, duplicates, media }],
    ),
  );
  await finish(pool, workspaceId, job.id, true, { result: { contactId, messages: inserted, duplicates, media }, issues });
}

async function processContactsJob(pool: Pool, workspaceId: string, hasher: IdentityHasher, job: ClaimedJob, role: WorkspaceRole): Promise<void> {
  const req = moveInImportRequest(
    { fileName: job.file_name, provider: (job.provider ?? 'other') as MoveInProvider, options: job.options as never },
    job.file_bytes.toString('utf8'),
  );
  req.onProgress = (done, total) => progress(pool, workspaceId, job.id, done, total);
  const res = await runImport(pool, hasher, { workspaceId, userId: job.created_by, role }, req);
  await finish(pool, workspaceId, job.id, true, {
    importJobId: res.importId,
    result: {
      created: res.created,
      updated: res.updated,
      skipped: res.skipped,
      consentGranted: res.consentGranted,
      consentKeptWithdrawn: res.consentKeptWithdrawn,
      optedOut: res.optedOut,
      issueCounts: res.issueCounts,
      ...(res.segmentId ? { segmentId: res.segmentId } : {}),
    },
  });
}

/** Worker: clears stale drafts and processes this workspace's queued move-in files, one at a time. */
export async function runMoveInJobs(pool: Pool, workspaceId: string, hasher: IdentityHasher, maxJobs = 3): Promise<number> {
  await withWorkspace(pool, sys(workspaceId), (db) =>
    db.query(
      `update move_in_jobs set status = 'failed', file_bytes = null, error = 'Not confirmed within a day', finished_at = now()
        where status = 'draft' and created_at < now() - interval '1 day'`,
    ),
  );
  let done = 0;
  for (let i = 0; i < maxJobs; i++) {
    const job = await withWorkspace(pool, sys(workspaceId), async (db) => {
      const r = await db.query<ClaimedJob>(
        `update move_in_jobs set status = 'running', started_at = now(), attempts = attempts + 1
          where id = (select id from move_in_jobs
                       where status = 'queued' or (status = 'running' and started_at < now() - interval '30 minutes')
                       order by created_at limit 1 for update skip locked)
          returning id, kind, provider, file_name, file_bytes, options, created_by, attempts`,
      );
      return r.rows[0] ?? null;
    });
    if (!job) break;
    try {
      if (job.attempts > 3) throw new Error('Gave up after 3 tries. Upload the file again.');
      if (!job.file_bytes) throw new Error('The uploaded file is gone. Upload it again.');
      const m = await withWorkspace(pool, sys(workspaceId), (db) =>
        db.query<{ role: WorkspaceRole }>(`select role::text as role from workspace_members where user_id = $1 and workspace_id = $2 and status = 'active'`, [job.created_by, workspaceId]),
      );
      const role = m.rows[0]?.role;
      if (!role || !can(role, 'contacts.import')) throw new Error('The person who uploaded this can no longer import contacts.');
      if (job.kind === 'contacts') await processContactsJob(pool, workspaceId, hasher, job, role);
      else await processChatJob(pool, workspaceId, hasher, job);
      done++;
    } catch (err) {
      const msg = err instanceof ImportError || err instanceof MoveInError || err instanceof Error ? err.message : 'Import failed.';
      await finish(pool, workspaceId, job.id, false, { error: err instanceof Error && err.name === 'ForbiddenError' ? 'The uploader’s role cannot record consent any more.' : msg });
    }
  }
  return done;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------
export interface MoveInJob {
  id: string;
  kind: 'contacts' | 'chats';
  provider: string | null;
  status: 'draft' | 'queued' | 'running' | 'done' | 'failed';
  fileName: string;
  total: number | null;
  processed: number;
  progress: number;
  result: Record<string, unknown>;
  issueCount: number;
  importJobId: string | null;
  error: string | null;
  by: string | null;
  mine: boolean;
  createdAt: Date;
  finishedAt: Date | null;
}

export async function listMoveInJobs(pool: Pool, actor: Actor, limit = 30): Promise<MoveInJob[]> {
  assertCan(actor.role, 'contacts.import');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string; kind: MoveInJob['kind']; provider: string | null; status: MoveInJob['status']; file_name: string; total: number | null; processed: number;
      progress: number; result: Record<string, unknown>; issue_count: number; import_job_id: string | null; error: string | null; by: string | null;
      created_by: string; created_at: Date; finished_at: Date | null;
    }>(
      `select j.id, j.kind, j.provider, j.status, j.file_name, j.total, j.processed, j.progress, j.result, jsonb_array_length(j.issues) as issue_count,
              j.import_job_id, j.error, u.email::text as by, j.created_by, j.created_at, j.finished_at
         from move_in_jobs j left join users u on u.id = j.created_by
        where j.status <> 'draft' or j.created_by = $2
        order by j.created_at desc limit $1`,
      [Math.min(Math.max(limit, 1), 100), actor.userId],
    );
    return r.rows.map((x) => ({
      id: x.id, kind: x.kind, provider: x.provider, status: x.status, fileName: x.file_name, total: x.total, processed: x.processed, progress: x.progress,
      result: x.result, issueCount: x.issue_count, importJobId: x.import_job_id, error: x.error, by: x.by, mine: x.created_by === actor.userId,
      createdAt: x.created_at, finishedAt: x.finished_at,
    }));
  });
}

/** Problems found while importing a chat (for the downloadable report). */
export async function chatImportIssues(pool: Pool, actor: Actor, jobId: string): Promise<{ fileName: string; issues: Array<{ message: number; problem: string }> } | null> {
  assertCan(actor.role, 'contacts.import');
  if (!isUuid(jobId)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ file_name: string; issues: Array<{ message: number; problem: string }> }>(`select file_name, issues from move_in_jobs where id = $1 and kind = 'chats'`, [jobId]);
    return r.rows[0] ? { fileName: r.rows[0].file_name, issues: r.rows[0].issues } : null;
  });
}

export interface ImportedChatMessage {
  id: string;
  direction: 'in' | 'out' | 'system';
  author: string | null;
  body: string | null;
  sentAt: Date;
  mediaLabel: string | null;
  media: MediaRef | null;
}

/** A contact's imported chat history (read-only, oldest first within the page of the newest). */
export async function importedChatHistory(pool: Pool, actor: Actor, contactId: string, limit = 200): Promise<{ total: number; messages: ImportedChatMessage[] }> {
  assertCan(actor.role, 'timeline.read');
  if (!isUuid(contactId)) return { total: 0, messages: [] };
  return withWorkspace(pool, ctx(actor), async (db) => {
    const n = await db.query<{ n: number }>(`select count(*)::int as n from imported_chat_messages where contact_id = $1`, [contactId]);
    const total = n.rows[0]!.n;
    if (!total) return { total, messages: [] };
    const r = await db.query<{ id: string; direction: ImportedChatMessage['direction']; author: string | null; body: string | null; sent_at: Date; media_filename: string | null; media: unknown }>(
      `select * from (
         select m.id, m.direction, m.author, m.body, m.sent_at, m.media_filename,
                case when f.id is null then null else ${MEDIA_JSON} end as media
           from imported_chat_messages m left join media_files f on f.id = m.media_file_id
          where m.contact_id = $1 order by m.sent_at desc, m.id desc limit $2) x
        order by sent_at, id`,
      [contactId, Math.min(Math.max(limit, 1), 1000)],
    );
    const pii = can(actor.role, 'contacts.read_pii');
    return {
      total,
      messages: r.rows.map((x) => ({
        id: x.id, direction: x.direction, author: x.author, body: x.body, sentAt: x.sent_at, mediaLabel: x.media_filename,
        media: pii ? mediaRefFrom(x.media) : null,
      })),
    };
  });
}

import { createHash, createHmac, createSign, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { parquetWriteBuffer } from 'hyparquet-writer';
import {
  bigQueryType,
  exportObjectKey,
  toNdjson,
  type BigQueryConfig,
  type ExportRow,
  type S3Config,
  type S3Credentials,
  type ServiceAccountKey,
  type WarehouseTable,
} from '@nudgely/core';
import {
  WarehouseError,
  type WarehouseBatch,
  type WarehouseTarget,
  type WarehouseWriteResult,
  type WarehouseWriter,
} from '@nudgely/core/ports';

/**
 * Warehouse destinations (H4).
 *
 * - S3 / S3-compatible: one PutObject per page, signed with AWS Signature Version 4 (no SDK).
 *   AWS uses virtual-hosted addresses (https://<bucket>.s3.<region>.amazonaws.com/<key>); a custom
 *   endpoint (Cloudflare R2: https://<account id>.r2.cloudflarestorage.com, region "auto") uses
 *   path-style addresses (<endpoint>/<bucket>/<key>), which R2 accepts alongside
 *   virtual-hosted ones (checked 2 Jan 2027: developers.cloudflare.com/r2/platform/release-notes/,
 *   2022-05-16, and the R2 presigned URL examples).
 *   The connection check writes `<prefix>/_nudgely/connection-check.txt` (only s3:PutObject is
 *   needed, so the least-privilege policy is enough).
 * - BigQuery: a service-account JWT (RS256) is exchanged for an access token; each page is loaded
 *   (multipart load job, NEWLINE_DELIMITED_JSON, WRITE_TRUNCATE) into `_nudgely_stage_<table>`,
 *   then MERGEd into `<table>` on its key and the stage table is truncated. Tables are created on
 *   first use with the schema from @nudgely/core. Verified against the BigQuery REST reference
 *   (jobs.query, upload API) on 2026-12-31; jobs.get / tables.get / tables.insert / datasets.get
 *   paths match the v2 reference (checked 2 Jan 2027:
 *   docs.cloud.google.com/bigquery/docs/reference/rest/v2). No live call made from here yet.
 * - Sandbox: writes the same files to a local folder (S3 layout) or keeps one merged NDJSON file
 *   per table (BigQuery layout), so tests and local runs need no keys.
 */

export interface WarehouseWriterOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
  /** Poll gap for BigQuery jobs (tests use 0). */
  pollMs?: number;
}

// ---------------------------------------------------------------------------------------------
// File encodings
// ---------------------------------------------------------------------------------------------

/** The body type fetch accepts (no DOM lib in this package). */
type FetchBody = NonNullable<Parameters<typeof fetch>[1]>['body'];

const PARQUET_TYPE = {
  string: 'STRING',
  json: 'STRING',
  int: 'INT32',
  number: 'DOUBLE',
  bool: 'BOOLEAN',
  timestamp: 'TIMESTAMP',
} as const;

/** One Parquet file (SNAPPY, columns typed from the table definition). */
export function encodeParquet(table: WarehouseTable, rows: ReadonlyArray<ExportRow>): Uint8Array {
  const buf = parquetWriteBuffer({
    columnData: table.columns.map((col) => ({
      name: col.name,
      type: PARQUET_TYPE[col.type],
      data: rows.map((r) => {
        const v = r[col.name] ?? null;
        if (v === null) return null;
        if (col.type === 'timestamp') return new Date(String(v));
        return v;
      }),
    })),
    createdBy: 'nudgely warehouse export',
  });
  return new Uint8Array(buf);
}

export function encodeBatch(
  format: 'parquet' | 'ndjson',
  table: WarehouseTable,
  rows: ReadonlyArray<ExportRow>,
): Uint8Array {
  return format === 'parquet'
    ? encodeParquet(table, rows)
    : new TextEncoder().encode(toNdjson(rows));
}

// ---------------------------------------------------------------------------------------------
// AWS Signature Version 4
// ---------------------------------------------------------------------------------------------

const sha256Hex = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const hmac = (key: Buffer | string, data: string) =>
  createHmac('sha256', key).update(data).digest();

/** RFC 3986 encoding of one path segment (S3 rules: everything but unreserved characters). */
export function encodeS3Segment(s: string): string {
  return encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export interface SigV4Request {
  method: string;
  /** Already-encoded path, e.g. /bucket/key%20name. */
  path: string;
  query?: string;
  /** Lower-case header names; must include host, x-amz-date and x-amz-content-sha256. */
  headers: Record<string, string>;
  payloadHash: string;
}

/** The Authorization header for a request (service s3). */
export function sigV4Authorization(
  req: SigV4Request,
  creds: S3Credentials,
  region: string,
  amzDate: string,
): string {
  const date = amzDate.slice(0, 8);
  const names = Object.keys(req.headers)
    .map((h) => h.toLowerCase())
    .sort();
  const canonicalHeaders = names
    .map((h) => `${h}:${String(req.headers[h]).trim().replace(/\s+/g, ' ')}\n`)
    .join('');
  const signedHeaders = names.join(';');
  const canonical = [
    req.method,
    req.path,
    req.query ?? '',
    canonicalHeaders,
    signedHeaders,
    req.payloadHash,
  ].join('\n');
  const scope = `${date}/${region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonical)].join('\n');
  const kDate = hmac(`AWS4${creds.secretAccessKey}`, date);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(toSign).digest('hex');
  return `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

const amzDateOf = (d: Date) =>
  d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');

function errorFor(status: number, detail: string): WarehouseError {
  if (status === 401) return new WarehouseError('auth', false, detail);
  if (status === 403) return new WarehouseError('forbidden', false, detail);
  if (status === 404) return new WarehouseError('not_found', false, detail);
  if (status === 429 || status >= 500) return new WarehouseError('unavailable', true, detail);
  return new WarehouseError('bad_request', false, detail);
}

export class S3WarehouseWriter implements WarehouseWriter {
  readonly #fetch: typeof fetch;
  readonly #timeout: number;
  readonly #now: () => Date;

  constructor(
    private readonly config: S3Config,
    private readonly creds: S3Credentials,
    opts: WarehouseWriterOptions = {},
  ) {
    this.#fetch = opts.fetch ?? fetch;
    this.#timeout = opts.timeoutMs ?? 60_000;
    this.#now = opts.now ?? (() => new Date());
  }

  /** Address and signed path of an object. */
  objectUrl(key: string): { url: string; host: string; path: string } {
    const encodedKey = key.split('/').map(encodeS3Segment).join('/');
    if (this.config.endpoint) {
      const u = new URL(this.config.endpoint);
      const path = `/${encodeS3Segment(this.config.bucket)}/${encodedKey}`;
      return { url: `https://${u.host}${path}`, host: u.host, path };
    }
    const host = `${this.config.bucket}.s3.${this.config.region}.amazonaws.com`;
    const path = `/${encodedKey}`;
    return { url: `https://${host}${path}`, host, path };
  }

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    const { url, host, path } = this.objectUrl(key);
    const amzDate = amzDateOf(this.#now());
    const payloadHash = sha256Hex(body);
    const headers: Record<string, string> = {
      host,
      'content-type': contentType,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    const authorization = sigV4Authorization(
      { method: 'PUT', path, headers, payloadHash },
      this.creds,
      this.config.region,
      amzDate,
    );
    let res: Response;
    try {
      const { host: _host, ...sendHeaders } = headers;
      void _host;
      res = await this.#fetch(url, {
        method: 'PUT',
        headers: { ...sendHeaders, authorization },
        body: body as unknown as FetchBody,
        signal: AbortSignal.timeout(this.#timeout),
      });
    } catch {
      throw new WarehouseError('unavailable', true, 's3_network');
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const code = /<Code>([^<]{1,60})<\/Code>/.exec(text)?.[1] ?? `http_${res.status}`;
      if (code === 'InvalidAccessKeyId' || code === 'SignatureDoesNotMatch')
        throw new WarehouseError('auth', false, code);
      if (code === 'NoSuchBucket') throw new WarehouseError('not_found', false, code);
      throw errorFor(res.status, code);
    }
  }

  async verify(): Promise<void> {
    const key = `${this.config.prefix ? `${this.config.prefix}/` : ''}_nudgely/connection-check.txt`;
    await this.put(
      key,
      new TextEncoder().encode(`Nudgely export connection check ${this.#now().toISOString()}\n`),
      'text/plain',
    );
  }

  async write(batch: WarehouseBatch): Promise<WarehouseWriteResult> {
    const key = exportObjectKey({
      prefix: this.config.prefix,
      table: batch.table.name,
      after: batch.after,
      firstAt: batch.firstAt,
      format: this.config.format,
    });
    const body = encodeBatch(this.config.format, batch.table, batch.rows);
    await this.put(
      key,
      body,
      this.config.format === 'parquet' ? 'application/vnd.apache.parquet' : 'application/x-ndjson',
    );
    return { rows: batch.rows.length, location: key };
  }
}

// ---------------------------------------------------------------------------------------------
// BigQuery
// ---------------------------------------------------------------------------------------------

const BQ_SCOPE = 'https://www.googleapis.com/auth/bigquery';
const BQ_BASE = 'https://bigquery.googleapis.com/bigquery/v2';
const BQ_UPLOAD = 'https://www.googleapis.com/upload/bigquery/v2';
const b64url = (s: string) => Buffer.from(s).toString('base64url');
const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

export class BigQueryWarehouseWriter implements WarehouseWriter {
  readonly #fetch: typeof fetch;
  readonly #timeout: number;
  readonly #now: () => Date;
  readonly #pollMs: number;
  #token: { value: string; exp: number } | null = null;
  readonly #ready = new Set<string>();

  constructor(
    private readonly config: BigQueryConfig,
    private readonly sa: ServiceAccountKey,
    opts: WarehouseWriterOptions = {},
  ) {
    this.#fetch = opts.fetch ?? fetch;
    this.#timeout = opts.timeoutMs ?? 60_000;
    this.#now = opts.now ?? (() => new Date());
    this.#pollMs = opts.pollMs ?? 1500;
  }

  async #accessToken(): Promise<string> {
    const now = Math.floor(this.#now().getTime() / 1000);
    if (this.#token && this.#token.exp - 60 > now) return this.#token.value;
    const aud = this.sa.token_uri || 'https://oauth2.googleapis.com/token';
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(
      JSON.stringify({
        iss: this.sa.client_email,
        scope: BQ_SCOPE,
        aud,
        iat: now,
        exp: now + 3600,
      }),
    );
    let sig: string;
    try {
      sig = createSign('RSA-SHA256')
        .update(`${head}.${claims}`)
        .sign(this.sa.private_key)
        .toString('base64url');
    } catch {
      throw new WarehouseError('auth', false, 'bad_private_key');
    }
    let res: Response;
    try {
      res = await this.#fetch(aud, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: `${head}.${claims}.${sig}`,
        }).toString(),
        signal: AbortSignal.timeout(this.#timeout),
      });
    } catch {
      throw new WarehouseError('unavailable', true, 'token_network');
    }
    const body = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!res.ok || !body.access_token)
      throw new WarehouseError('auth', false, `token_${res.status}`);
    this.#token = { value: body.access_token, exp: now + (body.expires_in ?? 3600) };
    return body.access_token;
  }

  async #call<T>(
    method: string,
    url: string,
    body?: unknown,
    raw?: { contentType: string; data: Uint8Array },
  ): Promise<{ status: number; json: T }> {
    const token = await this.#accessToken();
    let res: Response;
    try {
      res = await this.#fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(raw
            ? { 'content-type': raw.contentType }
            : body !== undefined
              ? { 'content-type': 'application/json' }
              : {}),
        },
        body: raw
          ? (raw.data as unknown as FetchBody)
          : body !== undefined
            ? JSON.stringify(body)
            : undefined,
        signal: AbortSignal.timeout(this.#timeout),
      });
    } catch {
      throw new WarehouseError('unavailable', true, 'bigquery_network');
    }
    const json = (await res.json().catch(() => ({}))) as T & {
      error?: { status?: string; message?: string };
    };
    return { status: res.status, json };
  }

  #project = () => encodeURIComponent(this.config.projectId);
  #dataset = () => encodeURIComponent(this.config.dataset);
  #fields = (t: WarehouseTable) =>
    t.columns.map((c) => ({ name: c.name, type: bigQueryType(c.type), mode: 'NULLABLE' }));
  #fq = (table: string) => `\`${this.config.projectId}.${this.config.dataset}.${table}\``;

  async verify(): Promise<void> {
    const r = await this.#call<{ location?: string }>(
      'GET',
      `${BQ_BASE}/projects/${this.#project()}/datasets/${this.#dataset()}`,
    );
    if (r.status !== 200) throw errorFor(r.status, 'dataset');
  }

  async #ensureTable(t: WarehouseTable): Promise<void> {
    if (this.#ready.has(t.name)) return;
    const base = `${BQ_BASE}/projects/${this.#project()}/datasets/${this.#dataset()}/tables`;
    const got = await this.#call('GET', `${base}/${encodeURIComponent(t.name)}`);
    if (got.status === 404) {
      const made = await this.#call('POST', base, {
        tableReference: {
          projectId: this.config.projectId,
          datasetId: this.config.dataset,
          tableId: t.name,
        },
        schema: { fields: this.#fields(t) },
        description: `Nudgely export: ${t.label}`,
      });
      if (made.status !== 200 && made.status !== 409) throw errorFor(made.status, 'create_table');
    } else if (got.status !== 200) {
      throw errorFor(got.status, 'get_table');
    }
    this.#ready.add(t.name);
  }

  async #waitJob(jobId: string): Promise<void> {
    for (let i = 0; i < 600; i++) {
      const r = await this.#call<{
        status?: { state?: string; errorResult?: { reason?: string } };
      }>(
        'GET',
        `${BQ_BASE}/projects/${this.#project()}/jobs/${encodeURIComponent(jobId)}?location=${encodeURIComponent(this.config.location)}`,
      );
      if (r.status !== 200) throw errorFor(r.status, 'job_get');
      if (r.json.status?.state === 'DONE') {
        const reason = r.json.status.errorResult?.reason;
        if (reason)
          throw new WarehouseError(
            reason === 'accessDenied' ? 'forbidden' : 'bad_request',
            false,
            `job_${reason}`.slice(0, 60),
          );
        return;
      }
      await sleep(this.#pollMs);
    }
    throw new WarehouseError('unavailable', true, 'job_timeout');
  }

  async #query(sql: string): Promise<void> {
    const r = await this.#call<{
      jobComplete?: boolean;
      jobReference?: { jobId?: string };
      errors?: Array<{ reason?: string }>;
    }>('POST', `${BQ_BASE}/projects/${this.#project()}/queries`, {
      query: sql,
      useLegacySql: false,
      location: this.config.location,
      timeoutMs: 60_000,
    });
    if (r.status !== 200) throw errorFor(r.status, 'query');
    if (!r.json.jobComplete) {
      if (!r.json.jobReference?.jobId)
        throw new WarehouseError('unavailable', true, 'query_no_job');
      await this.#waitJob(r.json.jobReference.jobId);
    }
  }

  async write(batch: WarehouseBatch): Promise<WarehouseWriteResult> {
    const t = batch.table;
    if (!batch.rows.length) return { rows: 0, location: t.name };
    await this.#ensureTable(t);
    const stage = `_nudgely_stage_${t.name}`;
    const jobId = `nudgely_${t.name}_${randomUUID().replace(/-/g, '')}`;
    const meta = JSON.stringify({
      jobReference: { projectId: this.config.projectId, jobId, location: this.config.location },
      configuration: {
        load: {
          sourceFormat: 'NEWLINE_DELIMITED_JSON',
          destinationTable: {
            projectId: this.config.projectId,
            datasetId: this.config.dataset,
            tableId: stage,
          },
          schema: { fields: this.#fields(t) },
          writeDisposition: 'WRITE_TRUNCATE',
          createDisposition: 'CREATE_IF_NEEDED',
        },
      },
    });
    const boundary = `nudgely_${randomUUID().replace(/-/g, '')}`;
    const enc = new TextEncoder();
    const data = Buffer.concat([
      enc.encode(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
      ),
      enc.encode(toNdjson(batch.rows)),
      enc.encode(`\r\n--${boundary}--\r\n`),
    ]);
    const up = await this.#call<{ jobReference?: { jobId?: string } }>(
      'POST',
      `${BQ_UPLOAD}/projects/${this.#project()}/jobs?uploadType=multipart`,
      undefined,
      { contentType: `multipart/related; boundary=${boundary}`, data },
    );
    if (up.status !== 200) throw errorFor(up.status, 'load');
    await this.#waitJob(up.json.jobReference?.jobId ?? jobId);
    const cols = t.columns.map((c) => `\`${c.name}\``);
    const sets = t.columns
      .filter((c) => c.name !== t.key)
      .map((c) => `T.\`${c.name}\` = S.\`${c.name}\``);
    await this.#query(
      `MERGE ${this.#fq(t.name)} T USING ${this.#fq(stage)} S ON T.\`${t.key}\` = S.\`${t.key}\`
       WHEN MATCHED THEN UPDATE SET ${sets.join(', ')}
       WHEN NOT MATCHED THEN INSERT (${cols.join(', ')}) VALUES (${cols.map((c) => `S.${c}`).join(', ')});
       TRUNCATE TABLE ${this.#fq(stage)};`,
    );
    return {
      rows: batch.rows.length,
      location: `${this.config.projectId}.${this.config.dataset}.${t.name}`,
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Sandbox: a local folder
// ---------------------------------------------------------------------------------------------

export class SandboxWarehouseWriter implements WarehouseWriter {
  readonly #root: string;
  constructor(
    private readonly target: WarehouseTarget,
    rootDir: string,
  ) {
    this.#root = resolve(rootDir);
  }

  #inside(path: string): string {
    const full = resolve(this.#root, path);
    if (full !== this.#root && !full.startsWith(this.#root + sep))
      throw new WarehouseError('bad_request', false, 'path');
    return full;
  }

  async verify(): Promise<void> {
    await mkdir(this.#root, { recursive: true });
  }

  async write(batch: WarehouseBatch): Promise<WarehouseWriteResult> {
    if (this.target.destination === 's3') {
      const cfg = this.target.config;
      const key = exportObjectKey({
        prefix: cfg.prefix,
        table: batch.table.name,
        after: batch.after,
        firstAt: batch.firstAt,
        format: cfg.format,
      });
      const file = this.#inside(join('s3', cfg.bucket, key));
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, encodeBatch(cfg.format, batch.table, batch.rows));
      return { rows: batch.rows.length, location: key };
    }
    // BigQuery layout: one NDJSON file per table, merged on the key (like MERGE).
    const cfg = this.target.config;
    const file = this.#inside(
      join('bigquery', cfg.projectId, cfg.dataset, `${batch.table.name}.ndjson`),
    );
    await mkdir(dirname(file), { recursive: true });
    const existing = await readFile(file, 'utf8').catch(() => '');
    const byKey = new Map<string, ExportRow>();
    for (const line of existing.split('\n')) {
      if (!line.trim()) continue;
      const r = JSON.parse(line) as ExportRow;
      byKey.set(String(r[batch.table.key]), r);
    }
    for (const r of batch.rows) byKey.set(String(r[batch.table.key]), r);
    await writeFile(file, toNdjson([...byKey.values()]));
    return {
      rows: batch.rows.length,
      location: `${cfg.projectId}.${cfg.dataset}.${batch.table.name}`,
    };
  }
}

/**
 * The writer for a destination. With `sandboxDir` (tests, local runs, WAREHOUSE_SANDBOX_DIR) every
 * destination writes to that folder instead.
 */
export function warehouseWriterFor(
  target: WarehouseTarget,
  opts: WarehouseWriterOptions & { sandboxDir?: string | null } = {},
): WarehouseWriter {
  if (opts.sandboxDir) return new SandboxWarehouseWriter(target, opts.sandboxDir);
  if (target.destination === 's3')
    return new S3WarehouseWriter(target.config, target.credentials, opts);
  return new BigQueryWarehouseWriter(target.config, target.credentials, opts);
}

/** Sandbox folder from the environment (WAREHOUSE_SANDBOX_DIR), or null for real destinations. */
export function warehouseSandboxDir(): string | null {
  return process.env.WAREHOUSE_SANDBOX_DIR?.trim() || null;
}

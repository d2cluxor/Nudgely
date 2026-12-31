/**
 * Data warehouse export (H4, migration 107): rules only, no I/O.
 *
 * A brand (owner, admin or developer) connects BigQuery or Amazon S3 (or an S3-compatible store
 * such as Cloudflare R2) and gets its own data copied there every day or every hour.
 *
 * - Each table is copied incrementally by a watermark: the (change time, id) of the last row
 *   copied. A run reads rows with (change time, id) > watermark and change time <= "settled"
 *   (now minus a few minutes, so rows still being written are picked up next time), in pages.
 * - The first run is the backfill: the watermark starts empty, so everything is copied.
 * - Re-runs are idempotent: S3 object names come from the window (same window, same names, the
 *   file is overwritten) and BigQuery loads MERGE on the primary key.
 * - Personal data (name, phone, email, city) is only in the `contacts` table, and only when the
 *   brand turns on "include personal data". Otherwise phone and email are HMAC-SHA256 hashes with
 *   a key only the brand sees. Every other table refers to people by contact id.
 * - Erased contacts: the contact row becomes a tombstone (erased = true, no personal fields) in
 *   the next export, and the `erasures` table lists every erased contact id, so copies made
 *   earlier can be cleaned up in the brand's warehouse.
 */

export const WAREHOUSE_DESTINATIONS = ['bigquery', 's3'] as const;
export type WarehouseDestination = (typeof WAREHOUSE_DESTINATIONS)[number];
export const isWarehouseDestination = (v: unknown): v is WarehouseDestination =>
  typeof v === 'string' && (WAREHOUSE_DESTINATIONS as readonly string[]).includes(v);

export const WAREHOUSE_FORMATS = ['parquet', 'ndjson'] as const;
export type WarehouseFormat = (typeof WAREHOUSE_FORMATS)[number];

export const WAREHOUSE_SCHEDULES = ['daily', 'hourly'] as const;
export type WarehouseSchedule = (typeof WAREHOUSE_SCHEDULES)[number];

/** At most this many exports per brand. */
export const MAX_WAREHOUSE_EXPORTS = 3;

/**
 * Failed runs in a row before the "data export is failing" health alert opens (migration 112:
 * warehouse_exports.alert_after_failures). Hourly exports may want a higher number.
 */
export const WAREHOUSE_ALERT_AFTER = { default: 3, min: 1, max: 10 } as const;

/** The alert threshold from a form or stored value, or null when it is not a whole number 1–10. */
export function parseAlertAfterFailures(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v.trim()) : NaN;
  return Number.isInteger(n) && n >= WAREHOUSE_ALERT_AFTER.min && n <= WAREHOUSE_ALERT_AFTER.max
    ? n
    : null;
}
/** Rows still being written are left for the next run. */
export const SETTLE_LAG_MS = 5 * 60_000;
/** Rows per page read from the database and per file / load job written. */
export const EXPORT_PAGE_ROWS = 20_000;
/** Rows per table per run; a big backfill continues in the next run (soon after). */
export const EXPORT_MAX_ROWS_PER_RUN = 500_000;
/** After this many failed runs in a row the brand gets a health alert. */
export const EXPORT_ALERT_AFTER_FAILURES: number = WAREHOUSE_ALERT_AFTER.default;
/** Daily runs start at 02:00 IST (20:30 UTC), when the database is quiet. */
export const DAILY_EXPORT_HOUR_IST = 2;

export type ColumnType = 'string' | 'int' | 'number' | 'bool' | 'timestamp' | 'json';
export interface WarehouseColumn {
  name: string;
  type: ColumnType;
  /** Personal data: exported only with "include personal data" on, else null (or hashed). */
  pii?: 'plain' | 'hash';
  description?: string;
}

export interface WarehouseTable {
  name: WarehouseTableName;
  label: string;
  /** Which column moves the watermark. */
  changeColumn: string;
  /** Primary key for BigQuery MERGE. */
  key: string;
  columns: WarehouseColumn[];
}

export const WAREHOUSE_TABLE_NAMES = [
  'contacts',
  'consents',
  'consent_events',
  'messages',
  'message_events',
  'campaigns',
  'campaign_runs',
  'journeys',
  'journey_enrollments',
  'orders',
  'attribution',
  'link_clicks',
  'conversations',
  'erasures',
] as const;
export type WarehouseTableName = (typeof WAREHOUSE_TABLE_NAMES)[number];
export const isWarehouseTableName = (v: unknown): v is WarehouseTableName =>
  typeof v === 'string' && (WAREHOUSE_TABLE_NAMES as readonly string[]).includes(v);

const c = (
  name: string,
  type: ColumnType,
  extra: Partial<WarehouseColumn> = {},
): WarehouseColumn => ({
  name,
  type,
  ...extra,
});
const ts = (n: string) => c(n, 'timestamp');
const str = (n: string) => c(n, 'string');
const int = (n: string) => c(n, 'int');
const num = (n: string) => c(n, 'number');

export const WAREHOUSE_TABLES: Record<WarehouseTableName, WarehouseTable> = {
  contacts: {
    name: 'contacts',
    label: 'Contacts',
    changeColumn: 'updated_at',
    key: 'id',
    columns: [
      str('id'),
      c('first_name', 'string', { pii: 'plain' }),
      c('last_name', 'string', { pii: 'plain' }),
      c('phone', 'string', { pii: 'plain' }),
      c('email', 'string', { pii: 'plain' }),
      c('city', 'string', { pii: 'plain' }),
      c('phone_hash', 'string', { pii: 'hash', description: 'HMAC-SHA256 of the E.164 phone' }),
      c('email_hash', 'string', {
        pii: 'hash',
        description: 'HMAC-SHA256 of the lower-case email',
      }),
      str('country_code'),
      c('tags', 'json'),
      str('source'),
      int('total_orders'),
      num('total_spent'),
      ts('first_order_at'),
      ts('last_order_at'),
      str('rfm_segment'),
      c('erased', 'bool'),
      ts('erased_at'),
      ts('deleted_at'),
      ts('created_at'),
      ts('updated_at'),
    ],
  },
  consents: {
    name: 'consents',
    label: 'Consent state',
    changeColumn: 'updated_at',
    key: 'id',
    columns: [
      str('id'),
      str('contact_id'),
      str('channel'),
      str('purpose'),
      str('status'),
      str('source'),
      str('notice_version'),
      ts('captured_at'),
      ts('withdrawn_at'),
      ts('updated_at'),
    ],
  },
  consent_events: {
    name: 'consent_events',
    label: 'Consent history',
    changeColumn: 'created_at',
    key: 'id',
    columns: [
      str('id'),
      str('contact_id'),
      str('channel'),
      str('purpose'),
      str('action'),
      str('source'),
      str('notice_version'),
      str('actor_type'),
      ts('occurred_at'),
      ts('created_at'),
    ],
  },
  messages: {
    name: 'messages',
    label: 'Messages',
    changeColumn: 'updated_at',
    key: 'id',
    columns: [
      str('id'),
      str('contact_id'),
      str('channel'),
      str('purpose'),
      str('status'),
      str('template_id'),
      str('campaign_id'),
      str('campaign_run_id'),
      str('journey_id'),
      str('journey_enrollment_id'),
      str('pricing_category'),
      str('error_code'),
      str('skip_reason'),
      num('cost_amount'),
      str('cost_currency'),
      ts('scheduled_at'),
      ts('sent_at'),
      ts('delivered_at'),
      ts('read_at'),
      ts('failed_at'),
      ts('first_clicked_at'),
      ts('created_at'),
      ts('updated_at'),
    ],
  },
  message_events: {
    name: 'message_events',
    label: 'Message events',
    changeColumn: 'created_at',
    key: 'id',
    columns: [
      str('id'),
      str('message_id'),
      str('event_type'),
      str('provider_status'),
      str('error_code'),
      ts('occurred_at'),
      ts('created_at'),
    ],
  },
  campaigns: {
    name: 'campaigns',
    label: 'Campaigns',
    changeColumn: 'updated_at',
    key: 'id',
    columns: [
      str('id'),
      str('name'),
      str('channel'),
      str('kind'),
      str('purpose'),
      str('status'),
      str('template_id'),
      str('segment_id'),
      int('estimated_audience'),
      ts('scheduled_at'),
      ts('created_at'),
      ts('updated_at'),
    ],
  },
  campaign_runs: {
    name: 'campaign_runs',
    label: 'Campaign results',
    changeColumn: 'updated_at',
    key: 'id',
    columns: [
      str('id'),
      str('campaign_id'),
      int('run_number'),
      str('status'),
      int('audience_count'),
      int('queued_count'),
      int('sent_count'),
      int('failed_count'),
      int('suppressed_count'),
      ts('started_at'),
      ts('finished_at'),
      ts('created_at'),
      ts('updated_at'),
    ],
  },
  journeys: {
    name: 'journeys',
    label: 'Journeys',
    changeColumn: 'updated_at',
    key: 'id',
    columns: [
      str('id'),
      str('name'),
      str('status'),
      str('trigger_type'),
      str('playbook_key'),
      ts('created_at'),
      ts('updated_at'),
    ],
  },
  journey_enrollments: {
    name: 'journey_enrollments',
    label: 'Journey enrollments',
    changeColumn: 'updated_at',
    key: 'id',
    columns: [
      str('id'),
      str('journey_id'),
      str('journey_version_id'),
      str('contact_id'),
      str('trigger_ref_type'),
      str('trigger_ref_id'),
      str('status'),
      str('current_node_id'),
      str('exit_reason'),
      ts('entered_at'),
      ts('exited_at'),
      ts('updated_at'),
    ],
  },
  orders: {
    name: 'orders',
    label: 'Orders',
    changeColumn: 'updated_at',
    key: 'id',
    columns: [
      str('id'),
      str('store_id'),
      str('order_number'),
      str('contact_id'),
      str('currency'),
      num('subtotal'),
      num('discount_total'),
      num('tax_total'),
      num('shipping_total'),
      num('total'),
      str('payment_method'),
      str('financial_status'),
      str('fulfillment_status'),
      str('cod_status'),
      str('source_name'),
      c('utm', 'json'),
      c('is_test', 'bool'),
      ts('placed_at'),
      ts('cancelled_at'),
      ts('created_at'),
      ts('updated_at'),
    ],
  },
  attribution: {
    name: 'attribution',
    label: 'Order attribution',
    changeColumn: 'computed_at',
    key: 'id',
    columns: [
      str('id'),
      str('order_id'),
      str('contact_id'),
      str('model'),
      int('window_hours'),
      str('channel'),
      str('campaign_id'),
      str('journey_id'),
      str('match_method'),
      num('revenue'),
      str('currency'),
      ts('converted_at'),
      ts('computed_at'),
    ],
  },
  link_clicks: {
    name: 'link_clicks',
    label: 'Link clicks',
    changeColumn: 'occurred_at',
    key: 'id',
    columns: [str('id'), str('short_link_id'), c('bot_suspected', 'bool'), ts('occurred_at')],
  },
  conversations: {
    name: 'conversations',
    label: 'Conversations',
    changeColumn: 'updated_at',
    key: 'id',
    columns: [
      str('id'),
      str('contact_id'),
      str('handled_by'),
      str('topic'),
      str('sentiment'),
      c('resolved', 'bool'),
      str('agent_user_id'),
      int('customer_turns'),
      int('ai_turns'),
      int('agent_turns'),
      int('first_reply_seconds'),
      ts('started_at'),
      ts('ended_at'),
      ts('updated_at'),
    ],
  },
  erasures: {
    name: 'erasures',
    label: 'Erased contacts',
    changeColumn: 'erased_at',
    key: 'contact_id',
    columns: [str('contact_id'), ts('erased_at')],
  },
};

// ---------------------------------------------------------------------------------------------
// Watermarks
// ---------------------------------------------------------------------------------------------

export interface Watermark {
  /** Change time of the last row copied (null before the first run: backfill). */
  at: Date | null;
  /** Its id, the tie-breaker for rows with the same change time. */
  id: string | null;
}
export const EMPTY_WATERMARK: Watermark = { at: null, id: null };
/** Lower bound used in SQL for an empty watermark. */
export const WATERMARK_FLOOR = new Date('1970-01-01T00:00:00.000Z');
export const WATERMARK_FLOOR_ID = '00000000-0000-0000-0000-000000000000';

/** The upper bound of a run: rows changed after this are left for the next run. */
export function settledUntil(now: Date, lagMs = SETTLE_LAG_MS): Date {
  return new Date(now.getTime() - lagMs);
}

/** SQL parameters for "after the watermark": (change, id) > ($at, $id). */
export function watermarkParams(w: Watermark): { at: Date; id: string } {
  return { at: w.at ?? WATERMARK_FLOOR, id: w.id ?? WATERMARK_FLOOR_ID };
}

function compareKey(aAt: Date, aId: string, bAt: Date, bId: string): number {
  const d = aAt.getTime() - bAt.getTime();
  if (d !== 0) return d;
  return aId < bId ? -1 : aId > bId ? 1 : 0;
}

/** True when a row lies in the run's window: after the watermark and not after `until`. */
export function inWindow(w: Watermark, until: Date, at: Date, id: string): boolean {
  const p = watermarkParams(w);
  return compareKey(at, id, p.at, p.id) > 0 && at.getTime() <= until.getTime();
}

/**
 * The watermark after a page was written: the largest (change, id) in the page. The watermark
 * never moves backwards and never past `until`.
 */
export function advanceWatermark(
  w: Watermark,
  page: ReadonlyArray<{ at: Date; id: string }>,
  until: Date,
): Watermark {
  let best = w;
  for (const r of page) {
    if (r.at.getTime() > until.getTime()) continue;
    if (!best.at || !best.id || compareKey(r.at, r.id, best.at, best.id) > 0)
      best = { at: r.at, id: r.id };
  }
  return best;
}

/** A page shorter than the page size means the table is caught up to `until`. */
export function pageIsLast(rows: number, pageSize = EXPORT_PAGE_ROWS): boolean {
  return rows < pageSize;
}

// ---------------------------------------------------------------------------------------------
// Schedule, retries, alerts
// ---------------------------------------------------------------------------------------------

const IST_MS = 330 * 60_000;

/** Date partition (YYYY-MM-DD) in India time. */
export function exportIstDate(d: Date): string {
  return new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);
}

/** When the next scheduled run is due after a successful run at `from`. */
export function nextScheduledRun(schedule: WarehouseSchedule, from: Date): Date {
  if (schedule === 'hourly') {
    const t = new Date(from.getTime());
    t.setUTCMinutes(10, 0, 0); // ten past each hour
    if (t.getTime() <= from.getTime()) t.setTime(t.getTime() + 3_600_000);
    return t;
  }
  // 02:00 IST = 20:30 UTC the day before.
  const ist = new Date(from.getTime() + IST_MS);
  ist.setUTCHours(DAILY_EXPORT_HOUR_IST, 0, 0, 0);
  let t = ist.getTime() - IST_MS;
  if (t <= from.getTime()) t += 86_400_000;
  return new Date(t);
}

/** Back-off after a failed run: 5, 15, 45 minutes, then 2 h, capped at 6 h. */
export function exportRetryDelayMs(consecutiveFailures: number): number {
  const n = Math.max(1, Math.floor(consecutiveFailures));
  return Math.min(5 * 60_000 * 3 ** (n - 1), 6 * 3_600_000);
}

/** The next try after a failure: never later than the next regular run. */
export function nextRunAfterFailure(
  schedule: WarehouseSchedule,
  consecutiveFailures: number,
  now: Date,
): Date {
  const retry = now.getTime() + exportRetryDelayMs(consecutiveFailures);
  return new Date(Math.min(retry, nextScheduledRun(schedule, now).getTime()));
}

/** `threshold` is the export's own setting (alert_after_failures, 1–10); default 3. */
export function shouldAlertExport(
  consecutiveFailures: number,
  threshold: number = EXPORT_ALERT_AFTER_FAILURES,
): boolean {
  return consecutiveFailures >= (parseAlertAfterFailures(threshold) ?? EXPORT_ALERT_AFTER_FAILURES);
}

// ---------------------------------------------------------------------------------------------
// Destinations: input checks and least-privilege guidance
// ---------------------------------------------------------------------------------------------

/** India regions first (data residency); a few others brands commonly use. */
export const S3_REGIONS = [
  { id: 'ap-south-1', label: 'Mumbai (ap-south-1)', india: true },
  { id: 'ap-south-2', label: 'Hyderabad (ap-south-2)', india: true },
  { id: 'ap-southeast-1', label: 'Singapore (ap-southeast-1)', india: false },
  { id: 'us-east-1', label: 'N. Virginia (us-east-1)', india: false },
  { id: 'eu-west-1', label: 'Ireland (eu-west-1)', india: false },
  { id: 'auto', label: 'Cloudflare R2 (auto)', india: false },
] as const;
export const BIGQUERY_LOCATIONS = [
  { id: 'asia-south1', label: 'Mumbai (asia-south1)', india: true },
  { id: 'asia-south2', label: 'Delhi (asia-south2)', india: true },
  { id: 'asia-southeast1', label: 'Singapore (asia-southeast1)', india: false },
  { id: 'US', label: 'US (multi-region)', india: false },
  { id: 'EU', label: 'EU (multi-region)', india: false },
] as const;

export const isIndiaRegion = (destination: WarehouseDestination, region: string): boolean =>
  destination === 's3'
    ? S3_REGIONS.some((r) => r.id === region && r.india)
    : BIGQUERY_LOCATIONS.some((r) => r.id === region && r.india);

export interface S3Config {
  bucket: string;
  prefix: string;
  region: string;
  /** Only for S3-compatible stores (R2): https://<account>.r2.cloudflarestorage.com */
  endpoint: string | null;
  format: WarehouseFormat;
}
export interface BigQueryConfig {
  projectId: string;
  dataset: string;
  location: string;
}
export type WarehouseConfig =
  ({ destination: 's3' } & S3Config) | ({ destination: 'bigquery' } & BigQueryConfig);

export class WarehouseInputError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = 'WarehouseInputError';
  }
}

const BUCKET_RE = /^(?!xn--)(?!.*\.\.)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const PREFIX_RE = /^[A-Za-z0-9!_.*'()/-]{0,200}$/;
const PROJECT_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const DATASET_RE = /^[A-Za-z_][A-Za-z0-9_]{0,1023}$/;

export function parseS3Config(input: {
  bucket?: unknown;
  prefix?: unknown;
  region?: unknown;
  endpoint?: unknown;
  format?: unknown;
}): S3Config {
  const bucket = String(input.bucket ?? '')
    .trim()
    .toLowerCase();
  if (!BUCKET_RE.test(bucket) || /^\d+\.\d+\.\d+\.\d+$/.test(bucket))
    throw new WarehouseInputError(
      'bucket',
      'Type the bucket name only, for example “chaico-data” (no s3:// and no folders).',
    );
  let prefix = String(input.prefix ?? '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  if (!prefix) prefix = 'nudgely';
  if (!PREFIX_RE.test(prefix) || prefix.split('/').some((p) => p === '..' || p === '.'))
    throw new WarehouseInputError(
      'prefix',
      'The folder can use letters, numbers, dashes, dots and slashes only.',
    );
  const region = String(input.region ?? '').trim();
  if (!/^[a-z]{2}(-[a-z]+)+-\d$|^auto$/.test(region))
    throw new WarehouseInputError('region', 'Choose the bucket’s region.');
  const rawEndpoint = String(input.endpoint ?? '')
    .trim()
    .replace(/\/+$/, '');
  let endpoint: string | null = null;
  if (rawEndpoint) {
    let u: URL;
    try {
      u = new URL(rawEndpoint);
    } catch {
      throw new WarehouseInputError('endpoint', 'The endpoint must be a full https:// address.');
    }
    if (u.protocol !== 'https:' || u.pathname !== '/' || u.search || u.username || u.password)
      throw new WarehouseInputError(
        'endpoint',
        'The endpoint must be a plain https:// address, for example https://<account id>.r2.cloudflarestorage.com.',
      );
    if (
      /^(localhost|127\.|10\.|192\.168\.|169\.254\.|\[)/i.test(u.hostname) ||
      !u.hostname.includes('.')
    )
      throw new WarehouseInputError('endpoint', 'The endpoint must be a public address.');
    endpoint = `https://${u.host}`;
  }
  if (region === 'auto' && !endpoint)
    throw new WarehouseInputError(
      'endpoint',
      'Cloudflare R2 needs its endpoint: https://<account id>.r2.cloudflarestorage.com.',
    );
  const format = input.format === 'ndjson' ? 'ndjson' : 'parquet';
  return { bucket, prefix, region, endpoint, format };
}

export function parseBigQueryConfig(input: {
  projectId?: unknown;
  dataset?: unknown;
  location?: unknown;
}): BigQueryConfig {
  const projectId = String(input.projectId ?? '').trim();
  if (!PROJECT_RE.test(projectId))
    throw new WarehouseInputError(
      'projectId',
      'Type the Google Cloud project id (lower case, 6 to 30 characters), not the project name.',
    );
  const dataset = String(input.dataset ?? '').trim();
  if (!DATASET_RE.test(dataset))
    throw new WarehouseInputError(
      'dataset',
      'The dataset name can use letters, numbers and underscores only, for example nudgely.',
    );
  const location = String(input.location ?? '').trim();
  if (!BIGQUERY_LOCATIONS.some((l) => l.id === location))
    throw new WarehouseInputError('location', 'Choose the dataset’s location.');
  return { projectId, dataset, location };
}

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
}
export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  project_id?: string;
  token_uri?: string;
}

export function parseS3Credentials(accessKeyId: unknown, secretAccessKey: unknown): S3Credentials {
  const id = String(accessKeyId ?? '').trim();
  const secret = String(secretAccessKey ?? '').trim();
  if (!/^[A-Za-z0-9]{16,128}$/.test(id))
    throw new WarehouseInputError(
      'accessKeyId',
      'Paste the access key id exactly as shown (letters and numbers).',
    );
  if (secret.length < 20 || secret.length > 200 || /\s/.test(secret))
    throw new WarehouseInputError(
      'secretAccessKey',
      'Paste the secret access key exactly as shown.',
    );
  return { accessKeyId: id, secretAccessKey: secret };
}

/** Checks a pasted service account key file (JSON) and keeps only the fields we use. */
export function parseServiceAccountKey(json: unknown): ServiceAccountKey {
  let o: Record<string, unknown>;
  try {
    o = (typeof json === 'string' ? JSON.parse(json) : json) as Record<string, unknown>;
  } catch {
    throw new WarehouseInputError(
      'serviceAccount',
      'Paste the whole key file: it starts with { and ends with }.',
    );
  }
  if (!o || typeof o !== 'object' || o.type !== 'service_account')
    throw new WarehouseInputError(
      'serviceAccount',
      'This is not a service account key file (its "type" must be "service_account").',
    );
  const email = typeof o.client_email === 'string' ? o.client_email : '';
  const key = typeof o.private_key === 'string' ? o.private_key : '';
  if (!/^[^@\s]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/.test(email))
    throw new WarehouseInputError('serviceAccount', 'The key file has no service account email.');
  if (!key.includes('-----BEGIN PRIVATE KEY-----'))
    throw new WarehouseInputError('serviceAccount', 'The key file has no private key.');
  const tokenUri = typeof o.token_uri === 'string' ? o.token_uri : undefined;
  if (tokenUri && !/^https:\/\/oauth2\.googleapis\.com\/token$/.test(tokenUri))
    throw new WarehouseInputError(
      'serviceAccount',
      'The key file points at an unknown token address.',
    );
  return {
    client_email: email,
    private_key: key,
    ...(typeof o.project_id === 'string' ? { project_id: o.project_id } : {}),
    ...(tokenUri ? { token_uri: tokenUri } : {}),
  };
}

/** Bucket-scoped IAM policy: write (and overwrite) objects under the prefix, nothing else. */
export function s3IamPolicy(bucket: string, prefix: string): string {
  const p = prefix.replace(/^\/+|\/+$/g, '');
  return JSON.stringify(
    {
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'NudgelyExportWrite',
          Effect: 'Allow',
          Action: ['s3:PutObject', 's3:AbortMultipartUpload'],
          Resource: [`arn:aws:s3:::${bucket}/${p ? `${p}/` : ''}*`],
        },
      ],
    },
    null,
    2,
  );
}

/** BigQuery: what the service account needs, in plain words. */
export const BIGQUERY_ACCESS_STEPS = [
  'Create a dataset (for example “nudgely”) in Mumbai (asia-south1) or Delhi (asia-south2).',
  'Create a service account just for Nudgely, with no project-wide roles except “BigQuery Job User” (it runs the load jobs).',
  'On the dataset only, share it with the service account as “BigQuery Data Editor”. Do not give it access to other datasets.',
  'Create a JSON key for the service account and paste it below. We keep it encrypted and never show it again.',
];

// ---------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------

/** Compact window label for file names: 20261231T203000Z. */
export function windowLabel(d: Date | null): string {
  return (d ?? WATERMARK_FLOOR)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
}

/**
 * The object key of one file (one page). The name comes from the watermark the page started
 * after, so a page written again after a failed run (same watermark, same first row) gets the
 * same name and overwrites its file instead of adding duplicates. The date partition is the IST
 * date of the page's first row.
 *   <prefix>/<table>/dt=<YYYY-MM-DD>/<after time>_<after id tail>.parquet
 */
export function exportObjectKey(o: {
  prefix: string;
  table: WarehouseTableName;
  after: Watermark;
  firstAt: Date;
  format: WarehouseFormat;
}): string {
  const prefix = o.prefix.replace(/^\/+|\/+$/g, '');
  const idTail = (o.after.id ?? WATERMARK_FLOOR_ID).replace(/-/g, '').slice(-12);
  const name = `${windowLabel(o.after.at)}_${idTail}.${o.format === 'parquet' ? 'parquet' : 'ndjson'}`;
  return `${prefix ? `${prefix}/` : ''}${o.table}/dt=${exportIstDate(o.firstAt)}/${name}`;
}

// ---------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------

export type ExportValue = string | number | boolean | null;
export type ExportRow = Record<string, ExportValue>;

function toValue(type: ColumnType, v: unknown): ExportValue {
  if (v === null || v === undefined) return null;
  switch (type) {
    case 'timestamp': {
      const d = v instanceof Date ? v : new Date(String(v));
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
    case 'int': {
      const n = typeof v === 'number' ? v : Number(v);
      return Number.isFinite(n) ? Math.trunc(n) : null;
    }
    case 'number': {
      const n = typeof v === 'number' ? v : Number(v);
      return Number.isFinite(n) ? n : null;
    }
    case 'bool':
      return Boolean(v);
    case 'json':
      return typeof v === 'string' ? v : JSON.stringify(v);
    default:
      return String(v);
  }
}

/**
 * One database row → one export row, in the table's column order. Personal columns:
 *   includePii on  → plain values kept, hashes still filled (handy for joins)
 *   includePii off → plain values null, hashes kept
 *   erased contact → every personal column null (a tombstone)
 * `hash` is the brand's keyed hash (HMAC); the database layer supplies it.
 */
export function toExportRow(
  table: WarehouseTable,
  raw: Record<string, unknown>,
  opts: { includePii: boolean; hash: (value: string) => string },
): ExportRow {
  const erased = table.name === 'contacts' && Boolean(raw.erased);
  const out: ExportRow = {};
  for (const col of table.columns) {
    if (col.pii === 'plain') {
      out[col.name] = !erased && opts.includePii ? toValue(col.type, raw[col.name]) : null;
    } else if (col.pii === 'hash') {
      const source =
        col.name === 'phone_hash' ? raw.phone : col.name === 'email_hash' ? raw.email : null;
      const v =
        typeof source === 'string' && source
          ? col.name === 'email_hash'
            ? source.trim().toLowerCase()
            : source.trim()
          : null;
      out[col.name] = !erased && v ? opts.hash(v) : null;
    } else {
      out[col.name] = toValue(col.type, raw[col.name]);
    }
  }
  return out;
}

/** Newline-delimited JSON (one object per line, trailing newline). */
export function toNdjson(rows: ReadonlyArray<ExportRow>): string {
  return rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
}

/** BigQuery column types for a table schema. */
export function bigQueryType(t: ColumnType): 'STRING' | 'INT64' | 'FLOAT64' | 'BOOL' | 'TIMESTAMP' {
  switch (t) {
    case 'int':
      return 'INT64';
    case 'number':
      return 'FLOAT64';
    case 'bool':
      return 'BOOL';
    case 'timestamp':
      return 'TIMESTAMP';
    default:
      return 'STRING';
  }
}

/** Plain words for a run's error, for the run history (never a secret). */
export function friendlyExportError(code: string): string {
  switch (code) {
    case 'auth':
      return 'The destination refused our credentials. Check the key and its permissions, then reconnect.';
    case 'not_found':
      return 'The bucket or dataset was not found. Check its name and region.';
    case 'forbidden':
      return 'The key is valid but cannot write there. Check the policy (S3) or the dataset sharing (BigQuery).';
    case 'unavailable':
      return 'The destination could not be reached. We will try again shortly.';
    case 'credential':
      return 'The saved key could not be read. Reconnect the export.';
    default:
      return 'The export failed. We will try again shortly.';
  }
}

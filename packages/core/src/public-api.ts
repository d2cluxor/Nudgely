/**
 * Public REST API v1 (BUILD-PLAN B5, doc 06): key format, the one error shape, cursors and the
 * scope labels shown when a key is made. Hashing and storage live in @nudgely/db.
 */
import { API_SCOPES, type ApiScope } from './api-scopes';

export type ApiEnvironment = 'live' | 'test';

/** `pk_live_<8 a-z0-9>.<43 base62>`; the part before the dot is the public prefix. */
export const API_KEY_RE = /^(pk_(live|test)_[a-z0-9]{8})\.([A-Za-z0-9]{43})$/;

const LOWER = 'abcdefghijklmnopqrstuvwxyz0123456789';
const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function randomString(alphabet: string, n: number): string {
  // Rejection sampling, so every character is equally likely.
  const out: string[] = [];
  const limit = 256 - (256 % alphabet.length);
  while (out.length < n) {
    const buf = new Uint8Array(n * 2);
    globalThis.crypto.getRandomValues(buf);
    for (const b of buf) if (b < limit && out.length < n) out.push(alphabet[b % alphabet.length]!);
  }
  return out.join('');
}

export function generateApiKey(env: ApiEnvironment): { prefix: string; key: string } {
  const prefix = `pk_${env}_${randomString(LOWER, 8)}`;
  return { prefix, key: `${prefix}.${randomString(B62, 43)}` };
}

/** Reads `Authorization: Bearer pk_…`. Keys in query strings or Basic auth are not accepted. */
export function parseBearerKey(
  header: string | null | undefined,
): { prefix: string; key: string; env: ApiEnvironment } | null {
  const m = /^Bearer\s+(\S+)$/i.exec(header?.trim() ?? '');
  const key = m?.[1];
  const k = key ? API_KEY_RE.exec(key) : null;
  return k ? { prefix: k[1]!, key: key!, env: k[2] as ApiEnvironment } : null;
}

// -- errors ---------------------------------------------------------------------------------

export type ApiErrorType =
  | 'invalid_request'
  | 'authentication_error'
  | 'permission_error'
  | 'not_found'
  | 'conflict'
  | 'unprocessable'
  | 'rate_limited'
  | 'api_error';

const STATUS: Record<ApiErrorType, number> = {
  invalid_request: 400,
  authentication_error: 401,
  permission_error: 403,
  not_found: 404,
  conflict: 409,
  unprocessable: 422,
  rate_limited: 429,
  api_error: 500,
};

export class ApiError extends Error {
  readonly status: number;
  constructor(
    public readonly type: ApiErrorType,
    public readonly code: string,
    message: string,
    public readonly extra: {
      param?: string;
      errors?: Array<{ param: string; message: string }>;
      required_scope?: string;
    } = {},
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = STATUS[type];
  }
  body(requestId: string) {
    return {
      error: {
        type: this.type,
        code: this.code,
        message: this.message,
        ...this.extra,
        request_id: requestId,
      },
    };
  }
}

export const notFound = (what = 'Resource') =>
  new ApiError('not_found', 'resource_not_found', `${what} not found.`);
export const invalid = (message: string, param?: string) =>
  new ApiError(
    'invalid_request',
    'validation_failed',
    message,
    param ? { param, errors: [{ param, message }] } : {},
  );

// -- pagination -----------------------------------------------------------------------------

export const PAGE_DEFAULT = 50;
export const PAGE_MAX = 200;

export function pageLimit(raw: string | null | undefined): number {
  if (raw === null || raw === undefined || raw === '') return PAGE_DEFAULT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > PAGE_MAX)
    throw invalid(`limit must be a whole number from 1 to ${PAGE_MAX}.`, 'limit');
  return n;
}

/** Opaque cursor for `created_at desc, id desc` lists. */
export function encodeCursor(at: Date, id: string): string {
  return Buffer.from(JSON.stringify([at.toISOString(), id])).toString('base64url');
}
export function decodeCursor(raw: string | null | undefined): { at: Date; id: string } | null {
  if (!raw) return null;
  try {
    const [at, id] = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as [string, string];
    const d = new Date(at);
    if (Number.isNaN(d.getTime()) || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error('bad');
    return { at: d, id };
  } catch {
    throw invalid('cursor is not valid. Use next_cursor from the previous page.', 'cursor');
  }
}

export function page<T extends { id: string }>(
  rows: T[],
  limit: number,
  createdAt: (r: T) => Date,
) {
  const has = rows.length > limit;
  const data = has ? rows.slice(0, limit) : rows;
  const last = data[data.length - 1];
  return {
    data,
    has_more: has,
    next_cursor: has && last ? encodeCursor(createdAt(last), last.id) : null,
  };
}

// -- scopes, as shown when making a key -----------------------------------------------------

export const SCOPE_GROUPS: Array<{ label: string; scopes: ApiScope[]; help: string }> = [
  {
    label: 'Contacts',
    scopes: ['contacts:read', 'contacts:write'],
    help: 'Look up, create and update customers.',
  },
  {
    label: 'Consent',
    scopes: ['consents:read', 'consents:write'],
    help: 'Read and record opt-ins and opt-outs.',
  },
  {
    label: 'Messages',
    scopes: ['messages:read', 'messages:send'],
    help: 'Send approved templates and read delivery status.',
  },
  {
    label: 'Templates',
    scopes: ['templates:read', 'templates:write'],
    help: 'List templates and their Meta status. Write: create drafts and submit them to Meta.',
  },
  { label: 'Events', scopes: ['events:write'], help: 'Send custom events about a customer.' },
  {
    label: 'Orders and products',
    scopes: ['orders:read', 'products:read'],
    help: 'Read synced store data.',
  },
  {
    label: 'Campaigns',
    scopes: ['campaigns:read', 'campaigns:write', 'campaigns:send'],
    help: 'Read campaigns and results, create drafts. Send: schedule or cancel (approval rules still apply).',
  },
  {
    label: 'Journeys',
    scopes: ['journeys:read', 'journeys:write', 'journeys:publish'],
    help: 'List journeys and create drafts. Publish: turn them on or pause them.',
  },
  {
    label: 'Segments',
    scopes: ['segments:read', 'segments:write'],
    help: 'List segments, count them and create new ones.',
  },
  {
    label: 'Analytics',
    scopes: ['analytics:read'],
    help: 'Message, revenue, COD and cart numbers for a date range or a campaign.',
  },
  {
    label: 'Webhooks',
    scopes: ['webhooks:read', 'webhooks:write'],
    help: 'Manage webhook endpoints (endpoints coming later).',
  },
];
// Every scope appears exactly once above (checked by a test).
export const ALL_SCOPES: readonly ApiScope[] = API_SCOPES;

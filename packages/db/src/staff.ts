import { setupState, type SetupStepKey, type StepState } from '@nudgely/core';
import { withRole, withUser, type Pool } from './with-workspace';

/**
 * Platform console (migration 041): the people who run Nudgely, not the brands.
 *
 * Every call runs as app_user with only app.user_id set, and goes through a SECURITY DEFINER
 * function that checks the caller's staff level (and a sales person's brand assignments) first.
 */

export const STAFF_LEVELS = ['owner', 'developer', 'sales', 'support'] as const;
export type StaffLevel = (typeof STAFF_LEVELS)[number];

export const STAFF_LEVEL_INFO: Record<StaffLevel, { label: string; description: string }> = {
  owner: { label: 'Owner', description: 'Everything: all brands, revenue, staff, assignments and suspension.' },
  developer: { label: 'Developer', description: 'All brands and system health. Can open any brand to debug.' },
  sales: { label: 'Sales', description: 'Only the brands assigned to them. Can open those brands to help set up.' },
  support: { label: 'Support', description: 'All brands, read only.' },
};

export type BrandFilter =
  | 'all'
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'suspended'
  | 'unassigned'
  | 'trial_ending'
  | 'setting_up'
  | 'stuck';
export const BRAND_FILTERS: BrandFilter[] = [
  'all',
  'setting_up',
  'stuck',
  'trialing',
  'active',
  'past_due',
  'suspended',
  'trial_ending',
  'unassigned',
];

/** A brand's guided-setup facts (migration 049), the same six the brand's wizard uses. */
export interface BrandSetupFacts {
  store: boolean;
  whatsapp: boolean;
  notice: boolean;
  journey: boolean;
  live: boolean;
  delivered: boolean;
  first_delivered_at: string | null;
  /** Done with a test store or test number: works, but sends nothing real. */
  test_store: boolean;
  test_number: boolean;
  /** A journey is armed and waits for Meta to approve its templates. */
  waiting_meta: boolean;
  /** Whole days since sign-up. */
  age_days: number;
  /** Setup not finished three or more days after sign-up. */
  stuck: boolean;
  done: number;
}

export interface BrandSetup extends BrandSetupFacts {
  /** The first unfinished step (or 'live' when everything is done). */
  next: SetupStepKey;
  states: Record<SetupStepKey, StepState>;
  complete: boolean;
}

/** Adds the wizard's step states to the raw facts. */
export function brandSetup(f: BrandSetupFacts): BrandSetup {
  const s = setupState(f);
  return { ...f, next: s.current, states: s.states, complete: f.done === 6 };
}

export class StaffError extends Error {
  constructor(
    public readonly code: 'forbidden' | 'reason_required' | 'no_user' | 'self' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'StaffError';
  }
}

export interface StaffMe {
  id: string;
  level: StaffLevel;
  email: string;
  name: string | null;
  assigned: number;
}

export interface PlatformOverview {
  brands: number;
  trialing: number;
  paying: number;
  past_due: number;
  suspended: number;
  new_7d: number;
  new_30d: number;
  trials_ending_7d: number;
  whatsapp_live: number;
  stores_live: number;
  users: number;
  messages_30d: number;
  orders_30d: number;
  /** Owner only. */
  mrr_inr: number | null;
  signups: Array<{ day: string; n: number }>;
  /** Owner only: active staff per level. */
  staff: Partial<Record<StaffLevel, number>> | null;
}

export interface BrandRow {
  id: string;
  name: string;
  slug: string;
  status: string;
  created_at: string;
  trial_ends_at: string | null;
  plan: string | null;
  owner_email: string | null;
  members: number;
  contacts: number;
  orders_30d: number;
  messages_30d: number;
  whatsapp: string | null;
  whatsapp_sandbox: boolean;
  store: string | null;
  assigned: string[];
  joined: boolean;
  setup: BrandSetup;
}

export interface BrandDetail {
  id: string;
  name: string;
  slug: string;
  status: string;
  created_at: string;
  trial_ends_at: string | null;
  legal_name: string | null;
  gstin: string | null;
  timezone: string;
  plan: { name: string; status: string; price_inr: number | null; period_end: string | null } | null;
  members: Array<{ email: string; name: string | null; role: string; platform_staff: boolean; since: string; verified: boolean }>;
  channels: Array<{ name: string; phone: string | null; provider: string; status: string; quality: string | null; tier: string | null }>;
  stores: Array<{ domain: string | null; status: string; synced: string | null }>;
  gateway: { mode: string; status: string } | null;
  counts: {
    contacts: number;
    orders_30d: number;
    revenue_30d: number;
    journeys_on: number;
    campaigns_30d: number;
    sent_30d: number;
    read_30d: number;
    failed_30d: number;
  };
  assigned: Array<{ id: string; email: string; name: string | null }>;
  joined: boolean;
  history: Array<{ at: string; action: string; reason: string; by: string | null }>;
}

export interface StaffMember {
  id: string;
  email: string;
  name: string | null;
  level: StaffLevel;
  since: string;
  me: boolean;
  brands: Array<{ id: string; name: string }>;
}

export interface PlatformHealth {
  schedules: Array<{ task: string; last: string }>;
  unrouted_24h: number;
  unrouted_recent: Array<{ at: string; provider: string; reason: string; topic: string | null; signature_valid: boolean }>;
  webhooks_failing: number;
  messages_failed_24h: number;
  messages_sent_24h: number;
  messages_queued: number;
  top_errors: Array<{ code: string; n: number }>;
  channels_broken: Array<{ brand: string; workspace_id: string; phone: string | null; status: string }>;
  stores_broken: Array<{ brand: string; workspace_id: string; domain: string | null }>;
  gateways_broken: number;
  ai_failed_24h: number;
  db_size: string;
}

export interface PlatformAuditEntry {
  at: string;
  action: string;
  reason: string;
  by: string | null;
  brand: string | null;
  workspace_id: string | null;
  meta: Record<string, unknown>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function mapError(err: unknown): never {
  // Only the functions' own refusals; a missing grant (also 42501) must surface as a bug.
  const { code, message } = err as { code?: string; message?: string };
  if (code === '42501' && message === 'not allowed') throw new StaffError('forbidden', 'You do not have access to that.');
  if (code === '22023' && message === 'reason required') throw new StaffError('reason_required', 'Write a short reason (at least 8 characters).');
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

/** The caller's staff record, or null for everyone else (brand users). */
export function staffMe(pool: Pool, userId: string): Promise<StaffMe | null> {
  return call(pool, userId, 'app.staff_me($1)', []);
}

/** Makes the caller the first owner. Only works while no active owner exists. */
export function claimFirstOwner(pool: Pool, userId: string, requireVerified: boolean): Promise<boolean> {
  return call(pool, userId, 'app.staff_claim_owner($1, $2)', [requireVerified]);
}

export interface StaffOAuthCounts {
  connections: number;
  brands: number;
  used_7d: number;
}

/** Live sign-in connections from AI apps (claude.ai, ChatGPT, ...) across the brands the staff member can see. */
export function staffOAuthCounts(pool: Pool, userId: string): Promise<StaffOAuthCounts> {
  return call(pool, userId, 'app.staff_oauth_counts($1)', []);
}

export function platformOverview(pool: Pool, userId: string): Promise<PlatformOverview> {
  return call(pool, userId, 'app.staff_overview($1)', []);
}

export async function listBrands(
  pool: Pool,
  userId: string,
  opts: { search?: string; filter?: BrandFilter; limit?: number; offset?: number } = {},
): Promise<{ total: number; rows: BrandRow[] }> {
  const filter = BRAND_FILTERS.includes(opts.filter ?? 'all') ? (opts.filter ?? 'all') : 'all';
  const r = await call<{ total: number; rows: Array<Omit<BrandRow, 'setup'> & { setup: BrandSetupFacts }> }>(
    pool,
    userId,
    'app.staff_brands($1, $2, $3, $4, $5)',
    [(opts.search ?? '').slice(0, 100), filter, opts.limit ?? 50, opts.offset ?? 0],
  );
  return { total: r.total, rows: r.rows.map((b) => ({ ...b, setup: brandSetup(b.setup) })) };
}

/** One brand's setup progress, or null when the caller cannot see the brand. */
export async function brandSetupProgress(pool: Pool, userId: string, workspaceId: string): Promise<BrandSetup | null> {
  if (!UUID_RE.test(workspaceId)) return null;
  const f = await call<BrandSetupFacts | null>(pool, userId, 'app.staff_brand_setup($1, $2)', [workspaceId]);
  return f ? brandSetup(f) : null;
}

export async function brandDetail(pool: Pool, userId: string, workspaceId: string): Promise<BrandDetail | null> {
  if (!UUID_RE.test(workspaceId)) return null;
  return call(pool, userId, 'app.staff_brand($1, $2)', [workspaceId]);
}

/** Joins the brand as an admin marked "Nudgely team"; returns its slug for /w/[slug]. */
export function openBrand(pool: Pool, userId: string, workspaceId: string, reason: string): Promise<string> {
  if (!UUID_RE.test(workspaceId)) throw new StaffError('not_found', 'Brand not found.');
  return call(pool, userId, 'app.staff_join_brand($1, $2, $3)', [workspaceId, reason.trim().slice(0, 300)]);
}

export async function leaveBrand(pool: Pool, userId: string, workspaceId: string): Promise<void> {
  if (!UUID_RE.test(workspaceId)) return;
  await call(pool, userId, 'app.staff_leave_brand($1, $2)', [workspaceId]);
}

export function setBrandSuspended(pool: Pool, userId: string, workspaceId: string, suspend: boolean, reason: string): Promise<string> {
  if (!UUID_RE.test(workspaceId)) throw new StaffError('not_found', 'Brand not found.');
  return call(pool, userId, 'app.staff_set_brand_status($1, $2, $3, $4)', [workspaceId, suspend, reason.trim().slice(0, 300)]);
}

export function listStaff(pool: Pool, userId: string): Promise<StaffMember[]> {
  return call(pool, userId, 'app.staff_list($1)', []);
}

export async function setStaff(pool: Pool, userId: string, email: string, level: StaffLevel): Promise<string> {
  if (!STAFF_LEVELS.includes(level)) throw new StaffError('forbidden', 'Unknown level.');
  const r = await call<{ id?: string; error?: 'no_user' | 'self' }>(pool, userId, 'app.staff_upsert($1, $2, $3)', [email, level]);
  if (r.error === 'no_user')
    throw new StaffError('no_user', 'No account with that email. Ask them to sign up first, then add them here.');
  if (r.error === 'self') throw new StaffError('self', 'You cannot change your own level. Ask another owner.');
  return r.id!;
}

export async function removeStaff(pool: Pool, userId: string, staffId: string): Promise<boolean> {
  if (!UUID_RE.test(staffId)) return false;
  return call(pool, userId, 'app.staff_remove($1, $2)', [staffId]);
}

export async function assignBrand(pool: Pool, userId: string, staffId: string, workspaceId: string, assign: boolean): Promise<boolean> {
  if (!UUID_RE.test(staffId) || !UUID_RE.test(workspaceId)) return false;
  return call(pool, userId, 'app.staff_assign($1, $2, $3, $4)', [staffId, workspaceId, assign]);
}

export function platformHealth(pool: Pool, userId: string): Promise<PlatformHealth> {
  return call(pool, userId, 'app.staff_health($1)', []);
}

export function platformAudit(pool: Pool, userId: string, limit = 100): Promise<PlatformAuditEntry[]> {
  return call(pool, userId, 'app.staff_audit($1, $2)', [limit]);
}

/** Whether the brand may send (not suspended or closed). The worker checks this before each provider call. */
export async function workspaceCanSend(pool: Pool, workspaceId: string): Promise<boolean> {
  if (!UUID_RE.test(workspaceId)) return false;
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ ok: boolean }>('select app.workspace_can_send($1) as ok', [workspaceId]);
    return r.rows[0]!.ok;
  });
}

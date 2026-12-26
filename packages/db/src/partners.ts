import {
  cleanBrandColor,
  cleanPartnerCode,
  isPartnerAccess,
  PARTNER_TIERS,
  type PartnerAccess,
  type PartnerTier,
} from '@nudgely/core';
import { withRole, withUser, withWorkspace, type Pool } from './with-workspace';

/**
 * Agency and partner program (migration 069). Every call runs as app_user with app.user_id set
 * and goes through a SECURITY DEFINER function that checks the caller first: agency member,
 * agency owner, brand owner/admin, or Nudgely staff.
 */

export class PartnerError extends Error {
  constructor(
    readonly code:
      | 'forbidden'
      | 'invalid'
      | 'code_taken'
      | 'in_agency'
      | 'no_user'
      | 'not_found'
      | 'already_linked'
      | 'reason_required',
    message: string,
  ) {
    super(message);
    this.name = 'PartnerError';
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function mapError(err: unknown): never {
  const { code, message } = err as { code?: string; message?: string };
  if (code === '42501' && message === 'not allowed')
    throw new PartnerError('forbidden', 'You do not have access to that.');
  if (code === '22023' && message === 'reason required')
    throw new PartnerError('reason_required', 'Write a short reason (at least 8 characters).');
  if (code === '22023') throw new PartnerError('invalid', 'That value is not allowed.');
  throw err;
}

async function call<T>(pool: Pool, userId: string, sql: string, params: unknown[]): Promise<T> {
  if (!UUID_RE.test(userId)) throw new PartnerError('forbidden', 'Sign in again.');
  try {
    return await withUser(pool, userId, async (db) => {
      const r = await db.query<{ v: T }>(`select ${sql} as v`, [userId, ...params]);
      return r.rows[0]!.v;
    });
  } catch (err) {
    mapError(err);
  }
}

const num = (v: unknown): number => Number(v ?? 0);

// Agency ------------------------------------------------------------------------------------------

export interface PartnerMember {
  userId: string;
  email: string;
  name: string | null;
  role: 'owner' | 'member';
  since: string;
}

export interface MyAgency {
  id: string;
  name: string;
  code: string;
  tier: PartnerTier;
  status: 'active' | 'suspended' | 'closed';
  ratePercent: number;
  rateOverride: number | null;
  payingClients: number;
  website: string | null;
  contactEmail: string | null;
  whiteLabel: boolean;
  brandColor: string | null;
  role: 'owner' | 'member';
  createdAt: string;
  members: PartnerMember[];
}

interface MeRow {
  id: string;
  name: string;
  code: string;
  tier: PartnerTier;
  status: MyAgency['status'];
  rate: number | string;
  rate_override: number | string | null;
  paying_clients: number;
  website: string | null;
  contact_email: string | null;
  white_label: boolean;
  brand_color: string | null;
  role: 'owner' | 'member';
  created_at: string;
  members: Array<{ user_id: string; email: string; name: string | null; role: 'owner' | 'member'; since: string }>;
}

/** The caller's agency, or null when they are not in one. */
export async function myAgency(pool: Pool, userId: string): Promise<MyAgency | null> {
  const r = await call<MeRow | null>(pool, userId, 'app.partner_me($1)', []);
  if (!r) return null;
  return {
    id: r.id,
    name: r.name,
    code: r.code,
    tier: PARTNER_TIERS.includes(r.tier) ? r.tier : 'registered',
    status: r.status,
    ratePercent: num(r.rate),
    rateOverride: r.rate_override === null ? null : num(r.rate_override),
    payingClients: r.paying_clients,
    website: r.website,
    contactEmail: r.contact_email,
    whiteLabel: r.white_label,
    brandColor: r.brand_color,
    role: r.role,
    createdAt: r.created_at,
    members: r.members.map((m) => ({ userId: m.user_id, email: m.email, name: m.name, role: m.role, since: m.since })),
  };
}

function cleanName(raw: string): string {
  const name = raw.trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 120) throw new PartnerError('invalid', 'Agency name must be 2–120 characters.');
  return name;
}

function cleanWebsite(raw: string | undefined): string {
  const v = (raw ?? '').trim();
  if (!v) return '';
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`);
  } catch {
    throw new PartnerError('invalid', 'Enter a website like https://youragency.in');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new PartnerError('invalid', 'Enter a web address.');
  return url.toString().slice(0, 300);
}

function cleanEmail(raw: string | undefined): string {
  const v = (raw ?? '').trim().toLowerCase();
  if (v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw new PartnerError('invalid', 'Enter a valid email.');
  return v.slice(0, 254);
}

export async function createAgency(
  pool: Pool,
  userId: string,
  input: { name: string; code: string; website?: string; contactEmail?: string },
): Promise<string> {
  const name = cleanName(input.name);
  const code = cleanPartnerCode(input.code);
  if (!code) throw new PartnerError('invalid', 'Use 4–20 letters, numbers or dashes for the code.');
  const r = await call<{ id?: string; error?: 'in_agency' | 'code_taken' }>(
    pool,
    userId,
    'app.partner_create($1, $2, $3, $4, $5)',
    [name, code, cleanWebsite(input.website), cleanEmail(input.contactEmail)],
  );
  if (r.error === 'in_agency') throw new PartnerError('in_agency', 'You are already in an agency.');
  if (r.error === 'code_taken') throw new PartnerError('code_taken', 'That code is taken. Try another.');
  return r.id!;
}

export async function updateAgency(
  pool: Pool,
  userId: string,
  input: { name: string; website?: string; contactEmail?: string; whiteLabel: boolean; brandColor?: string },
): Promise<void> {
  const color = input.brandColor?.trim() ? cleanBrandColor(input.brandColor) : '';
  if (color === null) throw new PartnerError('invalid', 'Pick a colour like #4f46e5.');
  await call(pool, userId, 'app.partner_update($1, $2, $3, $4, $5, $6)', [
    cleanName(input.name),
    cleanWebsite(input.website),
    cleanEmail(input.contactEmail),
    input.whiteLabel,
    color,
  ]);
}

export async function addAgencyMember(pool: Pool, userId: string, email: string): Promise<void> {
  const v = cleanEmail(email);
  if (!v) throw new PartnerError('invalid', 'Enter their email.');
  const r = await call<{ user_id?: string; error?: 'no_user' | 'in_agency' }>(pool, userId, 'app.partner_add_member($1, $2)', [v]);
  if (r.error === 'no_user')
    throw new PartnerError('no_user', 'No account with that email. Ask them to sign up first, then add them here.');
  if (r.error === 'in_agency') throw new PartnerError('in_agency', 'That person is already in an agency.');
}

export async function removeAgencyMember(pool: Pool, userId: string, memberId: string): Promise<boolean> {
  if (!UUID_RE.test(memberId)) return false;
  return call<boolean>(pool, userId, 'app.partner_remove_member($1, $2)', [memberId]);
}

export interface ClientBrand {
  id: string;
  name: string;
  slug: string;
  status: string;
  access: PartnerAccess;
  linkedAt: string | null;
  plan: string | null;
  members: number;
  messages30d: number;
  myRole: string | null;
  earned: number;
}

export async function agencyClients(pool: Pool, userId: string): Promise<ClientBrand[]> {
  const rows = await call<
    Array<{
      id: string;
      name: string;
      slug: string;
      status: string;
      access: PartnerAccess;
      linked_at: string | null;
      plan: string | null;
      members: number;
      messages_30d: number;
      my_role: string | null;
      earned: number | string;
    }>
  >(pool, userId, 'app.partner_clients($1)', []);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    slug: r.slug,
    status: r.status,
    access: r.access,
    linkedAt: r.linked_at,
    plan: r.plan,
    members: r.members,
    messages30d: r.messages_30d,
    myRole: r.my_role,
    earned: num(r.earned),
  }));
}

/** Joins the client brand as an agency seat with the role the brand granted; returns its slug. */
export async function openClientBrand(pool: Pool, userId: string, workspaceId: string): Promise<string> {
  if (!UUID_RE.test(workspaceId)) throw new PartnerError('not_found', 'Brand not found.');
  return call<string>(pool, userId, 'app.partner_open_brand($1, $2)', [workspaceId]);
}

export async function leaveClientBrand(pool: Pool, userId: string, workspaceId: string): Promise<void> {
  if (!UUID_RE.test(workspaceId)) return;
  await call(pool, userId, 'app.partner_leave_brand($1, $2)', [workspaceId]);
}

export interface CommissionRow {
  brand: string;
  invoice: string;
  base: number;
  ratePercent: number;
  amount: number;
  status: 'pending' | 'paid' | 'void';
  invoicePaidAt: string;
  paidAt: string | null;
  reference: string | null;
}

export interface AgencyEarnings {
  pending: number;
  paid: number;
  rows: CommissionRow[];
}

export async function agencyEarnings(pool: Pool, userId: string): Promise<AgencyEarnings> {
  const r = await call<{
    pending: number | string;
    paid: number | string;
    rows: Array<{
      brand: string;
      invoice: string;
      base: number | string;
      rate: number | string;
      amount: number | string;
      status: CommissionRow['status'];
      invoice_paid_at: string;
      paid_at: string | null;
      reference: string | null;
    }>;
  }>(pool, userId, 'app.partner_earnings($1)', []);
  return {
    pending: num(r.pending),
    paid: num(r.paid),
    rows: r.rows.map((x) => ({
      brand: x.brand,
      invoice: x.invoice,
      base: num(x.base),
      ratePercent: num(x.rate),
      amount: num(x.amount),
      status: x.status,
      invoicePaidAt: x.invoice_paid_at,
      paidAt: x.paid_at,
      reference: x.reference,
    })),
  };
}

/** Public: the agency behind a referral code, for the invite page. */
export async function agencyByCode(pool: Pool, raw: string): Promise<{ name: string; code: string } | null> {
  const code = cleanPartnerCode(raw);
  if (!code) return null;
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ v: { name: string; code: string } | null }>('select app.partner_by_code($1) as v', [code]);
    return r.rows[0]!.v;
  });
}

// Brand side --------------------------------------------------------------------------------------

export interface BrandAgency {
  name: string;
  code: string;
  website: string | null;
  contactEmail: string | null;
  access: PartnerAccess;
  linkedAt: string;
  seats: Array<{ email: string; role: string }>;
}

export async function brandAgency(pool: Pool, userId: string, workspaceId: string): Promise<BrandAgency | null> {
  const r = await call<{
    name: string;
    code: string;
    website: string | null;
    contact_email: string | null;
    access: PartnerAccess;
    linked_at: string;
    seats: Array<{ email: string; role: string }>;
  } | null>(pool, userId, 'app.brand_partner($1, $2)', [workspaceId]);
  if (!r) return null;
  return {
    name: r.name,
    code: r.code,
    website: r.website,
    contactEmail: r.contact_email,
    access: r.access,
    linkedAt: r.linked_at,
    seats: r.seats,
  };
}

export async function linkAgency(
  pool: Pool,
  userId: string,
  workspaceId: string,
  rawCode: string,
  access: PartnerAccess,
): Promise<string> {
  const code = cleanPartnerCode(rawCode);
  if (!code) throw new PartnerError('not_found', 'No agency has that code.');
  if (!isPartnerAccess(access)) throw new PartnerError('invalid', 'Choose what the agency can do.');
  const r = await call<{ name?: string; error?: 'not_found' | 'already_linked' }>(
    pool,
    userId,
    'app.brand_link_partner($1, $2, $3, $4)',
    [workspaceId, code, access],
  );
  if (r.error === 'not_found') throw new PartnerError('not_found', 'No agency has that code.');
  if (r.error === 'already_linked')
    throw new PartnerError('already_linked', 'This account already works with an agency. Remove it first.');
  return r.name!;
}

export async function setAgencyAccess(pool: Pool, userId: string, workspaceId: string, access: PartnerAccess): Promise<void> {
  if (!isPartnerAccess(access)) throw new PartnerError('invalid', 'Choose what the agency can do.');
  await call(pool, userId, 'app.brand_set_partner_access($1, $2, $3)', [workspaceId, access]);
}

export async function unlinkAgency(pool: Pool, userId: string, workspaceId: string): Promise<void> {
  await call(pool, userId, 'app.brand_unlink_partner($1, $2)', [workspaceId]);
}

/** For every member: the agency running this brand, if it uses white label. */
export function workspaceAgencyBadge(
  pool: Pool,
  actor: { userId: string; workspaceId: string },
): Promise<{ name: string; color: string | null } | null> {
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const r = await db.query<{ name: string; brand_color: string | null; white_label: boolean }>(
      `select p.name, p.brand_color, p.white_label
         from workspaces w join partners p on p.id = w.partner_id
        where w.id = $1`,
      [actor.workspaceId],
    );
    const row = r.rows[0];
    return row?.white_label ? { name: row.name, color: row.brand_color } : null;
  });
}

// Worker ------------------------------------------------------------------------------------------

/** Recounts tiers and adds commission for newly paid invoices; returns rows added. */
export function refreshPartnerCommissions(pool: Pool): Promise<number> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ n: number }>('select app.partner_commissions_refresh() as n');
    return r.rows[0]!.n;
  });
}

// Console -----------------------------------------------------------------------------------------

export interface PartnerSummary {
  id: string;
  name: string;
  code: string;
  status: 'active' | 'suspended' | 'closed';
  tier: PartnerTier;
  ratePercent: number;
  rateOverride: number | null;
  contactEmail: string | null;
  website: string | null;
  createdAt: string;
  members: number;
  clients: number;
  paying: number;
  pending: number;
  paid: number;
}

export async function listPartners(pool: Pool, userId: string): Promise<PartnerSummary[]> {
  const rows = await call<
    Array<{
      id: string;
      name: string;
      code: string;
      status: PartnerSummary['status'];
      tier: PartnerTier;
      rate: number | string;
      rate_override: number | string | null;
      contact_email: string | null;
      website: string | null;
      created_at: string;
      members: number;
      clients: number;
      paying: number;
      pending: number | string;
      paid: number | string;
    }>
  >(pool, userId, 'app.staff_partners($1)', []);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    code: r.code,
    status: r.status,
    tier: r.tier,
    ratePercent: num(r.rate),
    rateOverride: r.rate_override === null ? null : num(r.rate_override),
    contactEmail: r.contact_email,
    website: r.website,
    createdAt: r.created_at,
    members: r.members,
    clients: r.clients,
    paying: r.paying,
    pending: num(r.pending),
    paid: num(r.paid),
  }));
}

export async function setPartner(
  pool: Pool,
  userId: string,
  partnerId: string,
  input: { status: 'active' | 'suspended'; rateOverride: number | null; reason: string },
): Promise<void> {
  if (!UUID_RE.test(partnerId)) throw new PartnerError('not_found', 'Agency not found.');
  if (input.rateOverride !== null && !(input.rateOverride >= 0 && input.rateOverride <= 50))
    throw new PartnerError('invalid', 'A custom share must be between 0 and 50%.');
  await call(pool, userId, 'app.staff_partner_set($1, $2, $3, $4, $5)', [
    partnerId,
    input.status,
    input.rateOverride,
    input.reason.trim().slice(0, 300),
  ]);
}

export async function markPartnerPaid(
  pool: Pool,
  userId: string,
  partnerId: string,
  reference: string,
): Promise<{ rows: number; amount: number }> {
  if (!UUID_RE.test(partnerId)) throw new PartnerError('not_found', 'Agency not found.');
  const ref = reference.trim();
  if (ref.length < 3) throw new PartnerError('reason_required', 'Enter the payment reference (UTR or note).');
  const r = await call<{ rows: number; amount: number | string }>(pool, userId, 'app.staff_partner_mark_paid($1, $2, $3)', [
    partnerId,
    ref.slice(0, 120),
  ]);
  return { rows: r.rows, amount: num(r.amount) };
}

import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';
import {
  CM_CLOCK_SKEW_SECONDS,
  CORRECTABLE_FIELDS,
  DEFAULT_RIGHTS_DUE_DAYS,
  DpdpError,
  MAX_RIGHTS_DUE_DAYS,
  assertCan,
  breachNoticeDraft,
  can,
  canMoveRights,
  cleanConsentExpiry,
  consentRegisterCsvHeader,
  consentRegisterCsvLine,
  csvCell,
  isCmAlgorithm,
  isConsentRegisterChannel,
  isRightsKind,
  maskEmail,
  maskPhone,
  normalizeEmail,
  normalizePhone,
  parseConsentArtefact,
  type CmAlgorithm,
  type ConsentArtefact,
  type ConsentExpirySettings,
  type ConsentRegisterChannel,
  type ConsentRegisterRow,
  type CorrectableField,
  type DpdpMailKind,
  type RightsKind,
  type RightsStatus,
  type WorkspaceRole,
} from '@nudgely/core';
import type { CredentialVault } from './credentials';
import { exportContactData, type ContactDataExport } from './data-access';
import { decideErasure, requestErasure } from './erasure';
import type { IdentityHasher } from './identity-hasher';
import { hitRateLimit } from './rate-limit';
import { withRole, withUser, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * DPDP + TRAI pack (F5, migration 093). Brand side runs inside withWorkspace (tenant RLS); the
 * console, the public form and the worker go through SECURITY DEFINER functions that check who
 * is asking. Legal timelines are configurable defaults (to be reviewed by a lawyer).
 */

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const userCtx = (a: { workspaceId: string; userId: string }) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const sys = (workspaceId: string) => ({ workspaceId, actorType: 'system' as const });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);
const token = (bytes = 24) => randomBytes(bytes).toString('base64url');
const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest();
const clean = (v: unknown, max: number) => {
  const s = String(v ?? '').trim().replace(/\s+/g, ' ');
  return s ? s.slice(0, max) : null;
};

function mapPgError(err: unknown): never {
  const { code, message } = err as { code?: string; message?: string };
  if (code === '42501') throw new DpdpError('forbidden', 'You do not have access to that.');
  if (code === 'P0002') throw new DpdpError('not_found', 'Not found.');
  if (code === '23505') throw new DpdpError('conflict', 'That already exists.');
  if (code === '22023') {
    if (message?.includes('30 days')) throw new DpdpError('invalid', 'Give at least 30 days’ notice.');
    if (message?.includes('latest')) throw new DpdpError('invalid', 'A newer version was published. Reload and accept that one.');
    if (message?.includes('personal data')) throw new DpdpError('invalid', 'Mark the incident as affecting personal data first.');
    throw new DpdpError('invalid', 'Some details are not valid.');
  }
  if (code === '23514' || code === '22P02' || code === '22007' || code === '22008')
    throw new DpdpError('invalid', 'Some details are missing or not valid. Check the form and try again.');
  throw err;
}

async function staffCall<T>(pool: Pool, userId: string, sql: string, params: unknown[]): Promise<T> {
  if (!isUuid(userId)) throw new DpdpError('forbidden', 'You do not have access to that.');
  try {
    return await withUser(pool, userId, async (db) => (await db.query<{ v: T }>(`select ${sql} as v`, [userId, ...params])).rows[0]!.v);
  } catch (err) {
    mapPgError(err);
  }
}

async function audit(db: Queryable, a: Actor, action: string, targetType: string, targetId: string | null, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, $4, $5, $6)`,
    [a.workspaceId, a.userId, action, targetType, targetId, after],
  );
}

// =============================================================================================
// Brand privacy settings
// =============================================================================================

export interface PrivacySettings {
  expiry: ConsentExpirySettings;
  rightsDueDays: number;
  grievanceName: string | null;
  grievanceEmail: string | null;
  grievancePhone: string | null;
  publicRequests: boolean;
  publicToken: string | null;
}

export async function getPrivacySettings(pool: Pool, actor: Actor): Promise<PrivacySettings> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{
      marketing_expiry_days: ConsentExpirySettings; rights_due_days: number; grievance_name: string | null;
      grievance_email: string | null; grievance_phone: string | null; public_requests: boolean; public_token: string | null;
    }>('select * from dpdp_settings where workspace_id = $1', [actor.workspaceId]);
    const s = r.rows[0];
    return {
      expiry: s?.marketing_expiry_days ?? {},
      rightsDueDays: s?.rights_due_days ?? DEFAULT_RIGHTS_DUE_DAYS,
      grievanceName: s?.grievance_name ?? null,
      grievanceEmail: s?.grievance_email ?? null,
      grievancePhone: s?.grievance_phone ?? null,
      publicRequests: s?.public_requests ?? false,
      publicToken: s?.public_token ?? null,
    };
  });
}

export interface PrivacySettingsInput {
  expiry: Record<string, unknown>;
  rightsDueDays: number | string;
  grievanceName: string;
  grievanceEmail: string;
  grievancePhone: string;
  publicRequests: boolean;
}

export async function savePrivacySettings(pool: Pool, actor: Actor, input: PrivacySettingsInput): Promise<void> {
  assertCan(actor.role, 'workspace.settings.edit');
  const expiry = cleanConsentExpiry(input.expiry);
  const due = Number(input.rightsDueDays);
  if (!Number.isInteger(due) || due < 1 || due > MAX_RIGHTS_DUE_DAYS)
    throw new DpdpError('invalid', `Answer requests within 1 to ${MAX_RIGHTS_DUE_DAYS} days.`);
  const gEmail = input.grievanceEmail.trim() ? normalizeEmail(input.grievanceEmail) : null;
  if (input.grievanceEmail.trim() && !gEmail) throw new DpdpError('invalid', 'Enter a valid grievance officer email.');
  let gPhone: string | null = null;
  if (input.grievancePhone.trim()) {
    const p = normalizePhone(input.grievancePhone);
    if (!p.ok) throw new DpdpError('invalid', 'Enter a valid grievance officer phone number.');
    gPhone = p.e164;
  }
  const gName = clean(input.grievanceName, 120);
  if (gName && gName.length < 2) throw new DpdpError('invalid', 'Enter the grievance officer’s name.');
  if (input.publicRequests && !gEmail && !gPhone)
    throw new DpdpError('invalid', 'Add a grievance officer email or phone before turning on the request form.');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    await db.query(
      `insert into dpdp_settings (workspace_id, marketing_expiry_days, rights_due_days, grievance_name, grievance_email,
                                  grievance_phone, public_requests, public_token, updated_by, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, case when $7 then $8 end, $9, now())
       on conflict (workspace_id) do update set marketing_expiry_days = excluded.marketing_expiry_days,
         rights_due_days = excluded.rights_due_days, grievance_name = excluded.grievance_name,
         grievance_email = excluded.grievance_email, grievance_phone = excluded.grievance_phone,
         public_requests = excluded.public_requests,
         public_token = coalesce(dpdp_settings.public_token, excluded.public_token),
         updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, expiry, due, gName, gEmail, gPhone, input.publicRequests, token(24), actor.userId],
    );
    await audit(db, actor, 'privacy.settings_changed', 'dpdp_settings', null, {
      expiry, rightsDueDays: due, publicRequests: input.publicRequests,
    });
  });
}

/** New public form link; the old one stops working. */
export async function rotatePublicRequestLink(pool: Pool, actor: Actor): Promise<string> {
  assertCan(actor.role, 'workspace.settings.edit');
  const t = token(24);
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query('update dpdp_settings set public_token = $2, updated_by = $3, updated_at = now() where workspace_id = $1', [
      actor.workspaceId, t, actor.userId,
    ]);
    if (!r.rowCount) throw new DpdpError('not_found', 'Save the privacy settings first.');
    await audit(db, actor, 'privacy.request_link_rotated', 'dpdp_settings', null, {});
  });
  return t;
}

// =============================================================================================
// DPA
// =============================================================================================

export interface DpaVersion {
  version: string;
  title: string;
  summary: string;
  publishedAt: string;
  effectiveAt: string;
}
export interface DpaBrandStatus {
  latest: DpaVersion | null;
  isOwner: boolean;
  acceptances: { version: string; acceptedAt: string; acceptedBy: string; role: string }[];
  /** The latest version is accepted. */
  upToDate: boolean;
  /** The latest version is in effect and not accepted. */
  overdue: boolean;
}

export async function dpaStatus(pool: Pool, actor: { workspaceId: string; userId: string }): Promise<DpaBrandStatus> {
  try {
    const raw = await withWorkspace(pool, userCtx(actor), async (db) =>
      (await db.query<{ v: Omit<DpaBrandStatus, 'upToDate' | 'overdue'> }>('select app.dpa_brand_status($1) as v', [actor.workspaceId])).rows[0]!.v,
    );
    const upToDate = !!raw.latest && raw.acceptances.some((a) => a.version === raw.latest!.version);
    return { ...raw, upToDate, overdue: !!raw.latest && !upToDate && new Date(raw.latest.effectiveAt).getTime() <= Date.now() };
  } catch (err) {
    mapPgError(err);
  }
}

/** Brand owner accepts the latest version. */
export async function acceptDpa(pool: Pool, actor: Actor, version: string): Promise<boolean> {
  if (actor.role !== 'owner') throw new DpdpError('forbidden', 'Only the owner can accept the Data Processing Agreement.');
  try {
    return await withWorkspace(pool, userCtx(actor), async (db) =>
      (await db.query<{ v: boolean }>('select app.dpa_accept($1, $2) as v', [actor.workspaceId, version])).rows[0]!.v,
    );
  } catch (err) {
    mapPgError(err);
  }
}

export interface DpaConsole {
  latest: string | null;
  versions: (DpaVersion & { accepted: number })[];
  brands: { id: string; name: string; slug: string; acceptedVersion: string | null; acceptedAt: string | null; acceptedBy: string | null; upToDate: boolean }[];
}
export const dpaConsole = (pool: Pool, userId: string) => staffCall<DpaConsole>(pool, userId, 'app.dpa_console($1)', []);

export function publishDpaVersion(
  pool: Pool,
  userId: string,
  input: { version: string; title: string; summary: string; effectiveAt: string },
): Promise<number> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.version)) throw new DpdpError('invalid', 'Version is a date like 2027-03-01.');
  return staffCall(pool, userId, 'app.dpa_publish($1, $2, $3, $4, $5)', [
    input.version, clean(input.title, 140), String(input.summary ?? '').trim().slice(0, 2000), input.effectiveAt,
  ]);
}

// =============================================================================================
// Sub-processors
// =============================================================================================

export interface PublicSubprocessors {
  current: { id: string; name: string; purpose: string; dataCategories: string; location: string; since: string; until: string | null }[];
  changes: { id: string; name: string; change: 'added' | 'changed' | 'removed'; summary: string; announcedAt: string; effectiveAt: string; upcoming: boolean; purpose: string; dataCategories: string; location: string }[];
}

export function publicSubprocessors(pool: Pool): Promise<PublicSubprocessors> {
  return withRole(pool, 'app_user', async (db) => (await db.query<{ v: PublicSubprocessors }>('select app.subp_public() as v')).rows[0]!.v);
}

export function announceSubprocessor(
  pool: Pool,
  userId: string,
  input: { id?: string | null; name?: string; purpose?: string; dataCategories?: string; location?: string; change: 'added' | 'changed' | 'removed'; summary: string; effectiveAt?: string | null },
): Promise<string> {
  if (input.change !== 'added' && !isUuid(input.id)) throw new DpdpError('invalid', 'Pick the sub-processor.');
  return staffCall(pool, userId, 'app.subp_announce($1, $2)', [
    JSON.stringify({
      id: input.id ?? null,
      name: clean(input.name, 120),
      purpose: clean(input.purpose, 400),
      dataCategories: clean(input.dataCategories, 400),
      location: clean(input.location, 120),
      change: input.change,
      summary: clean(input.summary, 1000),
      effectiveAt: input.effectiveAt || null,
    }),
  ]);
}

// =============================================================================================
// Consent register: expiry sweep and export
// =============================================================================================

export async function workspacesWithExpiredConsents(pool: Pool, limit = 200): Promise<string[]> {
  return withRole(pool, 'app_user', async (db) =>
    (await db.query<{ out_workspace_id: string }>('select * from app.workspaces_with_expired_consents($1)', [limit])).rows.map((r) => r.out_workspace_id),
  );
}

/**
 * Records an expiry for each granted consent past its expiry: a withdraw event with source
 * 'consent_expired', so every audience and gate treats the contact as not consenting.
 */
export async function expireConsents(pool: Pool, workspaceId: string, limit = 1000): Promise<number> {
  return withWorkspace(pool, sys(workspaceId), async (db) => {
    const r = await db.query(
      `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, evidence)
       select k.workspace_id, k.contact_id, k.channel, k.purpose, 'withdraw', k.notice_version, 'consent_expired', 'system',
              jsonb_build_object('reason', 'expired', 'expired_at', k.expires_at, 'expired_event_id', k.last_event_id)
         from consents k
        where k.status = 'granted' and k.expires_at is not null and k.expires_at <= now()
        order by k.expires_at limit $1`,
      [limit],
    );
    return r.rowCount ?? 0;
  });
}

export interface ConsentHistoryRow {
  id: string;
  occurredAt: Date;
  channel: string;
  purpose: string;
  action: string;
  source: string;
  noticeVersion: string;
  noticeText: string | null;
  expiresAt: Date | null;
  actor: string | null;
}

async function historyRows(db: Queryable, where: string, params: unknown[], limit: number) {
  return (
    await db.query<{
      id: string; occurred_at: Date; contact_id: string; phone_e164: string | null; email: string | null; channel: string;
      purpose: string; action: string; source: string; notice_version: string; notice_text: string | null;
      expires_at: Date | null; actor: string | null;
    }>(
      `select e.id, e.occurred_at, e.contact_id, c.phone_e164, c.email::text as email, e.channel::text, e.purpose::text,
              e.action::text, e.source, e.notice_version,
              coalesce(e.notice_text, n.text, e.evidence ->> 'notice_text') as notice_text, e.expires_at,
              coalesce(e.evidence ->> 'actor_email', u.email::text, e.evidence ->> 'consent_manager', e.actor_type::text) as actor
         from consent_events e
         join contacts c on c.id = e.contact_id
         left join users u on u.id = e.actor_id
         left join consent_notices n on n.channel = e.channel and n.purpose = e.purpose and n.language = 'en'
               and e.notice_version ~ '^[0-9]{1,6}$' and n.version = e.notice_version::int
        where ${where}
        order by e.occurred_at desc, e.id desc limit ${Math.min(Math.max(limit, 1), 50_000)}`,
      params,
    )
  ).rows;
}

/** One contact's consent history, newest first (the register view per contact). */
export async function contactConsentHistory(pool: Pool, actor: Actor, contactId: string): Promise<ConsentHistoryRow[]> {
  assertCan(actor.role, 'consents.read');
  if (!isUuid(contactId)) return [];
  return withWorkspace(pool, userCtx(actor), async (db) =>
    (await historyRows(db, 'e.contact_id = $1', [contactId], 500)).map((x) => ({
      id: x.id, occurredAt: x.occurred_at, channel: x.channel, purpose: x.purpose, action: x.source === 'consent_expired' ? 'expire' : x.action,
      source: x.source, noticeVersion: x.notice_version, noticeText: x.notice_text, expiresAt: x.expires_at, actor: x.actor,
    })),
  );
}

/** Rows a single register CSV holds; bigger registers are filtered by date. */
export const CONSENT_REGISTER_MAX_ROWS = 50_000;

/**
 * The consent register as CSV (TRAI consent register / DPDP evidence). Owners and admins get
 * real phones and emails; other roles with consents.read get them masked. Audit-logged with the
 * row count, never the data; limited to 5 exports an hour per person.
 */
export async function exportConsentRegister(
  pool: Pool,
  actor: Actor,
  opts: { contactId?: string | null; from?: string | null; to?: string | null } = {},
): Promise<{ fileName: string; csv: string; rows: number; truncated: boolean }> {
  assertCan(actor.role, 'consents.read');
  const masked = !can(actor.role, 'contacts.export_pii');
  const rl = await hitRateLimit(pool, 'consent_register_export', `${actor.workspaceId}:${actor.userId}`, { limit: 5, windowSeconds: 3600 });
  if (!rl.allowed) throw new DpdpError('rate_limited', 'Too many exports. Try again in an hour.');
  const where: string[] = ['true'];
  const params: unknown[] = [];
  if (opts.contactId) {
    if (!isUuid(opts.contactId)) throw new DpdpError('not_found', 'Contact not found.');
    params.push(opts.contactId);
    where.push(`e.contact_id = $${params.length}`);
  }
  for (const [k, op] of [['from', '>='], ['to', '<']] as const) {
    const v = opts[k];
    if (v) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new DpdpError('invalid', 'Dates look like 2026-12-01.');
      params.push(v);
      where.push(`e.occurred_at ${op} ($${params.length}::date ${k === 'to' ? "+ 1" : ''})::timestamp at time zone 'Asia/Kolkata'`);
    }
  }
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const rows = await historyRows(db, where.join(' and '), params, CONSENT_REGISTER_MAX_ROWS + 1);
    const truncated = rows.length > CONSENT_REGISTER_MAX_ROWS;
    let csv = consentRegisterCsvHeader();
    for (const x of rows.slice(0, CONSENT_REGISTER_MAX_ROWS)) {
      const row: ConsentRegisterRow = {
        occurredAt: x.occurred_at, contactId: x.contact_id,
        phone: x.phone_e164 ? (masked ? maskPhone(x.phone_e164) : x.phone_e164) : null,
        email: x.email ? (masked ? maskEmail(x.email) : x.email) : null,
        channel: x.channel, purpose: x.purpose, action: x.action, source: x.source, noticeVersion: x.notice_version,
        noticeText: x.notice_text, expiresAt: x.expires_at, actor: x.actor,
      };
      csv += consentRegisterCsvLine(row);
    }
    const n = Math.min(rows.length, CONSENT_REGISTER_MAX_ROWS);
    await audit(db, actor, 'consent.register_exported', 'consent_events', opts.contactId ?? null, { rows: n, masked, from: opts.from ?? null, to: opts.to ?? null });
    const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    return { fileName: `consent-register-${day}.csv`, csv, rows: n, truncated };
  });
}

// =============================================================================================
// Consent Managers
// =============================================================================================

export interface ConsentManagerView {
  id: string;
  name: string;
  registrationNo: string | null;
  algorithm: CmAlgorithm;
  keyId: string | null;
  channels: ConsentRegisterChannel[];
  status: 'active' | 'disabled';
  createdAt: Date;
  lastReceivedAt: Date | null;
  artefacts: { applied: number; unmatched: number; stale: number };
}

export async function listConsentManagers(pool: Pool, actor: Actor): Promise<ConsentManagerView[]> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{
      id: string; name: string; registration_no: string | null; algorithm: CmAlgorithm; key_id: string | null;
      default_channels: string; status: 'active' | 'disabled'; created_at: Date; last_received_at: Date | null;
      applied: number; unmatched: number; stale: number;
    }>(
      `select m.id, m.name, m.registration_no, m.algorithm, m.key_id, m.default_channels::text, m.status, m.created_at, m.last_received_at,
              count(a.id) filter (where a.outcome = 'applied')::int as applied,
              count(a.id) filter (where a.outcome = 'unmatched')::int as unmatched,
              count(a.id) filter (where a.outcome = 'stale')::int as stale
         from consent_managers m left join consent_artefacts a on a.consent_manager_id = m.id
        group by m.id order by m.created_at desc`,
    );
    return r.rows.map((x) => ({
      id: x.id, name: x.name, registrationNo: x.registration_no, algorithm: x.algorithm, keyId: x.key_id,
      channels: x.default_channels.replace(/[{}]/g, '').split(',').filter(isConsentRegisterChannel),
      status: x.status, createdAt: x.created_at, lastReceivedAt: x.last_received_at,
      artefacts: { applied: x.applied, unmatched: x.unmatched, stale: x.stale },
    }));
  });
}

export interface ConsentManagerInput {
  name: string;
  registrationNo: string;
  algorithm: string;
  publicKeyPem: string;
  keyId: string;
  channels: string[];
}

/** Adds a Consent Manager. For HMAC a shared secret is created and shown once. */
export async function addConsentManager(
  pool: Pool,
  vault: CredentialVault,
  actor: Actor,
  input: ConsentManagerInput,
): Promise<{ id: string; secret: string | null }> {
  assertCan(actor.role, 'workspace.settings.edit');
  assertCan(actor.role, 'credentials.manage');
  const name = clean(input.name, 120);
  if (!name || name.length < 2) throw new DpdpError('invalid', 'Enter the Consent Manager’s name.');
  if (!isCmAlgorithm(input.algorithm)) throw new DpdpError('invalid', 'Pick how its messages are signed.');
  const channels = [...new Set(input.channels)].filter(isConsentRegisterChannel);
  if (!channels.length) throw new DpdpError('invalid', 'Pick at least one channel its consents cover.');
  let pem: string | null = null;
  if (input.algorithm !== 'hmac-sha256') {
    pem = input.publicKeyPem.trim().replace(/\r\n/g, '\n');
    try {
      const k = createPublicKey(pem);
      const t = k.asymmetricKeyType;
      const ok = input.algorithm === 'jws-es256' ? t === 'ec' && k.asymmetricKeyDetails?.namedCurve === 'prime256v1'
        : input.algorithm === 'jws-rs256' ? t === 'rsa' && (k.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048
          : t === 'ed25519';
      if (!ok || !pem.startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error('mismatch');
    } catch {
      throw new DpdpError('invalid', 'Paste the public key in PEM format (-----BEGIN PUBLIC KEY-----) that matches the signing method.');
    }
  }
  const secret = input.algorithm === 'hmac-sha256' ? token(32) : null;
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const cred = secret ? await vault.store(db, actor.workspaceId, { provider: 'consent_manager', purpose: 'cm_hmac_secret', secret }) : null;
    const r = await db.query<{ id: string }>(
      `insert into consent_managers (workspace_id, name, registration_no, algorithm, public_key_pem, credential_id, key_id, default_channels, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8::channel_type[], $9) returning id`,
      [actor.workspaceId, name, clean(input.registrationNo, 80), input.algorithm, pem, cred?.id ?? null, clean(input.keyId, 120), channels, actor.userId],
    );
    await audit(db, actor, 'consent_manager.added', 'consent_managers', r.rows[0]!.id, { name, algorithm: input.algorithm, channels });
    return { id: r.rows[0]!.id, secret };
  });
}

export async function setConsentManagerStatus(pool: Pool, actor: Actor, id: string, status: 'active' | 'disabled'): Promise<void> {
  assertCan(actor.role, 'workspace.settings.edit');
  if (!isUuid(id)) throw new DpdpError('not_found', 'Not found.');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query('update consent_managers set status = $2, updated_at = now() where id = $1', [id, status]);
    if (!r.rowCount) throw new DpdpError('not_found', 'Not found.');
    await audit(db, actor, `consent_manager.${status}`, 'consent_managers', id, {});
  });
}

export interface CmVerifyConfig {
  algorithm: CmAlgorithm;
  secret?: Buffer | string | null;
  publicKeyPem?: string | null;
  keyId?: string | null;
}

const b64urlJson = (s: string): Record<string, unknown> => {
  const v: unknown = JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('not an object');
  return v as Record<string, unknown>;
};

/**
 * Checks a Consent Manager request and returns its JSON body.
 * - hmac-sha256: headers `x-nudgely-cm-timestamp` (unix seconds, within 5 minutes) and
 *   `x-nudgely-cm-signature: v1=<hex HMAC-SHA256 of "<timestamp>.<raw body>">`; body is JSON.
 * - jws-*: the body is a compact JWS (RFC 7515) whose `alg` is ES256, RS256 or EdDSA as configured
 *   (and `kid` matches when a key id is set); the payload is the JSON.
 */
export function verifyConsentManagerRequest(
  cfg: CmVerifyConfig,
  req: { rawBody: string; headers: { get(name: string): string | null } },
  now: Date = new Date(),
): Record<string, unknown> {
  const fail = (): never => {
    throw new DpdpError('signature', 'Signature check failed.');
  };
  if (req.rawBody.length > 512_000) fail();
  if (cfg.algorithm === 'hmac-sha256') {
    if (!cfg.secret) fail();
    const ts = req.headers.get('x-nudgely-cm-timestamp') ?? '';
    const sig = (req.headers.get('x-nudgely-cm-signature') ?? '').trim();
    if (!/^\d{9,11}$/.test(ts) || Math.abs(now.getTime() / 1000 - Number(ts)) > CM_CLOCK_SKEW_SECONDS) fail();
    const m = /^v1=([0-9a-f]{64})$/i.exec(sig);
    if (!m) fail();
    const want = createHmac('sha256', cfg.secret!).update(`${ts}.${req.rawBody}`).digest();
    const got = Buffer.from(m![1]!, 'hex');
    if (got.length !== want.length || !timingSafeEqual(got, want)) fail();
    try {
      const v: unknown = JSON.parse(req.rawBody);
      if (typeof v !== 'object' || v === null) fail();
      return v as Record<string, unknown>;
    } catch {
      return fail();
    }
  }
  const parts = req.rawBody.trim().split('.');
  if (parts.length !== 3 || !cfg.publicKeyPem) fail();
  const [h, p, s] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = b64urlJson(h);
    payload = b64urlJson(p);
  } catch {
    return fail();
  }
  const alg = { 'jws-es256': 'ES256', 'jws-rs256': 'RS256', 'jws-eddsa': 'EdDSA' }[cfg.algorithm];
  if (header.alg !== alg) fail();
  if (cfg.keyId && header.kid !== cfg.keyId) fail();
  if (header.crit !== undefined) fail();
  const data = Buffer.from(`${h}.${p}`);
  const sig = Buffer.from(s, 'base64url');
  let ok: boolean;
  try {
    const key = createPublicKey(cfg.publicKeyPem!);
    ok =
      cfg.algorithm === 'jws-es256'
        ? cryptoVerify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, sig)
        : cfg.algorithm === 'jws-rs256'
          ? cryptoVerify('sha256', data, key, sig)
          : cryptoVerify(null, data, key, sig);
  } catch {
    ok = false;
  }
  if (!ok) fail();
  return payload;
}

export interface ArtefactResult {
  artefactId: string;
  outcome: 'applied' | 'unmatched' | 'stale' | 'duplicate' | 'invalid';
  eventsWritten: number;
  error?: string;
}

/**
 * The Consent Manager endpoint: resolve the manager, check the signature, then record each
 * artefact. Grants and withdrawals are written to the consent register at once (withdrawals take
 * effect immediately: the next send gate check sees them). Unknown people are recorded as
 * unmatched; no contact is created.
 */
export async function receiveConsentArtefacts(
  pool: Pool,
  deps: { vault: CredentialVault; hasher: IdentityHasher },
  consentManagerId: string,
  req: { rawBody: string; headers: { get(name: string): string | null } },
  now: Date = new Date(),
): Promise<{ results: ArtefactResult[] }> {
  if (!isUuid(consentManagerId)) throw new DpdpError('not_found', 'Unknown consent manager.');
  const cm = await withRole(pool, 'app_user', async (db) =>
    (await db.query<{ out_workspace_id: string; out_algorithm: CmAlgorithm; out_public_key_pem: string | null; out_credential_id: string | null; out_key_id: string | null }>(
      'select * from app.consent_manager_lookup($1)', [consentManagerId],
    )).rows[0],
  );
  if (!cm) throw new DpdpError('not_found', 'Unknown consent manager.');
  const ws = cm.out_workspace_id;
  let body: Record<string, unknown>;
  if (cm.out_algorithm === 'hmac-sha256') {
    body = await withWorkspace(pool, sys(ws), (db) =>
      deps.vault.use(db, ws, cm.out_credential_id!, async (secret) =>
        verifyConsentManagerRequest({ algorithm: 'hmac-sha256', secret: Buffer.from(secret) }, req, now),
      ),
    );
  } else {
    body = verifyConsentManagerRequest({ algorithm: cm.out_algorithm, publicKeyPem: cm.out_public_key_pem, keyId: cm.out_key_id }, req, now);
  }
  const list = Array.isArray(body.artefacts) ? (body.artefacts as unknown[]) : [body];
  if (list.length === 0 || list.length > 100) throw new DpdpError('invalid', 'Send 1 to 100 artefacts at a time.');
  const results: ArtefactResult[] = [];
  for (const raw of list) {
    let a: ConsentArtefact;
    try {
      a = parseConsentArtefact(raw, now);
    } catch (err) {
      results.push({
        artefactId: typeof (raw as { artefact_id?: unknown })?.artefact_id === 'string' ? String((raw as { artefact_id: string }).artefact_id).slice(0, 200) : '',
        outcome: 'invalid', eventsWritten: 0, error: err instanceof DpdpError ? err.message : 'invalid',
      });
      continue;
    }
    results.push(await applyArtefact(pool, deps.hasher, ws, consentManagerId, a));
  }
  await withWorkspace(pool, sys(ws), (db) => db.query('update consent_managers set last_received_at = now() where id = $1', [consentManagerId]));
  return { results };
}

async function applyArtefact(pool: Pool, hasher: IdentityHasher, ws: string, cmId: string, a: ConsentArtefact): Promise<ArtefactResult> {
  const principalHash = a.principal.value ? sha256(a.principal.value).toString('hex') : a.principal.sha256!;
  const hmac = a.principal.value ? await hasher.hash(ws, a.principal.type, a.principal.value) : null;
  return withWorkspace(pool, sys(ws), async (db) => {
    const cm = (await db.query<{ name: string; default_channels: string }>('select name, default_channels::text from consent_managers where id = $1', [cmId])).rows[0]!;
    const channels = a.channels ?? cm.default_channels.replace(/[{}]/g, '').split(',').filter(isConsentRegisterChannel);
    const contact = hmac
      ? (await db.query<{ id: string }>(
          `select i.contact_id as id from contact_identities i join contacts c on c.id = i.contact_id
            where i.type = $1::identity_type and i.value_hmac = $2 and c.deleted_at is null and c.pseudonymised_at is null limit 1`,
          [a.principal.type, hmac],
        )).rows[0]
      : (await db.query<{ id: string }>(
          `select id from contacts where deleted_at is null and pseudonymised_at is null and
             ${a.principal.type === 'phone' ? `phone_e164 is not null and encode(digest(phone_e164, 'sha256'), 'hex') = $1`
                                            : `email is not null and encode(digest(lower(email::text), 'sha256'), 'hex') = $1`}
            limit 2`,
          [principalHash],
        )).rows.find((_r, _i, all) => all.length === 1);
    const newer = await db.query(
      'select 1 from consent_artefacts where consent_manager_id = $1 and artefact_id = $2 and issued_at > $3 limit 1',
      [cmId, a.artefactId, a.issuedAt],
    );
    const outcome: 'applied' | 'unmatched' | 'stale' = newer.rowCount ? 'stale' : contact ? 'applied' : 'unmatched';
    // Service consent comes from the customer messaging the brand; artefacts set marketing and order updates.
    const purposes = a.purposes.filter((p) => p !== 'service');
    const planned = outcome === 'applied' ? purposes.length * channels.length : 0;
    const ins = await db.query<{ id: string }>(
      `insert into consent_artefacts (workspace_id, consent_manager_id, artefact_id, status, principal_type, principal_hash, contact_id,
                                      purposes, channels, notice_version, issued_at, expires_at, outcome, events_written)
       values ($1, $2, $3, $4, $5, $6, $7, $8::consent_purpose[], $9::channel_type[], $10, $11, $12, $13, $14)
       on conflict (workspace_id, consent_manager_id, artefact_id, status, issued_at) do nothing returning id`,
      [ws, cmId, a.artefactId, a.status, a.principal.type, principalHash, contact?.id ?? null, a.purposes, channels,
       a.noticeVersion, a.issuedAt, a.expiresAt, outcome, planned],
    );
    if (!ins.rowCount) return { artefactId: a.artefactId, outcome: 'duplicate', eventsWritten: 0 };
    if (outcome !== 'applied') return { artefactId: a.artefactId, outcome, eventsWritten: 0 };
    let written = 0;
    for (const purpose of purposes) {
      for (const channel of channels) {
        await db.query(
          `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, evidence, expires_at)
           values ($1, $2, $3, $4, $5, $6, 'consent_manager', 'system', $7, $8)`,
          [ws, contact!.id, channel, purpose, a.status === 'granted' ? 'grant' : 'withdraw', a.noticeVersion ?? `cm:${a.artefactId}`.slice(0, 200),
           { consent_manager_id: cmId, consent_manager: cm.name, artefact_id: a.artefactId, issued_at: a.issuedAt.toISOString(), artefact_row: ins.rows[0]!.id },
           a.status === 'granted' ? a.expiresAt : null],
        );
        written++;
      }
    }
    return { artefactId: a.artefactId, outcome, eventsWritten: written };
  });
}

// =============================================================================================
// Data principal rights requests
// =============================================================================================

export interface RightsRequestView {
  id: string;
  kind: RightsKind;
  status: RightsStatus;
  source: 'team' | 'public_form';
  requesterName: string | null;
  requesterEmail: string | null;
  requesterPhone: string | null;
  details: string | null;
  verification: string | null;
  verifiedAt: Date | null;
  contactId: string | null;
  erasureRequestId: string | null;
  dueAt: Date;
  completedAt: Date | null;
  resolution: string | null;
  steps: { at: string; step: string; note?: string; by?: string }[];
  createdAt: Date;
  overdue: boolean;
}

const RIGHTS_COLS = `id, kind, status, source, requester_name, requester_email::text as requester_email, requester_phone, details,
  verification, verified_at, contact_id, erasure_request_id, due_at, completed_at, resolution, steps, created_at`;

type RightsRow = {
  id: string; kind: RightsKind; status: RightsStatus; source: 'team' | 'public_form'; requester_name: string | null;
  requester_email: string | null; requester_phone: string | null; details: string | null; verification: string | null;
  verified_at: Date | null; contact_id: string | null; erasure_request_id: string | null; due_at: Date; completed_at: Date | null;
  resolution: string | null; steps: RightsRequestView['steps']; created_at: Date;
};

function rightsView(x: RightsRow, pii: boolean): RightsRequestView {
  return {
    id: x.id, kind: x.kind, status: x.status, source: x.source, requesterName: x.requester_name,
    requesterEmail: x.requester_email ? (pii ? x.requester_email : maskEmail(x.requester_email)) : null,
    requesterPhone: x.requester_phone ? (pii ? x.requester_phone : maskPhone(x.requester_phone)) : null,
    details: x.details, verification: x.verification, verifiedAt: x.verified_at, contactId: x.contact_id,
    erasureRequestId: x.erasure_request_id, dueAt: x.due_at, completedAt: x.completed_at, resolution: x.resolution,
    steps: Array.isArray(x.steps) ? x.steps : [], createdAt: x.created_at,
    overdue: x.status !== 'completed' && x.status !== 'rejected' && x.due_at.getTime() < Date.now(),
  };
}

function assertRightsRead(role: WorkspaceRole) {
  if (!can(role, 'erasure.create') && !can(role, 'erasure.execute')) assertCan(role, 'erasure.execute');
}

export async function listRightsRequests(pool: Pool, actor: Actor, opts: { open?: boolean } = {}): Promise<RightsRequestView[]> {
  assertRightsRead(actor.role);
  const pii = can(actor.role, 'contacts.read_pii');
  return withWorkspace(pool, userCtx(actor), async (db) =>
    (await db.query<RightsRow>(
      `select ${RIGHTS_COLS} from privacy_requests
        where ($1::boolean is not true or status not in ('completed', 'rejected'))
        order by case when status in ('completed', 'rejected') then 1 else 0 end, due_at, created_at desc limit 300`,
      [opts.open ?? null],
    )).rows.map((x) => rightsView(x, pii)),
  );
}

export interface RightsRequestInput {
  kind: string;
  name: string;
  email: string;
  phone: string;
  details: string;
  verification: string;
  contactId?: string | null;
}

/** A team member records a request received by phone, email or in person. */
export async function createRightsRequest(pool: Pool, actor: Actor, input: RightsRequestInput): Promise<{ id: string; dueAt: Date }> {
  assertCan(actor.role, 'erasure.create');
  if (!isRightsKind(input.kind)) throw new DpdpError('invalid', 'Pick what the customer asked for.');
  const email = input.email.trim() ? normalizeEmail(input.email) : null;
  if (input.email.trim() && !email) throw new DpdpError('invalid', 'Enter a valid email.');
  let phone: string | null = null;
  if (input.phone.trim()) {
    const p = normalizePhone(input.phone);
    if (!p.ok) throw new DpdpError('invalid', 'Enter a valid phone number.');
    phone = p.e164;
  }
  const contactId = input.contactId && isUuid(input.contactId) ? input.contactId : null;
  if (!email && !phone && !contactId) throw new DpdpError('invalid', 'Enter the customer’s phone or email.');
  const verification = clean(input.verification, 500);
  if (!verification || verification.length < 10) throw new DpdpError('invalid', 'Say how you confirmed it is the customer asking (at least 10 characters).');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ id: string; due_at: Date }>(
      `insert into privacy_requests (workspace_id, kind, source, requester_name, requester_email, requester_phone, details, verification,
                                     verified_at, contact_id, due_at, steps, created_by)
       values ($1, $2, 'team', $3, $4, $5, $6, $7, now(),
               (select id from contacts where id = $8 and pseudonymised_at is null),
               now() + make_interval(days => coalesce((select rights_due_days from dpdp_settings where workspace_id = $1), $9)),
               $10, $11)
       returning id, due_at`,
      [actor.workspaceId, input.kind, clean(input.name, 120), email, phone, String(input.details ?? '').trim().slice(0, 4000) || null,
       verification, contactId, DEFAULT_RIGHTS_DUE_DAYS,
       JSON.stringify([{ at: new Date().toISOString(), step: 'received', note: verification, by: actor.userId }]), actor.userId],
    );
    await audit(db, actor, 'privacy_request.created', 'privacy_requests', r.rows[0]!.id, { kind: input.kind });
    return { id: r.rows[0]!.id, dueAt: r.rows[0]!.due_at };
  });
}

export interface RightsRequestDetail extends RightsRequestView {
  /** Contacts whose phone or email matches the request (masked unless the role sees PII). */
  candidates: { id: string; name: string; phone: string | null; email: string | null; erased: boolean }[];
  contact: { id: string; name: string; phone: string | null; email: string | null; city: string | null; firstName: string | null; lastName: string | null } | null;
  history: ConsentHistoryRow[];
}

export async function getRightsRequest(pool: Pool, actor: Actor, id: string): Promise<RightsRequestDetail | null> {
  assertRightsRead(actor.role);
  if (!isUuid(id)) return null;
  const pii = can(actor.role, 'contacts.read_pii');
  const view = await withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<RightsRow>(`select ${RIGHTS_COLS} from privacy_requests where id = $1`, [id]);
    if (!r.rows[0]) return null;
    const x = r.rows[0];
    const cands = await db.query<{ id: string; first_name: string | null; last_name: string | null; phone_e164: string | null; email: string | null }>(
      `select id, first_name, last_name, phone_e164, email::text as email from contacts
        where deleted_at is null and pseudonymised_at is null
          and (($1::text is not null and email = $1::citext) or ($2::text is not null and phone_e164 = $2)) limit 10`,
      [x.requester_email, x.requester_phone],
    );
    const c = x.contact_id
      ? (await db.query<{ id: string; first_name: string | null; last_name: string | null; phone_e164: string | null; email: string | null; city: string | null }>(
          `select id, first_name, last_name, phone_e164, email::text as email, city from contacts where id = $1 and pseudonymised_at is null`,
          [x.contact_id],
        )).rows[0]
      : undefined;
    const nm = (a: { first_name: string | null; last_name: string | null }) => [a.first_name, a.last_name].filter(Boolean).join(' ') || 'No name';
    return {
      ...rightsView(x, pii),
      candidates: cands.rows.map((k) => ({
        id: k.id, name: nm(k),
        phone: k.phone_e164 ? (pii ? k.phone_e164 : maskPhone(k.phone_e164)) : null,
        email: k.email ? (pii ? k.email : maskEmail(k.email)) : null, erased: false,
      })),
      contact: c
        ? {
            id: c.id, name: nm(c), firstName: c.first_name, lastName: c.last_name, city: c.city,
            phone: c.phone_e164 ? (pii ? c.phone_e164 : maskPhone(c.phone_e164)) : null,
            email: c.email ? (pii ? c.email : maskEmail(c.email)) : null,
          }
        : null,
    };
  });
  if (!view) return null;
  const history = view.contact && can(actor.role, 'consents.read') ? await contactConsentHistory(pool, actor, view.contact.id) : [];
  return { ...view, history };
}

async function step(db: Queryable, id: string, s: { step: string; note?: string; by?: string }, set = '') {
  await db.query(`update privacy_requests set steps = steps || $2::jsonb ${set} where id = $1`, [
    id, JSON.stringify([{ at: new Date().toISOString(), ...s }]),
  ]);
}

async function openRequest(db: Queryable, id: string) {
  if (!isUuid(id)) throw new DpdpError('not_found', 'Request not found.');
  const r = await db.query<{ status: RightsStatus; contact_id: string | null; kind: RightsKind; verification: string | null; erasure_request_id: string | null }>(
    'select status, contact_id, kind, verification, erasure_request_id from privacy_requests where id = $1 for update',
    [id],
  );
  const x = r.rows[0];
  if (!x) throw new DpdpError('not_found', 'Request not found.');
  if (x.status === 'completed' || x.status === 'rejected') throw new DpdpError('conflict', 'This request is closed.');
  return x;
}

export async function linkRightsContact(pool: Pool, actor: Actor, id: string, contactId: string): Promise<void> {
  assertCan(actor.role, 'erasure.create');
  if (!isUuid(contactId)) throw new DpdpError('not_found', 'Contact not found.');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    await openRequest(db, id);
    const c = await db.query('select 1 from contacts where id = $1 and pseudonymised_at is null and deleted_at is null', [contactId]);
    if (!c.rowCount) throw new DpdpError('not_found', 'Contact not found.');
    await db.query("update privacy_requests set contact_id = $2, status = case when status = 'new' then 'in_progress' else status end, handled_by = $3 where id = $1", [id, contactId, actor.userId]);
    await step(db, id, { step: 'contact_linked', by: actor.userId });
  });
}

/** Move the request on; completing or rejecting needs a note for the customer. */
export async function updateRightsStatus(pool: Pool, actor: Actor, id: string, input: { status: string; note: string }): Promise<void> {
  assertCan(actor.role, 'erasure.create');
  const to = input.status as RightsStatus;
  const note = clean(input.note, 2000);
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const x = await openRequest(db, id);
    if (!canMoveRights(x.status, to)) throw new DpdpError('invalid', 'That status change is not allowed.');
    const closing = to === 'completed' || to === 'rejected';
    if (closing && (!note || note.length < 5)) throw new DpdpError('invalid', 'Write what was done or why it was refused (at least 5 characters).');
    if (to === 'completed' && x.kind === 'erasure' && !x.erasure_request_id && x.contact_id)
      throw new DpdpError('invalid', 'Erase the contact first, or reject the request with a reason.');
    await db.query(
      `update privacy_requests set status = $2, handled_by = $3, resolution = case when $4 then $5 else resolution end,
              completed_at = case when $4 then now() end where id = $1`,
      [id, to, actor.userId, closing, note],
    );
    await step(db, id, { step: to, by: actor.userId, ...(note ? { note } : {}) });
    await audit(db, actor, `privacy_request.${to}`, 'privacy_requests', id, {});
  });
}

/** Correct the linked contact's details (correction requests). */
export async function correctRightsContact(
  pool: Pool,
  actor: Actor,
  id: string,
  fields: Partial<Record<CorrectableField, string>>,
): Promise<string[]> {
  assertCan(actor.role, 'contacts.export_pii');
  const set: string[] = [];
  const params: unknown[] = [];
  for (const f of CORRECTABLE_FIELDS) {
    const raw = fields[f];
    if (raw === undefined) continue;
    let v: string | null = clean(raw, 120);
    if (f === 'email' && v) {
      v = normalizeEmail(v);
      if (!v) throw new DpdpError('invalid', 'Enter a valid email.');
    }
    params.push(v);
    set.push(`${{ firstName: 'first_name', lastName: 'last_name', email: 'email', city: 'city' }[f]} = $${params.length + 1}`);
  }
  if (!set.length) throw new DpdpError('invalid', 'Change at least one field.');
  const changed = Object.keys(fields).filter((k) => (CORRECTABLE_FIELDS as readonly string[]).includes(k));
  await withWorkspace(pool, userCtx(actor), async (db) => {
    const x = await openRequest(db, id);
    if (!x.contact_id) throw new DpdpError('invalid', 'Link the request to a contact first.');
    try {
      await db.query(`update contacts set ${set.join(', ')}, updated_at = now() where id = $1 and pseudonymised_at is null`, [x.contact_id, ...params]);
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new DpdpError('conflict', 'Another contact already has that email.');
      throw err;
    }
    await step(db, id, { step: 'corrected', note: `Changed: ${changed.join(', ')}`, by: actor.userId });
    await audit(db, actor, 'privacy_request.corrected', 'contacts', x.contact_id, { fields: changed, privacy_request_id: id });
  });
  return changed;
}

/** Everything held about the linked contact (access requests), as JSON or CSV. */
export async function exportRightsData(
  pool: Pool,
  actor: Actor,
  id: string,
  format: 'json' | 'csv',
): Promise<{ fileName: string; body: string; contentType: string } | null> {
  assertCan(actor.role, 'contacts.export_pii');
  const contactId = await withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ contact_id: string | null }>('select contact_id from privacy_requests where id = $1', [isUuid(id) ? id : null]);
    return r.rows[0]?.contact_id ?? null;
  });
  if (!contactId) return null;
  const data = await exportContactData(pool, actor, contactId);
  if (!data) return null;
  await withWorkspace(pool, userCtx(actor), async (db) => {
    await step(db, id, { step: 'exported', note: format.toUpperCase(), by: actor.userId });
    await audit(db, actor, 'privacy_request.exported', 'contacts', contactId, { format, privacy_request_id: id });
  });
  const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  if (format === 'json')
    return { fileName: `personal-data-${day}.json`, body: JSON.stringify(data, null, 2), contentType: 'application/json; charset=utf-8' };
  return { fileName: `personal-data-${day}.csv`, body: personalDataCsv(data), contentType: 'text/csv; charset=utf-8' };
}

/** Flattens the access export to rows of section, item, field, value. */
export function personalDataCsv(d: ContactDataExport): string {
  const rows: string[][] = [['Section', 'Item', 'Field', 'Value']];
  const put = (section: string, item: string, obj: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(obj)) rows.push([section, item, k, v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)]);
  };
  put('contact', '1', d.contact as unknown as Record<string, unknown>);
  for (const [name, list] of Object.entries(d) as [string, unknown][]) {
    if (!Array.isArray(list) || name === 'sources' || name === 'sharedWith') continue;
    list.forEach((x, i) => (typeof x === 'object' && x !== null ? put(name, String(i + 1), x as Record<string, unknown>) : rows.push([name, String(i + 1), 'value', String(x)])));
  }
  d.sources.forEach((s, i) => rows.push(['sources', String(i + 1), 'source', s]));
  d.sharedWith.forEach((s, i) => rows.push(['sharedWith', String(i + 1), 'service', s]));
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/** Erase the linked contact for this request (reuses erasure.ts: request, then approve and run). */
export async function eraseForRightsRequest(pool: Pool, actor: Actor, id: string): Promise<string> {
  assertCan(actor.role, 'erasure.execute');
  const x = await withWorkspace(pool, userCtx(actor), (db) => openRequest(db, id));
  if (!x.contact_id) throw new DpdpError('invalid', 'Link the request to a contact first.');
  if (x.erasure_request_id) throw new DpdpError('conflict', 'This contact was already erased for this request.');
  const er = await requestErasure(pool, actor, x.contact_id, {
    verification: (x.verification ?? `Verified privacy request ${id}`).padEnd(10, '.').slice(0, 500),
    customerAsked: true,
  });
  await decideErasure(pool, actor, er.id, { approve: true });
  await withWorkspace(pool, userCtx(actor), async (db) => {
    await db.query("update privacy_requests set erasure_request_id = $2, status = case when status = 'new' then 'in_progress' else status end where id = $1", [id, er.id]);
    await step(db, id, { step: 'erased', note: `Erasure request ${er.id}`, by: actor.userId });
  });
  return er.id;
}

// ---- Public form (no sign-in) ----------------------------------------------------------------

export interface PublicRightsBrand {
  name: string;
  grievanceName: string | null;
  grievanceEmail: string | null;
  grievancePhone: string | null;
  dueDays: number;
}

export async function publicRightsBrand(pool: Pool, formToken: string): Promise<PublicRightsBrand | null> {
  if (!/^[A-Za-z0-9_-]{24,64}$/.test(formToken)) return null;
  return withRole(pool, 'app_user', async (db) => (await db.query<{ v: PublicRightsBrand | null }>('select app.dpdp_public_brand($1) as v', [formToken])).rows[0]!.v);
}

/**
 * Stores a pending request and queues an email with a confirmation link. The answer is the same
 * whether or not the person is a customer (no enumeration). Throws only on bad input or limits.
 */
export async function submitPublicRightsRequest(
  pool: Pool,
  input: { formToken: string; kind: string; email: string; phone: string; name: string; details: string },
  baseUrl: string,
): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{24,64}$/.test(input.formToken)) return false;
  if (!isRightsKind(input.kind)) throw new DpdpError('invalid', 'Pick what you would like to do.');
  const email = normalizeEmail(input.email);
  if (!email) throw new DpdpError('invalid', 'Enter your email address. We send a link to confirm it is you.');
  let phone: string | null = null;
  if (input.phone.trim()) {
    const p = normalizePhone(input.phone);
    if (!p.ok) throw new DpdpError('invalid', 'Enter a valid phone number, or leave it empty.');
    phone = p.e164;
  }
  const rl = await hitRateLimit(pool, 'dpdp_public_form', input.formToken, { limit: 30, windowSeconds: 3600 });
  if (!rl.allowed) throw new DpdpError('rate_limited', 'Too many requests right now. Please try again in an hour.');
  const t = randomBytes(32).toString('base64url');
  const link = `${baseUrl.replace(/\/+$/, '')}/privacy-request/verify/${t}`;
  try {
    return await withRole(pool, 'app_user', async (db) =>
      (await db.query<{ v: boolean }>('select app.dpdp_public_submit($1, $2, $3, $4, $5, $6, $7, $8) as v', [
        input.formToken, input.kind, email, phone, clean(input.name, 120), String(input.details ?? '').trim().slice(0, 4000), sha256(t), link,
      ])).rows[0]!.v,
    );
  } catch (err) {
    mapPgError(err);
  }
}

export async function verifyPublicRightsRequest(
  pool: Pool,
  linkToken: string,
): Promise<{ brandName: string; kind: RightsKind; dueAt: string; already: boolean } | null> {
  if (!/^[A-Za-z0-9_-]{40,64}$/.test(linkToken)) return null;
  return withRole(pool, 'app_user', async (db) =>
    (await db.query<{ v: { brandName: string; kind: RightsKind; dueAt: string; already: boolean } | null }>('select app.dpdp_public_verify($1) as v', [sha256(linkToken)])).rows[0]!.v,
  );
}

// =============================================================================================
// Breach notices
// =============================================================================================

export interface BreachNoticeStaffView {
  id: string;
  workspaceId: string;
  brand: string;
  status: 'draft' | 'sent';
  whatHappened: string;
  dataAffected: string;
  stepsTaken: string;
  contact: string;
  draftedAt: string;
  sentAt: string | null;
  acknowledgedAt: string | null;
}

export const breachConsole = (pool: Pool, userId: string, incidentId: string) =>
  isUuid(incidentId) ? staffCall<BreachNoticeStaffView[]>(pool, userId, 'app.breach_console($1, $2)', [incidentId]) : Promise.resolve([]);

/**
 * Drafts one notice per brand for a personal-data incident (all live brands when `brandIds` is
 * empty). Text comes from the incident; staff can edit each draft before sending.
 */
export async function draftBreachNotices(
  pool: Pool,
  userId: string,
  incident: { id: string; ref: string; detectedAt: string | Date; summary: string; actions: string | null; personalData: boolean },
  opts: { brandIds?: string[]; dataAffected?: string | null; contactEmail: string },
): Promise<number> {
  if (!incident.personalData) throw new DpdpError('invalid', 'Mark the incident as affecting personal data first.');
  const brands = (await dpaConsole(pool, userId)).brands.filter((b) => !opts.brandIds?.length || opts.brandIds.includes(b.id));
  const drafts = brands.map((b) => {
    const d = breachNoticeDraft({ incident, brandName: b.name, dataAffected: opts.dataAffected ?? null, contactEmail: opts.contactEmail });
    return { workspace_id: b.id, what_happened: d.whatHappened, data_affected: d.dataAffected, steps_taken: d.stepsTaken, contact: d.contact };
  });
  return staffCall(pool, userId, 'app.breach_save_drafts($1, $2, $3)', [incident.id, JSON.stringify(drafts)]);
}

/** Replace one brand's draft text before sending. */
export function editBreachDraft(
  pool: Pool,
  userId: string,
  incidentId: string,
  workspaceId: string,
  text: { whatHappened: string; dataAffected: string; stepsTaken: string; contact: string },
): Promise<number> {
  if (!isUuid(incidentId) || !isUuid(workspaceId)) throw new DpdpError('not_found', 'Not found.');
  return staffCall(pool, userId, 'app.breach_save_drafts($1, $2, $3)', [
    incidentId,
    JSON.stringify([{ workspace_id: workspaceId, what_happened: text.whatHappened.trim(), data_affected: text.dataAffected.trim(), steps_taken: text.stepsTaken.trim(), contact: text.contact.trim() }]),
  ]);
}

export function sendBreachNotices(pool: Pool, userId: string, incidentId: string, ids: string[] | null): Promise<number> {
  if (!isUuid(incidentId)) throw new DpdpError('not_found', 'Not found.');
  return staffCall(pool, userId, 'app.breach_send($1, $2, $3)', [incidentId, ids?.filter(isUuid) ?? null]);
}

export interface BrandBreachNotice {
  id: string;
  incidentRef: string;
  detectedAt: Date;
  whatHappened: string;
  dataAffected: string;
  stepsTaken: string;
  contact: string;
  sentAt: Date;
  acknowledgedAt: Date | null;
}

/** Sent notices for this brand (RLS never shows drafts). */
export async function listBreachNotices(pool: Pool, actor: Actor): Promise<BrandBreachNotice[]> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, userCtx(actor), async (db) =>
    (await db.query<{ id: string; incident_ref: string; detected_at: Date; what_happened: string; data_affected: string; steps_taken: string; contact: string; sent_at: Date; acknowledged_at: Date | null }>(
      `select id, incident_ref, detected_at, what_happened, data_affected, steps_taken, contact, sent_at, acknowledged_at
         from breach_notices where status = 'sent' order by sent_at desc limit 50`,
    )).rows.map((x) => ({
      id: x.id, incidentRef: x.incident_ref, detectedAt: x.detected_at, whatHappened: x.what_happened, dataAffected: x.data_affected,
      stepsTaken: x.steps_taken, contact: x.contact, sentAt: x.sent_at, acknowledgedAt: x.acknowledged_at,
    })),
  );
}

export async function acknowledgeBreachNotice(pool: Pool, actor: Actor, id: string): Promise<boolean> {
  assertCan(actor.role, 'workspace.settings.edit');
  if (!isUuid(id)) return false;
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query('update breach_notices set acknowledged_at = now(), acknowledged_by = $2 where id = $1 and acknowledged_at is null', [id, actor.userId]);
    if (r.rowCount) await audit(db, actor, 'breach_notice.acknowledged', 'breach_notices', id, {});
    return (r.rowCount ?? 0) > 0;
  });
}

// =============================================================================================
// Erasure certificates
// =============================================================================================

export interface ErasureCertificate {
  id: string;
  erasureRequestId: string;
  issuedAt: Date;
  payload: Record<string, unknown>;
  payloadText: string;
  sha256: string;
}

export async function getErasureCertificate(pool: Pool, actor: Actor, erasureRequestId: string): Promise<ErasureCertificate | null> {
  if (!can(actor.role, 'erasure.create') && !can(actor.role, 'erasure.execute')) assertCan(actor.role, 'erasure.execute');
  if (!isUuid(erasureRequestId)) return null;
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ id: string; erasure_request_id: string; issued_at: Date; payload: Record<string, unknown>; payload_text: string; sha256: string }>(
      'select id, erasure_request_id, issued_at, payload, payload_text, sha256 from erasure_certificates where erasure_request_id = $1',
      [erasureRequestId],
    );
    const x = r.rows[0];
    return x ? { id: x.id, erasureRequestId: x.erasure_request_id, issuedAt: x.issued_at, payload: x.payload, payloadText: x.payload_text, sha256: x.sha256 } : null;
  });
}

/** True when the stored hash matches the stored certificate text. */
export const erasureCertificateValid = (c: Pick<ErasureCertificate, 'payloadText' | 'sha256'>) => sha256(c.payloadText).toString('hex') === c.sha256;

// =============================================================================================
// Worker: outbox and housekeeping
// =============================================================================================

export interface DpdpMailClaim {
  id: string;
  kind: DpdpMailKind;
  to: string;
  payload: Record<string, unknown>;
}

export function claimDpdpMail(pool: Pool, limit = 40): Promise<DpdpMailClaim[]> {
  return withRole(pool, 'app_user', async (db) => (await db.query<{ v: DpdpMailClaim[] }>('select app.dpdp_mail_claim($1) as v', [limit])).rows[0]!.v);
}

export function recordDpdpMail(pool: Pool, results: { id: string; status: 'sent' | 'skipped' | 'failed'; reason?: string }[]): Promise<number> {
  return withRole(pool, 'app_user', async (db) => (await db.query<{ v: number }>('select app.dpdp_mail_record($1) as v', [JSON.stringify(results)])).rows[0]!.v);
}

export function dpdpHousekeeping(pool: Pool): Promise<{ verifications: number; emails: number }> {
  return withRole(pool, 'app_user', async (db) => (await db.query<{ v: { verifications: number; emails: number } }>('select app.dpdp_housekeeping() as v')).rows[0]!.v);
}


import {
  P1_CONSENT_CHANNELS,
  assertCan,
  can,
  consentAllows,
  maskEmail,
  maskPhone,
  normalizeEmail,
  normalizePhone,
  formatBirthday,
  parseBirthday,
  type Channel,
  type ConsentPurpose,
  type ConsentState,
  type WorkspaceRole,
} from '@nudgely/core';
import type { IdentityHasher } from './identity-hasher';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Contacts, identities and the consent ledger (sprint items S2-4, S2-5, S2-6).
 *
 * - Identity match order (FR-CON-002): Shopify customer ID > phone > email, by HMAC of the
 *   normalised value, never across workspaces (RLS + workspace-keyed HMAC).
 * - Consent is only ever written as consent_events (append-only); the trigger projects the
 *   current state into consents. No row = "unknown", which never permits marketing.
 * - Members without contacts.read_pii see masked phone/email (FR-RBAC-005).
 */

export interface ContactActor {
  workspaceId: string;
  /** Present for people; absent for system jobs (Shopify sync), which skip RBAC. */
  userId?: string;
  role?: WorkspaceRole;
}

function ctx(a: ContactActor) {
  return { workspaceId: a.workspaceId, userId: a.userId, actorType: a.userId ? ('user' as const) : ('system' as const) };
}

export class ContactError extends Error {
  constructor(
    public readonly code: 'no_identity' | 'not_found' | 'evidence_required' | 'invalid_consent' | 'invalid',
    message: string,
  ) {
    super(message);
    this.name = 'ContactError';
  }
}

// ---------------------------------------------------------------------------
// Upsert with merge rules
// ---------------------------------------------------------------------------
export interface ContactInput {
  phone?: string | null;
  email?: string | null;
  shopifyCustomerId?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  tags?: string[];
  attributes?: Record<string, unknown>;
  source: string;
}

export interface UpsertResult {
  contactId: string;
  created: boolean;
  phoneInvalid: boolean;
  /** Identities already owned by a different contact; left untouched (FR-CON-002 merge log). */
  conflicts: Array<{ type: string; contactId: string }>;
}

export type IdentityType = 'shopify_customer_id' | 'phone' | 'email';

/** Looks up which contact owns an identity HMAC. Imports pass a per-batch cache. */
export interface IdentityLookup {
  get(db: Queryable, type: IdentityType, hmac: Buffer): Promise<string | undefined>;
  added(type: IdentityType, hmac: Buffer, contactId: string): void;
}

const directLookup: IdentityLookup = {
  async get(db, type, hmac) {
    const r = await db.query<{ contact_id: string }>('select contact_id from contact_identities where type = $1 and value_hmac = $2', [type, hmac]);
    return r.rows[0]?.contact_id;
  },
  added() {},
};

export async function upsertContact(pool: Pool, hasher: IdentityHasher, actor: ContactActor, input: ContactInput): Promise<UpsertResult> {
  if (actor.role) assertCan(actor.role, 'contacts.import');
  const prepared = await prepareContact(hasher, actor.workspaceId, input);
  if (!prepared.ok) {
    throw new ContactError('no_identity', prepared.phoneInvalid ? 'That mobile number is not valid. Fix it, or add an email instead.' : 'Add a phone number or an email.');
  }
  return withWorkspace(pool, ctx(actor), (db) => upsertPrepared(db, actor.workspaceId, prepared));
}

export type PreparedContact =
  | { ok: false; phoneInvalid: boolean }
  | {
      ok: true;
      input: ContactInput;
      phone: string | null;
      email: string | null;
      phoneInvalid: boolean;
      hashed: Array<{ type: IdentityType; value: string; hmac: Buffer }>;
    };

/** Normalises and hashes identities (no database access). */
export async function prepareContact(hasher: IdentityHasher, workspaceId: string, input: ContactInput): Promise<PreparedContact> {
  const phone = normalizePhone(input.phone);
  const email = normalizeEmail(input.email);
  const shopifyId = input.shopifyCustomerId?.trim() || null;
  const phoneInvalid = !phone.ok && phone.reason === 'invalid';

  const identities: Array<{ type: IdentityType; value: string }> = [];
  if (shopifyId) identities.push({ type: 'shopify_customer_id', value: shopifyId });
  if (phone.ok) identities.push({ type: 'phone', value: phone.e164 });
  if (email) identities.push({ type: 'email', value: email });
  if (identities.length === 0) return { ok: false, phoneInvalid };
  const hashed = await Promise.all(identities.map(async (i) => ({ ...i, hmac: await hasher.hash(workspaceId, i.type, i.value) })));
  return { ok: true, input, phone: phone.ok ? phone.e164 : null, email, phoneInvalid, hashed };
}

/** Merge-or-create inside an open workspace transaction (FR-CON-002 rules). */
export async function upsertPrepared(
  db: Queryable,
  workspaceId: string,
  p: Extract<PreparedContact, { ok: true }>,
  lookup: IdentityLookup = directLookup,
): Promise<UpsertResult> {
  const { input, phone, email, phoneInvalid, hashed } = p;
  const owners = new Map<IdentityType, string>();
  for (const i of hashed) {
    const owner = await lookup.get(db, i.type, i.hmac);
    if (owner) owners.set(i.type, owner);
  }
  // Highest-priority match wins (identities are already in priority order).
  let contactId = hashed.map((i) => owners.get(i.type)).find(Boolean);
  const created = !contactId;
  const tags = [...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean))];
  const attributes = { ...(input.attributes ?? {}), ...(phoneInvalid ? { phone_invalid: String(input.phone) } : {}) };

  if (!contactId) {
    const r = await db.query<{ id: string }>(
      `insert into contacts (workspace_id, first_name, last_name, phone_e164, email, tags, attributes, source)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [workspaceId, input.firstName?.trim() || null, input.lastName?.trim() || null, phone, email, tags, attributes, input.source],
    );
    contactId = r.rows[0]!.id;
  } else {
    // Fill blanks only; never overwrite what the merchant already has with less information.
    await db.query(
      `update contacts set
         first_name = coalesce(first_name, $2), last_name = coalesce(last_name, $3),
         phone_e164 = coalesce(phone_e164, case when $4::text is null or exists (
                        select 1 from contacts o where o.phone_e164 = $4 and o.id <> $1 and o.deleted_at is null)
                      then null else $4 end),
         email = coalesce(email, $5),
         tags = (select array(select distinct unnest(tags || $6::text[]))),
         attributes = attributes || $7::jsonb,
         source = coalesce(source, $8),
         updated_at = now()
       where id = $1`,
      [contactId, input.firstName?.trim() || null, input.lastName?.trim() || null, phone, email, tags, attributes, input.source],
    );
  }

  const conflicts: UpsertResult['conflicts'] = [];
  for (const i of hashed) {
    const owner = owners.get(i.type);
    if (!owner) {
      await db.query(
        `insert into contact_identities (workspace_id, contact_id, type, value, value_hmac) values ($1, $2, $3, $4, $5)
         on conflict (workspace_id, type, value_hmac) do nothing`,
        [workspaceId, contactId, i.type, i.value, i.hmac],
      );
      lookup.added(i.type, i.hmac, contactId!);
    } else if (owner !== contactId) {
      conflicts.push({ type: i.type, contactId: owner });
    }
  }
  return { contactId: contactId!, created, phoneInvalid, conflicts };
}

// ---------------------------------------------------------------------------
// List / search
// ---------------------------------------------------------------------------
export interface ContactSummary {
  id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  masked: boolean;
  whatsappMarketing: ConsentState;
  emailMarketing: ConsentState;
  createdAt: Date;
}

export async function listContacts(
  pool: Pool,
  actor: ContactActor & { role: WorkspaceRole },
  opts: { q?: string; before?: { createdAt: Date; id: string }; limit?: number } = {},
): Promise<{ contacts: ContactSummary[]; next?: { createdAt: Date; id: string } }> {
  assertCan(actor.role, 'contacts.read');
  const masked = !can(actor.role, 'contacts.read_pii');
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const q = opts.q?.trim() ?? '';
  const phone = q ? normalizePhone(q) : null;
  const email = q ? normalizeEmail(q) : null;

  // One query, three search modes: exact phone, exact email, or name/partial match.
  const mode = phone?.ok ? 'phone' : email ? 'email' : q ? 'text' : 'all';
  const term = phone?.ok ? phone.e164 : (email ?? q);

  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string; first_name: string | null; last_name: string | null; phone_e164: string | null; email: string | null;
      created_at: Date; wa: string | null; em: string | null;
    }>(
      `select c.id, c.first_name, c.last_name, c.phone_e164, c.email::text, c.created_at,
              (select status::text from consents k where k.contact_id = c.id and k.channel = 'whatsapp' and k.purpose = 'marketing') as wa,
              (select status::text from consents k where k.contact_id = c.id and k.channel = 'email' and k.purpose = 'marketing') as em
         from contacts c
        where c.deleted_at is null
          and case $1
                when 'phone' then c.phone_e164 = $2
                when 'email' then c.email = $2::citext
                when 'text'  then (coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')) ilike '%' || $3 || '%'
                                  or c.phone_e164 like '%' || regexp_replace($2, '\\D', '', 'g') || '%' and length(regexp_replace($2, '\\D', '', 'g')) >= 4
                                  or c.email::text ilike '%' || $3 || '%'
                else true
              end
          and ($4::timestamptz is null or (c.created_at, c.id) < ($4, $5::uuid))
        order by c.created_at desc, c.id desc
        limit $6`,
      [mode, term, escapeLike(q), opts.before?.createdAt ?? null, opts.before?.id ?? null, limit + 1],
    );
    const rows = r.rows.slice(0, limit);
    const last = rows.at(-1);
    return {
      contacts: rows.map((x) => ({
        id: x.id,
        name: [x.first_name, x.last_name].filter(Boolean).join(' ') || null,
        phone: x.phone_e164 && masked ? maskPhone(x.phone_e164) : x.phone_e164,
        email: x.email && masked ? maskEmail(x.email) : x.email,
        masked,
        whatsappMarketing: (x.wa as ConsentState | null) ?? 'unknown',
        emailMarketing: (x.em as ConsentState | null) ?? 'unknown',
        createdAt: x.created_at,
      })),
      next: r.rows.length > limit && last ? { createdAt: last.created_at, id: last.id } : undefined,
    };
  });
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

// ---------------------------------------------------------------------------
// Profile + consent grid + history
// ---------------------------------------------------------------------------
export interface ConsentCell {
  channel: Channel;
  purpose: ConsentPurpose;
  state: ConsentState;
  source: string | null;
  since: Date | null;
}

export interface ConsentHistoryEntry {
  occurredAt: Date;
  channel: Channel;
  purpose: ConsentPurpose;
  action: string;
  source: string;
  actor: string;
  note: string | null;
}

export interface ContactProfile {
  id: string;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  email: string | null;
  masked: boolean;
  tags: string[];
  attributes: Record<string, unknown>;
  source: string | null;
  totalOrders: number;
  totalSpent: string;
  createdAt: Date;
  identities: Array<{ type: string; value: string | null }>;
  consents: ConsentCell[];
  history: ConsentHistoryEntry[];
}

export async function getContact(pool: Pool, actor: ContactActor & { role: WorkspaceRole }, contactId: string): Promise<ContactProfile | null> {
  assertCan(actor.role, 'contacts.read');
  if (!isUuid(contactId)) return null;
  const masked = !can(actor.role, 'contacts.read_pii');
  const seeConsent = can(actor.role, 'consents.read');

  return withWorkspace(pool, ctx(actor), async (db) => {
    const c = await db.query<{
      id: string; first_name: string | null; last_name: string | null; phone_e164: string | null; email: string | null;
      tags: string[]; attributes: Record<string, unknown>; source: string | null; total_orders: number; total_spent: string; created_at: Date;
    }>('select *, email::text as email from contacts where id = $1 and deleted_at is null', [contactId]);
    const row = c.rows[0];
    if (!row) return null;

    const ids = await db.query<{ type: string; value: string | null }>(
      'select type::text, value from contact_identities where contact_id = $1 order by type',
      [contactId],
    );
    const maskValue = (type: string, v: string | null) =>
      !v || !masked ? v : type === 'phone' ? maskPhone(v) : type === 'email' ? maskEmail(v) : '•••';

    let consents: ConsentCell[] = [];
    let history: ConsentHistoryEntry[] = [];
    if (seeConsent) {
      const k = await db.query<{ channel: Channel; purpose: ConsentPurpose; status: ConsentState; source: string; captured_at: Date; withdrawn_at: Date | null }>(
        'select channel, purpose, status, source, captured_at, withdrawn_at from consents where contact_id = $1',
        [contactId],
      );
      consents = P1_CONSENT_CHANNELS.flatMap((channel) =>
        (['marketing', 'transactional', 'service'] as const).map((purpose) => {
          const hit = k.rows.find((x) => x.channel === channel && x.purpose === purpose);
          return {
            channel,
            purpose,
            state: hit?.status ?? 'unknown',
            source: hit?.source ?? null,
            since: hit ? (hit.status === 'withdrawn' ? hit.withdrawn_at : hit.captured_at) : null,
          };
        }),
      );
      const h = await db.query<{ occurred_at: Date; channel: Channel; purpose: ConsentPurpose; action: string; source: string; actor_type: string; actor_email: string | null; note: string | null }>(
        `select e.occurred_at, e.channel, e.purpose, e.action::text, e.source, e.actor_type::text,
                coalesce(e.evidence ->> 'actor_email', u.email::text) as actor_email, coalesce(e.evidence ->> 'note', e.evidence ->> 'notice_text') as note
           from consent_events e left join users u on u.id = e.actor_id
          where e.contact_id = $1
          order by e.occurred_at desc, e.id desc limit 100`,
        [contactId],
      );
      history = h.rows.map((x) => ({
        occurredAt: x.occurred_at,
        channel: x.channel,
        purpose: x.purpose,
        action: x.action,
        source: x.source,
        actor: x.actor_email ?? x.actor_type,
        note: x.note,
      }));
    }

    return {
      id: row.id,
      firstName: row.first_name,
      lastName: row.last_name,
      phone: maskValue('phone', row.phone_e164),
      email: maskValue('email', row.email),
      masked,
      tags: row.tags,
      attributes: row.attributes,
      source: row.source,
      totalOrders: row.total_orders,
      totalSpent: row.total_spent,
      createdAt: row.created_at,
      identities: ids.rows.map((i) => ({ type: i.type, value: maskValue(i.type, i.value) })),
      consents,
      history,
    };
  });
}

// ---------------------------------------------------------------------------
// Manual consent change by a member (FR-CNS-002, PRD §2.2 consent rows, FR-AUD-002)
// ---------------------------------------------------------------------------
export async function changeConsentManually(
  pool: Pool,
  actor: ContactActor & { userId: string; role: WorkspaceRole },
  contactId: string,
  change: { channel: Channel; purpose: ConsentPurpose; action: 'grant' | 'withdraw'; note: string },
): Promise<void> {
  if (change.purpose === 'service') {
    throw new ContactError('invalid_consent', 'Service consent comes from the customer messaging you; it cannot be set by hand.');
  }
  if (!(P1_CONSENT_CHANNELS as readonly string[]).includes(change.channel)) {
    throw new ContactError('invalid_consent', 'That channel is not available yet.');
  }
  assertCan(actor.role, change.action === 'withdraw' ? 'consents.opt_out' : 'consents.opt_in');
  const note = change.note.trim();
  // Opt-in needs evidence of how the customer agreed (doc 07 §8.5); opt-out just needs a reason.
  if (change.action === 'grant' && note.length < 10) {
    throw new ContactError('evidence_required', 'Describe how the customer gave consent (at least 10 characters).');
  }
  if (!isUuid(contactId)) throw new ContactError('not_found', 'Contact not found.');

  await withWorkspace(pool, ctx(actor), async (db) => {
    const exists = await db.query('select 1 from contacts where id = $1 and deleted_at is null', [contactId]);
    if (!exists.rowCount) throw new ContactError('not_found', 'Contact not found.');
    const ev = await db.query<{ id: string }>(
      `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, actor_id, evidence)
       values ($1, $2, $3, $4, $5, 'manual', 'manual_by_member', 'user', $6,
               jsonb_build_object('note', $7::text, 'actor_email', (select email::text from users where id = $6)))
       returning id`,
      [actor.workspaceId, contactId, change.channel, change.purpose, change.action, actor.userId, note || null],
    );
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'consent.manual_change', 'contacts', $3,
               jsonb_build_object('channel', $4::text, 'purpose', $5::text, 'action', $6::text, 'consent_event_id', $7::uuid))`,
      [actor.workspaceId, actor.userId, contactId, change.channel, change.purpose, change.action, ev.rows[0]!.id],
    );
  });
}

// ---------------------------------------------------------------------------
// Send-time gate (FR-CNS-009) and consent export (FR-CNS-011)
// ---------------------------------------------------------------------------
export type SendDecision =
  | { allowed: true }
  | { allowed: false; reason: 'no_address' | 'suppressed' | 'consent_withdrawn' | 'consent_unknown' | 'consent_expired' };

/** Re-checked at the moment of send, inside the sending transaction. */
export async function checkSendable(
  db: Queryable,
  hasher: IdentityHasher,
  workspaceId: string,
  contactId: string,
  channel: 'whatsapp' | 'email',
  purpose: 'marketing' | 'transactional',
  opts: { orderDerivedTransactional?: boolean } = {},
): Promise<SendDecision> {
  // F5 (093): granted consent past its expiry counts as expired (TRAI/DPDP consent register).
  const c = await db.query<{ phone_e164: string | null; email: string | null; state: ConsentState | null; expired: boolean | null }>(
    `select c.phone_e164, c.email::text,
            (select status::text from consents k where k.contact_id = c.id and k.channel = $2 and k.purpose = $3) as state,
            (select k.status = 'granted' and k.expires_at is not null and k.expires_at <= now()
               from consents k where k.contact_id = c.id and k.channel = $2 and k.purpose = $3) as expired
       from contacts c where c.id = $1 and c.deleted_at is null and c.pseudonymised_at is null`,
    [contactId, channel, purpose],
  );
  const row = c.rows[0];
  const address = channel === 'whatsapp' ? row?.phone_e164 : row?.email;
  if (!row || !address) return { allowed: false, reason: 'no_address' };

  const hmac = await hasher.hash(workspaceId, channel === 'whatsapp' ? 'phone' : 'email', address);
  const s = await db.query('select 1 from suppression_list where channel = $1 and address_hmac = $2 and (expires_at is null or expires_at > now())', [channel, hmac]);
  if (s.rowCount) return { allowed: false, reason: 'suppressed' };

  if (row.expired) return { allowed: false, reason: 'consent_expired' };
  const state = row.state ?? 'unknown';
  if (consentAllows(purpose, state, opts)) return { allowed: true };
  return { allowed: false, reason: state === 'withdrawn' ? 'consent_withdrawn' : 'consent_unknown' };
}

export async function exportContactConsent(pool: Pool, actor: ContactActor & { role: WorkspaceRole }, contactId: string) {
  assertCan(actor.role, 'contacts.read_pii');
  const profile = await getContact(pool, actor, contactId);
  if (!profile) return null;
  return {
    exported_at: new Date().toISOString(),
    contact: { id: profile.id, first_name: profile.firstName, last_name: profile.lastName, phone: profile.phone, email: profile.email },
    identities: profile.identities,
    consents: profile.consents.filter((c) => c.state !== 'unknown'),
    history: profile.history,
  };
}

function isUuid(v: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

// ---------------------------------------------------------------------------
// Birthday (B6): the contact attribute "birthday" the birthday journey reads
// ---------------------------------------------------------------------------
/** Set or clear a contact's birthday ("1994-08-21", or "--08-21" without the year). */
export async function setContactBirthday(
  pool: Pool,
  actor: ContactActor & { userId: string; role: WorkspaceRole },
  contactId: string,
  raw: string | null,
): Promise<string | null> {
  assertCan(actor.role, 'contacts.import');
  let value: string | null = null;
  if (raw && raw.trim()) {
    const b = parseBirthday(raw.trim());
    if (!b) throw new ContactError('invalid', 'Use a date like 1994-08-21, or --08-21 if you do not know the year.');
    value = formatBirthday(b);
  }
  if (!isUuid(contactId)) throw new ContactError('not_found', 'Contact not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query(
      `update contacts set attributes = case when $2::text is null then attributes - 'birthday' else attributes || jsonb_build_object('birthday', $2::text) end,
              updated_at = now()
        where id = $1 and deleted_at is null`,
      [contactId, value],
    );
    if (!r.rowCount) throw new ContactError('not_found', 'Contact not found.');
  });
  return value;
}

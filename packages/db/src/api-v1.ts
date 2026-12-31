import { randomUUID } from 'node:crypto';
import {
  ApiError,
  buildSendComponents,
  consentAllows,
  decodeCursor,
  inQuietHours,
  invalid,
  normalizeEmail,
  normalizePhone,
  notFound,
  formatBirthday,
  parseBirthday,
  page,
  type ConsentState,
} from '@nudgely/core';
import { apiCtx, requireScope, type ApiPrincipal } from './api-keys';
import { approvedTemplate, messagingPolicies } from './campaigns';
import { ProductAlertError, saveProductAlert } from './product-journeys';
import { prepareContact, upsertPrepared } from './contacts';
import type { IdentityHasher } from './identity-hasher';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';
import { journeyHoldoutStatus } from './holdouts';
import { STARTED_SQL } from './journeys';

/**
 * Data behind the public REST API v1 (BUILD-PLAN B5, doc 06 §4). Every function takes the
 * authenticated key, checks its scope and runs as actor 'api_key' under RLS. Field names are
 * snake_case, money is a decimal string, times are ISO 8601. Test keys run every check but do
 * not store or send anything ("livemode": false).
 */
type Json = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const run = <T>(pool: Pool, p: ApiPrincipal, rid: string, fn: (db: Queryable) => Promise<T>) => withWorkspace(pool, apiCtx(p, rid), fn);
const money = (v: string | number | null | undefined) => (v === null || v === undefined ? null : Number(v).toFixed(2));
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

function obj(body: unknown): Json {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('The request body must be a JSON object.');
  return body as Json;
}
function optStr(o: Json, key: string, max: number): string | null | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== 'string') throw invalid(`${key} must be a string.`, key);
  if (v.length > max) throw invalid(`${key} must be at most ${max} characters.`, key);
  return v.trim();
}
function strList(o: Json, key: string, maxItems = 50, maxLen = 60): string[] {
  const v = o[key];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim() || x.length > maxLen) || v.length > maxItems)
    throw invalid(`${key} must be a list of up to ${maxItems} short strings.`, key);
  return [...new Set((v as string[]).map((x) => x.trim()))];
}
function attrs(o: Json, key: string): Json | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw invalid(`${key} must be an object.`, key);
  if (JSON.stringify(v).length > 8000) throw invalid(`${key} is too large (8 KB at most).`, key);
  return v as Json;
}
/** "birthday": 1994-08-21 or --08-21 (no year); null clears it. Undefined when absent. */
function birthdayParam(o: Json): string | null | undefined {
  if (o.birthday === undefined) return undefined;
  if (o.birthday === null || o.birthday === '') return null;
  const b = parseBirthday(o.birthday);
  if (!b) throw invalid('birthday must be YYYY-MM-DD, or --MM-DD without the year.', 'birthday');
  return formatBirthday(b);
}
function dateParam(raw: string | null | undefined, key: string): Date | null {
  if (!raw) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw invalid(`${key} must be an ISO 8601 date-time.`, key);
  return d;
}

// -- workspace -----------------------------------------------------------------------------

export async function apiWorkspace(pool: Pool, p: ApiPrincipal, rid: string) {
  return run(pool, p, rid, async (db) => {
    const r = await db.query<{ id: string; name: string; slug: string; plan: string | null; rpm: number }>(
      `select w.id, w.name, w.slug,
              (select pl.code from subscriptions s join plans pl on pl.id = s.plan_id where s.workspace_id = w.id order by s.created_at desc limit 1) as plan,
              app.workspace_api_rpm(w.id) as rpm
         from workspaces w where w.id = $1`,
      [p.workspaceId],
    );
    const w = r.rows[0]!;
    return { id: w.id, name: w.name, slug: w.slug, plan: w.plan, livemode: p.environment === 'live', limits: { requests_per_minute: w.rpm }, scopes: p.scopes };
  });
}

// -- contacts ------------------------------------------------------------------------------

interface ContactRowDb {
  id: string; first_name: string | null; last_name: string | null; phone_e164: string | null; email: string | null; tags: string[];
  attributes: Json; source: string | null; total_orders: number; total_spent: string | null; created_at: Date; updated_at: Date;
  consents: Array<{ channel: string; purpose: string; status: string; updated_at: string }> | null;
}
const CONTACT_COLS = `c.id, c.first_name, c.last_name, c.phone_e164, c.email::text, c.tags, c.attributes, c.source, c.total_orders,
  c.total_spent::text, c.created_at, c.updated_at,
  (select json_agg(json_build_object('channel', k.channel, 'purpose', k.purpose, 'status', k.status, 'updated_at', k.updated_at))
     from consents k where k.contact_id = c.id) as consents`;

function contactJson(c: ContactRowDb) {
  const consent = (channel: string, purpose: string): ConsentState =>
    (c.consents?.find((k) => k.channel === channel && k.purpose === purpose)?.status as ConsentState | undefined) ?? 'unknown';
  return {
    object: 'contact',
    id: c.id,
    first_name: c.first_name,
    last_name: c.last_name,
    phone: c.phone_e164,
    email: c.email,
    tags: c.tags ?? [],
    attributes: c.attributes ?? {},
    birthday: typeof c.attributes?.birthday === 'string' ? c.attributes.birthday : null,
    source: c.source,
    total_orders: c.total_orders ?? 0,
    total_spent: { amount: money(c.total_spent ?? 0), currency: 'INR' },
    consents: {
      whatsapp: { marketing: consent('whatsapp', 'marketing'), transactional: consent('whatsapp', 'transactional') },
      email: { marketing: consent('email', 'marketing'), transactional: consent('email', 'transactional') },
    },
    created_at: iso(c.created_at),
    updated_at: iso(c.updated_at),
  };
}

export async function apiListContacts(
  pool: Pool, p: ApiPrincipal, rid: string,
  q: { limit: number; cursor?: string | null; phone?: string | null; email?: string | null; tag?: string | null; updatedAfter?: string | null },
) {
  requireScope(p, 'contacts:read');
  const cur = decodeCursor(q.cursor);
  const phone = q.phone ? normalizePhone(q.phone) : null;
  if (q.phone && !phone?.ok) throw invalid('phone is not a valid number.', 'phone');
  const after = dateParam(q.updatedAfter, 'updated_after');
  return run(pool, p, rid, async (db) => {
    const r = await db.query<ContactRowDb>(
      `select ${CONTACT_COLS} from contacts c
        where c.deleted_at is null and c.pseudonymised_at is null
          and ($1::text is null or c.phone_e164 = $1) and ($2::text is null or c.email = $2::citext)
          and ($3::text is null or $3 = any(c.tags)) and ($4::timestamptz is null or c.updated_at > $4)
          and ($5::timestamptz is null or (c.created_at, c.id) < ($5, $6::uuid))
        order by c.created_at desc, c.id desc limit $7`,
      [phone?.ok ? phone.e164 : null, q.email ? normalizeEmail(q.email) : null, q.tag ?? null, after, cur?.at ?? null, cur?.id ?? null, q.limit + 1],
    );
    const pg = page(r.rows, q.limit, (x) => x.created_at);
    return { object: 'list', data: pg.data.map(contactJson), has_more: pg.has_more, next_cursor: pg.next_cursor };
  });
}

async function contactById(db: Queryable, id: string): Promise<ContactRowDb | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await db.query<ContactRowDb>(`select ${CONTACT_COLS} from contacts c where c.id = $1 and c.deleted_at is null and c.pseudonymised_at is null`, [id]);
  return r.rows[0];
}

export async function apiGetContact(pool: Pool, p: ApiPrincipal, rid: string, id: string) {
  requireScope(p, 'contacts:read');
  return run(pool, p, rid, async (db) => {
    const c = await contactById(db, id);
    if (!c) throw notFound('Contact');
    return contactJson(c);
  });
}

/** Upsert by phone, email or shopify_customer_id. 201 when created, 200 when merged. */
export async function apiUpsertContact(pool: Pool, hasher: IdentityHasher, p: ApiPrincipal, rid: string, body: unknown) {
  requireScope(p, 'contacts:write');
  const o = obj(body);
  const input = {
    phone: optStr(o, 'phone', 40) ?? null,
    email: optStr(o, 'email', 254) ?? null,
    shopifyCustomerId: optStr(o, 'shopify_customer_id', 40) ?? null,
    firstName: optStr(o, 'first_name', 100) ?? null,
    lastName: optStr(o, 'last_name', 100) ?? null,
    tags: strList(o, 'tags'),
    attributes: attrs(o, 'attributes') ?? {},
    source: 'api',
  };
  const birthday = birthdayParam(o);
  if (birthday) input.attributes = { ...input.attributes, birthday };
  const prepared = await prepareContact(hasher, p.workspaceId, input);
  if (!prepared.ok)
    throw new ApiError('invalid_request', prepared.phoneInvalid ? 'invalid_phone' : 'validation_failed',
      prepared.phoneInvalid ? 'phone is not a valid mobile number (use E.164, e.g. +919812345678).' : 'Send a phone, an email or a shopify_customer_id.',
      { param: prepared.phoneInvalid ? 'phone' : 'phone' });
  if (p.environment === 'test') return { status: 200, body: { object: 'contact', livemode: false, simulated: true, phone: prepared.phone, email: prepared.email } };
  return run(pool, p, rid, async (db) => {
    const r = await upsertPrepared(db, p.workspaceId, prepared);
    const c = (await contactById(db, r.contactId))!;
    return { status: r.created ? 201 : 200, body: { ...contactJson(c), created: r.created, ...(r.conflicts.length ? { conflicts: r.conflicts.map((x) => ({ type: x.type, contact_id: x.contactId })) } : {}) } };
  });
}

export async function apiUpdateContact(pool: Pool, p: ApiPrincipal, rid: string, id: string, body: unknown) {
  requireScope(p, 'contacts:write');
  const o = obj(body);
  const first = optStr(o, 'first_name', 100);
  const last = optStr(o, 'last_name', 100);
  const add = strList(o, 'add_tags');
  const remove = strList(o, 'remove_tags');
  let a = attrs(o, 'attributes');
  const birthday = birthdayParam(o);
  if (birthday !== undefined) a = { ...(a ?? {}), birthday };
  return run(pool, p, rid, async (db) => {
    const c = await contactById(db, id);
    if (!c) throw notFound('Contact');
    if (p.environment === 'test') return { ...contactJson(c), livemode: false, simulated: true };
    await db.query(
      `update contacts set
         first_name = case when $2 then $3 else first_name end,
         last_name = case when $4 then $5 else last_name end,
         tags = (select coalesce(array_agg(distinct t), '{}') from unnest(tags || $6::text[]) t where t <> all($7::text[])),
         attributes = jsonb_strip_nulls(attributes || $8::jsonb), updated_at = now()
       where id = $1`,
      [id, first !== undefined, first || null, last !== undefined, last || null, add, remove, a ?? {}],
    );
    return contactJson((await contactById(db, id))!);
  });
}

// -- consent -------------------------------------------------------------------------------

export async function apiContactConsents(pool: Pool, p: ApiPrincipal, rid: string, id: string) {
  requireScope(p, 'consents:read');
  return run(pool, p, rid, async (db) => {
    if (!(await contactById(db, id))) throw notFound('Contact');
    const ev = await db.query<{ id: string; channel: string; purpose: string; action: string; notice_version: string | null; source: string | null; occurred_at: Date }>(
      `select id, channel::text, purpose::text, action::text, notice_version, source, occurred_at from consent_events
        where contact_id = $1 order by occurred_at desc limit 200`,
      [id],
    );
    const c = (await contactById(db, id))!;
    return {
      object: 'consent_summary',
      contact_id: id,
      current: contactJson(c).consents,
      events: ev.rows.map((e) => ({ id: e.id, channel: e.channel, purpose: e.purpose, action: e.action, notice_version: e.notice_version, source: e.source, occurred_at: iso(e.occurred_at) })),
    };
  });
}

/** Append a consent event (grant needs a notice version and evidence of how they agreed). */
export async function apiRecordConsent(pool: Pool, p: ApiPrincipal, rid: string, id: string, body: unknown) {
  requireScope(p, 'consents:write');
  const o = obj(body);
  const channel = o.channel;
  const purpose = o.purpose;
  const action = o.action;
  if (channel !== 'whatsapp' && channel !== 'email') throw invalid('channel must be "whatsapp" or "email".', 'channel');
  if (purpose !== 'marketing' && purpose !== 'transactional') throw invalid('purpose must be "marketing" or "transactional".', 'purpose');
  if (action !== 'grant' && action !== 'withdraw') throw invalid('action must be "grant" or "withdraw".', 'action');
  const notice = optStr(o, 'notice_version', 80) ?? null;
  const source = optStr(o, 'source', 80) || 'api';
  const evidence = attrs(o, 'evidence') ?? {};
  const occurred = dateParam(optStr(o, 'occurred_at', 40) ?? null, 'occurred_at') ?? new Date();
  if (occurred.getTime() > Date.now() + 5 * 60_000) throw invalid('occurred_at cannot be in the future.', 'occurred_at');
  if (action === 'grant') {
    if (!notice) throw invalid('notice_version is required to record an opt-in: the version of the consent text the customer saw.', 'notice_version');
    if (!Object.keys(evidence).length) throw invalid('evidence is required to record an opt-in, e.g. {"page": "checkout", "checkbox_text": "…", "ip": "…"}.', 'evidence');
  }
  return run(pool, p, rid, async (db) => {
    if (!(await contactById(db, id))) throw notFound('Contact');
    if (p.environment === 'test') return { status: 200, body: { object: 'consent_event', livemode: false, simulated: true } };
    const r = await db.query<{ id: string }>(
      `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, actor_id, occurred_at, evidence)
       values ($1, $2, $3, $4, $5, $6, $7, 'api_key', $8, $9, $10) returning id`,
      [p.workspaceId, id, channel, purpose, action, notice ?? 'api', source, p.apiKeyId, occurred, { ...evidence, api_key_prefix: p.prefix }],
    );
    return { status: 201, body: { object: 'consent_event', id: r.rows[0]!.id, contact_id: id, channel, purpose, action, notice_version: notice, source, occurred_at: iso(occurred) } };
  });
}

// -- messages ------------------------------------------------------------------------------

interface MessageRowDb {
  id: string; created_at: Date; channel: string; contact_id: string | null; to_address: string | null; purpose: string; status: string;
  skip_reason: string | null; template_name: string | null; campaign_id: string | null; journey_id: string | null; provider_message_id: string | null;
  error_code: string | null; error_message: string | null; sent_at: Date | null; delivered_at: Date | null; read_at: Date | null; failed_at: Date | null;
  source: string | null;
}
const MESSAGE_COLS = `m.id, m.created_at, m.channel::text, m.contact_id, m.to_address, m.purpose::text, m.status::text, m.skip_reason,
  coalesce(t.name, m.rendered->>'template_name') as template_name, m.campaign_id, m.journey_id, m.provider_message_id, m.error_code, m.error_message,
  m.sent_at, m.delivered_at, m.read_at, m.failed_at,
  case when m.idempotency_key like 'auto:api:%' then 'api' when m.campaign_id is not null then 'campaign'
       when m.journey_id is not null then 'journey' when m.idempotency_key like 'auto:agent:%' then 'inbox' else 'other' end as source`;

function messageJson(m: MessageRowDb) {
  return {
    object: 'message', id: m.id, channel: m.channel, contact_id: m.contact_id, to: m.to_address, purpose: m.purpose, status: m.status,
    skip_reason: m.skip_reason, template: m.template_name, source: m.source, campaign_id: m.campaign_id, journey_id: m.journey_id,
    provider_message_id: m.provider_message_id, error: m.error_code ? { code: m.error_code, message: m.error_message } : null,
    created_at: iso(m.created_at), sent_at: iso(m.sent_at), delivered_at: iso(m.delivered_at), read_at: iso(m.read_at), failed_at: iso(m.failed_at),
  };
}

export async function apiGetMessage(pool: Pool, p: ApiPrincipal, rid: string, id: string) {
  requireScope(p, 'messages:read');
  if (!isUuid(id)) throw notFound('Message');
  return run(pool, p, rid, async (db) => {
    const r = await db.query<MessageRowDb>(`select ${MESSAGE_COLS} from messages m left join templates t on t.id = m.template_id where m.id = $1`, [id]);
    if (!r.rows[0]) throw notFound('Message');
    return messageJson(r.rows[0]);
  });
}

export async function apiListMessages(
  pool: Pool, p: ApiPrincipal, rid: string,
  q: { limit: number; cursor?: string | null; contactId?: string | null; status?: string | null; createdAfter?: string | null },
) {
  requireScope(p, 'messages:read');
  const cur = decodeCursor(q.cursor);
  if (q.contactId && !isUuid(q.contactId)) throw invalid('contact_id must be a UUID.', 'contact_id');
  const STATUSES = ['queued', 'sending', 'sent', 'delivered', 'read', 'failed', 'cancelled', 'suppressed', 'skipped'];
  if (q.status && !STATUSES.includes(q.status)) throw invalid(`status must be one of ${STATUSES.join(', ')}.`, 'status');
  const after = dateParam(q.createdAfter, 'created_after') ?? new Date(Date.now() - 400 * 86400_000);
  return run(pool, p, rid, async (db) => {
    const r = await db.query<MessageRowDb>(
      `select ${MESSAGE_COLS} from messages m left join templates t on t.id = m.template_id
        where m.created_at > $1 and ($2::uuid is null or m.contact_id = $2) and ($3::text is null or m.status::text = $3)
          and ($4::timestamptz is null or (m.created_at, m.id) < ($4, $5::uuid))
        order by m.created_at desc, m.id desc limit $6`,
      [after, q.contactId ?? null, q.status ?? null, cur?.at ?? null, cur?.id ?? null, q.limit + 1],
    );
    const pg = page(r.rows, q.limit, (x) => x.created_at);
    return { object: 'list', data: pg.data.map(messageJson), has_more: pg.has_more, next_cursor: pg.next_cursor };
  });
}

/**
 * Send one approved WhatsApp template to one contact. Runs the same checks as journeys:
 * consent for the template's purpose, suppression, and for marketing the frequency caps and
 * quiet hours. A blocked send is stored and returned as `skipped` with the reason (202), never
 * dropped silently, unless "on_block": "error" asks for a 422.
 */
export async function apiSendMessage(pool: Pool, hasher: IdentityHasher, p: ApiPrincipal, rid: string, body: unknown): Promise<{ status: number; body: unknown }> {
  requireScope(p, 'messages:send');
  const o = obj(body);
  if ((o.channel ?? 'whatsapp') !== 'whatsapp') throw invalid('Only "whatsapp" can be sent through the API for now.', 'channel');
  const onBlock = o.on_block ?? 'skip';
  if (onBlock !== 'skip' && onBlock !== 'error') throw invalid('on_block must be "skip" or "error".', 'on_block');
  const t = o.template;
  if (!t || typeof t !== 'object' || Array.isArray(t)) throw invalid('template is required: {"name": "order_update", "language": "en"} or {"id": "…"}.', 'template');
  const tpl = t as Json;
  const vars = o.variables === undefined ? {} : o.variables;
  if (!vars || typeof vars !== 'object' || Array.isArray(vars) || Object.values(vars).some((v) => typeof v !== 'string' || v.length > 1024))
    throw invalid('variables must map slots ("body.1", "header.1", "button.0") to strings.', 'variables');
  const contactIdIn = o.contact_id;
  const toIn = o.to;
  if (!isUuid(contactIdIn) && typeof toIn !== 'string') throw invalid('Send contact_id, or to (a phone number).', 'contact_id');
  const toPhone = typeof toIn === 'string' ? normalizePhone(toIn) : null;
  if (toPhone && !toPhone.ok) throw new ApiError('invalid_request', 'invalid_phone', 'to is not a valid mobile number.', { param: 'to' });

  return run(pool, p, rid, (db) =>
    sendTemplateIn(db, hasher, { workspaceId: p.workspaceId, environment: p.environment, keyPrefix: 'api', rendered: { api_key_id: p.apiKeyId } }, {
      contactId: isUuid(contactIdIn) ? contactIdIn : null,
      phone: toPhone?.ok ? toPhone.e164 : null,
      template: isUuid(tpl.id) ? { id: tpl.id } : { name: String(tpl.name ?? ''), language: String(tpl.language ?? 'en') },
      variables: vars as Record<string, string>,
      onBlock: onBlock as 'skip' | 'error',
    }),
  );
}

/** Who sends a single template message, for the idempotency key and the stored message. */
export interface TemplateSender {
  workspaceId: string;
  environment: 'live' | 'test';
  /** Message idempotency key prefix: 'api' → auto:api:<uuid> (source "api"), 'shopify' → auto:shopify:<…>. */
  keyPrefix: 'api' | 'shopify';
  /** A stable key suffix (e.g. a Flow action run id) so a retry never sends twice; default a random UUID. */
  keySuffix?: string;
  /** Extra fields kept in messages.rendered (who asked for it). */
  rendered?: Json;
}

export interface TemplateSendInput {
  contactId?: string | null;
  phone?: string | null;
  template: { id: string } | { name: string; language: string };
  variables?: Record<string, string>;
  onBlock?: 'skip' | 'error';
}

/**
 * One approved WhatsApp template to one contact, inside the caller's transaction, through the same
 * send gate as journeys (consent for the template's purpose, suppression, frequency caps, quiet
 * hours, the brand's send standing). Used by POST /v1/messages, Shopify Flow and the Shopify admin
 * order action. A blocked send is stored as skipped with the reason (202), unless onBlock "error".
 */
export async function sendTemplateIn(db: Queryable, hasher: IdentityHasher, s: TemplateSender, input: TemplateSendInput): Promise<{ status: number; body: Json }> {
  const p = { workspaceId: s.workspaceId, environment: s.environment };
  const onBlock = input.onBlock ?? 'skip';
  const vars = input.variables ?? {};
  const tpl = input.template as Json;
  const contactIdIn = input.contactId ?? null;
  const toPhone = input.phone ? { ok: true as const, e164: input.phone } : null;
  if (s.keySuffix) {
    const dup = await db.query<MessageRowDb>(
      `select ${MESSAGE_COLS} from messages m left join templates t on t.id = m.template_id where m.idempotency_key = $1 limit 1`,
      [`auto:${s.keyPrefix}:${s.keySuffix}`],
    );
    if (dup.rows[0]) return { status: 200, body: { ...messageJson(dup.rows[0]), replayed: true } };
  }
  const c = await db.query<{ id: string; first_name: string | null; last_name: string | null; phone_e164: string | null }>(
    `select id, first_name, last_name, phone_e164 from contacts
      where deleted_at is null and pseudonymised_at is null and (($1::uuid is not null and id = $1) or ($1::uuid is null and phone_e164 = $2))
      order by created_at limit 1`,
    [isUuid(contactIdIn) ? contactIdIn : null, toPhone?.ok ? toPhone.e164 : null],
  );
  const contact = c.rows[0];
  if (!contact)
    throw new ApiError('not_found', 'contact_not_found', 'No contact with that id or phone. Create it first with POST /v1/contacts, with their consent.', { param: isUuid(contactIdIn) ? 'contact_id' : 'to' });

  const tr = await db.query<{ id: string }>(
    isUuid(tpl.id)
      ? `select id from templates where id = $1 and channel = 'whatsapp'`
      : `select id from templates where channel = 'whatsapp' and name = $1 and language = $2 order by (status = 'approved') desc, updated_at desc limit 1`,
    isUuid(tpl.id) ? [tpl.id] : [String(tpl.name ?? ''), String(tpl.language ?? 'en')],
  );
  if (!tr.rows[0]) throw new ApiError('invalid_request', 'unknown_template', 'No WhatsApp template with that id, or that name and language.', { param: 'template' });
  const at = await approvedTemplate(db, tr.rows[0].id);
  if (!at?.approved) throw new ApiError('unprocessable', 'template_not_approved', `Template “${at?.name ?? ''}” is not approved by Meta yet.`, { param: 'template' });
  const a = at.approved;
  const purpose: 'marketing' | 'transactional' = a.category === 'marketing' ? 'marketing' : 'transactional';

  const ws = await db.query<{ name: string; standing: string; welcome: string | null }>(
    `select w.name, app.workspace_send_standing(w.id) as standing, (select welcome_code from workspace_settings limit 1) as welcome from workspaces w where w.id = $1`,
    [p.workspaceId],
  );
  const { components, missing } = buildSendComponents(a.draft, {
    firstName: contact.first_name,
    fullName: [contact.first_name, contact.last_name].filter(Boolean).join(' '),
    shopName: ws.rows[0]?.name ?? '',
    welcomeCode: ws.rows[0]?.welcome ?? null,
    overrides: vars as Record<string, string>,
  });
  if (missing.length)
    throw new ApiError('invalid_request', 'missing_variables', `Give a value for ${missing.join(', ')} in "variables".`, {
      param: 'variables', errors: missing.map((m) => ({ param: `variables.${m}`, message: 'Required by the template.' })),
    });

  // The send gate.
  let skip: string | null = null;
  const standing = ws.rows[0]?.standing ?? 'ok';
  const consentOf = async (pu: string) =>
    ((await db.query<{ s: ConsentState }>(`select status::text as s from consents where contact_id = $1 and channel = 'whatsapp' and purpose = $2 and (expires_at is null or expires_at > now())`, [contact.id, pu])).rows[0]?.s ?? 'unknown') as ConsentState;
  const acc = await db.query<{ id: string }>(
    `select id from channel_accounts where channel = 'whatsapp' and status = 'active' order by (id = $1) desc, created_at limit 1`,
    [a.channelAccountId],
  );
  const accountId = acc.rows[0]?.id ?? null;
  if (!contact.phone_e164) skip = 'invalid_recipient';
  else if (!accountId || standing === 'paused' || (standing === 'marketing_paused' && purpose === 'marketing')) skip = 'channel_paused';
  else {
    const hmac = await hasher.hash(p.workspaceId, 'phone', contact.phone_e164);
    const sup = await db.query(`select 1 from suppression_list where channel = 'whatsapp' and address_hmac = $1 and (expires_at is null or expires_at > now())`, [hmac]);
    const marketing = await consentOf('marketing');
    if (sup.rowCount) skip = 'suppressed';
    else if (purpose === 'marketing' && !consentAllows('marketing', marketing)) skip = 'no_consent';
    else if (purpose === 'transactional') {
      const tx = await consentOf('transactional');
      if (tx === 'withdrawn' || !(consentAllows('transactional', tx) || marketing === 'granted')) skip = 'no_consent';
    }
    if (!skip && purpose === 'marketing') {
      const pol = await messagingPolicies(db);
      const n = (await db.query<{ day: number; week: number }>(
        `select count(*) filter (where created_at > now() - interval '24 hours')::int as day, count(*)::int as week
           from messages where contact_id = $1 and channel = 'whatsapp' and purpose = 'marketing'
            and status in ('queued', 'sending', 'sent', 'delivered', 'read') and created_at > now() - interval '7 days'`,
        [contact.id],
      )).rows[0]!;
      if ((pol.cap > 0 && n.day >= pol.cap) || (pol.weeklyCap > 0 && n.week >= pol.weeklyCap)) skip = 'frequency_cap';
      else if (inQuietHours(new Date(), pol.quiet)) skip = 'quiet_hours';
      // G1: the account holdout applies to every marketing send, API and MCP included.
      else if ((await journeyHoldoutStatus(db, contact.id, null)).heldOut) skip = 'held_out';
    }
  }
  if (skip && onBlock === 'error') throw new ApiError('unprocessable', skip === 'no_consent' ? 'consent_missing' : skip, `Not sent: ${skip.replace(/_/g, ' ')}.`);
  if (p.environment === 'test')
    return { status: 202, body: { object: 'message', id: null, livemode: false, simulated: true, status: skip ? 'skipped' : 'queued', skip_reason: skip, contact_id: contact.id, purpose, template: a.name } };
  if (!accountId) {
    // No number to send from: nothing to store a message against; report it plainly.
    return { status: 202, body: { object: 'message', id: null, status: 'skipped', skip_reason: 'channel_paused', contact_id: contact.id, purpose, template: a.name } };
  }
  const rendered = { kind: 'template', template_name: a.name, language: a.language, components, category: a.category, ...(s.rendered ?? {}) };
  // The skipped event is written in the same statement: created_at must match to the microsecond
  // (a JS Date round trip loses them and breaks the message_events foreign key).
  const ins = await db.query<MessageRowDb>(
    `with m as (
       insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, template_id, template_version_id,
                             idempotency_key, status, skip_reason, rendered)
       values ($1, 'whatsapp', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning *),
     e as (
       insert into message_events (workspace_id, occurred_at, message_id, message_created_at, event_type, skip_reason)
       select m.workspace_id, now(), m.id, m.created_at, 'skipped', m.skip_reason from m where m.skip_reason is not null)
     select ${MESSAGE_COLS.replace(/coalesce\(t\.name, m\.rendered->>'template_name'\)/, `m.rendered->>'template_name'`)} from m`,
    [p.workspaceId, accountId, contact.id, contact.phone_e164, purpose, a.templateId, a.versionId, `auto:${s.keyPrefix}:${s.keySuffix ?? randomUUID()}`,
     skip ? 'skipped' : 'queued', skip, rendered],
  );
  const m = ins.rows[0]!;
  return { status: 202, body: messageJson(m) };
}

// -- templates -----------------------------------------------------------------------------

interface TemplateRowDb { id: string; name: string; language: string; category: string; status: string; rejection_reason: string | null; created_at: Date; updated_at: Date; components: unknown }
function templateJson(t: TemplateRowDb) {
  return { object: 'template', id: t.id, name: t.name, language: t.language, category: t.category, status: t.status, rejection_reason: t.rejection_reason, components: t.components ?? null, created_at: iso(t.created_at), updated_at: iso(t.updated_at) };
}
const TEMPLATE_COLS = `t.id, t.name, t.language, t.category, t.status, t.rejection_reason, t.created_at, t.updated_at,
  (select v.components from template_versions v where v.template_id = t.id order by (v.status = 'approved') desc, v.version desc limit 1) as components`;

export async function apiListTemplates(pool: Pool, p: ApiPrincipal, rid: string, q: { limit: number; cursor?: string | null; status?: string | null }) {
  requireScope(p, 'templates:read');
  const cur = decodeCursor(q.cursor);
  return run(pool, p, rid, async (db) => {
    const r = await db.query<TemplateRowDb>(
      `select ${TEMPLATE_COLS} from templates t where t.channel = 'whatsapp' and ($1::text is null or t.status = $1)
          and ($2::timestamptz is null or (t.created_at, t.id) < ($2, $3::uuid))
        order by t.created_at desc, t.id desc limit $4`,
      [q.status ?? null, cur?.at ?? null, cur?.id ?? null, q.limit + 1],
    );
    const pg = page(r.rows, q.limit, (x) => x.created_at);
    return { object: 'list', data: pg.data.map(templateJson), has_more: pg.has_more, next_cursor: pg.next_cursor };
  });
}

export async function apiGetTemplate(pool: Pool, p: ApiPrincipal, rid: string, id: string) {
  requireScope(p, 'templates:read');
  if (!isUuid(id)) throw notFound('Template');
  return run(pool, p, rid, async (db) => {
    const r = await db.query<TemplateRowDb>(`select ${TEMPLATE_COLS} from templates t where t.id = $1 and t.channel = 'whatsapp'`, [id]);
    if (!r.rows[0]) throw notFound('Template');
    return templateJson(r.rows[0]);
  });
}

// -- events --------------------------------------------------------------------------------

export const EVENT_NAME_RE = /^[a-z][a-z0-9_.]{1,63}$/;

/** Custom events: start journeys with the "API event" trigger and end ones with a matching goal. */
export async function apiRecordEvents(pool: Pool, hasher: IdentityHasher, p: ApiPrincipal, rid: string, body: unknown) {
  requireScope(p, 'events:write');
  const o = obj(body);
  const list = Array.isArray(o.events) ? o.events : [o];
  if (!list.length || list.length > 100) throw invalid('Send 1 to 100 events.', 'events');
  const events = list.map((raw, i) => {
    const e = obj(raw);
    const name = e.name;
    if (typeof name !== 'string' || !EVENT_NAME_RE.test(name))
      throw invalid(`events[${i}].name must be lowercase letters, digits, _ or . (2–64), e.g. "loyalty.tier_upgraded".`, `events[${i}].name`);
    const ref = e.contact && typeof e.contact === 'object' ? (e.contact as Json) : {};
    const props = e.properties === undefined ? {} : e.properties;
    if (!props || typeof props !== 'object' || Array.isArray(props) || JSON.stringify(props).length > 8000)
      throw invalid(`events[${i}].properties must be an object (8 KB at most).`, `events[${i}].properties`);
    // Template values for a journey this event starts: {"body.3": "Gold"}.
    if (e.variables !== undefined) {
      const v = e.variables;
      if (!v || typeof v !== 'object' || Array.isArray(v) || Object.values(v).some((x) => typeof x !== 'string' || x.length > 1024))
        throw invalid(`events[${i}].variables must map slots ("body.1") to strings.`, `events[${i}].variables`);
      (props as Json).variables = v;
    }
    const at = dateParam(typeof e.occurred_at === 'string' ? e.occurred_at : null, `events[${i}].occurred_at`) ?? new Date();
    if (at.getTime() < Date.now() - 7 * 86400_000 || at.getTime() > Date.now() + 5 * 60_000)
      throw invalid(`events[${i}].occurred_at must be within the last 7 days.`, `events[${i}].occurred_at`);
    return { name, ref, props: props as Json, at, i };
  });
  return run(pool, p, rid, async (db) => {
    const out: Array<{ index: number; status: 'accepted' | 'contact_not_found'; contact_id: string | null }> = [];
    for (const e of events) {
      let contactId: string | null = null;
      if (isUuid(e.ref.id)) contactId = (await db.query<{ id: string }>(`select id from contacts where id = $1 and deleted_at is null`, [e.ref.id])).rows[0]?.id ?? null;
      else {
        const ph = typeof e.ref.phone === 'string' ? normalizePhone(e.ref.phone) : null;
        const em = typeof e.ref.email === 'string' ? normalizeEmail(e.ref.email) : null;
        const hm = ph?.ok ? { type: 'phone', v: ph.e164 } : em ? { type: 'email', v: em } : null;
        if (hm) {
          const h = await hasher.hash(p.workspaceId, hm.type, hm.v);
          contactId = (await db.query<{ contact_id: string }>(`select contact_id from contact_identities where type = $1 and value_hmac = $2`, [hm.type, h])).rows[0]?.contact_id ?? null;
        }
      }
      if (!contactId) {
        out.push({ index: e.i, status: 'contact_not_found', contact_id: null });
        continue;
      }
      if (p.environment === 'live')
        await db.query(
          `insert into domain_events (workspace_id, event_type, aggregate_type, aggregate_id, contact_id, payload, occurred_at)
           values ($1, 'api.event', 'api_event', $2, $3, $4, $5)`,
          [p.workspaceId, randomUUID(), contactId, { name: e.name, properties: e.props, api_key_id: p.apiKeyId }, e.at],
        );
      out.push({ index: e.i, status: 'accepted', contact_id: contactId });
    }
    return { object: 'event_batch', livemode: p.environment === 'live', accepted: out.filter((x) => x.status === 'accepted').length, results: out };
  });
}

// -- store data and the rest (read-only) ----------------------------------------------------

export async function apiListOrders(pool: Pool, p: ApiPrincipal, rid: string, q: { limit: number; cursor?: string | null; contactId?: string | null; codStatus?: string | null }) {
  requireScope(p, 'orders:read');
  const cur = decodeCursor(q.cursor);
  if (q.contactId && !isUuid(q.contactId)) throw invalid('contact_id must be a UUID.', 'contact_id');
  return run(pool, p, rid, async (db) => {
    const r = await db.query<Json & { id: string; created_at: Date }>(
      `select o.id, o.external_id, o.order_number, o.contact_id, o.currency, o.total::text, o.payment_method::text, o.financial_status,
              o.fulfillment_status, o.cod_status::text, o.placed_at, o.cancelled_at, o.created_at
         from orders o
        where ($1::uuid is null or o.contact_id = $1) and ($2::text is null or o.cod_status::text = $2)
          and ($3::timestamptz is null or (o.created_at, o.id) < ($3, $4::uuid))
        order by o.created_at desc, o.id desc limit $5`,
      [q.contactId ?? null, q.codStatus ?? null, cur?.at ?? null, cur?.id ?? null, q.limit + 1],
    );
    const pg = page(r.rows, q.limit, (x) => x.created_at);
    return { object: 'list', data: pg.data.map(orderJson), has_more: pg.has_more, next_cursor: pg.next_cursor };
  });
}
function orderJson(o: Json) {
  return {
    object: 'order', id: o.id, external_id: o.external_id, number: o.order_number, contact_id: o.contact_id,
    total: { amount: money(o.total as string), currency: o.currency }, payment_method: o.payment_method, financial_status: o.financial_status,
    fulfillment_status: o.fulfillment_status, cod_status: o.cod_status, placed_at: iso(o.placed_at as Date), cancelled_at: iso(o.cancelled_at as Date | null),
    created_at: iso(o.created_at as Date),
  };
}
export async function apiGetOrder(pool: Pool, p: ApiPrincipal, rid: string, id: string) {
  requireScope(p, 'orders:read');
  if (!isUuid(id)) throw notFound('Order');
  return run(pool, p, rid, async (db) => {
    const r = await db.query<Json>(
      `select o.id, o.external_id, o.order_number, o.contact_id, o.currency, o.total::text, o.payment_method::text, o.financial_status,
              o.fulfillment_status, o.cod_status::text, o.placed_at, o.cancelled_at, o.created_at from orders o where o.id = $1`,
      [id],
    );
    if (!r.rows[0]) throw notFound('Order');
    return orderJson(r.rows[0]);
  });
}

export async function apiListProducts(pool: Pool, p: ApiPrincipal, rid: string, q: { limit: number; cursor?: string | null }) {
  requireScope(p, 'products:read');
  const cur = decodeCursor(q.cursor);
  return run(pool, p, rid, async (db) => {
    const r = await db.query<Json & { id: string; created_at: Date }>(
      `select id, external_id, title, handle, status, url, image_url, price_min::text, price_max::text, currency, created_at from products
        where ($1::timestamptz is null or (created_at, id) < ($1, $2::uuid)) order by created_at desc, id desc limit $3`,
      [cur?.at ?? null, cur?.id ?? null, q.limit + 1],
    );
    const pg = page(r.rows, q.limit, (x) => x.created_at);
    return {
      object: 'list',
      data: pg.data.map((x) => ({
        object: 'product', id: x.id, external_id: x.external_id, title: x.title, handle: x.handle, status: x.status, url: x.url, image_url: x.image_url,
        price_min: money(x.price_min as string | null), price_max: money(x.price_max as string | null), currency: x.currency, created_at: iso(x.created_at),
      })),
      has_more: pg.has_more, next_cursor: pg.next_cursor,
    };
  });
}

export async function apiListCampaigns(pool: Pool, p: ApiPrincipal, rid: string, q: { limit: number; cursor?: string | null }) {
  requireScope(p, 'campaigns:read');
  const cur = decodeCursor(q.cursor);
  return run(pool, p, rid, async (db) => {
    const r = await db.query<Json & { id: string; created_at: Date }>(
      `select c.id, c.name, c.channel::text, c.kind, c.purpose::text, c.status, c.scheduled_at, c.created_at,
              (select count(*) from messages m where m.campaign_id = c.id and m.status in ('sent', 'delivered', 'read'))::int as sent,
              (select count(*) from messages m where m.campaign_id = c.id and m.status in ('delivered', 'read'))::int as delivered,
              (select count(*) from messages m where m.campaign_id = c.id and m.status = 'read')::int as read
         from campaigns c where ($1::timestamptz is null or (c.created_at, c.id) < ($1, $2::uuid))
        order by c.created_at desc, c.id desc limit $3`,
      [cur?.at ?? null, cur?.id ?? null, q.limit + 1],
    );
    const pg = page(r.rows, q.limit, (x) => x.created_at);
    return {
      object: 'list',
      data: pg.data.map((c) => ({
        object: 'campaign', id: c.id, name: c.name, channel: c.channel, kind: c.kind, purpose: c.purpose, status: c.status,
        scheduled_at: iso(c.scheduled_at as Date | null), stats: { sent: c.sent, delivered: c.delivered, read: c.read }, created_at: iso(c.created_at),
      })),
      has_more: pg.has_more, next_cursor: pg.next_cursor,
    };
  });
}

export async function apiListSegments(pool: Pool, p: ApiPrincipal, rid: string, q: { limit: number; cursor?: string | null }) {
  requireScope(p, 'segments:read');
  const cur = decodeCursor(q.cursor);
  return run(pool, p, rid, async (db) => {
    const r = await db.query<Json & { id: string; created_at: Date }>(
      `select id, name, description, kind::text, member_count, last_computed_at, created_at from segments
        where archived_at is null and ($1::timestamptz is null or (created_at, id) < ($1, $2::uuid)) order by created_at desc, id desc limit $3`,
      [cur?.at ?? null, cur?.id ?? null, q.limit + 1],
    );
    const pg = page(r.rows, q.limit, (x) => x.created_at);
    return {
      object: 'list',
      data: pg.data.map((s) => ({ object: 'segment', id: s.id, name: s.name, description: s.description, kind: s.kind, member_count: s.member_count, last_computed_at: iso(s.last_computed_at as Date | null), created_at: iso(s.created_at) })),
      has_more: pg.has_more, next_cursor: pg.next_cursor,
    };
  });
}

export async function apiListJourneys(pool: Pool, p: ApiPrincipal, rid: string, q: { limit: number; cursor?: string | null }) {
  requireScope(p, 'journeys:read');
  const cur = decodeCursor(q.cursor);
  return run(pool, p, rid, async (db) => {
    const r = await db.query<Json & { id: string; created_at: Date }>(
      `select j.id, j.name, j.status, j.trigger_type, j.created_at,
              (select count(*) from journey_enrollments e where e.journey_id = j.id and e.status in ('active', 'waiting'))::int as active,
              (select count(*) from journey_enrollments e where e.journey_id = j.id and ${STARTED_SQL})::int as started,
              (select count(*) from journey_enrollments e where e.journey_id = j.id and not ${STARTED_SQL})::int as skipped_slot
         from journeys j where ($1::timestamptz is null or (j.created_at, j.id) < ($1, $2::uuid)) order by j.created_at desc, j.id desc limit $3`,
      [cur?.at ?? null, cur?.id ?? null, q.limit + 1],
    );
    const pg = page(r.rows, q.limit, (x) => x.created_at);
    return {
      object: 'list',
      data: pg.data.map((j) => ({ object: 'journey', id: j.id, name: j.name, status: j.status, trigger: j.trigger_type, active_enrollments: j.active,
        // Skipped by the shared reorder slot (migration 110) never count as started.
        started_enrollments: j.started, skipped_other_reorder_journey: j.skipped_slot, created_at: iso(j.created_at) })),
      has_more: pg.has_more, next_cursor: pg.next_cursor,
    };
  });
}

// -- product alerts ------------------------------------------------------------------------

/** "Tell me when it is back" (or cheaper) for one contact and product. */
export async function apiCreateProductAlert(pool: Pool, hasher: IdentityHasher, p: ApiPrincipal, rid: string, body: unknown) {
  requireScope(p, 'contacts:write');
  const o = obj(body);
  const kind = o.kind ?? 'back_in_stock';
  if (kind !== 'back_in_stock' && kind !== 'price_drop') throw invalid('kind must be "back_in_stock" or "price_drop".', 'kind');
  const productId = isUuid(o.product_id) ? o.product_id : null;
  const external = typeof o.shopify_product_id === 'string' || typeof o.shopify_product_id === 'number' ? String(o.shopify_product_id) : null;
  if (!productId && !external) throw invalid('Send product_id, or shopify_product_id.', 'product_id');
  const ref = o.contact && typeof o.contact === 'object' ? (o.contact as Json) : {};
  return run(pool, p, rid, async (db) => {
    let contactId: string | null = null;
    if (isUuid(ref.id)) contactId = ref.id;
    else {
      const ph = typeof ref.phone === 'string' ? normalizePhone(ref.phone) : null;
      const em = typeof ref.email === 'string' ? normalizeEmail(ref.email) : null;
      const hm = ph?.ok ? { type: 'phone', v: ph.e164 } : em ? { type: 'email', v: em } : null;
      if (hm)
        contactId = (await db.query<{ contact_id: string }>(`select contact_id from contact_identities where type = $1 and value_hmac = $2`, [hm.type, await hasher.hash(p.workspaceId, hm.type, hm.v)])).rows[0]?.contact_id ?? null;
    }
    if (!contactId) throw new ApiError('not_found', 'contact_not_found', 'No contact with that id, phone or email. Create it first with POST /v1/contacts.', { param: 'contact' });
    if (p.environment === 'test') return { status: 200, body: { object: 'product_alert', livemode: false, simulated: true, kind } };
    try {
      const r = await saveProductAlert(db, p.workspaceId, { contactId, productId, productExternalId: external, kind, source: optStr(o, 'source', 40) || 'api' });
      return { status: r.created ? 201 : 200, body: { object: 'product_alert', id: r.id, contact_id: contactId, product_id: r.productId, kind, created: r.created } };
    } catch (err) {
      if (err instanceof ProductAlertError) throw new ApiError('not_found', err.code, err.message, { param: err.code === 'product_not_found' ? 'product_id' : 'contact' });
      throw err;
    }
  });
}

import { randomBytes } from 'node:crypto';
import {
  assertCan,
  isExplicitOptIn,
  parseEntryRef,
  prefillText,
  suggestCode,
  validateEntryPoint,
  validateWidget,
  waMeLink,
  DEFAULT_WIDGET,
  type EntryKind,
  type WidgetSettings,
  type WorkspaceRole,
} from '@nudgely/core';
import { prepareContact, upsertPrepared, type PreparedContact } from './contacts';
import { refreshOptinShortLinks } from './short-links';
import type { IdentityHasher } from './identity-hasher';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Entry points (migration 046): wa.me links, QR codes and the website chat button. See
 * packages/core/src/entry-points.ts for the rules; this file stores them and applies them to
 * incoming messages.
 */

export class EntryPointError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'conflict' | 'no_number',
    message: string,
  ) {
    super(message);
    this.name = 'EntryPointError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export interface EntryPointView {
  id: string;
  code: string;
  name: string;
  kind: EntryKind;
  message: string;
  subscribes: boolean;
  tag: string | null;
  archived: boolean;
  createdAt: Date;
  number: { id: string; name: string; phone: string | null; sandbox: boolean };
  /** The text WhatsApp opens with, and the wa.me link (null until the number has a phone). */
  prefill: string;
  link: string | null;
  stats: { chats: number; newContacts: number; optIns: number };
}

export interface EntryPointsPage {
  items: EntryPointView[];
  numbers: Array<{ id: string; name: string; phone: string | null; sandbox: boolean }>;
  brand: string;
  canEdit: boolean;
  suggestedCode: string;
}

async function load(db: Queryable, where = 'true', params: unknown[] = []): Promise<EntryPointView[]> {
  const r = await db.query<{
    id: string; code: string; name: string; kind: EntryKind; message: string; subscribes: boolean; tag: string | null;
    archived_at: Date | null; created_at: Date; account_id: string; account_name: string; phone: string | null; provider: string;
    chats: number; new_contacts: number; opt_ins: number;
  }>(
    `select e.id, e.code, e.name, e.kind, e.message, e.subscribes, e.tag, e.archived_at, e.created_at,
            a.id as account_id, a.display_name as account_name, a.phone_e164 as phone, a.provider::text as provider,
            (select count(*)::int from inbound_messages i where i.payload->>'entry_point' = e.code) as chats,
            (select count(*)::int from inbound_messages i where i.payload->>'entry_point' = e.code and i.payload->>'entry_point_new' = 'true') as new_contacts,
            (select count(*)::int from consent_events c where c.source = 'optin_entry_point' and c.evidence->>'entry_point' = e.code) as opt_ins
       from entry_points e join channel_accounts a on a.id = e.channel_account_id
      where ${where}
      order by e.archived_at nulls first, e.created_at desc`,
    params,
  );
  return r.rows.map((x) => {
    const prefill = prefillText(x.message, x.code);
    return {
      id: x.id, code: x.code, name: x.name, kind: x.kind, message: x.message, subscribes: x.subscribes, tag: x.tag,
      archived: x.archived_at !== null, createdAt: x.created_at,
      number: { id: x.account_id, name: x.account_name, phone: x.phone, sandbox: x.provider === 'sandbox' },
      prefill, link: x.phone ? waMeLink(x.phone, prefill) : null,
      stats: { chats: x.chats, newContacts: x.new_contacts, optIns: x.opt_ins },
    };
  });
}

async function numbers(db: Queryable) {
  const r = await db.query<{ id: string; name: string; phone: string | null; provider: string }>(
    `select id, display_name as name, phone_e164 as phone, provider::text as provider from channel_accounts
      where channel = 'whatsapp' and status = 'active' order by created_at`,
  );
  return r.rows.map((x) => ({ id: x.id, name: x.name, phone: x.phone, sandbox: x.provider === 'sandbox' }));
}

/** Settings → Grow: every link/QR with its counts (anyone who can see settings). */
export async function listEntryPoints(pool: Pool, actor: Actor): Promise<EntryPointsPage> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const items = await load(db);
    const brand = await db.query<{ name: string }>(`select name from workspaces where id = $1`, [actor.workspaceId]);
    let canEdit = true;
    try {
      assertCan(actor.role, 'templates.write');
    } catch {
      canEdit = false;
    }
    return {
      items, numbers: await numbers(db), brand: brand.rows[0]?.name ?? '', canEdit,
      suggestedCode: suggestCode('Link', items.map((i) => i.code)),
    };
  });
}

export async function getEntryPoint(pool: Pool, actor: Actor, id: string): Promise<EntryPointView | null> {
  assertCan(actor.role, 'workspace.settings.read');
  if (!isUuid(id)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => (await load(db, 'e.id = $1', [id]))[0] ?? null);
}

export interface EntryPointForm {
  name: string;
  code?: string;
  kind: string;
  message: string;
  subscribes: boolean;
  tag?: string | null;
  channelAccountId: string;
}

/** Create a link/QR (marketers, admins, owner). The code cannot change later: it may be printed. */
export async function createEntryPoint(pool: Pool, actor: Actor, form: EntryPointForm): Promise<EntryPointView> {
  assertCan(actor.role, 'templates.write');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const taken = (await db.query<{ code: string }>(`select code from entry_points`)).rows.map((r) => r.code);
    const check = validateEntryPoint({ ...form, code: form.code?.trim() || suggestCode(form.name, taken) });
    if (!check.ok) throw new EntryPointError('invalid', check.error);
    const v = check.value;
    if (taken.includes(v.code)) throw new EntryPointError('conflict', `The code ${v.code} is already used. Pick another.`);
    if (!isUuid(form.channelAccountId) || !(await numbers(db)).some((n) => n.id === form.channelAccountId))
      throw new EntryPointError('no_number', 'Connect a WhatsApp number first (Settings → Channels).');
    const r = await db.query<{ id: string }>(
      `insert into entry_points (workspace_id, code, name, kind, channel_account_id, message, subscribes, tag, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
      [actor.workspaceId, v.code, v.name, v.kind, form.channelAccountId, v.message, v.subscribes, v.tag, actor.userId],
    );
    const id = r.rows[0]!.id;
    await audit(db, actor, 'entry_point.created', id, { code: v.code, kind: v.kind, subscribes: v.subscribes });
    return (await load(db, 'e.id = $1', [id]))[0]!;
  });
}

/** Edit the name, message, tag or opt-in setting, or archive/restore. */
export async function updateEntryPoint(
  pool: Pool,
  actor: Actor,
  id: string,
  form: Omit<EntryPointForm, 'code' | 'channelAccountId'> & { archived?: boolean },
): Promise<EntryPointView> {
  assertCan(actor.role, 'templates.write');
  if (!isUuid(id)) throw new EntryPointError('not_found', 'That link no longer exists.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const cur = (await load(db, 'e.id = $1', [id]))[0];
    if (!cur) throw new EntryPointError('not_found', 'That link no longer exists.');
    const check = validateEntryPoint({ ...form, code: cur.code });
    if (!check.ok) throw new EntryPointError('invalid', check.error);
    const v = check.value;
    await db.query(
      `update entry_points set name = $2, kind = $3, message = $4, subscribes = $5, tag = $6,
              archived_at = case when $7::boolean then coalesce(archived_at, now()) else null end, updated_at = now()
        where id = $1`,
      [id, v.name, v.kind, v.message, v.subscribes, v.tag, form.archived === true],
    );
    if (form.archived === true && !cur.archived)
      await db.query(`update website_widgets set enabled = false, updated_at = now() where entry_point_id = $1`, [id]);
    // Short links that open this opt-in link follow the new message (migration 086).
    await refreshOptinShortLinks(db, id);
    await audit(db, actor, form.archived && !cur.archived ? 'entry_point.archived' : 'entry_point.updated', id, {
      code: cur.code, subscribes: v.subscribes,
    });
    return (await load(db, 'e.id = $1', [id]))[0]!;
  });
}

async function audit(db: Queryable, actor: Actor, action: string, targetId: string | null, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'entry_points', $4, $5)`,
    [actor.workspaceId, actor.userId, action, targetId, after],
  );
}

// ---------------------------------------------------------------------------
// Website chat button
// ---------------------------------------------------------------------------

export interface WidgetView extends WidgetSettings {
  token: string | null;
  /** Links the button can open (live ones only). */
  options: Array<{ id: string; name: string; code: string; subscribes: boolean }>;
}

export async function getWidget(pool: Pool, actor: Actor): Promise<WidgetView> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      enabled: boolean; public_token: string; entry_point_id: string | null; greeting: string; button_label: string; color: string;
      position: 'left' | 'right'; popup_enabled: boolean; popup_delay_seconds: number; popup_title: string; popup_text: string;
    }>(`select * from website_widgets limit 1`);
    const o = await db.query<{ id: string; name: string; code: string; subscribes: boolean }>(
      `select id, name, code, subscribes from entry_points where archived_at is null order by created_at desc`,
    );
    const w = r.rows[0];
    if (!w) return { ...DEFAULT_WIDGET, token: null, options: o.rows };
    return {
      enabled: w.enabled, entryPointId: w.entry_point_id, greeting: w.greeting, buttonLabel: w.button_label, color: w.color,
      position: w.position, popupEnabled: w.popup_enabled, popupDelaySeconds: w.popup_delay_seconds, popupTitle: w.popup_title,
      popupText: w.popup_text, token: w.public_token, options: o.rows,
    };
  });
}

export async function saveWidget(pool: Pool, actor: Actor, raw: Partial<Record<keyof WidgetSettings, unknown>>): Promise<WidgetView> {
  assertCan(actor.role, 'templates.write');
  const check = validateWidget(raw);
  if (!check.ok) throw new EntryPointError('invalid', check.error);
  const v = check.value;
  await withWorkspace(pool, ctx(actor), async (db) => {
    if (v.entryPointId) {
      const e = await db.query<{ subscribes: boolean }>(`select subscribes from entry_points where id = $1 and archived_at is null`, [v.entryPointId]);
      if (!e.rowCount) throw new EntryPointError('invalid', 'Choose a link that is not archived.');
      if (v.popupEnabled && !e.rows[0]!.subscribes)
        throw new EntryPointError('invalid', 'The pop-up offers updates, so the button must open a link that subscribes people.');
    } else if (v.popupEnabled) throw new EntryPointError('invalid', 'Choose which link the button opens.');
    await db.query(
      `insert into website_widgets (workspace_id, enabled, public_token, entry_point_id, greeting, button_label, color, position,
                                    popup_enabled, popup_delay_seconds, popup_title, popup_text, updated_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       on conflict (workspace_id) do update set enabled = excluded.enabled, entry_point_id = excluded.entry_point_id,
              greeting = excluded.greeting, button_label = excluded.button_label, color = excluded.color, position = excluded.position,
              popup_enabled = excluded.popup_enabled, popup_delay_seconds = excluded.popup_delay_seconds,
              popup_title = excluded.popup_title, popup_text = excluded.popup_text, updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, v.enabled, newToken(), v.entryPointId, v.greeting, v.buttonLabel, v.color, v.position,
       v.popupEnabled, v.popupDelaySeconds, v.popupTitle, v.popupText, actor.userId],
    );
    await audit(db, actor, 'website_widget.updated', null, { enabled: v.enabled, popup: v.popupEnabled });
  });
  return getWidget(pool, actor);
}

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
function newToken(): string {
  // 62 symbols; rejection sampling keeps every symbol equally likely.
  let out = '';
  while (out.length < 24) for (const b of randomBytes(32)) if (b < 248 && out.length < 24) out += ALNUM[b % 62];
  return out;
}

/** Public settings for the website snippet (ingress; no login). Null when off or unknown. */
export async function widgetConfig(pool: Pool, token: string): Promise<Record<string, unknown> | null> {
  if (!/^[A-Za-z0-9]{24}$/.test(token)) return null;
  const r = await pool.query<{ c: Record<string, unknown> | null }>(`select app.widget_config($1) as c`, [token]);
  return r.rows[0]?.c ?? null;
}

// ---------------------------------------------------------------------------
// Incoming messages
// ---------------------------------------------------------------------------

export interface EntryMatch {
  id: string;
  code: string;
  subscribes: boolean;
  tag: string | null;
}

/** The live entry point a message names with "(ref: CODE)", on the number it arrived at. */
export async function matchEntryPoint(db: Queryable, text: string | null | undefined, channelAccountId: string): Promise<EntryMatch | null> {
  const code = parseEntryRef(text);
  if (!code) return null;
  const r = await db.query<EntryMatch>(
    `select id, code, subscribes, tag from entry_points where code = $1 and channel_account_id = $2 and archived_at is null`,
    [code, channelAccountId],
  );
  return r.rows[0] ?? null;
}

/** Hash the sender's phone ahead of the transaction, only when the message names an entry point. */
export async function prepareEntryContact(
  hasher: IdentityHasher | undefined,
  workspaceId: string,
  msg: { text?: string | null; from: string | null; profileName?: string | null },
): Promise<Extract<PreparedContact, { ok: true }> | null> {
  if (!hasher || !msg.from || !parseEntryRef(msg.text)) return null;
  const p = await prepareContact(hasher, workspaceId, {
    phone: msg.from,
    firstName: msg.profileName?.split(/\s+/)[0] ?? null,
    lastName: msg.profileName?.split(/\s+/).slice(1).join(' ') || null,
    source: 'whatsapp_entry_point',
  });
  return p.ok ? p : null;
}

export interface EntryOutcome {
  code: string;
  contactId: string | null;
  created: boolean;
  optedIn: boolean;
}

/**
 * Apply an entry point to a received message, inside the inbound transaction: create the
 * contact (when the phone was prepared), add the tag, and for a subscribing entry point record
 * a WhatsApp marketing opt-in, but only when the customer's own message asks for it.
 */
export async function applyEntryPoint(
  db: Queryable,
  workspaceId: string,
  m: {
    match: EntryMatch;
    contactId: string | null;
    prepared: Extract<PreparedContact, { ok: true }> | null;
    inboundId: string;
    providerMessageId: string;
    text: string;
    receivedAt: Date;
  },
): Promise<EntryOutcome> {
  let contactId = m.contactId;
  let created = false;
  if (!contactId && m.prepared) {
    const up = await upsertPrepared(db, workspaceId, {
      ...m.prepared,
      input: { ...m.prepared.input, tags: m.match.tag ? [m.match.tag] : [] },
    });
    contactId = up.contactId;
    created = up.created;
  } else if (contactId && m.match.tag) {
    await db.query(
      `update contacts set tags = (select array(select distinct unnest(tags || array[$2::text]))), updated_at = now() where id = $1`,
      [contactId, m.match.tag],
    );
  }
  let optedIn = false;
  if (contactId && m.match.subscribes && isExplicitOptIn(m.text)) {
    const cur = await db.query<{ status: string }>(
      `select status::text from consents where contact_id = $1 and channel = 'whatsapp' and purpose = 'marketing'`,
      [contactId],
    );
    if (cur.rows[0]?.status !== 'granted') {
      const notice = await db.query<{ version: number }>(
        `select version from consent_notices where channel = 'whatsapp' and purpose = 'marketing' and language = 'en'
            and published_at is not null and retired_at is null`,
      );
      await db.query(
        `insert into consent_events (workspace_id, contact_id, channel, purpose, action, notice_version, source, actor_type, actor_id, evidence, occurred_at)
         values ($1, $2, 'whatsapp', 'marketing', 'grant', $3, 'optin_entry_point', 'contact', $2, $4, $5)`,
        [
          workspaceId, contactId, notice.rows[0] ? String(notice.rows[0].version) : 'entry_point_message',
          { entry_point: m.match.code, entry_point_id: m.match.id, inbound_message_id: m.inboundId, provider_message_id: m.providerMessageId, text: m.text.slice(0, 500) },
          m.receivedAt,
        ],
      );
      optedIn = true;
    }
  }
  if (contactId)
    await db.query(`update inbound_messages set contact_id = coalesce(contact_id, $2) where id = $1`, [m.inboundId, contactId]);
  await db.query(
    `update inbound_messages set payload = payload || jsonb_build_object('entry_point', $2::text, 'entry_point_new', $3::boolean) where id = $1`,
    [m.inboundId, m.match.code, created],
  );
  return { code: m.match.code, contactId, created, optedIn };
}

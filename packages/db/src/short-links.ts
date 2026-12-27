import { createHash } from 'node:crypto';
import {
  assertCan,
  can,
  newAutoSlug,
  prefillText,
  sniffMime,
  validateShortLink,
  waMeLink,
  type ShortLinkKind,
  type ShortLinkUtm,
  type WorkspaceRole,
} from '@nudgely/core';
import { withRole, withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Custom short links and QR poster settings (migration 086). Rules live in
 * packages/core/src/short-links.ts; the redirect is app.follow_custom_link (ingress).
 */

export class ShortLinkError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'conflict',
    message: string,
  ) {
    super(message);
    this.name = 'ShortLinkError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({
  workspaceId: a.workspaceId,
  userId: a.userId,
  actorType: 'user' as const,
});
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** Who may see links and their counts, and who may change them (opt-in tools use the same). */
const READ = 'workspace.settings.read' as const;
const WRITE = 'templates.write' as const;

export interface ShortLinkView {
  id: string;
  slug: string;
  customSlug: boolean;
  name: string;
  kind: ShortLinkKind;
  targetUrl: string;
  waText: string | null;
  channelAccountId: string | null;
  entryPointId: string | null;
  utm: ShortLinkUtm;
  destination: string;
  expiresAt: Date | null;
  paused: boolean;
  expired: boolean;
  clicks: number;
  lastClickedAt: Date | null;
  createdAt: Date;
}

interface Row {
  id: string;
  slug: string;
  custom_slug: boolean;
  name: string;
  kind: ShortLinkKind;
  target_url: string;
  wa_text: string | null;
  channel_account_id: string | null;
  entry_point_id: string | null;
  utm: ShortLinkUtm;
  destination_url: string;
  expires_at: Date | null;
  paused_at: Date | null;
  click_count: number;
  last_clicked_at: Date | null;
  created_at: Date;
}

const view = (r: Row): ShortLinkView => ({
  id: r.id,
  slug: r.slug,
  customSlug: r.custom_slug,
  name: r.name,
  kind: r.kind,
  targetUrl: r.target_url,
  waText: r.wa_text,
  channelAccountId: r.channel_account_id,
  entryPointId: r.entry_point_id,
  utm: r.utm ?? {},
  destination: r.destination_url,
  expiresAt: r.expires_at,
  paused: r.paused_at !== null,
  expired: r.expires_at !== null && r.expires_at.getTime() <= Date.now(),
  clicks: r.click_count,
  lastClickedAt: r.last_clicked_at,
  createdAt: r.created_at,
});

async function load(db: Queryable, where = 'true', params: unknown[] = []): Promise<ShortLinkView[]> {
  const r = await db.query<Row>(
    `select id, slug, custom_slug, name, kind, target_url, wa_text, channel_account_id, entry_point_id, utm,
            destination_url, expires_at, paused_at, click_count, last_clicked_at, created_at
       from custom_links where deleted_at is null and ${where}
      order by created_at desc`,
    params,
  );
  return r.rows.map(view);
}

interface NumberOption {
  id: string;
  name: string;
  phone: string;
}
interface OptinOption {
  id: string;
  name: string;
  code: string;
  link: string;
}

async function numbers(db: Queryable): Promise<NumberOption[]> {
  const r = await db.query<NumberOption>(
    `select id, display_name as name, phone_e164 as phone from channel_accounts
      where channel = 'whatsapp' and status = 'active' and phone_e164 is not null order by created_at`,
  );
  return r.rows;
}

async function optins(db: Queryable, id?: string): Promise<OptinOption[]> {
  const r = await db.query<{ id: string; name: string; code: string; message: string; phone: string }>(
    `select e.id, e.name, e.code, e.message, a.phone_e164 as phone
       from entry_points e join channel_accounts a on a.id = e.channel_account_id
      where e.archived_at is null and a.phone_e164 is not null ${id ? 'and e.id = $1' : ''}
      order by e.created_at desc`,
    id ? [id] : [],
  );
  return r.rows.map((x) => ({
    id: x.id,
    name: x.name,
    code: x.code,
    link: waMeLink(x.phone, prefillText(x.message, x.code)),
  }));
}

export interface ShortLinksPage {
  items: ShortLinkView[];
  numbers: NumberOption[];
  optins: OptinOption[];
  canEdit: boolean;
}

/** Growth → Short links: every live link with its click count. */
export async function listShortLinks(pool: Pool, actor: Actor): Promise<ShortLinksPage> {
  assertCan(actor.role, READ);
  return withWorkspace(pool, ctx(actor), async (db) => ({
    items: await load(db),
    numbers: await numbers(db),
    optins: await optins(db),
    canEdit: can(actor.role, WRITE),
  }));
}

export async function getShortLink(
  pool: Pool,
  actor: Actor,
  id: string,
): Promise<ShortLinkView | null> {
  assertCan(actor.role, READ);
  if (!isUuid(id)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => (await load(db, 'id = $1', [id]))[0] ?? null);
}

export interface ShortLinkStats {
  /** People (bots and link previews left out). */
  total: number;
  /** Distinct visitors per day, added up over the days. */
  unique: number;
  bots: number;
  /** Last `days` days in India time, oldest first, every day present. */
  byDay: Array<{ day: string; clicks: number; unique: number }>;
  /** By ?src= label; null = the plain link. */
  bySource: Array<{ source: string | null; clicks: number }>;
}

export async function shortLinkStats(
  pool: Pool,
  actor: Actor,
  id: string,
  days = 30,
): Promise<ShortLinkStats | null> {
  assertCan(actor.role, READ);
  if (!isUuid(id)) return null;
  const span = Math.min(Math.max(Math.trunc(days), 1), 366);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const exists = await db.query(`select 1 from custom_links where id = $1 and deleted_at is null`, [id]);
    if (!exists.rowCount) return null;
    // Unique: one per visitor per day; a visit without a visitor key counts on its own.
    const t = await db.query<{ total: number; uniq: number; bots: number }>(
      `select count(*) filter (where not bot_suspected)::int as total,
              count(distinct ((occurred_at at time zone 'Asia/Kolkata')::date::text || ':' || coalesce(visitor, id::text)))
                filter (where not bot_suspected)::int as uniq,
              count(*) filter (where bot_suspected)::int as bots
         from custom_link_clicks where link_id = $1`,
      [id],
    );
    const d = await db.query<{ day: string; clicks: number; uniq: number }>(
      `with days as (
         select generate_series((now() at time zone 'Asia/Kolkata')::date - ($2::int - 1),
                                (now() at time zone 'Asia/Kolkata')::date, interval '1 day')::date as day)
       select to_char(days.day, 'YYYY-MM-DD') as day,
              count(c.id)::int as clicks,
              count(distinct coalesce(c.visitor, c.id::text))::int as uniq
         from days left join custom_link_clicks c
           on c.link_id = $1 and not c.bot_suspected and (c.occurred_at at time zone 'Asia/Kolkata')::date = days.day
        group by days.day order by days.day`,
      [id, span],
    );
    const s = await db.query<{ source: string | null; clicks: number }>(
      `select source, count(*)::int as clicks from custom_link_clicks
        where link_id = $1 and not bot_suspected group by source order by clicks desc, source nulls first`,
      [id],
    );
    const row = t.rows[0]!;
    return {
      total: row.total,
      unique: row.uniq,
      bots: row.bots,
      byDay: d.rows.map((x) => ({ day: x.day, clicks: x.clicks, unique: x.uniq })),
      bySource: s.rows,
    };
  });
}

export interface ShortLinkForm {
  name: string;
  kind: string;
  url?: string;
  channelAccountId?: string | null;
  waText?: string | null;
  entryPointId?: string | null;
  slug?: string | null;
  utm?: Partial<Record<keyof ShortLinkUtm, string>>;
  expiresAt?: string | Date | null;
}

export interface ShortLinkOptions {
  /** The link domain's host (go.nudgely.app): a link may not point back at it. */
  linkHost?: string;
}

/** Checks the form against the brand's numbers and opt-in links; returns what to store. */
async function prepare(db: Queryable, form: ShortLinkForm, opts: ShortLinkOptions) {
  const nums = await numbers(db);
  let phone: string | null = null;
  let channelAccountId: string | null = null;
  let entryPointId: string | null = null;
  let optinLink: string | null = null;
  if (form.kind === 'whatsapp') {
    const n = nums.find((x) => x.id === form.channelAccountId) ?? (form.channelAccountId ? undefined : nums[0]);
    if (!n) throw new ShortLinkError('invalid', 'Choose one of your connected WhatsApp numbers.');
    phone = n.phone;
    channelAccountId = n.id;
  } else if (form.kind === 'optin') {
    const o = isUuid(form.entryPointId) ? (await optins(db, form.entryPointId))[0] : undefined;
    if (!o) throw new ShortLinkError('invalid', 'Choose an opt-in link that is not archived.');
    entryPointId = o.id;
    optinLink = o.link;
  }
  const check = validateShortLink(
    {
      name: form.name,
      kind: form.kind,
      url: form.url,
      phone,
      waText: form.waText,
      optinLink,
      slug: form.slug,
      utm: form.utm,
      expiresAt: form.expiresAt,
    },
    { linkHost: opts.linkHost, brandPhones: nums.map((n) => n.phone) },
  );
  if (!check.ok) throw new ShortLinkError('invalid', check.error);
  return { v: check.value, channelAccountId, entryPointId };
}

/** Create a short link (marketers, admins, owner). The ending cannot change later: it may be printed. */
export async function createShortLink(
  pool: Pool,
  actor: Actor,
  form: ShortLinkForm,
  opts: ShortLinkOptions = {},
): Promise<ShortLinkView> {
  assertCan(actor.role, WRITE);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const { v, channelAccountId, entryPointId } = await prepare(db, form, opts);
    let id: string | null = null;
    let slug = v.slug;
    // ON CONFLICT DO NOTHING also covers endings taken by other brands, which RLS hides.
    for (let attempt = 0; attempt < 5 && !id; attempt++) {
      slug = v.slug ?? newAutoSlug();
      const r = await db.query<{ id: string }>(
        `insert into custom_links (workspace_id, slug, custom_slug, name, kind, target_url, channel_account_id, wa_text,
                                   entry_point_id, utm, destination_url, expires_at, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         on conflict (domain, slug) do nothing returning id`,
        [actor.workspaceId, slug, v.slug !== null, v.name, v.kind, v.targetUrl, channelAccountId, v.waText,
         entryPointId, v.utm, v.destination, v.expiresAt, actor.userId],
      );
      id = r.rows[0]?.id ?? null;
      if (!id && v.slug) throw new ShortLinkError('conflict', `The ending /${v.slug} is already taken. Pick another.`);
    }
    if (!id) throw new ShortLinkError('conflict', 'Could not find a free short link. Try again.');
    await audit(db, actor, 'short_link.created', id, { slug, kind: v.kind, destination: v.destination });
    return (await load(db, 'id = $1', [id]))[0]!;
  });
}

/** Change the name, destination, UTMs or expiry. The ending stays. */
export async function updateShortLink(
  pool: Pool,
  actor: Actor,
  id: string,
  form: Omit<ShortLinkForm, 'slug'>,
  opts: ShortLinkOptions = {},
): Promise<ShortLinkView> {
  assertCan(actor.role, WRITE);
  if (!isUuid(id)) throw new ShortLinkError('not_found', 'That link no longer exists.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const cur = (await load(db, 'id = $1', [id]))[0];
    if (!cur) throw new ShortLinkError('not_found', 'That link no longer exists.');
    const { v, channelAccountId, entryPointId } = await prepare(db, { ...form, slug: null }, opts);
    await db.query(
      `update custom_links set name = $2, kind = $3, target_url = $4, channel_account_id = $5, wa_text = $6,
              entry_point_id = $7, utm = $8, destination_url = $9, expires_at = $10, updated_at = now()
        where id = $1`,
      [id, v.name, v.kind, v.targetUrl, channelAccountId, v.waText, entryPointId, v.utm, v.destination, v.expiresAt],
    );
    await audit(db, actor, 'short_link.updated', id, { slug: cur.slug, destination: v.destination }, {
      destination: cur.destination,
    });
    return (await load(db, 'id = $1', [id]))[0]!;
  });
}

/** Pause (the link shows "no longer available") or resume. */
export async function setShortLinkPaused(
  pool: Pool,
  actor: Actor,
  id: string,
  paused: boolean,
): Promise<ShortLinkView> {
  assertCan(actor.role, WRITE);
  if (!isUuid(id)) throw new ShortLinkError('not_found', 'That link no longer exists.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ slug: string }>(
      `update custom_links set paused_at = case when $2::boolean then coalesce(paused_at, now()) end, updated_at = now()
        where id = $1 and deleted_at is null returning slug`,
      [id, paused],
    );
    if (!r.rowCount) throw new ShortLinkError('not_found', 'That link no longer exists.');
    await audit(db, actor, paused ? 'short_link.paused' : 'short_link.resumed', id, { slug: r.rows[0]!.slug });
    return (await load(db, 'id = $1', [id]))[0]!;
  });
}

/**
 * Delete a link. It stops working at once and disappears from the list; the ending stays
 * reserved for this brand, so a printed poster can never open someone else's page.
 */
export async function deleteShortLink(pool: Pool, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, WRITE);
  if (!isUuid(id)) throw new ShortLinkError('not_found', 'That link no longer exists.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ slug: string; destination_url: string }>(
      `update custom_links set deleted_at = now(), updated_at = now() where id = $1 and deleted_at is null
       returning slug, destination_url`,
      [id],
    );
    if (!r.rowCount) throw new ShortLinkError('not_found', 'That link no longer exists.');
    await audit(db, actor, 'short_link.deleted', id, { slug: r.rows[0]!.slug }, {
      destination: r.rows[0]!.destination_url,
    });
  });
}

/**
 * After an opt-in link's message changes, short links that open it follow the new text.
 * Runs inside the caller's transaction (updateEntryPoint).
 */
export async function refreshOptinShortLinks(db: Queryable, entryPointId: string): Promise<void> {
  const o = (await optins(db, entryPointId))[0];
  if (!o) return;
  await db.query(
    `update custom_links set target_url = $2, destination_url = $2, updated_at = now()
      where entry_point_id = $1 and kind = 'optin' and deleted_at is null and target_url <> $2`,
    [entryPointId, o.link],
  );
}

async function audit(
  db: Queryable,
  actor: Actor,
  action: string,
  targetId: string | null,
  after: Record<string, unknown>,
  before: Record<string, unknown> | null = null,
) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, before, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'custom_links', $4, $5, $6)`,
    [actor.workspaceId, actor.userId, action, targetId, before, after],
  );
}

// ---------------------------------------------------------------------------
// Poster settings: logo, colour, default texts
// ---------------------------------------------------------------------------

export const POSTER_LOGO_MAX_BYTES = 1024 * 1024;
export const POSTER_DEFAULTS = {
  color: '#1f9d55',
  headline: 'Chat with us on WhatsApp',
  subtext: 'Scan to chat with us on WhatsApp',
} as const;

export interface PosterKit {
  color: string;
  headline: string;
  subtext: string;
  brand: string;
  hasLogo: boolean;
  logoSha256: string | null;
}

export async function getPosterKit(pool: Pool, actor: Actor): Promise<PosterKit> {
  assertCan(actor.role, READ);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      name: string; color: string | null; headline: string | null; subtext: string | null; has_logo: boolean | null;
      logo_sha256: string | null;
    }>(
      `select w.name, k.color, k.headline, k.subtext, k.logo is not null as has_logo, k.logo_sha256
         from workspaces w left join poster_brand_kits k on k.workspace_id = w.id where w.id = $1`,
      [actor.workspaceId],
    );
    const x = r.rows[0];
    return {
      color: x?.color ?? POSTER_DEFAULTS.color,
      headline: x?.headline ?? POSTER_DEFAULTS.headline,
      subtext: x?.subtext ?? POSTER_DEFAULTS.subtext,
      brand: x?.name ?? '',
      hasLogo: x?.has_logo === true,
      logoSha256: x?.logo_sha256 ?? null,
    };
  });
}

/** The stored logo (always a PNG), for drawing posters. */
export async function getPosterLogo(
  pool: Pool,
  actor: Actor,
): Promise<{ png: Uint8Array; width: number; height: number } | null> {
  assertCan(actor.role, READ);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ logo: Buffer; logo_width: number; logo_height: number }>(
      `select logo, logo_width, logo_height from poster_brand_kits where logo is not null`,
    );
    const x = r.rows[0];
    return x ? { png: new Uint8Array(x.logo), width: x.logo_width, height: x.logo_height } : null;
  });
}

/** Poster text may use characters the print fonts have (Latin-1 and common punctuation). */
export const POSTER_TEXT_RE = /^[\x20-\x7e\u00a0-\u00ff\u2018\u2019\u201c\u201d\u2013\u2014\u2022\u2026\u20ac\u2122]*$/;

export async function savePosterKit(
  pool: Pool,
  actor: Actor,
  form: { color: string; headline: string; subtext: string },
): Promise<PosterKit> {
  assertCan(actor.role, WRITE);
  const color = form.color.trim().toLowerCase();
  const headline = form.headline.trim();
  const subtext = form.subtext.trim();
  if (!/^#[0-9a-f]{6}$/.test(color)) throw new ShortLinkError('invalid', 'Pick a colour like #1f9d55.');
  if (!headline || headline.length > 60) throw new ShortLinkError('invalid', 'The headline must be 1 to 60 characters.');
  if (subtext.length > 120) throw new ShortLinkError('invalid', 'Keep the short text under 120 characters.');
  if (!POSTER_TEXT_RE.test(headline) || !POSTER_TEXT_RE.test(subtext))
    throw new ShortLinkError('invalid', 'Posters can print English letters, digits and common punctuation only for now.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `insert into poster_brand_kits (workspace_id, color, headline, subtext, updated_by) values ($1, $2, $3, $4, $5)
       on conflict (workspace_id) do update set color = excluded.color, headline = excluded.headline,
              subtext = excluded.subtext, updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, color, headline, subtext, actor.userId],
    );
    await auditKit(db, actor, 'poster_kit.updated', { color });
  });
  return getPosterKit(pool, actor);
}

/**
 * Store the poster logo. The caller has already re-encoded the upload as a PNG (apps/web
 * lib/posters.ts); this checks the bytes again. null removes the logo.
 */
export async function setPosterLogo(
  pool: Pool,
  actor: Actor,
  logo: { png: Uint8Array; width: number; height: number } | null,
): Promise<void> {
  assertCan(actor.role, WRITE);
  if (logo) {
    if (sniffMime(logo.png) !== 'image/png') throw new ShortLinkError('invalid', 'The logo must be a PNG.');
    if (logo.png.byteLength > POSTER_LOGO_MAX_BYTES) throw new ShortLinkError('invalid', 'The logo is too large.');
    const ok = (n: number) => Number.isInteger(n) && n >= 1 && n <= 4096;
    if (!ok(logo.width) || !ok(logo.height)) throw new ShortLinkError('invalid', 'The logo size is not valid.');
  }
  const sha = logo ? createHash('sha256').update(logo.png).digest('hex') : null;
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `insert into poster_brand_kits (workspace_id, logo, logo_width, logo_height, logo_sha256, updated_by)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (workspace_id) do update set logo = excluded.logo, logo_width = excluded.logo_width,
              logo_height = excluded.logo_height, logo_sha256 = excluded.logo_sha256,
              updated_by = excluded.updated_by, updated_at = now()`,
      [actor.workspaceId, logo ? Buffer.from(logo.png) : null, logo?.width ?? null, logo?.height ?? null, sha, actor.userId],
    );
    await auditKit(db, actor, logo ? 'poster_kit.logo_set' : 'poster_kit.logo_removed', { sha256: sha });
  });
}

async function auditKit(db: Queryable, actor: Actor, action: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'poster_brand_kits', $4)`,
    [actor.workspaceId, actor.userId, action, after],
  );
}

// ---------------------------------------------------------------------------
// The redirect (ingress)
// ---------------------------------------------------------------------------

/** Resolves a short link through app.follow_custom_link, which also records the visit. */
export async function followCustomLink(
  pool: Pool,
  slug: string,
  source: string | null,
  bot: boolean,
  visitor: string | null,
): Promise<string | null> {
  return withRole(pool, 'app_ingress', async (db) => {
    const r = await db.query<{ url: string | null }>(
      'select app.follow_custom_link($1, $2, $3, $4) as url',
      [slug, source, bot, visitor],
    );
    return r.rows[0]?.url ?? null;
  });
}

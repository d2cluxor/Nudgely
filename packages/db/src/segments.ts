import {
  assertCan,
  can,
  isGroup,
  maskEmail,
  maskPhone,
  parseSegmentDefinition,
  type CompareOp,
  type SegmentGroup,
  type SegmentRule,
  type WorkspaceRole,
} from '@nudgely/core';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Segments (FR-SEG-001/002/003/007). Rule trees compile to a parameterised WHERE clause over
 * `contacts c`; values are always bound parameters and field names come from a fixed map.
 * Dynamic segments are recomputed on save, on "Refresh now" and by the worker every
 * `refresh_minutes` (refreshSegmentAsSystem); static segments are a snapshot taken at creation.
 */
export class SegmentError extends Error {
  constructor(
    public readonly code: 'invalid' | 'name_taken' | 'not_found' | 'in_use' | 'static_frozen',
    message: string,
  ) {
    super(message);
    this.name = 'SegmentError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

// ---------------------------------------------------------------------------
// Compiler
// ---------------------------------------------------------------------------
const CMP: Record<CompareOp, string> = { gt: '>', gte: '>=', lt: '<', lte: '<=', eq: '=' };
const ORDER_COUNTS: Record<string, string> = {
  cod_orders: `o.payment_method = 'cod'`,
  cod_cancelled: `o.cod_status = 'cancelled'`,
  cod_unconfirmed: `o.cod_status = 'unconfirmed_timeout'`,
  prepaid_orders: `o.payment_method = 'prepaid'`,
};

/** Compiles a validated rule tree. `params` is appended to; placeholders continue from its length. */
export function compileSegment(g: SegmentGroup, params: unknown[]): string {
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  const rule = (r: SegmentRule): string => {
    switch (r.field) {
      case 'consent': {
        const sql =
          r.value === 'unknown'
            ? `not exists (select 1 from consents k where k.contact_id = c.id and k.channel = ${p(r.channel)}::channel_type and k.purpose = ${p(r.purpose)}::consent_purpose)`
            : `exists (select 1 from consents k where k.contact_id = c.id and k.channel = ${p(r.channel)}::channel_type and k.purpose = ${p(r.purpose)}::consent_purpose and k.status = ${p(r.value)}::consent_status)`;
        return r.op === 'is' ? sql : `not (${sql})`;
      }
      case 'tag':
        return `${r.op === 'has' ? '' : 'not '}(${p(r.value)}::text = any(c.tags))`;
      case 'source':
        return r.op === 'is' ? `c.source = ${p(r.value)}` : `c.source is distinct from ${p(r.value)}`;
      case 'city':
        return r.op === 'is' ? `lower(c.city) = lower(${p(r.value)})` : `lower(c.city) is distinct from lower(${p(r.value)})`;
      case 'rfm_segment':
        return r.op === 'is' ? `c.rfm_segment = ${p(r.value)}` : `c.rfm_segment is distinct from ${p(r.value)}`;
      case 'churn_risk':
        return r.op === 'is' ? `c.churn_risk = ${p(r.value)}` : `c.churn_risk is distinct from ${p(r.value)}`;
      case 'block_risk':
        // Not scored yet (no marketing history) counts as low.
        return `coalesce(c.block_risk_level, 'low') ${r.op === 'is' ? '=' : '<>'} ${p(r.value)}`;
      case 'predicted_value':
        return `c.predicted_value ${CMP[r.op]} ${p(r.value)}::numeric`;
      case 'next_order_on':
        // Overdue (date passed, still likely to buy) counts as due: the date stays put between orders.
        return `c.next_order_on <= (now() at time zone 'Asia/Kolkata')::date + ${p(r.value)}::int`;
      case 'has_phone':
        return `(c.phone_e164 is not null) = ${p(r.value)}::boolean`;
      case 'has_email':
        return `(c.email is not null) = ${p(r.value)}::boolean`;
      case 'created_at':
      case 'last_order_at':
      case 'first_order_at': {
        const col = `c.${r.field}`;
        if (r.op === 'never') return `${col} is null`;
        return r.op === 'within_days'
          ? `${col} >= now() - make_interval(days => ${p(r.value)}::int)`
          : `${col} < now() - make_interval(days => ${p(r.value)}::int)`;
      }
      case 'total_orders':
        return `c.total_orders ${CMP[r.op]} ${p(r.value)}::int`;
      case 'total_spent':
        return `c.total_spent ${CMP[r.op]} ${p(r.value)}::numeric`;
      default:
        return `(select count(*) from orders o where o.contact_id = c.id and not o.is_test and ${ORDER_COUNTS[r.field]}) ${CMP[r.op]} ${p(r.value)}::int`;
    }
  };
  const group = (x: SegmentGroup): string => {
    if (!x.rules.length) return 'true';
    const parts = x.rules.map((r) => (isGroup(r) ? `(${group(r)})` : `(${rule(r)})`));
    return parts.join(x.match === 'all' ? ' and ' : ' or ');
  };
  return group(g);
}

const BASE = 'c.deleted_at is null and c.pseudonymised_at is null';
/** Live contacts only (not deleted or pseudonymised); for queries over `contacts c`. */
export const LIVE_CONTACT = BASE;

/**
 * SQL condition over `contacts c` for a segment's audience, run inside the caller's
 * withWorkspace transaction: dynamic segments use their rules live, static ones their stored
 * members. Null if the segment is missing or archived.
 */
export async function segmentAudienceWhere(
  db: Queryable,
  segmentId: string,
  params: unknown[],
): Promise<{ where: string; kind: 'dynamic' | 'static' } | null> {
  if (!isUuid(segmentId)) return null;
  const r = await db.query<{ kind: 'dynamic' | 'static'; definition: SegmentGroup }>(
    `select kind::text as kind, definition from segments where id = $1 and archived_at is null`,
    [segmentId],
  );
  const s = r.rows[0];
  if (!s) return null;
  if (s.kind === 'dynamic') return { where: compileSegment(s.definition, params), kind: 'dynamic' };
  params.push(segmentId);
  return { where: `c.id in (select sm.contact_id from segment_members sm where sm.segment_id = $${params.length})`, kind: 'static' };
}

// ---------------------------------------------------------------------------
// Counts (FR-SEG-003): total and sendable per channel with exclusion reasons
// ---------------------------------------------------------------------------
export interface ChannelReach {
  sendable: number;
  noAddress: number;
  notOptedIn: number;
  suppressed: number;
}
export interface SegmentCounts {
  total: number;
  whatsapp: ChannelReach;
  email: ChannelReach;
}

export async function countWhere(db: Queryable, where: string, params: unknown[]): Promise<SegmentCounts> {
  const r = await db.query<Record<string, string>>(
    `with m as (select c.id, c.phone_e164, lower(c.email::text) as email from contacts c where ${BASE} and (${where})),
     sup as (
       select i.contact_id, i.type, i.value from contact_identities i
         join suppression_list s on s.address_hmac = i.value_hmac
          and s.channel = case i.type when 'phone' then 'whatsapp'::channel_type else 'email'::channel_type end
          and (s.expires_at is null or s.expires_at > now())
        where i.type in ('phone', 'email')),
     x as (
       select m.phone_e164, m.email, wa.status::text as wa, em.status::text as em,
              (ws.contact_id is not null) as wa_sup, (es.contact_id is not null) as em_sup
         from m
         left join consents wa on wa.contact_id = m.id and wa.channel = 'whatsapp' and wa.purpose = 'marketing'
         left join consents em on em.contact_id = m.id and em.channel = 'email' and em.purpose = 'marketing'
         left join (select distinct contact_id, value from sup where type = 'phone') ws on ws.contact_id = m.id and ws.value = m.phone_e164
         left join (select distinct contact_id, value from sup where type = 'email') es on es.contact_id = m.id and es.value = m.email)
     select count(*) as total,
            count(*) filter (where phone_e164 is null) as wa_no_address,
            count(*) filter (where phone_e164 is not null and wa_sup) as wa_suppressed,
            count(*) filter (where phone_e164 is not null and not wa_sup and wa is distinct from 'granted') as wa_not_opted_in,
            count(*) filter (where phone_e164 is not null and not wa_sup and wa = 'granted') as wa_sendable,
            count(*) filter (where email is null) as em_no_address,
            count(*) filter (where email is not null and em_sup) as em_suppressed,
            count(*) filter (where email is not null and not em_sup and em is distinct from 'granted') as em_not_opted_in,
            count(*) filter (where email is not null and not em_sup and em = 'granted') as em_sendable
       from x`,
    params,
  );
  const n = (k: string) => Number(r.rows[0]?.[k] ?? 0);
  return {
    total: n('total'),
    whatsapp: { sendable: n('wa_sendable'), noAddress: n('wa_no_address'), notOptedIn: n('wa_not_opted_in'), suppressed: n('wa_suppressed') },
    email: { sendable: n('em_sendable'), noAddress: n('em_no_address'), notOptedIn: n('em_not_opted_in'), suppressed: n('em_suppressed') },
  };
}

export interface SegmentSampleRow {
  id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
}

async function sampleWhere(db: Queryable, where: string, params: unknown[], role: WorkspaceRole, limit: number, offset = 0): Promise<SegmentSampleRow[]> {
  const masked = !can(role, 'contacts.read_pii');
  const r = await db.query<{ id: string; first_name: string | null; last_name: string | null; phone_e164: string | null; email: string | null }>(
    `select c.id, c.first_name, c.last_name, c.phone_e164, c.email::text from contacts c
      where ${BASE} and (${where}) order by c.created_at desc, c.id desc limit ${limit} offset ${offset}`,
    params,
  );
  return r.rows.map((x) => ({
    id: x.id,
    name: [x.first_name, x.last_name].filter(Boolean).join(' ') || null,
    phone: x.phone_e164 && masked ? maskPhone(x.phone_e164) : x.phone_e164,
    email: x.email && masked ? maskEmail(x.email) : x.email,
  }));
}

function validDefinition(input: unknown): SegmentGroup {
  const parsed = parseSegmentDefinition(input);
  if (!parsed.ok) throw new SegmentError('invalid', parsed.error);
  return parsed.value;
}

/** Live preview while building (no writes). */
export async function previewSegment(pool: Pool, actor: Actor, definition: unknown): Promise<{ counts: SegmentCounts; sample: SegmentSampleRow[] }> {
  assertCan(actor.role, 'segments.read');
  const def = validDefinition(definition);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const params: unknown[] = [];
    const where = compileSegment(def, params);
    const [counts, sample] = await Promise.all([countWhere(db, where, params), sampleWhere(db, where, params, actor.role, 5)]);
    return { counts, sample };
  });
}

// ---------------------------------------------------------------------------
// CRUD + membership
// ---------------------------------------------------------------------------
async function recompute(db: Queryable, workspaceId: string, segmentId: string, def: SegmentGroup): Promise<number> {
  const params: unknown[] = [workspaceId, segmentId];
  const where = compileSegment(def, params);
  await db.query(
    `delete from segment_members sm where sm.segment_id = $2 and sm.workspace_id = $1
       and not exists (select 1 from contacts c where c.id = sm.contact_id and ${BASE} and (${where}))`,
    params,
  );
  await db.query(
    `insert into segment_members (workspace_id, segment_id, contact_id)
     select $1, $2, c.id from contacts c where ${BASE} and (${where})
     on conflict do nothing`,
    params,
  );
  const n = await db.query<{ n: string }>('select count(*) as n from segment_members where segment_id = $1', [segmentId]);
  const count = Number(n.rows[0]!.n);
  await db.query('update segments set member_count = $2, last_computed_at = now(), updated_at = now() where id = $1', [segmentId, count]);
  return count;
}

function cleanName(name: string): string {
  const n = name.trim().replace(/\s+/g, ' ');
  if (!n || n.length > 100) throw new SegmentError('invalid', 'Give the segment a name (up to 100 characters).');
  return n;
}

async function rethrowName<T>(fn: () => Promise<T>, name: string): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw new SegmentError('name_taken', `A segment called “${name}” already exists.`);
    throw err;
  }
}

export async function createSegment(
  pool: Pool,
  actor: Actor,
  input: { name: string; description?: string; kind: 'dynamic' | 'static'; definition: unknown },
): Promise<{ id: string; memberCount: number }> {
  assertCan(actor.role, 'segments.write');
  const name = cleanName(input.name);
  const def = validDefinition(input.definition);
  if (!def.rules.length) throw new SegmentError('invalid', 'Add at least one rule.');
  if (input.kind !== 'dynamic' && input.kind !== 'static') throw new SegmentError('invalid', 'Choose dynamic or static.');
  return rethrowName(
    () =>
      withWorkspace(pool, ctx(actor), async (db) => {
        const r = await db.query<{ id: string }>(
          `insert into segments (workspace_id, name, description, kind, definition, created_by) values ($1, $2, $3, $4, $5, $6) returning id`,
          [actor.workspaceId, name, input.description?.trim().slice(0, 500) || null, input.kind, def, actor.userId],
        );
        const id = r.rows[0]!.id;
        const memberCount = await recompute(db, actor.workspaceId, id, def);
        await audit(db, actor, 'segment.created', id, { name, kind: input.kind, members: memberCount });
        return { id, memberCount };
      }),
    name,
  );
}

export async function updateSegment(
  pool: Pool,
  actor: Actor,
  id: string,
  input: { name: string; description?: string; definition?: unknown },
): Promise<{ memberCount: number }> {
  assertCan(actor.role, 'segments.write');
  if (!isUuid(id)) throw new SegmentError('not_found', 'Segment not found.');
  const name = cleanName(input.name);
  return rethrowName(
    () =>
      withWorkspace(pool, ctx(actor), async (db) => {
        const cur = await db.query<{ kind: string; name: string; definition: SegmentGroup; member_count: number }>(
          `select kind::text, name, definition, member_count from segments where id = $1 and archived_at is null for update`,
          [id],
        );
        const s = cur.rows[0];
        if (!s) throw new SegmentError('not_found', 'Segment not found.');
        let def = s.definition;
        if (input.definition !== undefined) {
          const next = validDefinition(input.definition);
          if (s.kind === 'static' && JSON.stringify(next) !== JSON.stringify(s.definition)) {
            throw new SegmentError('static_frozen', 'A static segment is a snapshot; its rules cannot change. Create a new segment instead.');
          }
          if (!next.rules.length) throw new SegmentError('invalid', 'Add at least one rule.');
          def = next;
        }
        await db.query('update segments set name = $2, description = $3, definition = $4, updated_at = now() where id = $1', [
          id,
          name,
          input.description?.trim().slice(0, 500) || null,
          def,
        ]);
        const memberCount = s.kind === 'dynamic' ? await recompute(db, actor.workspaceId, id, def) : s.member_count;
        const rulesChanged = JSON.stringify(def) !== JSON.stringify(s.definition);
        await audit(db, actor, 'segment.updated', id, {
          name,
          ...(name !== s.name ? { previous_name: s.name } : {}),
          rules_changed: rulesChanged,
          members: memberCount,
        });
        return { memberCount };
      }),
    name,
  );
}

export async function refreshSegment(pool: Pool, actor: Actor, id: string): Promise<number> {
  assertCan(actor.role, 'segments.write');
  if (!isUuid(id)) throw new SegmentError('not_found', 'Segment not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ kind: string; definition: SegmentGroup }>(`select kind::text, definition from segments where id = $1 and archived_at is null`, [id]);
    const s = r.rows[0];
    if (!s) throw new SegmentError('not_found', 'Segment not found.');
    if (s.kind !== 'dynamic') throw new SegmentError('static_frozen', 'Static segments keep the members they were created with.');
    return recompute(db, actor.workspaceId, id, s.definition);
  });
}

/**
 * Worker refresh: actor_type 'system', no user. Returns null (and does nothing) when the segment
 * is gone, archived, static, or being refreshed by someone else right now (row lock skipped).
 */
export async function refreshSegmentAsSystem(pool: Pool, workspaceId: string, segmentId: string): Promise<number | null> {
  if (!isUuid(segmentId)) return null;
  return withWorkspace(pool, { workspaceId, actorType: 'system' }, async (db) => {
    const r = await db.query<{ definition: SegmentGroup }>(
      `select definition from segments where id = $1 and kind = 'dynamic' and archived_at is null for update skip locked`,
      [segmentId],
    );
    const s = r.rows[0];
    // A definition with no rule list (hand-edited or legacy row) is skipped, not retried forever.
    if (!s || !Array.isArray((s.definition as { rules?: unknown } | null)?.rules)) return null;
    return recompute(db, workspaceId, segmentId, s.definition);
  });
}

/** Live dynamic segments in the current workspace with an RFM rule (refreshed after an RFM run). */
export async function rfmSegmentIds(db: Queryable): Promise<string[]> {
  const r = await db.query<{ id: string }>(
    `select id from segments where kind = 'dynamic' and archived_at is null and jsonb_path_exists(definition, '$.** ? (@.field == "rfm_segment")')`,
  );
  return r.rows.map((x) => x.id);
}

/** Live dynamic segments using prediction fields (refreshed after a predictions run). */
export async function predictionSegmentIds(db: Queryable): Promise<string[]> {
  const r = await db.query<{ id: string }>(
    `select id from segments where kind = 'dynamic' and archived_at is null
        and jsonb_path_exists(definition, '$.** ? (@.field == "churn_risk" || @.field == "predicted_value" || @.field == "next_order_on")')`,
  );
  return r.rows.map((x) => x.id);
}

export interface SegmentListItem {
  id: string;
  name: string;
  description: string | null;
  kind: 'dynamic' | 'static' | 'rfm';
  memberCount: number;
  lastComputedAt: Date | null;
  campaigns: number;
}

export async function listSegments(pool: Pool, actor: Actor): Promise<SegmentListItem[]> {
  assertCan(actor.role, 'segments.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; name: string; description: string | null; kind: SegmentListItem['kind']; member_count: number; last_computed_at: Date | null; campaigns: string }>(
      `select s.id, s.name, s.description, s.kind::text as kind, s.member_count, s.last_computed_at,
              (select count(*) from campaigns k where k.segment_id = s.id) as campaigns
         from segments s where s.archived_at is null order by s.updated_at desc limit 500`,
    );
    return r.rows.map((x) => ({
      id: x.id, name: x.name, description: x.description, kind: x.kind, memberCount: x.member_count, lastComputedAt: x.last_computed_at, campaigns: Number(x.campaigns),
    }));
  });
}

export interface SegmentDetail extends SegmentListItem {
  definition: SegmentGroup;
  refreshMinutes: number;
  counts: SegmentCounts;
  members: SegmentSampleRow[];
  usedBy: Array<{ id: string; name: string; status: string }>;
}

/** Counts and members come from stored membership (as of last refresh / the snapshot). */
export async function getSegment(pool: Pool, actor: Actor, id: string, opts: { page?: number } = {}): Promise<SegmentDetail | null> {
  assertCan(actor.role, 'segments.read');
  if (!isUuid(id)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ id: string; name: string; description: string | null; kind: SegmentListItem['kind']; member_count: number; last_computed_at: Date | null; definition: SegmentGroup; refresh_minutes: number }>(
      `select id, name, description, kind::text as kind, member_count, last_computed_at, definition, refresh_minutes from segments where id = $1 and archived_at is null`,
      [id],
    );
    const s = r.rows[0];
    if (!s) return null;
    const where = 'c.id in (select contact_id from segment_members where segment_id = $1)';
    const page = Math.max(0, Math.min(opts.page ?? 0, 1000));
    const [counts, members, used] = await Promise.all([
      countWhere(db, where, [id]),
      sampleWhere(db, where, [id], actor.role, 50, page * 50),
      db.query<{ id: string; name: string; status: string }>('select id, name, status from campaigns where segment_id = $1 order by created_at desc', [id]),
    ]);
    return {
      id: s.id, name: s.name, description: s.description, kind: s.kind, memberCount: s.member_count, lastComputedAt: s.last_computed_at, refreshMinutes: s.refresh_minutes,
      campaigns: used.rows.length, definition: s.definition, counts, members, usedBy: used.rows,
    };
  });
}

/** Archives (soft-deletes) a segment unless a campaign that has not finished uses it (FR-SEG-007). */
export async function archiveSegment(pool: Pool, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, 'segments.write');
  if (!isUuid(id)) throw new SegmentError('not_found', 'Segment not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ name: string }>('select name from segments where id = $1 and archived_at is null for update', [id]);
    if (!r.rows[0]) throw new SegmentError('not_found', 'Segment not found.');
    const used = await db.query<{ name: string }>(
      `select name from campaigns where segment_id = $1 and status in ('draft', 'scheduled', 'running', 'paused')`,
      [id],
    );
    if (used.rowCount) throw new SegmentError('in_use', `In use by ${used.rows.map((u) => u.name).join(', ')}. Remove it there first.`);
    // Free the name for reuse; keep the row for campaign history.
    await db.query(
      `update segments set archived_at = now(), name = left(name, 80) || ' (archived ' || to_char(now(), 'YYYY-MM-DD HH24:MI:SS') || ')', updated_at = now() where id = $1`,
      [id],
    );
    await db.query('delete from segment_members where segment_id = $1', [id]);
    await audit(db, actor, 'segment.archived', id, { name: r.rows[0].name });
  });
}

async function audit(db: Queryable, actor: Actor, action: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'segments', $4, $5)`,
    [actor.workspaceId, actor.userId, action, id, after],
  );
}

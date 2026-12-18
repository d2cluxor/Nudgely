import { DEFAULT_KEYWORD_RULES, assertCan, type WorkspaceRole } from '@nudgely/core';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * Compliance settings (doc 09 S8, doc 07 §3): the consent notice shown where customers agree to
 * messages, in versions that are fixed once published (migration 031 enforces it), and the
 * order-derived transactional consent switch (FR-CNS-005, counsel OPEN).
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const userCtx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export class ComplianceError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not_found' | 'needs_notice',
    message: string,
  ) {
    super(message);
    this.name = 'ComplianceError';
  }
}

export const NOTICE_KINDS = [
  { channel: 'whatsapp', purpose: 'marketing', label: 'WhatsApp offers' },
  { channel: 'whatsapp', purpose: 'transactional', label: 'WhatsApp order updates' },
  { channel: 'email', purpose: 'marketing', label: 'Email offers' },
  { channel: 'email', purpose: 'transactional', label: 'Email order updates' },
] as const;
export type NoticeChannel = (typeof NOTICE_KINDS)[number]['channel'];
export type NoticePurpose = (typeof NOTICE_KINDS)[number]['purpose'];
export const NOTICE_TEXT_RANGE = [20, 1000] as const;

export interface NoticeVersion {
  id: string;
  version: number;
  text: string;
  url: string | null;
  publishedAt: Date | null;
  retiredAt: Date | null;
  createdBy: string | null;
}
export interface NoticeGroup {
  channel: NoticeChannel;
  purpose: NoticePurpose;
  label: string;
  live: NoticeVersion | null;
  draft: NoticeVersion | null;
  /** Retired versions, newest first. */
  past: NoticeVersion[];
  /** Consent records that quote a version of this notice. */
  grantsRecorded: number;
}
export interface ComplianceOverview {
  notices: NoticeGroup[];
  deriveTransactionalConsent: boolean;
  keywords: { builtIn: number; custom: number };
  autoRepliesOn: boolean;
}

const kindOf = (channel: unknown, purpose: unknown) =>
  NOTICE_KINDS.find((k) => k.channel === channel && k.purpose === purpose);

/** The live notice of a channel and purpose, for consent evidence. */
export async function liveNotice(
  db: Queryable,
  channel: NoticeChannel,
  purpose: NoticePurpose,
): Promise<{ version: number; text: string } | null> {
  const r = await db.query<{ version: number; text: string }>(
    `select version, text from consent_notices where channel = $1 and purpose = $2 and language = 'en'
        and published_at is not null and retired_at is null`,
    [channel, purpose],
  );
  return r.rows[0] ?? null;
}

/** The live notices, for prefilling consent declarations (CSV import). */
export async function liveNotices(
  pool: Pool,
  actor: Actor,
): Promise<Partial<Record<`${NoticeChannel}:${NoticePurpose}`, { version: number; text: string }>>> {
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ channel: NoticeChannel; purpose: NoticePurpose; version: number; text: string }>(
      `select channel::text, purpose::text, version, text from consent_notices
        where language = 'en' and published_at is not null and retired_at is null`,
    );
    return Object.fromEntries(r.rows.map((x) => [`${x.channel}:${x.purpose}`, { version: x.version, text: x.text }]));
  });
}

export async function getCompliance(pool: Pool, actor: Actor): Promise<ComplianceOverview> {
  assertCan(actor.role, 'workspace.settings.read');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ id: string; channel: string; purpose: string; version: number; text: string; url: string | null; published_at: Date | null; retired_at: Date | null; created_by: string | null }>(
      `select n.id, n.channel::text, n.purpose::text, n.version, n.text, n.url, n.published_at, n.retired_at, u.email::text as created_by
         from consent_notices n left join users u on u.id = n.created_by
        where n.language = 'en' order by n.version desc`,
    );
    const used = await db.query<{ channel: string; purpose: string; n: number }>(
      `select channel::text, purpose::text, count(*)::int as n from consent_events
        where action = 'grant' and notice_version ~ '^[0-9]+$' group by 1, 2`,
    );
    const notices: NoticeGroup[] = NOTICE_KINDS.map((k) => {
      const mine = r.rows
        .filter((x) => x.channel === k.channel && x.purpose === k.purpose)
        .map((x) => ({
          id: x.id,
          version: x.version,
          text: x.text,
          url: x.url,
          publishedAt: x.published_at,
          retiredAt: x.retired_at,
          createdBy: x.created_by,
        }));
      return {
        channel: k.channel,
        purpose: k.purpose,
        label: k.label,
        live: mine.find((x) => x.publishedAt && !x.retiredAt) ?? null,
        draft: mine.find((x) => !x.publishedAt) ?? null,
        past: mine.filter((x) => x.retiredAt),
        grantsRecorded: used.rows.find((u) => u.channel === k.channel && u.purpose === k.purpose)?.n ?? 0,
      };
    });
    const s = await db.query<{ derive: boolean }>(`select derive_transactional_consent as derive from workspace_settings limit 1`);
    const kw = await db.query<{ n: number }>(
      `select count(*)::int as n from inbound_keyword_rules where channel = 'whatsapp' and is_active and not is_default`,
    );
    const ar = await db.query<{ on: boolean | null }>(
      `select (auto_replies->>'enabled')::boolean as on from messaging_policies limit 1`,
    );
    return {
      notices,
      deriveTransactionalConsent: s.rows[0]?.derive ?? false,
      keywords: { builtIn: DEFAULT_KEYWORD_RULES.length, custom: kw.rows[0]!.n },
      autoRepliesOn: ar.rows[0]?.on !== false,
    };
  });
}

/** Save the draft (next version) of a notice, creating it when there is none. */
export async function saveNoticeDraft(
  pool: Pool,
  actor: Actor,
  input: { channel: string; purpose: string; text: string; url?: string | null },
): Promise<NoticeVersion> {
  assertCan(actor.role, 'workspace.settings.edit');
  const kind = kindOf(input.channel, input.purpose);
  if (!kind) throw new ComplianceError('invalid', 'Choose which notice this is.');
  const text = input.text.replace(/\r\n/g, '\n').trim();
  if (text.length < NOTICE_TEXT_RANGE[0] || text.length > NOTICE_TEXT_RANGE[1])
    throw new ComplianceError('invalid', `The notice must be ${NOTICE_TEXT_RANGE[0]} to ${NOTICE_TEXT_RANGE[1]} characters.`);
  const url = input.url?.trim() || null;
  if (url && !/^https:\/\/[^\s/]+\.[^\s]+$/.test(url))
    throw new ComplianceError('invalid', 'The policy link must be a full https:// address.');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const r = await db.query<{ id: string; version: number; published_at: null }>(
      `with d as (
         update consent_notices set text = $3, url = $4
          where channel = $1 and purpose = $2 and language = 'en' and published_at is null
          returning id, version, published_at)
       , i as (
         insert into consent_notices (workspace_id, version, channel, purpose, language, text, url, created_by)
         select $5, coalesce((select max(version) from consent_notices where channel = $1 and purpose = $2 and language = 'en'), 0) + 1,
                $1, $2, 'en', $3, $4, $6
          where not exists (select 1 from d)
         returning id, version, published_at)
       select * from d union all select * from i`,
      [kind.channel, kind.purpose, text, url, actor.workspaceId, actor.userId],
    );
    const row = r.rows[0]!;
    return { id: row.id, version: row.version, text, url, publishedAt: null, retiredAt: null, createdBy: null };
  });
}

/** Publish a draft: it becomes the live version and the previous one is retired. */
export async function publishNotice(pool: Pool, actor: Actor, id: string): Promise<{ version: number }> {
  assertCan(actor.role, 'workspace.settings.edit');
  if (!isUuid(id)) throw new ComplianceError('not_found', 'Notice not found.');
  return withWorkspace(pool, userCtx(actor), async (db) => {
    const d = await db.query<{ channel: string; purpose: string; language: string; version: number }>(
      `select channel::text, purpose::text, language, version from consent_notices where id = $1 and published_at is null for update`,
      [id],
    );
    const draft = d.rows[0];
    if (!draft) throw new ComplianceError('not_found', 'This draft was already published or does not exist.');
    await db.query(
      `update consent_notices set retired_at = now()
        where channel = $1 and purpose = $2 and language = $3 and published_at is not null and retired_at is null`,
      [draft.channel, draft.purpose, draft.language],
    );
    await db.query(`update consent_notices set published_at = now() where id = $1`, [id]);
    return { version: draft.version };
  });
}

/**
 * FR-CNS-005: treat an order placed with a phone or email as agreement to order updates. Needs
 * a live order-updates notice, which the consent record then quotes.
 */
export async function setDeriveTransactional(pool: Pool, actor: Actor, on: boolean): Promise<void> {
  assertCan(actor.role, 'workspace.settings.edit');
  await withWorkspace(pool, userCtx(actor), async (db) => {
    if (on && !(await liveNotice(db, 'whatsapp', 'transactional')) && !(await liveNotice(db, 'email', 'transactional')))
      throw new ComplianceError('needs_notice', 'Publish an order-updates notice first: each consent record quotes it.');
    await db.query(
      `insert into workspace_settings (workspace_id, derive_transactional_consent, updated_by) values ($1, $2, $3)
       on conflict (workspace_id) do update set derive_transactional_consent = excluded.derive_transactional_consent,
         updated_by = excluded.updated_by, updated_at = now()
       where workspace_settings.derive_transactional_consent is distinct from excluded.derive_transactional_consent`,
      [actor.workspaceId, on, actor.userId],
    );
  });
}

import { can, type WorkspaceRole } from '@nudgely/core';
import { listContacts } from './contacts';
import { withWorkspace, type Pool } from './with-workspace';

/**
 * Command palette search (doc 09 §4.2). Contacts go through `listContacts`, so phone, email and
 * name matching and masking are the same as on the Audience page. Other records match by name.
 * Each group appears only for roles that can read it.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export type SearchKind = 'contact' | 'campaign' | 'journey' | 'template' | 'segment';
export interface SearchHit {
  kind: SearchKind;
  id: string;
  title: string;
  detail: string | null;
  /** Path inside the workspace, starting with '/'. */
  href: string;
}

export const SEARCH_MIN_CHARS = 2;
export const SEARCH_PER_GROUP = 5;

const words = (v: string | null) => (v ? v.replace(/_/g, ' ') : null);
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export async function searchWorkspace(pool: Pool, actor: Actor, raw: string): Promise<SearchHit[]> {
  const q = raw.trim().slice(0, 100);
  if (q.length < SEARCH_MIN_CHARS) return [];
  const hits: SearchHit[] = [];

  if (can(actor.role, 'contacts.read')) {
    const { contacts } = await listContacts(pool, actor, { q, limit: SEARCH_PER_GROUP });
    for (const c of contacts)
      hits.push({
        kind: 'contact',
        id: c.id,
        title: c.name ?? c.phone ?? c.email ?? 'Unnamed contact',
        detail: [c.name ? c.phone : null, c.email].filter(Boolean).join(' · ') || null,
        href: `/audience/${c.id}`,
      });
  }

  const tables: Array<{ kind: SearchKind; perm: Parameters<typeof can>[1]; sql: string; href: (id: string) => string }> = [
    {
      kind: 'campaign',
      perm: 'campaigns.read',
      sql: `select id, name, status::text as detail from campaigns where name ilike $1 order by updated_at desc limit $2`,
      href: (id) => `/campaigns/${id}`,
    },
    {
      kind: 'journey',
      perm: 'journeys.read',
      sql: `select id, name, status::text as detail from journeys where name ilike $1 order by updated_at desc limit $2`,
      href: (id) => `/journeys/${id}`,
    },
    {
      kind: 'template',
      perm: 'templates.read',
      sql: `select id, name, status::text || ' · ' || language as detail from templates where name ilike $1 order by updated_at desc limit $2`,
      href: (id) => `/templates/${id}`,
    },
    {
      kind: 'segment',
      perm: 'segments.read',
      sql: `select id, name, coalesce(member_count, 0)::text || ' contacts' as detail from segments
             where archived_at is null and name ilike $1 order by updated_at desc limit $2`,
      href: (id) => `/audience/segments/${id}`,
    },
  ];
  const allowed = tables.filter((t) => can(actor.role, t.perm));
  if (allowed.length)
    await withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
      for (const t of allowed) {
        const r = await db.query<{ id: string; name: string; detail: string | null }>(t.sql, [`%${escapeLike(q)}%`, SEARCH_PER_GROUP]);
        for (const x of r.rows) hits.push({ kind: t.kind, id: x.id, title: x.name, detail: words(x.detail), href: t.href(x.id) });
      }
    });
  return hits;
}

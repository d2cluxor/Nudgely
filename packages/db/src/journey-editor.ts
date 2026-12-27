import { createHash } from 'node:crypto';
import {
  DraftError,
  EDITOR_TRIGGERS,
  NODE_TYPE_LABELS,
  TRIGGER_LABELS,
  assertCan,
  autoLayout,
  blankDefinition,
  can,
  cleanDraft,
  cleanLayout,
  definitionChanges,
  sameDefinition,
  validateDefinition,
  type DefinitionProblem,
  type JourneyDefinition,
  type JourneyStatus,
  type Layout,
  type WorkspaceRole,
} from '@nudgely/core';
import {
  JourneyError,
  journeyAudit,
  journeyProblems,
  latestVersion,
  templateOptions,
  type TemplateOption,
} from './journeys';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';
import { smsTemplateOptions } from './sms';
import { listBrandMedia, type BrandMedia } from './media';

/**
 * The visual journey editor (BUILD-PLAN B11, doc 03 F-10). Edits are kept as a draft on the
 * journey; publishing turns the draft into the next immutable journey_versions row. People
 * already in the journey finish on the version they started on. A journey that is on goes live
 * with the new version at once, so publishing it must pass the same checks as turning it on.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const checksum = (body: string) => createHash('sha256').update(body).digest('hex');

export interface EditorVersion {
  version: number;
  createdAt: Date;
  publishedAt: Date | null;
  by: string | null;
  note: string | null;
  /** The version new people start on (the journey is on). */
  live: boolean;
}
export interface EditorNodeStats {
  here: number;
  done: number;
  sent: number;
  failed: number;
}
export interface JourneyEditorData {
  id: string;
  name: string;
  status: JourneyStatus;
  playbookKey: string | null;
  /** The latest version (what runs, or would run once turned on). */
  version: number;
  /** What the canvas shows: the draft if there is one, else the latest version (or the one asked for). */
  definition: JourneyDefinition;
  layout: Layout;
  /** Set when viewing an older version read-only. */
  viewing: number | null;
  draft: { savedAt: Date; by: string | null; baseVersion: number; stale: boolean } | null;
  problems: DefinitionProblem[];
  /** Live counts per step of the latest version (people waiting there, done, sent, failed). */
  stats: Record<string, EditorNodeStats>;
  versions: EditorVersion[];
  templates: TemplateOption[];
  emailTemplates: Array<{ id: string; name: string; purpose: string }>;
  smsTemplates: Array<{ id: string; name: string; purpose: string; ready: boolean }>;
  /** The brand's files that "Send media", buttons and template headers can use. */
  media: BrandMedia[];
  triggers: Array<{ value: string; label: string }>;
  canEdit: boolean;
  canPublish: boolean;
}

async function loadJourney(db: Queryable, id: string, lock = false) {
  const r = await db.query<{
    id: string;
    name: string;
    status: JourneyStatus;
    playbook_key: string | null;
    layout: Layout;
    draft_definition: JourneyDefinition | null;
    draft_base_version: number | null;
    draft_saved_at: Date | null;
    draft_by: string | null;
  }>(
    `select j.id, j.name, j.status, j.playbook_key, j.layout, j.draft_definition, j.draft_base_version, j.draft_saved_at,
            (select coalesce(u.name, u.email::text) from users u where u.id = j.draft_saved_by) as draft_by
       from journeys j where j.id = $1 and j.status <> 'archived'${lock ? ' for update of j' : ''}`,
    [id],
  );
  return r.rows[0] ?? null;
}

export async function getJourneyEditor(
  pool: Pool,
  actor: Actor,
  id: string,
  opts: { version?: number } = {},
): Promise<JourneyEditorData | null> {
  assertCan(actor.role, 'journeys.read');
  if (!isUuid(id)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const j = await loadJourney(db, id);
    if (!j) return null;
    const latest = await latestVersion(db, id);
    if (!latest) return null;
    const versionsRaw = await db.query<{ version: number; created_at: Date; published_at: Date | null; by: string | null; note: string | null; live: boolean }>(
      `select v.version, v.created_at, v.published_at, v.note,
              (select coalesce(u.name, u.email::text) from users u where u.id = v.published_by) as by,
              (v.id = j.active_version_id and j.status = 'active') as live
         from journey_versions v join journeys j on j.id = v.journey_id
        where v.journey_id = $1 order by v.version desc limit 50`,
      [id],
    );
    let viewing: number | null = null;
    let definition = j.draft_definition ?? latest.definition;
    if (opts.version && opts.version !== latest.version) {
      const old = await db.query<{ definition: JourneyDefinition }>(
        `select definition from journey_versions where journey_id = $1 and version = $2`,
        [id, opts.version],
      );
      if (old.rows[0]) {
        viewing = opts.version;
        definition = old.rows[0].definition;
      }
    }
    const runs = await db.query<{ node_id: string; status: string; outcome: string | null; n: number }>(
      `select s.node_id, s.status, s.outcome, count(*)::int as n from journey_step_runs s
         join journey_enrollments e on e.id = s.enrollment_id
        where e.journey_id = $1 group by 1, 2, 3`,
      [id],
    );
    const here = await db.query<{ node: string; n: number }>(
      `select current_node_id as node, count(*)::int as n from journey_enrollments
        where journey_id = $1 and status in ('active', 'waiting') and current_node_id is not null group by 1`,
      [id],
    );
    const stats: Record<string, EditorNodeStats> = {};
    const at = (node: string) => (stats[node] ??= { here: 0, done: 0, sent: 0, failed: 0 });
    for (const r of runs.rows) {
      if (r.status === 'succeeded') at(r.node_id).done += r.n;
      if (r.status === 'succeeded' && r.outcome === 'sent') at(r.node_id).sent += r.n;
      if (r.status === 'failed') at(r.node_id).failed += r.n;
    }
    for (const h of here.rows) at(h.node).here += h.n;
    const emails = await db.query<{ id: string; name: string; purpose: string }>(
      `select id, name, purpose::text as purpose from email_templates order by name`,
    );
    return {
      id: j.id,
      name: j.name,
      status: j.status,
      playbookKey: j.playbook_key,
      version: latest.version,
      definition,
      layout: autoLayout(definition, j.layout ?? {}),
      viewing,
      draft:
        j.draft_definition && j.draft_saved_at
          ? { savedAt: j.draft_saved_at, by: j.draft_by, baseVersion: j.draft_base_version ?? latest.version, stale: (j.draft_base_version ?? 0) < latest.version }
          : null,
      problems: viewing ? [] : await journeyProblems(db, definition),
      stats,
      versions: versionsRaw.rows.map((v) => ({ version: v.version, createdAt: v.created_at, publishedAt: v.published_at, by: v.by, note: v.note, live: v.live })),
      templates: await templateOptions(db),
      emailTemplates: emails.rows,
      smsTemplates: await smsTemplateOptions(db),
      media: await listBrandMedia(db),
      triggers: EDITOR_TRIGGERS.map((value) => ({ value, label: TRIGGER_LABELS[value] ?? value })),
      canEdit: can(actor.role, 'journeys.write'),
      canPublish: can(actor.role, 'journeys.publish'),
    };
  });
}

export interface DraftSaveResult {
  /** False when the edit matched the latest version, so no draft is kept. */
  hasDraft: boolean;
  problems: DefinitionProblem[];
  savedAt: Date;
}

/**
 * Save the canvas. `baseVersion` is the version the browser loaded: a draft started from an older
 * version than the latest is refused, so a teammate's publish is never silently undone.
 */
export async function saveJourneyDraft(
  pool: Pool,
  actor: Actor,
  id: string,
  input: { definition: unknown; layout?: unknown; baseVersion: number },
): Promise<DraftSaveResult> {
  assertCan(actor.role, 'journeys.write');
  if (!isUuid(id)) throw new JourneyError('not_found', 'Journey not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const j = await loadJourney(db, id, true);
    if (!j) throw new JourneyError('not_found', 'Journey not found.');
    const latest = await latestVersion(db, id);
    if (!latest) throw new JourneyError('not_found', 'Journey not found.');
    if (input.baseVersion !== latest.version && (j.draft_base_version ?? latest.version) !== input.baseVersion)
      throw new JourneyError('conflict', `Version ${latest.version} was published while you were editing. Reload to see it, then make your change again.`);
    let def: JourneyDefinition;
    try {
      def = cleanDraft(input.definition, latest.definition);
    } catch (e) {
      if (e instanceof DraftError) throw new JourneyError('invalid', e.message);
      throw e;
    }
    const layout = cleanLayout(input.layout, def);
    const unchanged = sameDefinition(def, latest.definition);
    const r = await db.query<{ saved: Date }>(
      `update journeys set layout = $2,
              draft_definition = $3::jsonb, draft_base_version = $4,
              draft_saved_at = case when $3::jsonb is null then null else now() end,
              draft_saved_by = case when $3::jsonb is null then null else $5::uuid end,
              updated_at = now()
        where id = $1 returning updated_at as saved`,
      [id, layout, unchanged ? null : JSON.stringify(def), unchanged ? null : input.baseVersion, actor.userId],
    );
    return { hasDraft: !unchanged, problems: await journeyProblems(db, def), savedAt: r.rows[0]!.saved };
  });
}

export async function discardJourneyDraft(pool: Pool, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, 'journeys.write');
  if (!isUuid(id)) throw new JourneyError('not_found', 'Journey not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `update journeys set draft_definition = null, draft_base_version = null, draft_saved_at = null, draft_saved_by = null, updated_at = now()
        where id = $1 and status <> 'archived'`,
      [id],
    );
  });
}

/** Start a draft from an older version (the canvas then shows it, ready to publish). */
export async function restoreJourneyVersion(pool: Pool, actor: Actor, id: string, version: number): Promise<void> {
  assertCan(actor.role, 'journeys.write');
  if (!isUuid(id) || !Number.isInteger(version)) throw new JourneyError('not_found', 'Journey not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const j = await loadJourney(db, id, true);
    const latest = j && (await latestVersion(db, id));
    if (!j || !latest) throw new JourneyError('not_found', 'Journey not found.');
    const old = await db.query<{ definition: JourneyDefinition }>(`select definition from journey_versions where journey_id = $1 and version = $2`, [id, version]);
    if (!old.rows[0]) throw new JourneyError('not_found', 'That version does not exist.');
    const same = sameDefinition(old.rows[0].definition, latest.definition);
    await db.query(
      `update journeys set draft_definition = $2::jsonb, draft_base_version = $3,
              draft_saved_at = case when $2::jsonb is null then null else now() end,
              draft_saved_by = case when $2::jsonb is null then null else $4::uuid end, updated_at = now()
        where id = $1`,
      [id, same ? null : JSON.stringify(old.rows[0].definition), same ? null : latest.version, actor.userId],
    );
  });
}

/**
 * Publish the draft as the next version. Always structurally valid; when the journey is on, it
 * must also pass the go-live checks (templates approved, a WhatsApp number) because new people
 * start on it at once.
 */
export async function publishJourneyDraft(
  pool: Pool,
  actor: Actor,
  id: string,
  input: { note?: string } = {},
): Promise<{ version: number; live: boolean; changes: string[] }> {
  assertCan(actor.role, 'journeys.publish');
  if (!isUuid(id)) throw new JourneyError('not_found', 'Journey not found.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const j = await loadJourney(db, id, true);
    if (!j) throw new JourneyError('not_found', 'Journey not found.');
    if (!j.draft_definition) throw new JourneyError('invalid', 'There are no changes to publish.');
    const latest = await latestVersion(db, id);
    if (!latest) throw new JourneyError('not_found', 'Journey not found.');
    if ((j.draft_base_version ?? latest.version) < latest.version)
      throw new JourneyError('conflict', `Version ${latest.version} was published after these changes were started. Discard them, or reload and redo them on the latest version.`);
    const def = j.draft_definition;
    const structure = validateDefinition(def);
    if (structure.length) throw new JourneyError('blocked', `Fix this first: ${structure[0]!.message}`);
    const live = j.status === 'active';
    if (live) {
      const problems = await journeyProblems(db, def);
      if (problems.length) throw new JourneyError('blocked', `This journey is on, so the new version must be ready to send: ${problems[0]!.message} Pause the journey to publish now and turn it on later.`);
    }
    const version = latest.version + 1;
    const body = JSON.stringify(def);
    const note = (input.note ?? '').trim().slice(0, 200) || null;
    const v = await db.query<{ id: string }>(
      `insert into journey_versions (workspace_id, journey_id, version, definition, checksum, published_at, published_by, note)
       values ($1, $2, $3, $4::jsonb, $5, case when $6 then now() end, $7::uuid, $8) returning id`,
      [actor.workspaceId, id, version, body, checksum(body), live, actor.userId, note],
    );
    await db.query(
      `update journeys set trigger_type = $2, trigger_filter = $3, reentry_policy = $4,
              active_version_id = case when status = 'active' then $5::uuid else active_version_id end,
              draft_definition = null, draft_base_version = null, draft_saved_at = null, draft_saved_by = null, updated_at = now()
        where id = $1`,
      [id, def.trigger.type, def.trigger.filters ?? {}, def.reentry ?? {}, v.rows[0]!.id],
    );
    const changes = definitionChanges(latest.definition, def);
    await journeyAudit(db, actor, 'journey.version_published', id, { name: j.name, version, live, note, changes });
    return { version, live, changes };
  });
}

export async function renameJourney(pool: Pool, actor: Actor, id: string, name: string): Promise<void> {
  assertCan(actor.role, 'journeys.write');
  const clean = name.trim().replace(/\s+/g, ' ');
  if (clean.length < 2 || clean.length > 80) throw new JourneyError('invalid', 'Give the journey a name of 2 to 80 characters.');
  if (!isUuid(id)) throw new JourneyError('not_found', 'Journey not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query(`update journeys set name = $2, updated_at = now() where id = $1 and status <> 'archived'`, [id, clean]);
    if (!r.rowCount) throw new JourneyError('not_found', 'Journey not found.');
  });
}

/** A journey built from scratch: the chosen trigger and a single "Finish" step, switched off. */
export async function createBlankJourney(pool: Pool, actor: Actor, input: { name: string; triggerType: string }): Promise<string> {
  assertCan(actor.role, 'journeys.write');
  const name = input.name.trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 80) throw new JourneyError('invalid', 'Give the journey a name of 2 to 80 characters.');
  if (!EDITOR_TRIGGERS.includes(input.triggerType)) throw new JourneyError('invalid', 'Choose what starts the journey.');
  const def = blankDefinition(input.triggerType);
  const body = JSON.stringify(def);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const j = await db.query<{ id: string }>(
      `insert into journeys (workspace_id, name, status, trigger_type, trigger_filter, reentry_policy, created_by)
       values ($1, $2, 'draft', $3, '{}', $4, $5) returning id`,
      [actor.workspaceId, name, input.triggerType, def.reentry, actor.userId],
    );
    const id = j.rows[0]!.id;
    await db.query(
      `insert into journey_versions (workspace_id, journey_id, version, definition, checksum) values ($1, $2, 1, $3::jsonb, $4)`,
      [actor.workspaceId, id, body, checksum(body)],
    );
    await journeyAudit(db, actor, 'journey.created', id, { name, trigger: input.triggerType, from: 'scratch' });
    return id;
  });
}

/** Step labels for messages ("Send WhatsApp" when a step has none). */
export const stepTypeLabel = (type: string) => NODE_TYPE_LABELS[type] ?? type;

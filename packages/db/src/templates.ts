import {
  assertCan,
  fromMetaComponents,
  lintTemplate,
  slugTemplateName,
  templateMediaIds,
  toMetaComponents,
  variableSlots,
  type TemplateCategory,
  type TemplateDraft,
  type VariableSpec,
  type WorkspaceRole,
  MARKETING_TTL_MAX,
  MARKETING_TTL_MIN,
} from '@nudgely/core';
import { templateMediaFiles } from './template-media';
import { withWorkspace, type Pool, type Queryable } from './with-workspace';

/**
 * WhatsApp template drafts (FR-TPL-001/002/004, doc 09 T1–T3).
 * - A version holds Meta-format components + variable specs; submission (FR-TPL-003) sends the
 *   components as stored. Submitted versions are immutable: editing one starts a new version.
 * - Drafts may be saved with lint errors (work in progress); submission will require none.
 */
export type TemplateStatus = 'draft' | 'submitted' | 'approved' | 'rejected' | 'paused' | 'disabled';

export class TemplateError extends Error {
  constructor(
    public readonly code: 'name_taken' | 'not_found' | 'locked' | 'invalid',
    message: string,
  ) {
    super(message);
    this.name = 'TemplateError';
  }
}

interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}
const ctx = (a: Actor) => ({ workspaceId: a.workspaceId, userId: a.userId, actorType: 'user' as const });
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

async function nameTaken(db: Queryable, name: string, language: string, exceptId?: string): Promise<boolean> {
  const r = await db.query(
    `select 1 from templates where channel = 'whatsapp' and name = $1 and language = $2 and ($3::uuid is null or id <> $3)`,
    [name, language, exceptId ?? null],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function createTemplate(
  pool: Pool,
  actor: Actor,
  input: { name: string; category: TemplateCategory; language: string; copyFromId?: string },
): Promise<{ id: string }> {
  assertCan(actor.role, 'templates.write');
  const name = slugTemplateName(input.name);
  if (!name) throw new TemplateError('invalid', 'Give the template a name.');
  return withWorkspace(pool, ctx(actor), async (db) => {
    if (await nameTaken(db, name, input.language)) {
      throw new TemplateError('name_taken', `A template called ${name} already exists in this language.`);
    }
    let components: unknown[] = [{ type: 'BODY', text: '' }];
    let variables: Record<string, VariableSpec> = {};
    if (input.copyFromId) {
      // "Add language": copy the source's current content; the text is then translated by hand.
      if (!isUuid(input.copyFromId)) throw new TemplateError('not_found', 'Template not found.');
      const src = await db.query<{ components: unknown[]; variable_bindings: Record<string, VariableSpec> }>(
        `select v.components, v.variable_bindings from templates t join template_versions v on v.id = t.current_version_id where t.id = $1`,
        [input.copyFromId],
      );
      if (!src.rows[0]) throw new TemplateError('not_found', 'Template not found.');
      components = src.rows[0].components;
      variables = src.rows[0].variable_bindings;
    }
    const t = await db.query<{ id: string }>(
      `insert into templates (workspace_id, channel, name, language, category, created_by)
       values ($1, 'whatsapp', $2, $3, $4, $5) returning id`,
      [actor.workspaceId, name, input.language, input.category, actor.userId],
    );
    const id = t.rows[0]!.id;
    const v = await db.query<{ id: string }>(
      `insert into template_versions (workspace_id, template_id, version, components, variable_bindings, category, language, created_by)
       values ($1, $2, 1, $3, $4, $5, $6, $7) returning id`,
      [actor.workspaceId, id, JSON.stringify(components), variables, input.category, input.language, actor.userId],
    );
    await db.query('update templates set current_version_id = $2 where id = $1', [id, v.rows[0]!.id]);
    await audit(db, actor, 'template.created', id, { name, language: input.language, category: input.category, copied: !!input.copyFromId });
    return { id };
  });
}

export interface TemplateListItem {
  id: string;
  name: string;
  category: TemplateCategory;
  language: string;
  status: TemplateStatus;
  version: number;
  bodyPreview: string;
  attached: boolean;
  updatedAt: Date;
}

export async function listTemplates(pool: Pool, actor: Actor): Promise<TemplateListItem[]> {
  assertCan(actor.role, 'templates.read');
  return withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{
      id: string; name: string; category: TemplateCategory; language: string; status: TemplateStatus; version: number | null;
      body: string | null; channel_account_id: string | null; updated_at: Date;
    }>(
      `select t.id, t.name, t.category, t.language, t.status, v.version, t.channel_account_id, t.updated_at,
              (select c ->> 'text' from jsonb_array_elements(v.components) c where c ->> 'type' = 'BODY' limit 1) as body
         from templates t left join template_versions v on v.id = t.current_version_id
        where t.channel = 'whatsapp'
        order by t.updated_at desc
        limit 500`,
    );
    return r.rows.map((x) => ({
      id: x.id, name: x.name, category: x.category, language: x.language, status: x.status, version: x.version ?? 1,
      bodyPreview: (x.body ?? '').slice(0, 140), attached: !!x.channel_account_id, updatedAt: x.updated_at,
    }));
  });
}

export interface TemplateDetail {
  id: string;
  status: TemplateStatus;
  rejectionReason: string | null;
  attached: boolean;
  /** Marketing: stop delivering after this many seconds (null = Meta's 30 days). */
  messageTtlSeconds: number | null;
  draft: TemplateDraft;
  version: number;
  versionStatus: string;
  /** False once the current version is submitted: saving then starts a new version. */
  currentIsDraft: boolean;
  everSubmitted: boolean;
  versions: Array<{ version: number; status: string; createdAt: Date; by: string | null }>;
  updatedAt: Date;
}

export async function getTemplate(pool: Pool, actor: Actor, id: string): Promise<TemplateDetail | null> {
  assertCan(actor.role, 'templates.read');
  if (!isUuid(id)) return null;
  return withWorkspace(pool, ctx(actor), async (db) => {
    const t = await db.query<{
      id: string; name: string; category: TemplateCategory; language: string; status: TemplateStatus; rejection_reason: string | null;
      channel_account_id: string | null; updated_at: Date; components: Array<Record<string, unknown>>; variable_bindings: Record<string, VariableSpec>;
      version: number; version_status: string; message_ttl_seconds: number | null;
    }>(
      `select t.id, t.name, t.category, t.language, t.status, t.rejection_reason, t.channel_account_id, t.updated_at, t.message_ttl_seconds,
              v.components, v.variable_bindings, v.version, v.status as version_status
         from templates t join template_versions v on v.id = t.current_version_id
        where t.id = $1 and t.channel = 'whatsapp'`,
      [id],
    );
    const row = t.rows[0];
    if (!row) return null;
    const versions = await db.query<{ version: number; status: string; created_at: Date; by: string | null }>(
      `select v.version, v.status, v.created_at, u.email::text as by
         from template_versions v left join users u on u.id = v.created_by
        where v.template_id = $1 order by v.version desc`,
      [id],
    );
    return {
      id: row.id,
      status: row.status,
      rejectionReason: row.rejection_reason,
      attached: !!row.channel_account_id,
      messageTtlSeconds: row.message_ttl_seconds,
      draft: fromMetaComponents(row.components, row.variable_bindings, row),
      version: row.version,
      versionStatus: row.version_status,
      currentIsDraft: row.version_status === 'draft',
      everSubmitted: versions.rows.some((v) => v.status !== 'draft'),
      versions: versions.rows.map((v) => ({ version: v.version, status: v.status, createdAt: v.created_at, by: v.by })),
      updatedAt: row.updated_at,
    };
  });
}

/** Saves the draft. Returns the version written and the lint result for the saved content. */
export async function saveTemplate(
  pool: Pool,
  actor: Actor,
  id: string,
  draft: TemplateDraft,
): Promise<{ version: number; newVersion: boolean; errors: number; warnings: number }> {
  assertCan(actor.role, 'templates.write');
  if (!isUuid(id)) throw new TemplateError('not_found', 'Template not found.');
  const name = slugTemplateName(draft.name);
  if (!name) throw new TemplateError('invalid', 'Give the template a name.');
  // Keep only variable details for slots the text still uses.
  const used = new Set(variableSlots(draft).map((v) => v.slot));
  draft = { ...draft, name, variables: Object.fromEntries(Object.entries(draft.variables).filter(([slot]) => used.has(slot))) };
  const issues = lintTemplate(draft);
  return withWorkspace(pool, ctx(actor), async (db) => {
    const cur = await db.query<{ name: string; language: string; category: string; version: number; version_status: string; version_id: string; submitted: boolean }>(
      `select t.name, t.language, t.category, v.version, v.status as version_status, v.id as version_id,
              exists (select 1 from template_versions x where x.template_id = t.id and x.status <> 'draft') as submitted
         from templates t join template_versions v on v.id = t.current_version_id
        where t.id = $1 and t.channel = 'whatsapp' for update of t`,
      [id],
    );
    const c = cur.rows[0];
    if (!c) throw new TemplateError('not_found', 'Template not found.');
    // Meta keys a template by name + language; once submitted those cannot change.
    if (c.submitted && (name !== c.name || draft.language !== c.language)) {
      throw new TemplateError('locked', 'Name and language cannot change after a template is submitted. Create a new template instead.');
    }
    if ((name !== c.name || draft.language !== c.language) && (await nameTaken(db, name, draft.language, id))) {
      throw new TemplateError('name_taken', `A template called ${name} already exists in this language.`);
    }
    const components = JSON.stringify(toMetaComponents({ ...draft, name }));
    let version = c.version;
    let newVersion = false;
    if (c.version_status === 'draft') {
      await db.query(
        `update template_versions set components = $2, variable_bindings = $3, category = $4, language = $5 where id = $1`,
        [c.version_id, components, draft.variables, draft.category, draft.language],
      );
    } else {
      version = c.version + 1;
      newVersion = true;
      const v = await db.query<{ id: string }>(
        `insert into template_versions (workspace_id, template_id, version, components, variable_bindings, category, language, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
        [actor.workspaceId, id, version, components, draft.variables, draft.category, draft.language, actor.userId],
      );
      await db.query('update templates set current_version_id = $2 where id = $1', [id, v.rows[0]!.id]);
    }
    await db.query('update templates set name = $2, language = $3, category = $4, updated_at = now() where id = $1', [id, name, draft.language, draft.category]);
    return {
      version,
      newVersion,
      errors: issues.filter((i) => i.severity === 'error').length,
      warnings: issues.filter((i) => i.severity === 'warning').length,
    };
  });
}

/** Only never-submitted templates can be deleted; submitted ones are kept for history. */
export async function deleteTemplate(pool: Pool, actor: Actor, id: string): Promise<void> {
  assertCan(actor.role, 'templates.write');
  if (!isUuid(id)) throw new TemplateError('not_found', 'Template not found.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ name: string; language: string; submitted: boolean }>(
      `select name, language, exists (select 1 from template_versions v where v.template_id = t.id and v.status <> 'draft') as submitted
         from templates t where id = $1 and channel = 'whatsapp' for update`,
      [id],
    );
    const t = r.rows[0];
    if (!t) throw new TemplateError('not_found', 'Template not found.');
    if (t.submitted) throw new TemplateError('locked', 'Submitted templates cannot be deleted.');
    await db.query('update templates set current_version_id = null where id = $1', [id]);
    await db.query('delete from templates where id = $1', [id]);
    await audit(db, actor, 'template.deleted', id, { name: t.name, language: t.language });
  });
}

async function audit(db: Queryable, actor: Actor, action: string, id: string, after: Record<string, unknown>) {
  await db.query(
    `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
     values ($1, 'user', $2, (select email::text from users where id = $2), $3, 'templates', $4, $5)`,
    [actor.workspaceId, actor.userId, action, id, after],
  );
}

export interface SubmitInput {
  name: string;
  language: string;
  category: TemplateCategory;
  components: unknown[];
  messageTtlSeconds?: number;
}
export type SubmitFn = (input: SubmitInput) => Promise<{ externalTemplateId: string; status: string }>;

/**
 * Submit the current version to WhatsApp through `submit` (the provider adapter), attaching the
 * template to the channel account (FR-TPL-003). Requires no lint errors. The provider is called
 * outside any transaction; if it refuses, the template returns to draft with the reason.
 */
/** Marketing templates: how long Meta keeps trying to deliver (sent with the next submission). */
export async function setTemplateTtl(pool: Pool, actor: Actor, id: string, seconds: number | null): Promise<void> {
  assertCan(actor.role, 'templates.write');
  if (!isUuid(id)) throw new TemplateError('not_found', 'Template not found.');
  if (seconds !== null && (!Number.isInteger(seconds) || seconds < MARKETING_TTL_MIN || seconds > MARKETING_TTL_MAX))
    throw new TemplateError('invalid', 'Choose between 12 hours and 30 days.');
  await withWorkspace(pool, ctx(actor), async (db) => {
    const r = await db.query<{ category: string }>(`select category from templates where id = $1 and channel = 'whatsapp'`, [id]);
    if (!r.rows[0]) throw new TemplateError('not_found', 'Template not found.');
    if (r.rows[0].category !== 'marketing') throw new TemplateError('invalid', 'Only marketing templates can expire.');
    await db.query(`update templates set message_ttl_seconds = $2, updated_at = now() where id = $1`, [id, seconds]);
    await audit(db, actor, 'template.ttl_changed', id, { seconds });
  });
}

export async function submitTemplate(
  pool: Pool,
  actor: Actor,
  id: string,
  channelAccountId: string,
  submit: SubmitFn,
): Promise<{ status: TemplateStatus }> {
  assertCan(actor.role, 'templates.write');
  if (!isUuid(id) || !isUuid(channelAccountId)) throw new TemplateError('not_found', 'Template not found.');
  const input = await withWorkspace(pool, ctx(actor), async (db) => {
    const t = await db.query<{
      name: string; language: string; category: TemplateCategory; status: TemplateStatus; version_id: string; version_status: string;
      components: Array<Record<string, unknown>>; variable_bindings: Record<string, VariableSpec>; message_ttl_seconds: number | null;
    }>(
      `select t.name, t.language, t.category, t.status, v.id as version_id, v.status as version_status, v.components, v.variable_bindings, t.message_ttl_seconds
         from templates t join template_versions v on v.id = t.current_version_id
        where t.id = $1 and t.channel = 'whatsapp' for update of t`,
      [id],
    );
    const row = t.rows[0];
    if (!row) throw new TemplateError('not_found', 'Template not found.');
    if (row.version_status !== 'draft') throw new TemplateError('locked', 'This version was already submitted. Edit the template to start a new version.');
    const draft = fromMetaComponents(row.components, row.variable_bindings, row);
    const errors = lintTemplate(draft).filter((i) => i.severity === 'error');
    if (errors.length) throw new TemplateError('invalid', `Fix ${errors.length === 1 ? 'this problem' : `${errors.length} problems`} first: ${errors[0]!.message}`);
    const mediaIds = templateMediaIds(row.components);
    const media = await templateMediaFiles(db, mediaIds);
    if (mediaIds.some((m) => !media[m])) throw new TemplateError('invalid', 'An image or video of this template is missing. Upload it again.');
    const acc = await db.query(`select 1 from channel_accounts where id = $1 and channel = 'whatsapp' and status = 'active'`, [channelAccountId]);
    if (!acc.rowCount) throw new TemplateError('not_found', 'That WhatsApp number is not connected.');
    try {
      await db.query(`update templates set channel_account_id = $2, status = 'submitted', rejection_reason = null, updated_at = now() where id = $1`, [id, channelAccountId]);
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new TemplateError('name_taken', `This number already has a template called ${row.name} (${row.language}).`);
      throw err;
    }
    await db.query(`update template_versions set status = 'submitted', submitted_at = now(), requested_category = $2 where id = $1`, [row.version_id, row.category]);
    await audit(db, actor, 'template.submitted', id, { name: row.name, language: row.language, category: row.category });
    return {
      versionId: row.version_id,
      submit: {
        name: row.name,
        language: row.language,
        category: row.category,
        components: toMetaComponents(draft),
        ...(row.category === 'marketing' && row.message_ttl_seconds ? { messageTtlSeconds: row.message_ttl_seconds } : {}),
        media,
      },
    };
  });

  let result: { externalTemplateId: string; status: string };
  try {
    result = await submit(input.submit);
  } catch (err) {
    await withWorkspace(pool, ctx(actor), async (db) => {
      await db.query(`update templates set status = 'draft', rejection_reason = $2, updated_at = now() where id = $1`, [id, 'WhatsApp did not accept the submission. Try again.']);
      await db.query(`update template_versions set status = 'draft', submitted_at = null where id = $1`, [input.versionId]);
    });
    throw new TemplateError('invalid', `WhatsApp did not accept the submission (${err instanceof Error ? err.message : 'error'}). Try again.`);
  }
  const status: TemplateStatus = result.status === 'APPROVED' ? 'approved' : result.status === 'REJECTED' ? 'rejected' : 'submitted';
  await withWorkspace(pool, ctx(actor), async (db) => {
    await db.query(
      `update templates set status = $2, external_template_id = $3, last_synced_at = now(), updated_at = now() where id = $1`,
      [id, status, result.externalTemplateId],
    );
    await db.query(
      `update template_versions set status = $2, provider_template_ref = $3, category = requested_category,
              decided_at = case when $2 in ('approved', 'rejected') then now() end where id = $1`,
      [input.versionId, status, result.externalTemplateId],
    );
  });
  return { status };
}

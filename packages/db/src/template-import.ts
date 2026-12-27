import { assertCan, type VariableSpec, type WorkspaceRole } from '@nudgely/core';
import { withWorkspace, type Pool } from './with-workspace';

/**
 * "Import approved templates" (E8 move-in). Templates belong to the brand's WhatsApp Business
 * Account, so the ones approved while at another provider are already usable once the number is
 * connected here. This copies the approved ones Nudgely does not have yet (same name and
 * language) as approved templates, so they need no new review. Templates with an image, video or
 * document header are left out: their sample file is not available to copy, so they are listed
 * for the brand to re-create.
 */
interface Actor {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export interface MetaTemplateItem {
  externalTemplateId: string;
  name: string;
  language: string;
  status: string;
  category: string;
  components?: unknown[];
}

export interface TemplateImportResult {
  imported: string[];
  alreadyHere: number;
  skipped: Array<{ name: string; language: string; reason: string }>;
}

type Comp = Record<string, unknown>;

/** Sample values for {{n}} from Meta's examples, so previews show something sensible. */
export function samplesFromComponents(components: Comp[]): Record<string, VariableSpec> {
  const out: Record<string, VariableSpec> = {};
  for (const c of components) {
    const type = String(c.type ?? '').toUpperCase();
    const ex = (c.example ?? {}) as { body_text?: unknown; header_text?: unknown };
    if (type === 'BODY') {
      const text = String(c.text ?? '');
      const vals = Array.isArray(ex.body_text) && Array.isArray(ex.body_text[0]) ? (ex.body_text[0] as unknown[]).map(String) : [];
      for (const m of text.matchAll(/\{\{(\d+)\}\}/g)) out[`body.${m[1]}`] = { sample: vals[Number(m[1]) - 1] ?? `value ${m[1]}` };
    } else if (type === 'HEADER' && String(c.format ?? '').toUpperCase() === 'TEXT') {
      const vals = Array.isArray(ex.header_text) ? (ex.header_text as unknown[]).map(String) : [];
      for (const m of String(c.text ?? '').matchAll(/\{\{(\d+)\}\}/g)) out[`header.${m[1]}`] = { sample: vals[Number(m[1]) - 1] ?? `value ${m[1]}` };
    }
  }
  return out;
}

export async function importApprovedTemplates(pool: Pool, actor: Actor, channelAccountId: string, items: MetaTemplateItem[]): Promise<TemplateImportResult> {
  assertCan(actor.role, 'templates.write');
  const result: TemplateImportResult = { imported: [], alreadyHere: 0, skipped: [] };
  return withWorkspace(pool, { workspaceId: actor.workspaceId, userId: actor.userId, actorType: 'user' }, async (db) => {
    const acc = await db.query(`select 1 from channel_accounts where id = $1 and channel = 'whatsapp' and status = 'active'`, [channelAccountId]);
    if (!acc.rowCount) throw new Error('That WhatsApp number is not connected.');
    for (const t of items) {
      if (t.status.toUpperCase() !== 'APPROVED') continue;
      const category = t.category.toLowerCase();
      const components = (Array.isArray(t.components) ? t.components : []) as Comp[];
      const skip = (reason: string) => result.skipped.push({ name: t.name, language: t.language, reason });
      if (!/^[a-z0-9_]{1,512}$/.test(t.name) || !t.language) {
        skip('Name not supported');
        continue;
      }
      if (!['marketing', 'utility', 'authentication'].includes(category)) {
        skip('Category not supported');
        continue;
      }
      if (!components.some((c) => String(c.type ?? '').toUpperCase() === 'BODY')) {
        skip('No message text came with it');
        continue;
      }
      if (components.some((c) => String(c.type ?? '').toUpperCase() === 'HEADER' && ['IMAGE', 'VIDEO', 'DOCUMENT', 'LOCATION'].includes(String(c.format ?? '').toUpperCase()))) {
        skip('Has an image, video or document header: re-create it here');
        continue;
      }
      if (components.some((c) => ['CAROUSEL', 'LIMITED_TIME_OFFER'].includes(String(c.type ?? '').toUpperCase()))) {
        skip('Carousel or limited-time offer: re-create it here');
        continue;
      }
      const exists = await db.query(`select 1 from templates where channel = 'whatsapp' and name = $1 and language = $2`, [t.name, t.language]);
      if (exists.rowCount) {
        result.alreadyHere++;
        continue;
      }
      const clean = components.map((c) => {
        const { example: _example, ...rest } = c;
        return rest;
      });
      const ins = await db.query<{ id: string }>(
        `insert into templates (workspace_id, channel, channel_account_id, name, language, category, status, external_template_id, last_synced_at, created_by)
         values ($1, 'whatsapp', $2, $3, $4, $5, 'approved', $6, now(), $7) returning id`,
        [actor.workspaceId, channelAccountId, t.name, t.language, category, t.externalTemplateId || null, actor.userId],
      );
      const id = ins.rows[0]!.id;
      const v = await db.query<{ id: string }>(
        `insert into template_versions (workspace_id, template_id, version, components, variable_bindings, category, requested_category, language, status,
                                        submitted_at, decided_at, provider_template_ref, created_by)
         values ($1, $2, 1, $3, $4, $5, $5, $6, 'approved', now(), now(), $7, $8) returning id`,
        [actor.workspaceId, id, JSON.stringify(clean), samplesFromComponents(components), category, t.language, t.externalTemplateId || null, actor.userId],
      );
      await db.query('update templates set current_version_id = $2 where id = $1', [id, v.rows[0]!.id]);
      result.imported.push(`${t.name} (${t.language})`);
    }
    await db.query(
      `insert into audit_logs (workspace_id, actor_type, actor_id, actor_label, action, target_type, target_id, after)
       values ($1, 'user', $2, (select email::text from users where id = $2), 'templates.imported_from_meta', 'channel_accounts', $3, $4)`,
      [actor.workspaceId, actor.userId, channelAccountId, { imported: result.imported.length, already_here: result.alreadyHere, skipped: result.skipped.length }],
    );
    return result;
  });
}

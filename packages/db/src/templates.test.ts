import { randomUUID } from 'node:crypto';
import { emptyDraft, type TemplateDraft } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPool,
  createTemplate,
  createWorkspace,
  deleteTemplate,
  getTemplate,
  listAuditLogs,
  listTemplates,
  saveTemplate,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('WhatsApp template drafts against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `t-owner-${run}@example.test` };
  const other = { id: randomUUID(), email: `t-other-${run}@example.test` };
  let ws: Membership;
  let ws2: Membership;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const draft = (over: Partial<TemplateDraft> = {}): TemplateDraft => ({
    ...emptyDraft('cod_confirm', 'utility', 'en'),
    body: 'Hi {{1}}, please confirm your order {{2}} worth ₹{{3}}. Thank you.',
    buttons: [{ type: 'quick_reply', text: 'Confirm' }, { type: 'quick_reply', text: 'Cancel' }],
    variables: {
      'body.1': { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' },
      'body.2': { sample: '#1042', binding: 'order.name' },
      'body.3': { sample: '1,299', binding: 'order.total' },
    },
    ...over,
  });

  beforeAll(async () => {
    for (const u of [owner, other]) await pool.query('insert into users (id, email) values ($1, $2)', [u.id, u.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Templates', slug: `tpl-${run}` });
    ws2 = await createWorkspace(pool, other.id, { name: 'Other', slug: `tpl2-${run}` });
  });
  afterAll(() => pool.end());

  let id: string;

  it('creates a draft without a WhatsApp account and slugs the name', async () => {
    ({ id } = await createTemplate(pool, as(), { name: 'COD Confirm', category: 'utility', language: 'en' }));
    const t = await getTemplate(pool, as(), id);
    expect(t).toMatchObject({ status: 'draft', attached: false, version: 1, currentIsDraft: true, everSubmitted: false });
    expect(t!.draft.name).toBe('cod_confirm');
    await expect(createTemplate(pool, as(), { name: 'cod confirm', category: 'utility', language: 'en' })).rejects.toMatchObject({ code: 'name_taken' });
    await expect(createTemplate(pool, as('analyst'), { name: 'x', category: 'utility', language: 'en' })).rejects.toThrow(/lacks templates.write/);
  });

  it('saves drafts in place and round-trips the content', async () => {
    const r = await saveTemplate(pool, as(), id, draft());
    expect(r).toEqual({ version: 1, newVersion: false, errors: 0, warnings: 0 });
    const t = await getTemplate(pool, as(), id);
    expect(t!.draft).toEqual(draft());
    expect(t!.versions).toHaveLength(1);

    await saveTemplate(pool, as(), id, draft({ variables: { ...draft().variables, 'body.9': { sample: 'stale' } } }));
    expect(Object.keys((await getTemplate(pool, as(), id))!.draft.variables)).toEqual(['body.1', 'body.2', 'body.3']);

    const wip = await saveTemplate(pool, as(), id, draft({ body: 'Hi {{1}} {{2}}' }));
    expect(wip.errors).toBeGreaterThan(0); // work in progress may be saved with problems
    await saveTemplate(pool, as(), id, draft());

    const list = await listTemplates(pool, as('analyst'));
    expect(list).toEqual([expect.objectContaining({ id, name: 'cod_confirm', status: 'draft', bodyPreview: expect.stringContaining('please confirm') })]);
  });

  it('starts a new version after submission and locks name and language', async () => {
    // Submission arrives with the WhatsApp integration; simulate it here.
    const acct = await pool.query<{ id: string }>(
      `insert into channel_accounts (workspace_id, channel, provider, display_name, whatsapp_billing_mode) values ($1, 'whatsapp', 'meta_cloud', 'Test', 'merchant_direct_meta') returning id`,
      [ws.workspaceId],
    );
    await pool.query(`update templates set channel_account_id = $2, status = 'submitted' where id = $1`, [id, acct.rows[0]!.id]);
    await pool.query(`update template_versions set status = 'submitted', submitted_at = now() where template_id = $1`, [id]);

    const r = await saveTemplate(pool, as(), id, draft({ footer: 'Team Chai Co' }));
    expect(r).toMatchObject({ version: 2, newVersion: true });
    const t = await getTemplate(pool, as(), id);
    expect(t).toMatchObject({ version: 2, currentIsDraft: true, everSubmitted: true, status: 'submitted' });
    expect(t!.versions.map((v) => `${v.version}:${v.status}`)).toEqual(['2:draft', '1:submitted']);
    const v1 = await pool.query(`select components from template_versions where template_id = $1 and version = 1`, [id]);
    expect(JSON.stringify(v1.rows[0].components)).not.toContain('Team Chai Co'); // submitted version untouched

    await expect(saveTemplate(pool, as(), id, draft({ name: 'renamed' }))).rejects.toMatchObject({ code: 'locked' });
    await expect(deleteTemplate(pool, as(), id)).rejects.toMatchObject({ code: 'locked' });
    await expect(pool.query(`update templates set channel_account_id = null where id = $1`, [id])).rejects.toThrow(/templates_submitted_needs_account/);
  });

  it('adds a language as a copy and deletes drafts', async () => {
    const hi = await createTemplate(pool, as(), { name: 'cod_confirm', category: 'utility', language: 'hi', copyFromId: id });
    const t = await getTemplate(pool, as(), hi.id);
    expect(t!.draft).toMatchObject({ name: 'cod_confirm', language: 'hi', footer: 'Team Chai Co' });
    await deleteTemplate(pool, as(), hi.id);
    expect(await getTemplate(pool, as(), hi.id)).toBeNull();

    const audit = await listAuditLogs(pool, as());
    expect(audit.entries.filter((e) => e.action.startsWith('template.')).map((e) => e.summary)).toEqual([
      'Template cod_confirm (hi) deleted',
      'Template cod_confirm (hi) created as a translation',
      'Template cod_confirm (en) created',
    ]);
  });

  it('is invisible to other workspaces', async () => {
    const otherActor = { workspaceId: ws2.workspaceId, userId: other.id, role: 'owner' as const };
    expect(await getTemplate(pool, otherActor, id)).toBeNull();
    expect(await listTemplates(pool, otherActor)).toEqual([]);
    await expect(saveTemplate(pool, otherActor, id, draft())).rejects.toMatchObject({ code: 'not_found' });
    // The same name is free in another workspace.
    await expect(createTemplate(pool, otherActor, { name: 'cod_confirm', category: 'utility', language: 'en' })).resolves.toBeTruthy();
  });
});

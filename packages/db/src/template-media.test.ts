import { randomUUID } from 'node:crypto';
import { emptyDraft } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  TemplateMediaError,
  addSandboxWhatsApp,
  createPool,
  createTemplate,
  createWorkspace,
  getMediaFile,
  purgeExpiredMedia,
  saveTemplate,
  submitTemplate,
  templateMediaForSend,
  uploadTemplateMedia,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

describe.skipIf(!url)('Template media against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `tm-owner-${run}@example.test` };
  const analyst = { id: randomUUID(), email: `tm-an-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  const as = (u: { id: string }, role: Membership['role']) => ({ workspaceId: ws.workspaceId, userId: u.id, role });
  const own = () => as(owner, 'owner');

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2), ($3, $4)', [owner.id, owner.email, analyst.id, analyst.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Template Media Co', slug: `tm-${run}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'analyst')`, [ws.workspaceId, analyst.id]);
    accountId = (await addSandboxWhatsApp(pool, own())).id;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('checks the file by its bytes and keeps it out of chat-file retention', async () => {
    await expect(uploadTemplateMedia(pool, own(), 'image', { bytes: new TextEncoder().encode('%PDF-1.4 x'), name: 'a.jpg' })).rejects.toBeInstanceOf(
      TemplateMediaError,
    );
    await expect(uploadTemplateMedia(pool, as(analyst, 'analyst'), 'image', { bytes: JPG })).rejects.toMatchObject({ name: 'ForbiddenError' });
    const f = await uploadTemplateMedia(pool, own(), 'image', { bytes: JPG, name: 'Diwali banner' });
    expect(f).toMatchObject({ mime: 'image/jpeg', filename: 'Diwali banner.jpg' });
    // Analysts see template images (not customer data), so the builder preview works for them.
    expect(await getMediaFile(pool, as(analyst, 'analyst'), f.id)).toMatchObject({ mime: 'image/jpeg' });
    await pool.query(`update media_files set created_at = now() - interval '400 days' where id = $1`, [f.id]);
    await purgeExpiredMedia(pool, ws.workspaceId);
    const r = await pool.query('select status from media_files where id = $1', [f.id]);
    expect(r.rows[0].status).toBe('stored');
  });

  it('sends the file with the submission and reuses one upload per number', async () => {
    const f = await uploadTemplateMedia(pool, own(), 'image', { bytes: JPG, name: 'sale.jpg' });
    const id = (await createTemplate(pool, own(), { name: 'Flash sale', category: 'marketing', language: 'en' })).id;
    await saveTemplate(pool, own(), id, {
      ...emptyDraft('flash_sale', 'marketing'),
      header: { type: 'image', mediaFileId: f.id },
      body: 'Flash sale today only!',
      footer: 'Reply STOP to unsubscribe',
    });
    let seen: unknown;
    const res = await submitTemplate(pool, own(), id, accountId, async (t) => {
      seen = t;
      return { externalTemplateId: 'sbx_m', status: 'APPROVED' };
    });
    expect(res.status).toBe('approved');
    expect(seen).toMatchObject({
      components: [{ type: 'HEADER', format: 'IMAGE', nudgely_media_file_id: f.id }, { type: 'BODY' }, { type: 'FOOTER' }],
      media: { [f.id]: { mime: 'image/jpeg', filename: 'sale.jpg' } },
    });

    let uploads = 0;
    const upload = async (file: { bytes: Uint8Array; mime: string }) => {
      uploads++;
      expect(file.mime).toBe('image/jpeg');
      return `meta-media-${uploads}`;
    };
    expect(await templateMediaForSend(pool, ws.workspaceId, accountId, f.id, upload)).toBe('meta-media-1');
    expect(await templateMediaForSend(pool, ws.workspaceId, accountId, f.id, upload)).toBe('meta-media-1');
    expect(uploads).toBe(1);
    // Older than the reuse window: upload again.
    await pool.query(`update template_media_uploads set uploaded_at = now() - interval '26 days' where media_file_id = $1`, [f.id]);
    expect(await templateMediaForSend(pool, ws.workspaceId, accountId, f.id, upload)).toBe('meta-media-2');
    await expect(templateMediaForSend(pool, ws.workspaceId, accountId, randomUUID(), upload)).rejects.toBeInstanceOf(TemplateMediaError);
  });

  it('refuses to submit when the header file is gone', async () => {
    const f = await uploadTemplateMedia(pool, own(), 'image', { bytes: JPG });
    const id = (await createTemplate(pool, own(), { name: 'Gone', category: 'marketing', language: 'en' })).id;
    await saveTemplate(pool, own(), id, {
      ...emptyDraft('gone', 'marketing'),
      header: { type: 'image', mediaFileId: f.id },
      body: 'Hello there, new stock!',
      footer: 'Reply STOP to unsubscribe',
    });
    await pool.query(`update media_files set bytes = null, status = 'purged' where id = $1`, [f.id]);
    await expect(submitTemplate(pool, own(), id, accountId, async () => ({ externalTemplateId: 'x', status: 'APPROVED' }))).rejects.toMatchObject({
      code: 'invalid',
    });
  });
});

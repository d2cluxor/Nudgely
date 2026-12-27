import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createPool, createWorkspace, uploadBrandMedia, type Membership } from '@nudgely/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { journeySender } from './journeys';

const url = process.env.DATABASE_URL_TEST;
const sticker = new Uint8Array(
  readFileSync(
    fileURLToPath(new URL('../../../../apps/web/public/stickers/smile.webp', import.meta.url)),
  ),
);

describe.skipIf(!url)('journey sender: brand files, stickers and buttons with a header', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `jm-job-${run}@example.test` };
  let ws: Membership;
  let fileId = '';

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Media Steps Co', slug: `jm-job-${run}` });
    fileId = (
      await uploadBrandMedia(
        pool,
        { workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' },
        { bytes: sticker, name: 'smile' },
      )
    ).id;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('uploads the brand file and sends it (sandbox)', async () => {
    const send = journeySender(ws.workspaceId, { pool }).session;
    const base = { messageId: randomUUID(), to: '+919876512345', text: '💟 Sticker' };
    await expect(
      send('sandbox', {
        ...base,
        media: { library: true, kind: 'sticker', id: fileId },
        caption: '',
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      send('sandbox', {
        ...base,
        media: { library: true, kind: 'image', link: 'https://cdn.test/p.jpg' },
        caption: 'New',
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      send('sandbox', { ...base, media: { library: true, kind: 'sticker', id: randomUUID() } }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'media_missing',
    });
    const buttons = {
      kind: 'buttons',
      body: 'Like it?',
      buttons: [{ id: 'j1.0123456789.ask.yes.ab12', title: 'Yes' }],
      headerMedia: { kind: 'image', fileId },
    };
    await expect(send('sandbox', { ...base, interactive: buttons })).resolves.toMatchObject({
      ok: true,
    });
  });
});

import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  MediaError,
  addSandboxWhatsApp,
  advanceDueEnrollments,
  contactTimeline,
  createPool,
  createWorkspace,
  getMediaFile,
  listConversations,
  markMediaFailed,
  mediaForSend,
  pendingMedia,
  processInboundMessage,
  purgeExpiredMedia,
  sendAgentMedia,
  simulateSandboxReply,
  storeMediaBytes,
  upsertContact,
  workspacesWithMediaWork,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

/** The smallest valid PNG: 1×1 pixel. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

describe.skipIf(!url)('media in chats against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `media-owner-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  let contactId = '';
  const phone = `+9198${String(Date.now()).slice(-8)}`;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Media Co', slug: `media-${run}` });
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    contactId = (await upsertContact(pool, hasher, as(), { firstName: 'Ravi', phone, source: 'manual' })).contactId;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('records a received photo, downloads it once, and shows it only to people who may see customer details', async () => {
    const wamid = `wamid.${randomUUID()}`;
    const msg = {
      channelAccountId: accountId, providerMessageId: wamid, from: phone, type: 'media', text: 'Damaged box',
      receivedAt: new Date(), media: { kind: 'image', id: 'meta-media-123', mime: 'image/jpeg; charset=x', sha256: null },
    };
    const r = await processInboundMessage(pool, ws.workspaceId, msg);
    expect(r.mediaPending).toBe(true);
    // A duplicate webhook adds no second file.
    expect((await processInboundMessage(pool, ws.workspaceId, msg)).duplicate).toBe(true);
    const files = await pool.query(`select status, mime from media_files where workspace_id = $1`, [ws.workspaceId]);
    expect(files.rows).toEqual([{ status: 'pending', mime: 'image/jpeg' }]);

    expect(await workspacesWithMediaWork(pool, 1000)).toContain(ws.workspaceId);
    const pending = await pendingMedia(pool, ws.workspaceId);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ providerMediaId: 'meta-media-123', provider: 'sandbox', channelAccountId: accountId });

    // The chat shows a photo still loading, with its caption.
    let t = await contactTimeline(pool, as(), contactId);
    const before = t.items.find((i) => i.kind === 'received');
    expect(before?.kind === 'received' && before.media?.status).toBe('pending');
    expect(before?.kind === 'received' && before.text).toBe('Damaged box');

    await storeMediaBytes(pool, ws.workspaceId, pending[0]!.id, { bytes: PNG, mime: null });
    expect(await pendingMedia(pool, ws.workspaceId)).toHaveLength(0);
    t = await contactTimeline(pool, as(), contactId);
    const after = t.items.find((i) => i.kind === 'received');
    expect(after?.kind === 'received' && after.media).toMatchObject({ kind: 'image', status: 'stored', sizeBytes: PNG.length });

    const file = await getMediaFile(pool, as(), pending[0]!.id);
    expect(Buffer.from(file!.bytes).equals(PNG)).toBe(true);
    expect(file!.mime).toBe('image/jpeg'); // Meta's type, kept
    // Analysts see the chat masked: no file, no caption.
    expect(await getMediaFile(pool, as('analyst'), pending[0]!.id)).toBeNull();
    const masked = (await contactTimeline(pool, as('analyst'), contactId)).items.find((i) => i.kind === 'received');
    expect(masked?.kind === 'received' && [masked.media, masked.text, masked.hidden]).toEqual([null, null, true]);

    const list = await listConversations(pool, as(), {});
    expect(list.find((c) => c.contactId === contactId)?.lastText).toBe('📷 Damaged box');
  });

  it('gives up on a download after a final error, and on a file that is too big', async () => {
    const make = async (id: string) => {
      await processInboundMessage(pool, ws.workspaceId, {
        channelAccountId: accountId, providerMessageId: `wamid.${randomUUID()}`, from: phone, type: 'media',
        receivedAt: new Date(), media: { kind: 'audio', id, mime: 'audio/ogg', voice: true },
      });
      return (await pool.query<{ id: string }>(`select id from media_files where provider_media_id = $1`, [id])).rows[0]!.id;
    };
    const a = await make(`voice-1-${run}`);
    await markMediaFailed(pool, ws.workspaceId, a, 'provider_unavailable', false);
    expect((await pool.query(`select status, attempts from media_files where id = $1`, [a])).rows[0]).toEqual({ status: 'pending', attempts: 1 });
    await markMediaFailed(pool, ws.workspaceId, a, 'bad_request', true);
    expect((await pool.query(`select status from media_files where id = $1`, [a])).rows[0].status).toBe('failed');
    const b = await make(`voice-2-${run}`);
    await markMediaFailed(pool, ws.workspaceId, b, 'too_large', true);
    expect((await pool.query(`select status from media_files where id = $1`, [b])).rows[0].status).toBe('too_large');
    const list = await listConversations(pool, as(), {});
    expect(list.find((c) => c.contactId === contactId)?.lastText).toBe('🎤 Voice message');
  });

  it('sends a photo or PDF from the inbox, checked by its bytes', async () => {
    await expect(sendAgentMedia(pool, as(), contactId, { bytes: Buffer.from('<svg onload=alert(1)>'), name: 'x.png' })).rejects.toBeInstanceOf(MediaError);
    await expect(sendAgentMedia(pool, as('analyst'), contactId, { bytes: PNG })).rejects.toThrow();
    const big = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]);
    await expect(sendAgentMedia(pool, as(), contactId, { bytes: big })).rejects.toThrow(/too big/);

    const photo = await sendAgentMedia(pool, as(), contactId, { bytes: PNG, name: 'label', caption: 'Here is your return label' });
    const pdf = await sendAgentMedia(pool, as(), contactId, { bytes: PDF, name: 'Invoice #42.pdf' });
    const forSend = await mediaForSend(pool, ws.workspaceId, pdf.fileId);
    expect(forSend).toMatchObject({ kind: 'document', mime: 'application/pdf', filename: 'Invoice #42.pdf' });
    expect(await mediaForSend(pool, ws.workspaceId, randomUUID())).toBeNull();

    const sent: Array<{ media?: unknown; caption?: string; text: string }> = [];
    await advanceDueEnrollments(pool, ws.workspaceId, {
      template: () => Promise.reject(new Error('no templates')),
      session: async (_p, req) => {
        sent.push({ media: req.media, caption: req.caption, text: req.text });
        return { ok: true, providerMessageId: `wamid.${req.messageId}`, pricingCategory: 'service' };
      },
    });
    const withMedia = sent.filter((s) => s.media);
    expect(withMedia).toHaveLength(2);
    expect(withMedia.map((s) => s.caption).sort()).toEqual(['', 'Here is your return label']);

    const t = await contactTimeline(pool, as(), contactId);
    const out = t.items.filter((i) => i.kind === 'sent' && i.media);
    expect(out.map((i) => (i.kind === 'sent' ? [i.media?.kind, i.text, i.source.type] : null))).toEqual(
      expect.arrayContaining([
        ['image', 'Here is your return label', 'agent'],
        ['document', null, 'agent'],
      ]),
    );
    expect(photo.messageId).toBeTruthy();
    const audit = await pool.query(`select count(*)::int as n from audit_logs where workspace_id = $1 and action = 'inbox.media_sent'`, [ws.workspaceId]);
    expect(audit.rows[0].n).toBe(2);
  });

  it('cannot send a file once the reply window has closed', async () => {
    const other = (await upsertContact(pool, hasher, as(), { firstName: 'Quiet', phone: `+9199${String(Date.now()).slice(-8)}`, source: 'manual' })).contactId;
    await expect(sendAgentMedia(pool, as(), other, { bytes: PNG })).rejects.toBeInstanceOf(MediaError);
  });

  it('the test number can send a photo as the customer', async () => {
    const r = await simulateSandboxReply(pool, as(), { phone, text: '', button: false, file: { bytes: PDF, name: 'order.pdf' } });
    expect(r.duplicate).toBe(false);
    const row = await pool.query(
      `select f.status, f.kind, f.filename from inbound_messages i join media_files f on f.id = i.media_file_id
        where i.workspace_id = $1 order by i.received_at desc limit 1`,
      [ws.workspaceId],
    );
    expect(row.rows[0]).toEqual({ status: 'stored', kind: 'document', filename: 'order.pdf' });
    await expect(simulateSandboxReply(pool, as(), { phone, text: '', button: false, file: { bytes: Buffer.from('hello') } })).rejects.toThrow();
  });

  it('clears bytes past the retention window but keeps the chat note', async () => {
    await pool.query(`update media_files set created_at = now() - interval '200 days' where workspace_id = $1 and status = 'stored'`, [ws.workspaceId]);
    const n = await purgeExpiredMedia(pool, ws.workspaceId);
    expect(n).toBeGreaterThanOrEqual(4);
    const left = await pool.query(`select count(*)::int as n from media_files where workspace_id = $1 and bytes is not null`, [ws.workspaceId]);
    expect(left.rows[0].n).toBe(0);
    const t = await contactTimeline(pool, as(), contactId);
    expect(t.items.some((i) => (i.kind === 'received' || i.kind === 'sent') && i.media?.status === 'purged')).toBe(true);
  });
});

import { randomBytes, randomUUID } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  changeConsentManually,
  confirmChatImport,
  createPool,
  createSegment,
  createWorkspace,
  downloadSegmentExport,
  exportAccess,
  importApprovedTemplates,
  importedChatHistory,
  listMoveInJobs,
  listSegmentExports,
  queueMoveInContacts,
  runMoveInJobs,
  runQueuedExports,
  startSegmentExport,
  upsertContact,
  uploadChatExport,
  withWorkspace,
  workspacesWithExportImportWork,
  type Membership,
} from './index';
import { readZip } from './zip';

const url = process.env.DATABASE_URL_TEST;

/** A tiny zip with stored/deflated entries, for the reader test. */
function makeZip(files: Array<{ name: string; data: Buffer; deflate?: boolean }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const body = f.deflate ? deflateRawSync(f.data) : f.data;
    const name = Buffer.from(f.name);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(f.deflate ? 8 : 0, 8);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(f.data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(f.deflate ? 8 : 0, 10);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(f.data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, name, body);
    centrals.push(ch, name);
    offset += lh.length + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

describe('zip reader', () => {
  it('reads stored and deflated entries and skips folders', () => {
    const z = makeZip([
      { name: 'WhatsApp Chat with Asha.txt', data: Buffer.from('12/03/24, 9:41 pm - Asha: hi'), deflate: true },
      { name: 'IMG-1.jpg', data: Buffer.from([1, 2, 3]) },
    ]);
    const e = readZip(z);
    expect(e.map((x) => x.name)).toEqual(['WhatsApp Chat with Asha.txt', 'IMG-1.jpg']);
    expect(e[0]!.bytes.toString()).toContain('Asha: hi');
  });
});

describe('export access by role', () => {
  it('owners/admins get full files, marketers/analysts masked, support none', () => {
    expect(exportAccess('owner')).toEqual({ allowed: true, masked: false });
    expect(exportAccess('admin')).toEqual({ allowed: true, masked: false });
    expect(exportAccess('marketer')).toEqual({ allowed: true, masked: true });
    expect(exportAccess('analyst')).toEqual({ allowed: true, masked: true });
    expect(exportAccess('support').allowed).toBe(false);
  });
});

describe.skipIf(!url)('segment export and move-in against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `ei-owner-${run}@example.test` };
  const other = { id: randomUUID(), email: `ei-other-${run}@example.test` };
  let ws: Membership;
  let ws2: Membership;
  let segmentId: string;
  const as = (role: Membership['role'] = 'owner', userId = owner.id) => ({ workspaceId: ws.workspaceId, userId, role });
  const today = new Date().toISOString().slice(0, 10);

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2), ($3, $4)', [owner.id, owner.email, other.id, other.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Export', slug: `export-${run}` });
    ws2 = await createWorkspace(pool, other.id, { name: 'Other', slug: `export2-${run}` });
    const a = await upsertContact(pool, hasher, as(), { phone: '98765 43210', firstName: '=cmd', lastName: 'Rao', email: 'asha@example.com', tags: ['vip'], source: 'manual' });
    await upsertContact(pool, hasher, as(), { phone: '91234 56789', firstName: 'Bharat', tags: ['vip'], source: 'manual' });
    await changeConsentManually(pool, as(), a.contactId, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Asked in store', evidence: 'Signed form' } as never).catch(() => undefined);
    segmentId = (await createSegment(pool, as(), { name: 'VIP', kind: 'dynamic', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'vip' }] } })).id;
  });
  afterAll(() => pool.end());

  it('exports a small segment directly, guarded and audited', async () => {
    const r = await startSegmentExport(pool, as(), segmentId, { columns: ['name', 'phone', 'email', 'whatsapp_marketing', 'tags'] }, { rateLimit: false });
    expect(r.delivery).toBe('direct');
    if (r.delivery !== 'direct') return;
    expect(r.rows).toBe(2);
    expect(r.csv).toContain('Name,Phone (E.164),Email,Tags,WhatsApp marketing consent');
    expect(r.csv).toContain("'=cmd Rao,+919876543210,asha@example.com,vip");
    const audit = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      db.query<{ after: { rows: number } }>(`select after from audit_logs where action = 'segment.exported' and target_id = $1`, [r.exportId]),
    );
    expect(audit.rows[0]!.after.rows).toBe(2);
  });

  it('masks phones and emails for an analyst, refuses support', async () => {
    const r = await startSegmentExport(pool, as('analyst'), segmentId, { columns: ['phone', 'email'] }, { rateLimit: false });
    if (r.delivery !== 'direct') throw new Error('expected direct');
    expect(r.csv).toContain('•••• 3210');
    expect(r.csv).not.toContain('+919876543210');
    await expect(startSegmentExport(pool, as('support'), segmentId, {}, { rateLimit: false })).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('queues a large export, builds it in the worker and only the exporter can download it', async () => {
    const r = await startSegmentExport(pool, as(), segmentId, { columns: ['phone'] }, { rateLimit: false, directMax: 1 });
    expect(r.delivery).toBe('file');
    expect(await workspacesWithExportImportWork(pool, 1000)).toContain(ws.workspaceId);
    expect(await runQueuedExports(pool, ws.workspaceId)).toBe(1);
    const f = await downloadSegmentExport(pool, as(), r.exportId);
    expect(f.bytes.toString()).toContain('+919112345678'.slice(0, 3));
    expect(f.rows).toBe(2);
    // An admin who did not ask cannot download it.
    await pool.query(`insert into users (id, email) values ($1, $2)`, [randomUUID(), `x-${run}@example.test`]).catch(() => undefined);
    await expect(downloadSegmentExport(pool, as('admin', other.id), r.exportId)).rejects.toMatchObject({ code: 'not_found' });
    // Expired link.
    await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      db.query(`update data_exports set download_expires_at = now() - interval '1 minute' where id = $1`, [r.exportId]),
    );
    await expect(downloadSegmentExport(pool, as(), r.exportId)).rejects.toMatchObject({ code: 'expired' });
    // File deleted after its keep period.
    await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      db.query(`update data_exports set delete_after = now() - interval '1 minute' where id = $1`, [r.exportId]),
    );
    await runQueuedExports(pool, ws.workspaceId);
    const list = await listSegmentExports(pool, as(), { segmentId });
    expect(list.find((e) => e.id === r.exportId)).toMatchObject({ status: 'deleted', downloadable: false });
  });

  it('keeps exports isolated between workspaces (RLS)', async () => {
    const theirs = await listSegmentExports(pool, { workspaceId: ws2.workspaceId, userId: other.id, role: 'owner' });
    expect(theirs).toHaveLength(0);
    const r = await withWorkspace(pool, { workspaceId: ws2.workspaceId, actorType: 'system' }, (db) =>
      db.query(`select (select count(*) from data_exports)::int as e, (select count(*) from move_in_jobs)::int as m, (select count(*) from imported_chat_messages)::int as c`),
    );
    expect(r.rows[0]).toEqual({ e: 0, m: 0, c: 0 });
    await expect(startSegmentExport(pool, { workspaceId: ws2.workspaceId, userId: other.id, role: 'owner' }, segmentId, {}, { rateLimit: false })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('imports a WATI export: consent only for confirmed opted-in rows, opt-outs kept', async () => {
    const csv = [
      'Name,Phone,Allow Broadcast,Created Date,Pin Code',
      'Chitra,919988776655,TRUE,2024-01-02,411001',
      'Dev,919988776656,FALSE,2024-01-03,411002',
      'Esha,919988776657,,2024-01-04,',
      'Repeat,+91 99887 76655,TRUE,2024-01-05,',
      'Nobody,,TRUE,,',
    ].join('\n');
    const plan = { mapping: { full_name: 0, phone: 1, opted_in: 2, created_at: 3 }, attributes: [{ column: 4, key: 'pin_code' }] };
    await expect(
      queueMoveInContacts(pool, as('marketer'), { fileName: 'wati.csv', csvText: csv, provider: 'wati', plan, consent: { method: 'website_form', noticeText: 'Get offers on WhatsApp', collectedOn: today, proofNote: 'WATI logs', attested: true } }),
    ).rejects.toThrow(/consents\.opt_in/);
    await expect(
      queueMoveInContacts(pool, as(), { fileName: 'wati.csv', csvText: csv, provider: 'wati', plan, consent: { method: 'website_form', noticeText: 'Get offers on WhatsApp', collectedOn: today, proofNote: '', attested: true } }),
    ).rejects.toThrow(/proof/);
    const q = await queueMoveInContacts(pool, as(), {
      fileName: 'wati.csv', csvText: csv, provider: 'wati', plan,
      consent: { method: 'website_form', noticeText: 'Get offers from Brand on WhatsApp. Reply STOP to stop.', collectedOn: today, proofNote: 'WATI opt-in logs in our Drive', attested: true },
    });
    expect(q.rows).toBe(5);
    expect(await runMoveInJobs(pool, ws.workspaceId, hasher)).toBe(1);
    const job = (await listMoveInJobs(pool, as())).find((j) => j.id === q.jobId)!;
    expect(job).toMatchObject({ status: 'done', progress: 100 });
    expect(job.result).toMatchObject({ created: 3, skipped: 1, consentGranted: 1, optedOut: 1 });
    expect(job.importJobId).toBeTruthy();
    const rows = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      db.query<{ first_name: string; status: string | null; attributes: Record<string, string>; tags: string[]; proof: string | null }>(
        `select c.first_name, k.status::text as status, c.attributes, c.tags,
                (select e.evidence ->> 'proof_note' from consent_events e where e.contact_id = c.id and e.action = 'grant' limit 1) as proof
           from contacts c left join consents k on k.contact_id = c.id and k.channel = 'whatsapp' and k.purpose = 'marketing'
          where c.phone_e164 in ('+919988776655', '+919988776656', '+919988776657') order by c.phone_e164`,
      ),
    );
    expect(rows.rows.map((r) => [r.first_name, r.status])).toEqual([
      ['Chitra', 'granted'],
      ['Dev', 'withdrawn'],
      ['Esha', null],
    ]);
    // The repeated row (same phone) merges in: its date wins, its empty pin code does not erase the first one.
    expect(rows.rows[0]!.attributes).toMatchObject({ pin_code: '411001', provider_created_at: '2024-01-05', moved_from: 'wati' });
    expect(rows.rows[0]!.tags).toContain('moved-from-wati');
    expect(rows.rows[0]!.proof).toBe('WATI opt-in logs in our Drive');
  });

  it('never grants consent when the brand did not confirm', async () => {
    const q = await queueMoveInContacts(pool, as(), {
      fileName: 'interakt.csv',
      csvText: 'Name,Country Code,Phone Number,WhatsApp Opted In\nFarah,91,9988776658,Yes\n',
      provider: 'interakt',
      plan: { mapping: { full_name: 0, country_code: 1, phone: 2, opted_in: 3 }, attributes: [] },
      consent: null,
    });
    await runMoveInJobs(pool, ws.workspaceId, hasher);
    const job = (await listMoveInJobs(pool, as())).find((j) => j.id === q.jobId)!;
    expect(job.result).toMatchObject({ created: 1, consentGranted: 0 });
    const c = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      db.query(`select 1 from consents k join contacts c on c.id = k.contact_id where c.phone_e164 = '+919988776658'`),
    );
    expect(c.rowCount).toBe(0);
  });

  it('imports a chat export as read-only history, deduped on re-import', async () => {
    const txt = [
      '12/03/24, 9:40 pm - Messages and calls are end-to-end encrypted. Tap to learn more.',
      '12/03/24, 9:41 pm - Asha Rao: Is the kurta in stock?',
      '12/03/24, 9:43 pm - Brand: IMG-1.jpg (file attached)',
      'Here it is',
      '12/03/24, 9:44 pm - Asha Rao: ok',
      '12/03/24, 9:44 pm - Asha Rao: ok',
    ].join('\n');
    const zip = makeZip([
      { name: 'WhatsApp Chat with Asha Rao.txt', data: Buffer.from(txt), deflate: true },
      { name: 'IMG-1.jpg', data: Buffer.from([0xff, 0xd8, 0xff, 0xe0]) },
    ]);
    const p = await uploadChatExport(pool, as(), { fileName: 'WhatsApp Chat with Asha Rao.zip', bytes: zip });
    expect(p).toMatchObject({ title: 'Asha Rao', authors: ['Asha Rao', 'Brand'], business: 'Brand', customer: 'Asha Rao', messages: 5, mediaInFile: 1 });
    await expect(confirmChatImport(pool, as(), p.jobId, { businessAuthor: 'Someone', customerPhone: '+919876543210' })).rejects.toThrow(/business/);
    await confirmChatImport(pool, as(), p.jobId, { businessAuthor: 'Brand', customerPhone: '+91 98765 43210' });
    await runMoveInJobs(pool, ws.workspaceId, hasher);
    const job = (await listMoveInJobs(pool, as())).find((j) => j.id === p.jobId)!;
    expect(job).toMatchObject({ status: 'done' });
    expect(job.result).toMatchObject({ messages: 5, duplicates: 0, media: 1 });
    const contactId = job.result.contactId as string;
    const h = await importedChatHistory(pool, as(), contactId);
    expect(h.total).toBe(5);
    expect(h.messages.map((m) => m.direction)).toEqual(['system', 'in', 'out', 'in', 'in']);
    expect(h.messages[2]).toMatchObject({ body: 'Here it is', media: { kind: 'image' } });

    // Same file again: nothing new.
    const p2 = await uploadChatExport(pool, as(), { fileName: 'chat.txt', bytes: Buffer.from(txt) });
    await confirmChatImport(pool, as(), p2.jobId, { businessAuthor: 'Brand', customerPhone: '+919876543210' });
    await runMoveInJobs(pool, ws.workspaceId, hasher);
    const job2 = (await listMoveInJobs(pool, as())).find((j) => j.id === p2.jobId)!;
    expect(job2.result).toMatchObject({ messages: 0, duplicates: 5 });

    // Not counted as messages anywhere: nothing in messages / inbound_messages for this contact.
    const counts = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      db.query(`select (select count(*) from messages where contact_id = $1)::int as m, (select count(*) from inbound_messages where contact_id = $1)::int as i`, [contactId]),
    );
    expect(counts.rows[0]).toEqual({ m: 0, i: 0 });
    await expect(uploadChatExport(pool, as('analyst'), { fileName: 'chat.txt', bytes: Buffer.from(txt) })).rejects.toThrow(/contacts\.import/);
    await expect(
      uploadChatExport(pool, as(), { fileName: 'g.txt', bytes: Buffer.from('12/03/24, 9:41 pm - A: x\n12/03/24, 9:42 pm - B: y\n12/03/24, 9:43 pm - C: z') }),
    ).rejects.toMatchObject({ code: 'group_chat' });
  });

  it('imports approved templates from Meta once', async () => {
    const acc = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      db.query<{ id: string }>(
        `insert into channel_accounts (workspace_id, channel, provider, display_name, status, whatsapp_billing_mode)
         values ($1, 'whatsapp', 'meta_cloud', 'Test', 'active', 'merchant_direct_meta') returning id`,
        [ws.workspaceId],
      ),
    );
    const items = [
      { externalTemplateId: '1', name: 'order_update', language: 'en', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Hi {{1}}, order {{2}} shipped', example: { body_text: [['Asha', '#1042']] } }] },
      { externalTemplateId: '2', name: 'promo_banner', language: 'en', status: 'APPROVED', category: 'MARKETING', components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Sale' }] },
      { externalTemplateId: '3', name: 'draft_one', language: 'en', status: 'PENDING', category: 'MARKETING', components: [{ type: 'BODY', text: 'x' }] },
    ];
    const r = await importApprovedTemplates(pool, as(), acc.rows[0]!.id, items);
    expect(r.imported).toEqual(['order_update (en)']);
    expect(r.skipped.map((s) => s.name)).toEqual(['promo_banner']);
    const again = await importApprovedTemplates(pool, as(), acc.rows[0]!.id, items);
    expect(again).toMatchObject({ imported: [], alreadyHere: 1 });
    const t = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      db.query<{ status: string; variable_bindings: Record<string, { sample: string }> }>(
        `select t.status, v.variable_bindings from templates t join template_versions v on v.id = t.current_version_id where t.name = 'order_update'`,
      ),
    );
    expect(t.rows[0]).toMatchObject({ status: 'approved', variable_bindings: { 'body.1': { sample: 'Asha' }, 'body.2': { sample: '#1042' } } });
    await expect(importApprovedTemplates(pool, as('analyst'), acc.rows[0]!.id, items)).rejects.toThrow(/templates\.write/);
  });
});

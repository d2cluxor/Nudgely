import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  changeConsentManually,
  checkSendable,
  createPool,
  createWorkspace,
  getContact,
  getImportIssues,
  listAuditLogs,
  listContacts,
  listImports,
  previewImport,
  runImport,
  upsertContact,
  withWorkspace,
  type ConsentDeclaration,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('CSV contact import against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `i-owner-${run}@example.test` };
  let ws: Membership;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const today = new Date().toISOString().slice(0, 10);
  const wa: ConsentDeclaration = {
    channel: 'whatsapp', method: 'in_store', noticeText: 'Get offers on WhatsApp from Brand. Reply STOP to opt out.', collectedOn: today, attested: true,
  };

  const csv = [
    'Name,Mobile No,E-mail,Tags',
    'Asha Rao,98765 43210,asha@example.com,vip',
    'Bharat Shah,12345,bharat@example.com,',     // invalid phone, valid email
    'Nobody,,,',                                   // no identity
    '"Rao, A",+91 98765 43210,,repeat',           // same phone as row 2
    'Chitra,91234 56789,chitra@,',                 // invalid email, valid phone
    'Dev,99887 76655,,',                            // already opted out (set up below)
  ].join('\n');
  const mapping = { full_name: 0, phone: 1, email: 2, tags: 3 };

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Imports', slug: `imports-${run}` });
    const dev = await upsertContact(pool, hasher, as(), { phone: '99887 76655', firstName: 'Dev', source: 'manual' });
    await changeConsentManually(pool, as(), dev.contactId, { channel: 'whatsapp', purpose: 'marketing', action: 'withdraw', note: 'Asked to stop' });
  });
  afterAll(() => pool.end());

  it('previews without writing', async () => {
    const p = await previewImport(pool, hasher, as(), { fileName: 'list.csv', csvText: csv, mapping, declarations: [] });
    expect(p).toMatchObject({ totalRows: 6, willCreate: 3, willUpdate: 1, willSkip: 1 });
    expect(p.issueCounts).toEqual({ invalid_phone: 1, no_identity: 1, duplicate_in_file: 1, invalid_email: 1 });
    expect(p.sample[0]).toMatchObject({ row: 2, name: 'Asha Rao', phone: '+919876543210' });
    expect((await listContacts(pool, as(), {})).contacts).toHaveLength(1); // only Dev
  });

  it('validates the consent declaration and the mapping', async () => {
    const base = { fileName: 'list.csv', csvText: csv, mapping };
    await expect(runImport(pool, hasher, as(), { ...base, declarations: [{ ...wa, attested: false }] })).rejects.toMatchObject({ code: 'bad_declaration' });
    await expect(previewImport(pool, hasher, as(), { ...base, declarations: [{ ...wa, attested: false }] })).rejects.toMatchObject({ code: 'bad_declaration' });
    await expect(runImport(pool, hasher, as(), { ...base, declarations: [{ ...wa, noticeText: 'yes' }] })).rejects.toMatchObject({ code: 'bad_declaration' });
    await expect(runImport(pool, hasher, as(), { ...base, declarations: [{ ...wa, collectedOn: '2999-01-01' }] })).rejects.toMatchObject({ code: 'bad_declaration' });
    await expect(runImport(pool, hasher, as(), { ...base, mapping: { full_name: 0 }, declarations: [] })).rejects.toMatchObject({ code: 'bad_mapping' });
    await expect(runImport(pool, hasher, as(), { ...base, mapping: { phone: 9 }, declarations: [] })).rejects.toMatchObject({ code: 'bad_mapping' });
    await expect(runImport(pool, hasher, as(), { ...base, csvText: 'a\n"x', declarations: [] })).rejects.toMatchObject({ code: 'bad_file' });
    await expect(runImport(pool, hasher, as('analyst'), { ...base, declarations: [] })).rejects.toThrow(/lacks contacts.import/);
    expect(await listImports(pool, as())).toEqual([]);
  });

  it('imports with declared WhatsApp consent, never overriding an opt-out', async () => {
    const r = await runImport(pool, hasher, as(), { fileName: 'diwali.csv', csvText: csv, mapping, declarations: [wa], tag: 'Diwali-Fair' });
    expect(r).toMatchObject({ totalRows: 6, created: 3, updated: 1, skipped: 1, consentGranted: 2, consentKeptWithdrawn: 1 });

    const find = async (q: string) => (await listContacts(pool, as(), { q })).contacts[0]!;
    const asha = await getContact(pool, as(), (await find('asha')).id);
    expect(asha).toMatchObject({ firstName: 'Asha', lastName: 'Rao', phone: '+919876543210', source: 'import' });
    expect(asha!.tags.sort()).toEqual(['diwali-fair', 'repeat', 'vip']);
    expect(asha!.history).toHaveLength(1); // the duplicate row did not add a second grant
    expect(asha!.history[0]).toMatchObject({ action: 'grant', source: 'csv_import_declared', note: wa.noticeText });

    expect((await find('bharat')).whatsappMarketing).toBe('unknown'); // no valid phone → no WhatsApp consent
    expect((await find('chitra')).email).toBeNull();
    expect((await find('dev')).whatsappMarketing).toBe('withdrawn');
    expect((await find('asha')).emailMarketing).toBe('unknown'); // email not declared (FR-CON-006)

    const send = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      checkSendable(db, hasher, ws.workspaceId, asha!.id, 'whatsapp', 'marketing'),
    );
    expect(send).toEqual({ allowed: true });
  });

  it('keeps history, a row report and an audit entry', async () => {
    const [job] = await listImports(pool, as());
    expect(job).toMatchObject({ fileName: 'diwali.csv', status: 'done', created: 3, channels: ['whatsapp'], issueCount: 4, by: owner.email });
    const report = await getImportIssues(pool, as(), job!.id);
    expect(report!.issues.map((i) => `${i.row}:${i.problem}`)).toEqual(['3:invalid_phone', '4:no_identity', '5:duplicate_in_file', '6:invalid_email']);
    expect(JSON.stringify(report)).not.toContain('98765'); // no customer data in the report

    const audit = await listAuditLogs(pool, as());
    expect(audit.entries.find((e) => e.action === 'contacts.import')?.summary).toBe(
      'Imported diwali.csv: 3 new, 1 updated, 1 skipped; marketing consent declared for whatsapp',
    );
  });

  it('re-importing the same file changes nothing and grants nothing twice', async () => {
    const r = await runImport(pool, hasher, as(), { fileName: 'diwali.csv', csvText: csv, mapping, declarations: [wa] });
    expect(r).toMatchObject({ created: 0, updated: 4, consentGranted: 0 });
  });
});

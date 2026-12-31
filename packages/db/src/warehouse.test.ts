import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExportRow } from '@nudgely/core';
import { WarehouseError, type WarehouseBatch, type WarehouseTarget, type WarehouseWriter } from '@nudgely/core/ports';
import {
  CredentialVault,
  IdentityHasher,
  changeConsentManually,
  createPool,
  createWarehouseExport,
  createWorkspace,
  decideErasure,
  disconnectWarehouseExport,
  listErasureRequests,
  listWarehouseExports,
  requestErasure,
  requestWarehouseExportRun,
  resetWarehouseExport,
  runHealthCheck,
  runWarehouseExport,
  updateWarehouseExport,
  upsertContact,
  warehouseExportRuns,
  warehouseExportsDue,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

/** In-memory destination: rows per table, keyed by file name (so re-writes overwrite). */
class MemoryWriter implements WarehouseWriter {
  files = new Map<string, ExportRow[]>();
  failWith: WarehouseError | null = null;
  async verify() {
    if (this.failWith) throw this.failWith;
  }
  async write(b: WarehouseBatch) {
    if (this.failWith) throw this.failWith;
    const key = `${b.table.name}/${b.after.at?.toISOString() ?? 'start'}_${b.after.id ?? '0'}`;
    this.files.set(key, b.rows);
    return { rows: b.rows.length, location: key };
  }
  rows(table: string): ExportRow[] {
    return [...this.files.entries()].filter(([k]) => k.startsWith(`${table}/`)).flatMap(([, v]) => v);
  }
}

describe.skipIf(!url)('warehouse export against Postgres', () => {
  const pool = createPool(url ?? '');
  const keys = new LocalKeyProvider(randomBytes(32).toString('base64'));
  const vault = new CredentialVault(keys);
  const hasher = new IdentityHasher(keys);
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `wh-owner-${run}@example.test` };
  const dev = { id: randomUUID(), email: `wh-dev-${run}@example.test` };
  const mkt = { id: randomUUID(), email: `wh-mkt-${run}@example.test` };
  let ws: Membership;
  const writer = new MemoryWriter();
  const targets: WarehouseTarget[] = [];
  const writerFor = (t: WarehouseTarget) => {
    targets.push(t);
    return writer;
  };
  const as = (who = owner, role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: who.id, role });
  const s3 = {
    destination: 's3',
    bucket: 'chaico-data',
    prefix: 'nudgely',
    region: 'ap-south-1',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  };
  let exportId = '';
  let hashKey = '';
  let asha = '';
  const later = () => ({ now: new Date(Date.now() + 1000), lagMs: 0 });

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2), ($3, $4), ($5, $6)', [owner.id, owner.email, dev.id, dev.email, mkt.id, mkt.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Co', slug: `wh-${run}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'developer'), ($1, $3, 'marketer')`, [ws.workspaceId, dev.id, mkt.id]);
    asha = (await upsertContact(pool, hasher, as(), { firstName: 'Asha', phone: '9876543210', email: 'Asha@Example.test', source: 'manual' })).contactId;
    await changeConsentManually(pool, as(), asha, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    for (let i = 0; i < 4; i++) await upsertContact(pool, hasher, as(), { firstName: `C${i}`, phone: `98765000${10 + i}`, source: 'manual' });
  });
  afterAll(() => pool.end());

  it('connects only for owner, admin and developer; personal data only for owner and admin; checks the key first', async () => {
    await expect(createWarehouseExport(pool, vault, writerFor, as(mkt, 'marketer'), s3)).rejects.toMatchObject({ name: 'ForbiddenError' });
    await expect(createWarehouseExport(pool, vault, writerFor, as(dev, 'developer'), { ...s3, includePii: true })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(createWarehouseExport(pool, vault, writerFor, as(), { ...s3, bucket: 's3://bad/x' })).rejects.toMatchObject({ code: 'invalid', field: 'bucket' });
    writer.failWith = new WarehouseError('forbidden', false, 'AccessDenied');
    await expect(createWarehouseExport(pool, vault, writerFor, as(), s3)).rejects.toMatchObject({ code: 'rejected' });
    writer.failWith = new WarehouseError('unavailable', true);
    await expect(createWarehouseExport(pool, vault, writerFor, as(), s3)).rejects.toMatchObject({ code: 'unavailable' });
    writer.failWith = null;

    const r = await createWarehouseExport(pool, vault, writerFor, as(dev, 'developer'), { ...s3, tables: ['contacts', 'consents', 'messages'] });
    exportId = r.id;
    hashKey = r.hashKey;
    expect(hashKey).toMatch(/^[0-9a-f]{64}$/);
    const [e] = await listWarehouseExports(pool, as(mkt, 'marketer'));
    expect(e).toMatchObject({ destination: 's3', status: 'active', includePii: false, schedule: 'daily', tables: ['contacts', 'consents', 'messages', 'erasures'] });
    expect(e!.config).toMatchObject({ bucket: 'chaico-data', region: 'ap-south-1', accessKeyHint: '…MPLE' });
    const leaked = await pool.query(`select count(*)::int as n from warehouse_exports where config::text like '%EXAMPLEKEY%' or config::text like $1`, [`%${hashKey}%`]);
    expect(leaked.rows[0].n).toBe(0);
    const creds = await pool.query(`select count(*)::int as n from provider_credentials where workspace_id = $1 and provider like 'warehouse%' and revoked_at is null`, [ws.workspaceId]);
    expect(creds.rows[0].n).toBe(2);
    const audit = await pool.query(`select action from audit_logs where workspace_id = $1 and target_type = 'warehouse_exports'`, [ws.workspaceId]);
    expect(audit.rows.map((x) => x.action)).toContain('warehouse_export.connected');
  });

  it('is due right away and backfills everything on the first run, hashing personal data', async () => {
    const due = await warehouseExportsDue(pool, 1000);
    expect(due).toContainEqual({ workspaceId: ws.workspaceId, exportId });
    const s = await runWarehouseExport(pool, vault, writerFor, ws.workspaceId, exportId, later());
    expect(s).toMatchObject({ status: 'succeeded', rows: { contacts: 5, consents: 1, messages: 0, erasures: 0 }, more: false });
    // The worker decrypted the stored key for the destination.
    expect(targets.at(-1)).toMatchObject({ destination: 's3', credentials: { accessKeyId: 'AKIAIOSFODNN7EXAMPLE' }, config: { bucket: 'chaico-data' } });
    const c = writer.rows('contacts').find((r) => r.id === asha)!;
    expect(c).toMatchObject({ first_name: null, phone: null, email: null, erased: false });
    expect(c.phone_hash).toMatch(/^[0-9a-f]{64}$/);
    const { createHmac } = await import('node:crypto');
    expect(c.email_hash).toBe(createHmac('sha256', hashKey).update('asha@example.test').digest('hex'));
    const [runRow] = await warehouseExportRuns(pool, as(), exportId);
    expect(runRow).toMatchObject({ status: 'succeeded', trigger: 'manual', backfill: true, rowCounts: { contacts: 5, consents: 1 } });
    const [e] = await listWarehouseExports(pool, as());
    expect(e!.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    expect(e!.progress.find((p) => p.table === 'contacts')).toMatchObject({ rows: 5 });
    expect(e!.progress.find((p) => p.table === 'contacts')!.backfilledAt).not.toBeNull();
    expect(await warehouseExportsDue(pool, 1000)).not.toContainEqual({ workspaceId: ws.workspaceId, exportId });
  });

  it('copies only changed rows next time, in pages, and re-runs are idempotent', async () => {
    const files = writer.files.size;
    let s = await runWarehouseExport(pool, vault, writerFor, ws.workspaceId, exportId, later());
    // Not due, but a direct run still works: nothing changed.
    expect(s).toMatchObject({ status: 'succeeded', rows: { contacts: 0, consents: 0 } });
    expect(writer.files.size).toBe(files);
    await pool.query(`update contacts set city = 'Pune' where id = $1`, [asha]);
    s = await runWarehouseExport(pool, vault, writerFor, ws.workspaceId, exportId, { ...later(), pageRows: 1 });
    expect(s.rows.contacts).toBe(1);
    // Paging with a cap continues soon.
    await pool.query(`update contacts set tags = '{x}' where workspace_id = $1`, [ws.workspaceId]);
    s = await runWarehouseExport(pool, vault, writerFor, ws.workspaceId, exportId, { ...later(), pageRows: 2, maxRowsPerRun: 2 });
    expect(s).toMatchObject({ more: true });
    expect(s.rows.contacts).toBe(2);
    const [e] = await listWarehouseExports(pool, as());
    expect(e!.nextRunAt!.getTime() - Date.now()).toBeLessThan(2 * 60_000);
    s = await runWarehouseExport(pool, vault, writerFor, ws.workspaceId, exportId, { ...later(), pageRows: 2 });
    expect(s.rows.contacts).toBe(3);
    // Reset copies everything again, into the same file names as the first backfill.
    const before = writer.files.size;
    await resetWarehouseExport(pool, as(dev, 'developer'), exportId);
    await runWarehouseExport(pool, vault, writerFor, ws.workspaceId, exportId, later());
    expect(writer.files.size).toBe(before);
  });

  it('erased contacts become tombstones and are listed in erasures', async () => {
    await requestErasure(pool, as(), asha, { verification: 'Customer wrote from the email on file', customerAsked: true });
    const [req] = await listErasureRequests(pool, as());
    await decideErasure(pool, as(), req!.id, { approve: true });
    await updateWarehouseExport(pool, as(), exportId, { includePii: true });
    const s = await runWarehouseExport(pool, vault, writerFor, ws.workspaceId, exportId, later());
    expect(s.rows.erasures).toBe(1);
    const tomb = writer.files.get('contacts/start_0')!.find((r) => r.id === asha)!;
    expect(tomb).toMatchObject({ erased: true, first_name: null, phone: null, email: null, phone_hash: null, email_hash: null });
    expect(writer.rows('erasures')).toEqual([expect.objectContaining({ contact_id: asha })]);
    // Personal data now included for others.
    expect(writer.files.get('contacts/start_0')!.some((r) => r.first_name === 'C0')).toBe(true);
  });

  it('only owner/admin may turn personal data on or off; pause and resume', async () => {
    await expect(updateWarehouseExport(pool, as(dev, 'developer'), exportId, { includePii: false })).rejects.toMatchObject({ code: 'forbidden' });
    await updateWarehouseExport(pool, as(dev, 'developer'), exportId, { schedule: 'hourly', status: 'paused' });
    let [e] = await listWarehouseExports(pool, as());
    expect(e).toMatchObject({ schedule: 'hourly', status: 'paused' });
    await expect(requestWarehouseExportRun(pool, as(), exportId)).rejects.toMatchObject({ code: 'not_found' });
    expect((await runWarehouseExport(pool, vault, writerFor, ws.workspaceId, exportId, later())).status).toBe('skipped');
    await updateWarehouseExport(pool, as(), exportId, { status: 'active' });
    await requestWarehouseExportRun(pool, as(), exportId);
    [e] = await listWarehouseExports(pool, as());
    expect(e!.status).toBe('active');
  });

  it('backs off on failures and raises a health alert after three in a row', async () => {
    writer.failWith = new WarehouseError('forbidden', false, 'AccessDenied');
    for (let i = 0; i < 3; i++) {
      await pool.query(`update contacts set updated_at = now() where workspace_id = $1`, [ws.workspaceId]);
      const s = await runWarehouseExport(pool, vault, writerFor, ws.workspaceId, exportId, later());
      expect(s.status).toBe('failed');
      expect(s.alerted).toBe(i === 2);
    }
    const [e] = await listWarehouseExports(pool, as());
    expect(e).toMatchObject({ consecutiveFailures: 3, lastError: expect.stringMatching(/cannot write/) });
    const [r] = await warehouseExportRuns(pool, as(), exportId);
    expect(r).toMatchObject({ status: 'failed', errors: { contacts: 'forbidden' } });
    const req = await pool.query(`select check_requested_at from health_check_state where workspace_id = $1`, [ws.workspaceId]);
    expect(req.rows[0]?.check_requested_at).not.toBeNull();
    await runHealthCheck(pool, ws.workspaceId);
    const alert = await pool.query(`select severity, details from health_alerts where workspace_id = $1 and kind = 'connection_broken' and status = 'open'`, [ws.workspaceId]);
    expect(alert.rows).toEqual([expect.objectContaining({ severity: 'warning', details: expect.objectContaining({ what: 'data_export', id: exportId }) })]);
    writer.failWith = null;
    const ok = await runWarehouseExport(pool, vault, writerFor, ws.workspaceId, exportId, later());
    expect(ok.status).toBe('succeeded');
    const [after] = await listWarehouseExports(pool, as());
    expect(after).toMatchObject({ consecutiveFailures: 0, lastError: null });
  });

  it('alerts after the export\'s own number of failures (1–10, default 3)', async () => {
    expect((await listWarehouseExports(pool, as()))[0]?.alertAfterFailures).toBe(3);
    await expect(updateWarehouseExport(pool, as(), exportId, { alertAfterFailures: 11 })).rejects.toMatchObject({ code: 'invalid', field: 'alertAfterFailures' });
    await expect(updateWarehouseExport(pool, as(), exportId, { alertAfterFailures: '0' })).rejects.toMatchObject({ code: 'invalid' });
    await updateWarehouseExport(pool, as(), exportId, { alertAfterFailures: '5' });
    expect((await listWarehouseExports(pool, as()))[0]?.alertAfterFailures).toBe(5);
    const audit = await pool.query(`select after from audit_logs where target_id = $1 and action = 'warehouse_export.changed' order by occurred_at desc limit 1`, [exportId]);
    expect(audit.rows[0]?.after).toMatchObject({ after: { alertAfterFailures: 5 } });
    const open = async () =>
      (await pool.query(`select 1 from health_alerts where workspace_id = $1 and kind = 'connection_broken' and status = 'open' and details->>'id' = $2`, [ws.workspaceId, exportId])).rowCount;
    writer.failWith = new WarehouseError('forbidden', false, 'AccessDenied');
    for (let i = 0; i < 4; i++) {
      await pool.query(`update contacts set updated_at = now() where workspace_id = $1`, [ws.workspaceId]);
      const s = await runWarehouseExport(pool, vault, writerFor, ws.workspaceId, exportId, later());
      expect(s.alerted).toBe(false);
    }
    await runHealthCheck(pool, ws.workspaceId);
    expect(await open()).toBe(0);
    await pool.query(`update contacts set updated_at = now() where workspace_id = $1`, [ws.workspaceId]);
    expect((await runWarehouseExport(pool, vault, writerFor, ws.workspaceId, exportId, later())).alerted).toBe(true);
    await runHealthCheck(pool, ws.workspaceId);
    expect(await open()).toBe(1);
    writer.failWith = null;
    await runWarehouseExport(pool, vault, writerFor, ws.workspaceId, exportId, later());
    await updateWarehouseExport(pool, as(), exportId, { alertAfterFailures: 3 });
  });

  it('disconnect destroys the keys; RLS hides exports from other brands', async () => {
    const other = await createWorkspace(pool, owner.id, { name: 'Other', slug: `wh2-${run}` });
    expect(await listWarehouseExports(pool, { workspaceId: other.workspaceId, userId: owner.id, role: 'owner' })).toEqual([]);
    await disconnectWarehouseExport(pool, vault, as(dev, 'developer'), exportId);
    expect(await listWarehouseExports(pool, as())).toEqual([]);
    const creds = await pool.query(`select count(*)::int as n from provider_credentials where workspace_id = $1 and provider like 'warehouse%' and revoked_at is null`, [ws.workspaceId]);
    expect(creds.rows[0].n).toBe(0);
    expect((await runWarehouseExport(pool, vault, writerFor, ws.workspaceId, exportId, later())).status).toBe('skipped');
  });
});

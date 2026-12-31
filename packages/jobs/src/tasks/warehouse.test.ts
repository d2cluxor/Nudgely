import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalKeyProvider } from '@nudgely/crypto';
import { warehouseWriterFor } from '@nudgely/adapters';
import {
  CredentialVault,
  IdentityHasher,
  createPool,
  createWarehouseExport,
  createWorkspace,
  listWarehouseExports,
  upsertContact,
  type Membership,
} from '@nudgely/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TaskContext } from '../task';
import { benchmarksNightly, warehouseExportRun, warehouseExportsSweep } from './warehouse';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('warehouse export worker with the sandbox destination', () => {
  const pool = createPool(url ?? '');
  const keys = new LocalKeyProvider(randomBytes(32).toString('base64'));
  const vault = new CredentialVault(keys);
  const hasher = new IdentityHasher(keys);
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `whj-owner-${run}@example.test` };
  let ws: Membership;
  let dir = '';
  const queued: Array<{ task: string; payload: Record<string, string> }> = [];
  const as = () => ({ workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' as const });
  const ctx = () =>
    ({
      pool,
      log: () => {},
      enqueue: (t: { name: string }, p: Record<string, string>) =>
        queued.push({ task: t.name, payload: p }),
      attempt: 1,
      services: {
        vault,
        warehouseWriter: (t: Parameters<typeof warehouseWriterFor>[0]) =>
          warehouseWriterFor(t, { sandboxDir: dir }),
      },
    }) as unknown as TaskContext;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nudgely-whj-'));
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Co', slug: `whj-${run}` });
    for (let i = 0; i < 3; i++)
      await upsertContact(pool, hasher, as(), {
        firstName: `C${i}`,
        phone: `98765000${20 + i}`,
        source: 'manual',
      });
  });
  afterAll(async () => {
    await pool.end();
    await rm(dir, { recursive: true, force: true });
  });

  it('the sweep queues a new export and the run writes Parquet files partitioned by date', async () => {
    const { id } = await createWarehouseExport(
      pool,
      vault,
      (t) => warehouseWriterFor(t, { sandboxDir: dir }),
      as(),
      {
        destination: 's3',
        bucket: 'chaico-data',
        prefix: 'nudgely',
        region: 'ap-south-1',
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        tables: ['contacts'],
      },
    );
    await warehouseExportsSweep.run({
      pool,
      enqueue: ctx().enqueue,
      log: () => {},
      slot: new Date(),
    });
    const q = queued.find((x) => x.task === 'warehouse-export-run' && x.payload.exportId === id);
    expect(q).toBeTruthy();
    // Rows written in the last 5 minutes are left for the next run (settle window).
    const c = await pool.connect();
    try {
      await c.query('begin');
      await c.query('set local session_replication_role = replica'); // skip the updated_at trigger
      await c.query(
        `update contacts set updated_at = now() - interval '10 minutes' where workspace_id = $1`,
        [ws.workspaceId],
      );
      await c.query('commit');
    } finally {
      c.release();
    }
    await warehouseExportRun.run(warehouseExportRun.parse(q!.payload), ctx());
    const base = join(dir, 's3', 'chaico-data', 'nudgely', 'contacts');
    const parts = await readdir(base);
    expect(parts.length).toBe(1);
    expect(parts[0]).toMatch(/^dt=\d{4}-\d{2}-\d{2}$/);
    const files = await readdir(join(base, parts[0]!));
    expect(files).toEqual([expect.stringMatching(/\.parquet$/)]);
    const bytes = await readFile(join(base, parts[0]!, files[0]!));
    expect(bytes.subarray(0, 4).toString()).toBe('PAR1');
    const [e] = await listWarehouseExports(pool, as());
    expect(e!.progress).toEqual(
      expect.arrayContaining([expect.objectContaining({ table: 'contacts', rows: 3 })]),
    );
    expect(e!.lastSuccessAt).not.toBeNull();
  });

  it('the nightly benchmark schedule queues contributing brands', async () => {
    queued.length = 0;
    await benchmarksNightly.run({ pool, enqueue: ctx().enqueue, log: () => {}, slot: new Date() });
    expect(
      queued.some((x) => x.task === 'benchmarks-brand' && x.payload.workspaceId === ws.workspaceId),
    ).toBe(true);
  });
});

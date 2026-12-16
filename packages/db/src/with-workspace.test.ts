import { afterAll, describe, expect, it } from 'vitest';
import { createPool, withWorkspace } from './index';

/**
 * Integration test against a database prepared by db/tests/run_validation.sh
 * (migrations + seed + the committed fixtures from rls_isolation_test.sql).
 * Skipped unless DATABASE_URL_TEST is set, e.g.
 *   DATABASE_URL_TEST=postgres://postgres@localhost:55433/platform_test?host=/tmp/pgarch
 */
const url = process.env.DATABASE_URL_TEST;
const WS_A = 'aaaaaaaa-0000-0000-0000-000000000000';
const WS_B = 'bbbbbbbb-0000-0000-0000-000000000000';
const USER_A = '00000000-0000-0000-0000-0000000000a1';

describe('withWorkspace', () => {
  it('rejects non-uuid workspace ids before touching the database', async () => {
    const pool = createPool('postgres://unused@127.0.0.1:1/x');
    await expect(withWorkspace(pool, { workspaceId: "x'; drop table t; --", actorType: 'system' }, async () => 1)).rejects.toThrow(/uuid/);
    await expect(
      withWorkspace(pool, { workspaceId: WS_A, actorType: 'system', role: 'postgres' as never }, async () => 1),
    ).rejects.toThrow(/not allowed/);
    await pool.end();
  });
});

describe.skipIf(!url)('withWorkspace against Postgres', () => {
  const pool = createPool(url ?? '');
  afterAll(() => pool.end());

  const contactNames = (workspaceId: string) =>
    withWorkspace(pool, { workspaceId, actorType: 'user', userId: USER_A }, async (db) => {
      const r = await db.query<{ first_name: string; workspace_id: string }>('select first_name, workspace_id from contacts order by first_name');
      return r.rows;
    });

  it('only returns rows of the workspace in context', async () => {
    const a = await contactNames(WS_A);
    const b = await contactNames(WS_B);
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBeGreaterThan(0);
    expect(a.every((r) => r.workspace_id === WS_A)).toBe(true);
    expect(b.every((r) => r.workspace_id === WS_B)).toBe(true);
  });

  it('runs as a role that cannot bypass RLS, and settings do not leak after commit', async () => {
    const role = await withWorkspace(pool, { workspaceId: WS_A, actorType: 'system' }, async (db) => {
      const r = await db.query<{ current_user: string; ws: string }>(
        "select current_user, current_setting('app.workspace_id', true) as ws",
      );
      return r.rows[0];
    });
    expect(role).toEqual({ current_user: 'app_user', ws: WS_A });

    const client = await pool.connect();
    try {
      const r = await client.query<{ ws: string | null }>("select nullif(current_setting('app.workspace_id', true), '') as ws");
      expect(r.rows[0]?.ws).toBeNull();
    } finally {
      client.release();
    }
  });

  it('refuses to insert a row for another workspace', async () => {
    await expect(
      withWorkspace(pool, { workspaceId: WS_A, actorType: 'user', userId: USER_A }, (db) =>
        db.query("insert into contacts (workspace_id, first_name) values ($1, 'Mallory')", [WS_B]),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('rolls back when the callback throws', async () => {
    await expect(
      withWorkspace(pool, { workspaceId: WS_A, actorType: 'user', userId: USER_A }, async (db) => {
        await db.query("insert into contacts (workspace_id, first_name) values ($1, 'Rollback Test')", [WS_A]);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const names = (await contactNames(WS_A)).map((r) => r.first_name);
    expect(names).not.toContain('Rollback Test');
  });
});

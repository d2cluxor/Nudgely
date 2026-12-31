import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applyPlaybookUpdate,
  createPool,
  createWorkspace,
  getJourney,
  getReplenishmentSettings,
  installPlaybook,
  listPlaybooks,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;
/** The reorder part of migration 102 (run again here on a journey made the old way). */
const MERGE_SQL = (() => {
  const sql = readFileSync(fileURLToPath(new URL('../../../db/migrations/102_followups.sql', import.meta.url)), 'utf8');
  const start = sql.indexOf('-- 2. Reorder playbooks');
  const end = sql.indexOf('-- 3. Who asked for approval');
  return `begin;\n${sql.slice(start, end)}\ncommit;`;
})();

describe.skipIf(!url)('one reorder playbook (replenishment merged into product_reorder)', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `pm-owner-${run}@example.test` };
  let ws: Membership;
  let both: Membership;
  const as = (m: Membership) => ({ workspaceId: m.workspaceId, userId: owner.id, role: 'owner' as const });

  /** A journey set up from the old 'replenishment' playbook before the merge, turned on. */
  async function legacyJourney(m: Membership): Promise<{ id: string; versionId: string }> {
    const p = await pool.query<{ def: Record<string, unknown> }>(`select default_definition as def from playbooks where key = 'replenishment'`);
    const def = p.rows[0]!.def;
    const j = await pool.query<{ id: string }>(
      `insert into journeys (workspace_id, name, status, trigger_type, trigger_filter, playbook_key, playbook_version, reentry_policy, created_by)
       values ($1, 'Replenishment reminder', 'draft', 'fulfillment_created', '{}', 'replenishment', 1, $2, $3) returning id`,
      [m.workspaceId, (def as { reentry?: unknown }).reentry ?? {}, owner.id],
    );
    const id = j.rows[0]!.id;
    const body = JSON.stringify(def);
    const v = await pool.query<{ id: string }>(
      `insert into journey_versions (workspace_id, journey_id, version, definition, checksum, published_at, published_by)
       values ($1, $2, 1, $3::jsonb, $4, now(), $5) returning id`,
      [m.workspaceId, id, body, createHash('sha256').update(body).digest('hex'), owner.id],
    );
    await pool.query(`update journeys set status = 'active', active_version_id = $2 where id = $1`, [id, v.rows[0]!.id]);
    return { id, versionId: v.rows[0]!.id };
  }

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Restock Co', slug: `pm-${run}` });
    both = await createWorkspace(pool, owner.id, { name: 'Both Co', slug: `pm2-${run}` });
  });
  afterAll(() => pool.end());

  it('shows one reorder playbook and refuses to set up the old one', async () => {
    const keys = (await listPlaybooks(pool, as(ws))).map((p) => p.key);
    expect(keys).toContain('product_reorder');
    expect(keys).not.toContain('replenishment');
    expect((await listPlaybooks(pool, as(ws))).find((p) => p.key === 'product_reorder')!.name).toBe('Time to reorder');
    await expect(installPlaybook(pool, as(ws), 'replenishment', { templates: {} })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('moves an installed replenishment journey over: it keeps running and is offered the update', async () => {
    const legacy = await legacyJourney(ws);
    const other = await legacyJourney(both);
    // This brand already set up the new one too: its old journey is left alone (no double move).
    await pool.query(
      `insert into journeys (workspace_id, name, status, trigger_type, playbook_key, playbook_version, created_by)
       values ($1, 'Time to reorder', 'draft', 'reorder_due', 'product_reorder', 2, $2)`,
      [both.workspaceId, owner.id],
    );
    await pool.query(MERGE_SQL);
    await pool.query(MERGE_SQL); // idempotent

    const j = await pool.query<{ playbook_key: string; playbook_version: number; status: string; active_version_id: string; trigger_type: string }>(
      `select playbook_key, playbook_version, status, active_version_id, trigger_type from journeys where id = $1`,
      [legacy.id],
    );
    expect(j.rows[0]).toEqual({ playbook_key: 'product_reorder', playbook_version: 1, status: 'active', active_version_id: legacy.versionId, trigger_type: 'fulfillment_created' });
    const untouched = await pool.query<{ playbook_key: string; status: string }>(`select playbook_key, status from journeys where id = $1`, [other.id]);
    expect(untouched.rows[0]).toEqual({ playbook_key: 'replenishment', status: 'active' });

    // Products with no learned or own interval are still reminded after 30 days, like before.
    expect((await getReplenishmentSettings(pool, as(ws))).defaultIntervalDays).toBe(30);
    expect((await getReplenishmentSettings(pool, as(both))).defaultIntervalDays).toBeNull();
    const audit = await pool.query(`select 1 from audit_logs where workspace_id = $1 and action = 'journey.playbook_merged' and target_id = $2`, [ws.workspaceId, legacy.id]);
    expect(audit.rowCount).toBe(1);

    // The gallery card points at it, and the journey page offers the one-tap version.
    expect((await listPlaybooks(pool, as(ws))).find((p) => p.key === 'product_reorder')!.journeyId).toBe(legacy.id);
    await expect(installPlaybook(pool, as(ws), 'product_reorder', { templates: {} })).rejects.toMatchObject({ code: 'exists' });
    const offer = (await getJourney(pool, as(ws), legacy.id))!.update!;
    // Version 2 (migration 102), 3 since migration 110 explained the shared reorder slot.
    const current = (await pool.query<{ version: number }>(`select version from playbooks where key = 'product_reorder'`)).rows[0]!.version;
    expect(current).toBeGreaterThanOrEqual(2);
    expect(offer).toMatchObject({ fromVersion: 1, toVersion: current });
    expect(offer.needs.map((n) => n.key)).toEqual(['product_reorder']);
    await expect(applyPlaybookUpdate(pool, as(ws), legacy.id, {})).rejects.toMatchObject({ code: 'invalid' });
  });
});

import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  claimScheduleSlot,
  computeRfm,
  createPool,
  createSegment,
  createWorkspace,
  dueSegments,
  getRfmOverview,
  getSegment,
  recalculateRfm,
  refreshSegmentAsSystem,
  upsertContact,
  workspacesWithOrders,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('RFM and job sweeps against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `r-owner-${run}@example.test` };
  let ws: Membership;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const c: Record<string, string> = {};
  let champSegment = '';

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'RFM', slug: `rfm-${run}` });
    let phone = 9800000000;
    for (const k of ['champ', 'fresh', 'whale', 'fading', 'middle', 'old', 'cancelled', 'none']) {
      c[k] = (await upsertContact(pool, hasher, as(), { firstName: k, phone: String(phone++), source: 'manual' })).contactId;
    }
    const store = await pool.query<{ id: string }>(
      `insert into stores (workspace_id, platform, external_shop_id, shop_domain) values ($1, 'shopify', $2, $3) returning id`,
      [ws.workspaceId, `shop-${run}`, `${run}.myshopify.com`],
    );
    let n = 0;
    const order = (k: string, daysAgo: number, total: number, cancelled = false) =>
      pool.query(
        `insert into orders (workspace_id, store_id, external_id, contact_id, total, placed_at, cancelled_at)
         values ($1, $2, $3, $4, $5, now() - make_interval(days => $6), case when $7 then now() end)`,
        [ws.workspaceId, store.rows[0]!.id, `${run}-${n++}`, c[k], total, daysAgo, cancelled],
      );
    for (const d of [2, 30, 60, 90, 120]) await order('champ', d, 2000);
    await order('fresh', 1, 300);
    for (const d of [300, 310, 320, 330]) await order('whale', d, 5000);
    for (const d of [200, 210]) await order('fading', d, 1500);
    for (const d of [10, 15]) await order('middle', d, 800);
    await order('old', 500, 999);
    await order('cancelled', 5, 4000, true);
    // Stale values the run must clear.
    await pool.query(`update contacts set rfm_segment = 'champions', rfm_recency = 5, rfm_frequency = 5, rfm_monetary = 5, total_orders = 3 where id = $1`, [c.none]);
    champSegment = (
      await createSegment(pool, as(), { name: 'Champions', kind: 'dynamic', definition: { match: 'all', rules: [{ field: 'rfm_segment', op: 'is', value: 'champions' }] } })
    ).id;
  });

  afterAll(() => pool.end());

  it('scores contacts into one cohort each, reconciles order stats and snapshots aggregates', async () => {
    const res = await computeRfm(pool, ws.workspaceId);
    const rows = await pool.query<{ id: string; rfm_segment: string | null; r: number; f: number; m: number; total_orders: number; total_spent: string }>(
      `select id, rfm_segment, rfm_recency r, rfm_frequency f, rfm_monetary m, total_orders, total_spent from contacts where workspace_id = $1`,
      [ws.workspaceId],
    );
    const by = Object.fromEntries(rows.rows.map((r) => [Object.keys(c).find((k) => c[k] === r.id), r]));
    expect(by.champ).toMatchObject({ rfm_segment: 'champions', r: 4, f: 5, m: 4, total_orders: 5, total_spent: '10000.00' });
    expect(by.fresh).toMatchObject({ rfm_segment: 'new', r: 5, f: 1, m: 1 });
    expect(by.whale).toMatchObject({ rfm_segment: 'cant_lose', r: 1, f: 4, m: 5 });
    expect(by.fading).toMatchObject({ rfm_segment: 'at_risk', r: 2, f: 2, m: 3 }); // ties share a score
    expect(by.middle).toMatchObject({ rfm_segment: 'needs_attention', r: 3, f: 2, m: 2 });
    expect(by.old).toMatchObject({ rfm_segment: 'lost', r: 1, f: 1, m: 1, total_orders: 1 });
    expect(by.cancelled).toMatchObject({ rfm_segment: null, total_orders: 0 });
    expect(by.none).toMatchObject({ rfm_segment: null, r: null, total_orders: 0 });

    expect(res.snapshot).toMatchObject({ customers: 5, revenue: 34900, lowConfidence: true, trigger: 'schedule' });
    expect(res.snapshot.cohorts.champions).toEqual({ contacts: 1, revenue: 10000 });
    expect(res.snapshot.cohorts.lost).toEqual({ contacts: 1, revenue: 0 });
    expect(Object.values(res.snapshot.cohorts).reduce((a, x) => a + x.contacts, 0)).toBe(6);
    expect(res.segmentsRefreshed).toBe(1);
    expect((await getSegment(pool, as(), champSegment))!.memberCount).toBe(1);

    const again = await computeRfm(pool, ws.workspaceId);
    expect(again).toMatchObject({ contactsChanged: 0, statsChanged: 0 }); // idempotent: no rewrites

    const ov = await getRfmOverview(pool, as('analyst'));
    expect(ov.orderingContacts).toBe(6);
    expect(ov.latest).toMatchObject({ customers: 5, windowDays: 365 });
  });

  it('limits manual recalculation and needs segments.write', async () => {
    await expect(recalculateRfm(pool, as('analyst'))).rejects.toThrow(/lacks segments.write/);
    await expect(recalculateRfm(pool, as())).rejects.toMatchObject({ code: 'too_soon' });
  });

  it('finds due dynamic segments through the id-only sweep and refreshes them as system', async () => {
    await pool.query(`update segments set last_computed_at = now() - interval '2 hours' where id = $1`, [champSegment]);
    const stat = await createSegment(pool, as(), { name: 'Snap', kind: 'static', definition: { match: 'all', rules: [{ field: 'has_phone', op: 'is', value: true }] } });
    await pool.query(`update segments set last_computed_at = now() - interval '2 hours' where id = $1`, [stat.id]);
    const due = await dueSegments(pool, 2000);
    expect(due).toContainEqual({ workspaceId: ws.workspaceId, segmentId: champSegment });
    expect(due.map((d) => d.segmentId)).not.toContain(stat.id);
    expect(await refreshSegmentAsSystem(pool, ws.workspaceId, champSegment)).toBe(1);
    expect(await refreshSegmentAsSystem(pool, ws.workspaceId, stat.id)).toBeNull(); // static: untouched
    expect((await dueSegments(pool, 2000)).map((d) => d.segmentId)).not.toContain(champSegment);
    expect(await workspacesWithOrders(pool, null, 2000)).toContain(ws.workspaceId);
  });

  it('claims a schedule slot once', async () => {
    const slot = new Date(Date.UTC(2026, 11, 17, 21, 0));
    expect(await claimScheduleSlot(pool, `test-${run}`, slot)).toBe(true);
    expect(await claimScheduleSlot(pool, `test-${run}`, slot)).toBe(false);
  });
});

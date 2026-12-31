import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cohortStats } from '@nudgely/core';
import {
  benchmarkBrandsDue,
  benchmarkPeriodEnd,
  benchmarkView,
  computeBrandBenchmarks,
  createPool,
  createWorkspace,
  getBenchmarkSettings,
  publishBenchmarks,
  saveBenchmarkSettings,
  staffBenchmarks,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('benchmarks against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `bm-owner-${run}@example.test` };
  const staff = { id: randomUUID(), email: `bm-staff-${run}@example.test` };
  const outsider = { id: randomUUID(), email: `bm-out-${run}@example.test` };
  // A far-future, per-run period so other test runs in the same database do not mix in.
  const period = `21${String(10 + Math.floor(Math.random() * 89))}-0${1 + Math.floor(Math.random() * 9)}-15`;
  const beauty: Membership[] = [];
  const food: Membership[] = [];
  const as = (m: Membership, role: Membership['role'] = 'owner') => ({ workspaceId: m.workspaceId, userId: owner.id, role });
  // read rates of the 12 beauty brands (one opts out below, one has too little volume)
  const rates = [0.31, 0.35, 0.38, 0.4, 0.42, 0.45, 0.47, 0.5, 0.52, 0.55, 0.6, 0.9];

  const insertMetric = (m: Membership, metric: string, value: number | null, category: string | null, band = 'growing') =>
    pool.query(
      `insert into benchmark_brand_metrics (workspace_id, period_end, metric, value, numerator, denominator, category, size_band)
       values ($1, $2, $3, $4, 0, 1000, $5, $6)`,
      [m.workspaceId, period, metric, value, category, band],
    );

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2), ($3, $4), ($5, $6)', [owner.id, owner.email, staff.id, staff.email, outsider.id, outsider.email]);
    await pool.query(`insert into admin_users (user_id, level) values ($1, 'support')`, [staff.id]);
    for (let i = 0; i < 12; i++) beauty.push(await createWorkspace(pool, owner.id, { name: `Beauty ${i}`, slug: `bmb${i}-${run}` }));
    for (let i = 0; i < 5; i++) food.push(await createWorkspace(pool, owner.id, { name: `Food ${i}`, slug: `bmf${i}-${run}` }));
    for (const [i, m] of beauty.entries()) {
      await saveBenchmarkSettings(pool, as(m), { category: 'beauty', contribute: true });
      await insertMetric(m, 'read_rate', i === 11 ? null : rates[i]!, 'beauty');
      await insertMetric(m, 'optout_rate', 0.002 + i * 0.001, 'beauty');
    }
    for (const [i, m] of food.entries()) {
      await saveBenchmarkSettings(pool, as(m), { category: 'food', contribute: true });
      await insertMetric(m, 'read_rate', 0.2 + i * 0.05, 'food', 'starter');
    }
  });
  afterAll(() => pool.end());

  it('settings: category and opt-out, owner/admin only', async () => {
    await expect(saveBenchmarkSettings(pool, as(beauty[0]!, 'marketer'), { category: 'beauty', contribute: false })).rejects.toMatchObject({ name: 'ForbiddenError' });
    await expect(saveBenchmarkSettings(pool, as(beauty[0]!), { category: 'cars', contribute: true })).rejects.toThrow(/category/);
    expect(await getBenchmarkSettings(pool, as(beauty[0]!, 'analyst'))).toMatchObject({ category: 'beauty', contribute: true });
    const fresh = await createWorkspace(pool, owner.id, { name: 'Fresh', slug: `bmx-${run}` });
    expect(await getBenchmarkSettings(pool, as(fresh))).toMatchObject({ category: null, contribute: true });
    expect(await benchmarkBrandsDue(pool, 20000)).toContain(fresh.workspaceId);
  });

  it('publishes only groups of 10+ brands, with the same quartiles as the core maths, excluding opt-outs', async () => {
    // Brand 10 opts out: its row is removed and it is not counted.
    await saveBenchmarkSettings(pool, as(beauty[10]!), { category: 'beauty', contribute: false });
    expect(await benchmarkBrandsDue(pool, 20000)).not.toContain(beauty[10]!.workspaceId);
    const n = await publishBenchmarks(pool, period, 3); // k below 10 is raised to 10
    expect(n).toBeGreaterThan(0);
    const rows = (
      await pool.query<{ metric: string; category: string; size_band: string; brands: number; p25: string; p50: string; p75: string }>(
        `select metric, category, size_band, brands, p25::text, p50::text, p75::text from benchmark_cohorts where period_end = $1 order by 1, 2, 3`,
        [period],
      )
    ).rows;
    const read = rows.filter((r) => r.metric === 'read_rate');
    // beauty: 10 brands with a value (one too small, one opted out); food: 5 → hidden on its own.
    const expected = cohortStats(rates.slice(0, 10), 'read_rate')!;
    expect(read.find((r) => r.category === 'beauty' && r.size_band === 'growing')).toMatchObject({ brands: 10 });
    const b = read.find((r) => r.category === 'beauty' && r.size_band === 'all')!;
    expect({ brands: b.brands, p25: Number(b.p25), p50: Number(b.p50), p75: Number(b.p75) }).toEqual(expected);
    expect(read.some((r) => r.category === 'food')).toBe(false);
    expect(read.some((r) => r.size_band === 'starter')).toBe(false);
    const all = read.find((r) => r.category === 'all' && r.size_band === 'all')!;
    expect(all.brands).toBe(15);
    expect(rows.every((r) => r.brands >= 10)).toBe(true);
    // Republishing replaces, never duplicates.
    expect(await publishBenchmarks(pool, period)).toBe(n);
  });

  it('brands see "you vs similar brands"; opted-out brands see nothing', async () => {
    const v = await benchmarkView(pool, as(beauty[0]!, 'analyst'));
    expect(v.optedOut).toBe(false);
    if (v.optedOut) return;
    expect(v.periodEnd).toBe(period);
    const read = v.lines.find((l) => l.metric === 'read_rate')!;
    expect(read).toMatchObject({ value: 0.31, position: 'bottom', cohort: expect.objectContaining({ category: 'beauty', sizeBand: 'growing' }) });
    expect(read.tip).toMatch(/evenings/);
    const opt = v.lines.find((l) => l.metric === 'optout_rate')!;
    expect(opt.position).toBe('top'); // lowest opt-out rate is best
    expect(opt.tip).toBeNull();
    expect(v.lines.find((l) => l.metric === 'click_rate')).toMatchObject({ value: null, cohort: null, position: null });
    expect(await benchmarkView(pool, as(beauty[10]!))).toMatchObject({ optedOut: true });
  });

  it('console staff see the aggregate only; others are refused', async () => {
    const s = await staffBenchmarks(pool, staff.id);
    expect(s.cohorts.length).toBeGreaterThan(0);
    expect(Object.keys(s.cohorts[0]!).sort()).toEqual(['brands', 'category', 'metric', 'p25', 'p50', 'p75', 'sizeBand']);
    await expect(staffBenchmarks(pool, outsider.id)).rejects.toBeTruthy();
  });

  it('works out a brand’s own numbers inside the brand', async () => {
    const m = await createWorkspace(pool, owner.id, { name: 'New brand', slug: `bmn-${run}` });
    const today = benchmarkPeriodEnd();
    const r = await computeBrandBenchmarks(pool, m.workspaceId, today);
    expect(r).toMatchObject({ sizeBand: 'starter' });
    expect(r!.rows).toHaveLength(7);
    expect(r!.rows.every((x) => x.value === null)).toBe(true); // too little volume to compare
    const saved = await pool.query(`select count(*)::int as n from benchmark_brand_metrics where workspace_id = $1 and period_end = $2`, [m.workspaceId, today]);
    expect(saved.rows[0].n).toBe(7);
    await saveBenchmarkSettings(pool, as(m), { category: null, contribute: false });
    expect(await computeBrandBenchmarks(pool, m.workspaceId, today)).toBeNull();
    // Another brand cannot read this brand's rows (RLS).
    const peek = await pool.connect();
    try {
      await peek.query('begin');
      await peek.query('set local role app_user');
      await peek.query(`select set_config('app.workspace_id', $1, true)`, [beauty[0]!.workspaceId]);
      const x = await peek.query(`select count(*)::int as n from benchmark_brand_metrics where workspace_id <> $1`, [beauty[0]!.workspaceId]);
      expect(x.rows[0].n).toBe(0);
    } finally {
      await peek.query('rollback');
      peek.release();
    }
  });
});

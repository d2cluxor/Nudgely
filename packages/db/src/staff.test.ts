import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addSandboxWhatsApp,
  assignBrand,
  brandDetail,
  brandSetupProgress,
  connectTestStore,
  publishStarterNotice,
  createPool,
  createWorkspace,
  listBrands,
  listStaff,
  membershipBySlug,
  openBrand,
  leaveBrand,
  platformAudit,
  platformHealth,
  platformOverview,
  staffOAuthCounts,
  removeStaff,
  setBrandSuspended,
  setStaff,
  staffMe,
  workspaceCanSend,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('platform console against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const keys = ['owner', 'dev', 'sales', 'support', 'brandA', 'brandB', 'stranger'] as const;
  const u = Object.fromEntries(keys.map((k) => [k, { id: randomUUID(), email: `${k}-${run}@example.test` }])) as Record<
    (typeof keys)[number],
    { id: string; email: string }
  >;
  let a: Membership;
  let b: Membership;
  let salesId: string;

  beforeAll(async () => {
    for (const x of Object.values(u)) await pool.query('insert into users (id, email, email_verified) values ($1, $2, true)', [x.id, x.email]);
    // The test database may already have an owner from another run, so add this run's owner directly.
    await pool.query(`insert into admin_users (user_id, level) values ($1, 'owner')`, [u.owner.id]);
    a = await createWorkspace(pool, u.brandA.id, { name: `Chai ${run}`, slug: `chai-${run}` });
    b = await createWorkspace(pool, u.brandB.id, { name: `Kurta ${run}`, slug: `kurta-${run}` });
  });
  afterAll(() => pool.end());

  it('brand users are not staff and cannot call any console function', async () => {
    expect(await staffMe(pool, u.brandA.id)).toBeNull();
    await expect(platformOverview(pool, u.brandA.id)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(listBrands(pool, u.stranger.id)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(brandDetail(pool, u.brandA.id, b.workspaceId)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('the owner adds staff by email; unknown emails and self-demotion are refused', async () => {
    await setStaff(pool, u.owner.id, u.dev.email, 'developer');
    salesId = await setStaff(pool, u.owner.id, u.sales.email.toUpperCase(), 'sales');
    await setStaff(pool, u.owner.id, u.support.email, 'support');
    await expect(setStaff(pool, u.owner.id, `nobody-${run}@example.test`, 'sales')).rejects.toMatchObject({ code: 'no_user' });
    await expect(setStaff(pool, u.owner.id, u.owner.email, 'sales')).rejects.toMatchObject({ code: 'self' });
    await expect(setStaff(pool, u.dev.id, u.stranger.email, 'owner')).rejects.toMatchObject({ code: 'forbidden' });
    expect((await staffMe(pool, u.sales.id))?.level).toBe('sales');
    const staff = await listStaff(pool, u.owner.id);
    expect(staff.filter((s) => s.email.endsWith(`${run}@example.test`)).map((s) => s.level)).toEqual(['owner', 'developer', 'sales', 'support']);
    await expect(listStaff(pool, u.sales.id)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('owner, developer and support see every brand; sales sees only assigned brands', async () => {
    const mine = (rows: { id: string }[]) => rows.map((r) => r.id).filter((id) => id === a.workspaceId || id === b.workspaceId).sort();
    const both = [a.workspaceId, b.workspaceId].sort();
    for (const k of ['owner', 'dev', 'support'] as const) expect(mine((await listBrands(pool, u[k].id, { search: run })).rows)).toEqual(both);
    expect((await listBrands(pool, u.sales.id)).rows).toEqual([]);
    expect(await brandDetail(pool, u.sales.id, a.workspaceId)).toBeNull();

    expect(await assignBrand(pool, u.owner.id, salesId, a.workspaceId, true)).toBe(true);
    await expect(assignBrand(pool, u.dev.id, salesId, b.workspaceId, true)).rejects.toMatchObject({ code: 'forbidden' });
    const salesView = await listBrands(pool, u.sales.id);
    expect(salesView.rows.map((r) => r.id)).toEqual([a.workspaceId]);
    expect(salesView.rows[0]).toMatchObject({ name: `Chai ${run}`, owner_email: u.brandA.email, members: 1, joined: false });
    expect((await brandDetail(pool, u.sales.id, a.workspaceId))?.assigned.map((x) => x.email)).toEqual([u.sales.email]);
    expect(await brandDetail(pool, u.sales.id, b.workspaceId)).toBeNull();
    expect((await platformOverview(pool, u.sales.id)).brands).toBe(1);
    expect(await staffOAuthCounts(pool, u.sales.id)).toMatchObject({ connections: 0, brands: 0 });
    await expect(staffOAuthCounts(pool, u.brandA.id)).rejects.toMatchObject({ code: 'forbidden' });
    expect((await platformOverview(pool, u.sales.id)).mrr_inr).toBeNull();
    expect((await platformOverview(pool, u.owner.id)).mrr_inr).not.toBeNull();
    const unassigned = await listBrands(pool, u.owner.id, { search: run, filter: 'unassigned' });
    expect(unassigned.rows.map((r) => r.id)).toEqual([b.workspaceId]);
  });

  it('opening a brand needs a reason, joins as Nudgely team admin, and is logged on both sides', async () => {
    await expect(openBrand(pool, u.sales.id, a.workspaceId, 'short')).rejects.toMatchObject({ code: 'reason_required' });
    await expect(openBrand(pool, u.sales.id, b.workspaceId, 'helping with setup')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(openBrand(pool, u.support.id, a.workspaceId, 'helping with setup')).rejects.toMatchObject({ code: 'forbidden' });
    expect(await openBrand(pool, u.sales.id, a.workspaceId, 'Setting up the COD journey')).toBe(`chai-${run}`);
    expect((await membershipBySlug(pool, u.sales.id, `chai-${run}`))?.role).toBe('admin');
    const d = await brandDetail(pool, u.owner.id, a.workspaceId);
    expect(d?.members.find((m) => m.email === u.sales.email)).toMatchObject({ role: 'admin', platform_staff: true });
    expect(d?.history[0]).toMatchObject({ action: 'brand.open', reason: 'Setting up the COD journey', by: u.sales.email });
    const brandLog = await pool.query(
      `select actor_type::text from audit_logs where workspace_id = $1 and action = 'workspace_members.insert' and actor_id = $2`,
      [a.workspaceId, u.sales.id],
    );
    expect(brandLog.rows).toEqual([{ actor_type: 'platform_admin' }]);
    // Developer can open any brand; members count leaves staff out.
    await openBrand(pool, u.dev.id, b.workspaceId, 'Checking a webhook error');
    expect((await listBrands(pool, u.owner.id, { search: run })).rows.find((r) => r.id === b.workspaceId)?.members).toBe(1);
    await leaveBrand(pool, u.dev.id, b.workspaceId);
    expect(await membershipBySlug(pool, u.dev.id, `kurta-${run}`)).toBeNull();
  });

  it('setup progress: the six wizard steps per brand, a stuck filter, and the same visibility rules', async () => {
    const owner = { workspaceId: a.workspaceId, userId: u.brandA.id, role: 'owner' as const };
    const fresh = await brandSetupProgress(pool, u.sales.id, a.workspaceId);
    expect(fresh).toMatchObject({ done: 0, next: 'store', complete: false, store: false });
    expect(fresh?.states.store).toBe('current');

    await connectTestStore(pool, owner);
    await addSandboxWhatsApp(pool, owner);
    await publishStarterNotice(pool, owner);
    const half = await brandSetupProgress(pool, u.sales.id, a.workspaceId);
    expect(half).toMatchObject({ done: 3, next: 'journey', test_store: true, test_number: true, waiting_meta: false, age_days: 0, stuck: false });
    expect(half?.states).toMatchObject({ store: 'done', whatsapp: 'done', notice: 'done', journey: 'current', live: 'todo' });

    // The list carries the same facts; "setting up" holds both brands, "stuck" only brands older than three days.
    const row = (await listBrands(pool, u.owner.id, { search: run })).rows.find((r) => r.id === a.workspaceId);
    expect(row?.setup).toMatchObject({ done: 3, next: 'journey' });
    const ids = async (filter: 'setting_up' | 'stuck') =>
      (await listBrands(pool, u.owner.id, { search: run, filter })).rows.map((r) => r.id).sort();
    expect(await ids('setting_up')).toEqual([a.workspaceId, b.workspaceId].sort());
    expect(await ids('stuck')).toEqual([]);
    await pool.query(`update workspaces set created_at = now() - interval '4 days' where id = $1`, [b.workspaceId]);
    expect(await ids('stuck')).toEqual([b.workspaceId]);

    // Sales sees only assigned brands; brand users are not staff.
    expect(await brandSetupProgress(pool, u.sales.id, b.workspaceId)).toBeNull();
    expect(await brandSetupProgress(pool, u.sales.id, 'not-a-uuid')).toBeNull();
    await expect(brandSetupProgress(pool, u.brandA.id, a.workspaceId)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('only the owner suspends; a suspended brand cannot send until reactivated', async () => {
    expect(await workspaceCanSend(pool, b.workspaceId)).toBe(true);
    await expect(setBrandSuspended(pool, u.dev.id, b.workspaceId, true, 'Spam complaints')).rejects.toMatchObject({ code: 'forbidden' });
    expect(await setBrandSuspended(pool, u.owner.id, b.workspaceId, true, 'Spam complaints from Meta')).toBe('suspended');
    expect(await workspaceCanSend(pool, b.workspaceId)).toBe(false);
    expect(await setBrandSuspended(pool, u.owner.id, b.workspaceId, false, 'Resolved with the brand')).toBe('trialing');
    expect(await workspaceCanSend(pool, b.workspaceId)).toBe(true);
  });

  it('health is for developer and owner; audit for the owner; removed staff lose access and brand seats', async () => {
    expect(typeof (await platformHealth(pool, u.dev.id)).messages_failed_24h).toBe('number');
    await expect(platformHealth(pool, u.sales.id)).rejects.toMatchObject({ code: 'forbidden' });
    const log = await platformAudit(pool, u.owner.id, 200);
    expect(log.some((l) => l.action === 'brand.suspend' && l.workspace_id === b.workspaceId)).toBe(true);
    await expect(platformAudit(pool, u.dev.id)).rejects.toMatchObject({ code: 'forbidden' });

    expect(await removeStaff(pool, u.owner.id, salesId)).toBe(true);
    expect(await staffMe(pool, u.sales.id)).toBeNull();
    await expect(listBrands(pool, u.sales.id)).rejects.toMatchObject({ code: 'forbidden' });
    expect(await membershipBySlug(pool, u.sales.id, `chai-${run}`)).toBeNull();
    expect((await brandDetail(pool, u.owner.id, a.workspaceId))?.assigned).toEqual([]);
  });
});

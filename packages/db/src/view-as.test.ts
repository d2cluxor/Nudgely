import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  VIEW_AS_BLOCKED,
  VIEW_AS_READ_ONLY,
  assignBrand,
  createPool,
  createWorkspace,
  currentViewAs,
  endViewAs,
  endViewAsByBrand,
  isViewAsWriteBlocked,
  parseTicketNumber,
  setStaff,
  setSupportWriteAccess,
  startViewAs,
  supportAccessState,
  viewAsBrandHistory,
  viewAsMembership,
  withWorkspace,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe('parseTicketNumber', () => {
  it('reads #1042, 1042 and empty', () => {
    expect(parseTicketNumber('#1042')).toBe(1042);
    expect(parseTicketNumber(' 77 ')).toBe(77);
    expect(parseTicketNumber('')).toBeNull();
    expect(() => parseTicketNumber('abc')).toThrow();
  });
});

describe.skipIf(!url)('view as brand (migration 103) against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const keys = ['owner', 'dev', 'sales', 'support', 'brandOwner', 'brandAdmin', 'otherOwner'] as const;
  const u = Object.fromEntries(keys.map((k) => [k, { id: randomUUID(), email: `va-${k}-${run}@example.test` }])) as Record<
    (typeof keys)[number],
    { id: string; email: string }
  >;
  let a: Membership;
  let other: Membership;
  let salesId: string;

  const asUser = (userId: string, ws: string, sql: string, params: unknown[] = []) =>
    withWorkspace(pool, { workspaceId: ws, userId, actorType: 'user' }, (db) => db.query(sql, params));
  const ownerActor = () => ({ workspaceId: a.workspaceId, userId: u.brandOwner.id, role: 'owner' as const });
  const adminActor = () => ({ workspaceId: a.workspaceId, userId: u.brandAdmin.id, role: 'admin' as const });
  const platformRows = async (sessionId: string) =>
    (await pool.query<{ action: string }>(`select action from platform_audit_logs where target_id = $1 order by occurred_at, id`, [sessionId])).rows.map(
      (r) => r.action,
    );
  const brandRows = async (sessionId: string) =>
    (
      await pool.query<{ action: string; actor_type: string; actor_id: string; actor_label: string }>(
        `select action, actor_type, actor_id, actor_label from audit_logs where workspace_id = $1 and target_id = $2 order by occurred_at, id`,
        [a.workspaceId, sessionId],
      )
    ).rows;

  beforeAll(async () => {
    for (const x of Object.values(u))
      await pool.query('insert into users (id, email, name, email_verified) values ($1, $2, $3, true)', [x.id, x.email, `Name ${x.email.split('@')[0]}`]);
    await pool.query(`insert into admin_users (user_id, level) values ($1, 'owner')`, [u.owner.id]);
    await setStaff(pool, u.owner.id, u.dev.email, 'developer');
    salesId = await setStaff(pool, u.owner.id, u.sales.email, 'sales');
    await setStaff(pool, u.owner.id, u.support.email, 'support');
    a = await createWorkspace(pool, u.brandOwner.id, { name: `Ghee ${run}`, slug: `ghee-${run}` });
    other = await createWorkspace(pool, u.otherOwner.id, { name: `Saree ${run}`, slug: `saree-${run}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'admin')`, [a.workspaceId, u.brandAdmin.id]);
  });
  afterAll(async () => {
    // Leave nothing open for other runs.
    await pool.query(`update staff_view_sessions set ended_at = now(), end_reason = 'ended' where workspace_id in ($1, $2) and ended_at is null`, [
      a.workspaceId,
      other.workspaceId,
    ]);
    await pool.end();
  });

  it('brand users and unassigned sales cannot start a session', async () => {
    await expect(startViewAs(pool, u.brandOwner.id, { workspaceId: a.workspaceId, reason: 'Just looking around' })).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(startViewAs(pool, u.sales.id, { workspaceId: a.workspaceId, reason: 'Helping with setup' })).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(startViewAs(pool, u.support.id, { workspaceId: a.workspaceId, reason: 'short' })).rejects.toMatchObject({
      code: 'reason_required',
    });
    await expect(
      startViewAs(pool, u.support.id, { workspaceId: a.workspaceId, reason: 'Ticket about COD', ticket: 99999999 }),
    ).rejects.toMatchObject({ code: 'ticket_not_found' });
  });

  it('support starts a read-only session: logged in both logs, owners and admins notified, one at a time', async () => {
    const s = await startViewAs(pool, u.support.id, { workspaceId: a.workspaceId, reason: 'Customer says COD messages stopped', minutes: 500 });
    expect(s.slug).toBe(`ghee-${run}`);
    expect(s.mode).toBe('read');
    // Capped at 60 minutes.
    const row = await pool.query<{ mins: number; staff_label: string }>(
      `select extract(epoch from expires_at - started_at) / 60 as mins, staff_label from staff_view_sessions where id = $1`,
      [s.id],
    );
    expect(Number(row.rows[0]!.mins)).toBe(60);
    expect(row.rows[0]!.staff_label).toBe(`Name va-support-${run}`);

    expect(await platformRows(s.id)).toEqual(['brand.view_as_start']);
    const brand = await brandRows(s.id);
    expect(brand).toHaveLength(1);
    expect(brand[0]).toMatchObject({
      action: 'support_view.started',
      actor_type: 'platform_admin',
      actor_id: u.support.id,
      actor_label: `Nudgely support (Name va-support-${run})`,
    });

    const notes = await pool.query<{ user_id: string }>(
      `select user_id from notifications where workspace_id = $1 and type = 'support_view_started' order by user_id`,
      [a.workspaceId],
    );
    expect(notes.rows.map((r) => r.user_id).sort()).toEqual([u.brandAdmin.id, u.brandOwner.id].sort());

    await expect(startViewAs(pool, u.support.id, { workspaceId: other.workspaceId, reason: 'Second brand at once' })).rejects.toMatchObject({
      code: 'session_active',
    });
    // The database itself refuses a second open session (partial unique index).
    await expect(
      pool.query(
        `insert into staff_view_sessions (workspace_id, admin_user_id, staff_user_id, staff_label, staff_level, reason, expires_at)
         select $1, admin_user_id, staff_user_id, 'x', 'support', 'Bypassing the function', now() + interval '5 minutes'
           from staff_view_sessions where id = $2`,
        [other.workspaceId, s.id],
      ),
    ).rejects.toMatchObject({ code: '23505' });

    const cur = await currentViewAs(pool, u.support.id);
    expect(cur).toMatchObject({ id: s.id, slug: `ghee-${run}`, effectiveMode: 'read' });
  });

  it('page views are logged; the slug only works for the brand being viewed', async () => {
    const m = await viewAsMembership(pool, u.support.id, `ghee-${run}`, { path: `/w/ghee-${run}/campaigns`, kind: 'view' });
    expect(m).toMatchObject({ workspaceId: a.workspaceId, effectiveMode: 'read' });
    await viewAsMembership(pool, u.support.id, `ghee-${run}`, { path: `/w/ghee-${run}/campaigns`, kind: 'view' });
    expect(await viewAsMembership(pool, u.support.id, `saree-${run}`, { path: '/', kind: 'view' })).toBeNull();
    expect(await viewAsMembership(pool, u.dev.id, `ghee-${run}`, { path: '/', kind: 'view' })).toBeNull();
    const id = (m as { id: string }).id;
    expect((await platformRows(id)).filter((x) => x === 'brand.view_as_page')).toHaveLength(2);
    // The brand log does not repeat the same page within a minute.
    expect((await brandRows(id)).filter((x) => x.action === 'support_view.page')).toHaveLength(1);
    const views = await pool.query<{ page_views: number }>('select page_views from staff_view_sessions where id = $1', [id]);
    expect(views.rows[0]!.page_views).toBe(2);
  });

  it('read mode blocks every write in the database, reads still work', async () => {
    await expect(asUser(u.support.id, a.workspaceId, `insert into contacts (workspace_id, first_name) values ($1, 'Asha')`, [a.workspaceId])).rejects.toMatchObject({
      code: VIEW_AS_READ_ONLY,
    });
    await expect(asUser(u.support.id, a.workspaceId, `update workspaces set name = 'Hacked' where id = $1`, [a.workspaceId])).rejects.toMatchObject({
      code: VIEW_AS_READ_ONLY,
    });
    // Even a statement that touches no rows.
    const err = await asUser(u.support.id, a.workspaceId, 'delete from campaigns where false').catch((e) => e);
    expect(isViewAsWriteBlocked(err)).toBe(true);
    const r = await asUser(u.support.id, a.workspaceId, 'select count(*)::int as n from contacts');
    expect(r.rows[0].n).toBeGreaterThanOrEqual(0);
    // The brand's own members are untouched by the guard.
    await asUser(u.brandOwner.id, a.workspaceId, `insert into contacts (workspace_id, first_name) values ($1, 'Owner adds')`, [a.workspaceId]);
  });

  it('write mode needs owner/developer staff and the brand owner’s switch', async () => {
    await endViewAs(pool, u.support.id);
    await expect(startViewAs(pool, u.support.id, { workspaceId: a.workspaceId, reason: 'Fix their journey', mode: 'write' })).rejects.toMatchObject({
      code: 'write_not_allowed',
    });
    await expect(startViewAs(pool, u.dev.id, { workspaceId: a.workspaceId, reason: 'Fix their journey', mode: 'write' })).rejects.toMatchObject({
      code: 'write_not_granted',
    });
    // Only the owner can flip the switch: app check and RLS.
    await expect(setSupportWriteAccess(pool, adminActor(), true)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      asUser(u.brandAdmin.id, a.workspaceId, `insert into workspace_support_access (workspace_id, allow_changes) values ($1, true)`, [a.workspaceId]),
    ).rejects.toThrow(/row-level security/);
    await setSupportWriteAccess(pool, ownerActor(), true);
    const audit = await pool.query(`select 1 from audit_logs where workspace_id = $1 and action = 'support_access.changed'`, [a.workspaceId]);
    expect(audit.rowCount).toBe(1);
  });

  it('write mode allows ordinary changes (logged, actor = staff) and blocks sensitive areas', async () => {
    const s = await startViewAs(pool, u.dev.id, { workspaceId: a.workspaceId, reason: 'Fix the welcome journey copy', mode: 'write', minutes: 15 });
    expect(s.mode).toBe('write');
    await asUser(u.dev.id, a.workspaceId, `insert into contacts (workspace_id, first_name) values ($1, 'Support added')`, [a.workspaceId]);
    expect(await platformRows(s.id)).toContain('brand.view_as_write');
    const change = (await brandRows(s.id)).find((x) => x.action === 'support_view.change');
    expect(change).toMatchObject({ actor_type: 'platform_admin', actor_id: u.dev.id });

    for (const t of [
      'api_keys',
      'oauth_grants',
      'workspace_members',
      'invitations',
      'payment_gateways',
      'provider_credentials',
      'subscriptions',
      'wallet_ledger',
      'data_exports',
      'erasure_requests',
      'messages',
      'workspace_support_access',
    ]) {
      // Use a statement app_user holds the grant for, so the guard (not a missing grant) answers.
      const priv = await pool.query<{ d: boolean; u: boolean }>(
        `select has_table_privilege('app_user', $1, 'delete') as d, has_any_column_privilege('app_user', $1, 'update') as u`,
        [t],
      );
      const sql = priv.rows[0]!.d
        ? `delete from ${t} where false`
        : priv.rows[0]!.u
          ? `update ${t} set workspace_id = workspace_id where false`
          : `insert into ${t} (workspace_id) select $1::uuid where false`;
      const e = (await asUser(u.dev.id, a.workspaceId, sql, sql.includes('$1') ? [a.workspaceId] : []).catch((x) => x)) as { code?: string };
      expect(e.code, `${t}: ${sql}`).toBe(VIEW_AS_BLOCKED);
    }
    // Campaigns: a draft is fine, scheduling or sending is not.
    await asUser(u.dev.id, a.workspaceId, `insert into campaigns (workspace_id, name, channel) values ($1, 'Draft by support', 'whatsapp')`, [a.workspaceId]);
    await expect(
      asUser(u.dev.id, a.workspaceId, `insert into campaigns (workspace_id, name, channel, status) values ($1, 'Sent by support', 'whatsapp', 'scheduled')`, [
        a.workspaceId,
      ]),
    ).rejects.toMatchObject({ code: VIEW_AS_BLOCKED });

    // The owner turns the switch off: the same session is read only at once.
    await setSupportWriteAccess(pool, ownerActor(), false);
    expect(await currentViewAs(pool, u.dev.id)).toMatchObject({ mode: 'write', effectiveMode: 'read' });
    await expect(asUser(u.dev.id, a.workspaceId, `insert into contacts (workspace_id, first_name) values ($1, 'Nope')`, [a.workspaceId])).rejects.toMatchObject({
      code: VIEW_AS_READ_ONLY,
    });
  });

  it('the brand sees its sessions (RLS keeps other brands out) and can end one early', async () => {
    const state = await supportAccessState(pool, adminActor());
    expect(state.allowChanges).toBe(false);
    expect(state.sessions.map((x) => x.staff)).toEqual([`Name va-dev-${run}`, `Name va-support-${run}`]);
    const open = state.sessions.find((x) => !x.endedAt)!;
    const otherSees = await asUser(u.otherOwner.id, other.workspaceId, 'select count(*)::int as n from staff_view_sessions');
    expect(otherSees.rows[0].n).toBe(0);
    // A brand user cannot write sessions directly.
    await expect(asUser(u.brandOwner.id, a.workspaceId, `update staff_view_sessions set expires_at = expires_at`)).rejects.toThrow(/permission denied/);

    expect(await endViewAsByBrand(pool, adminActor(), open.id)).toBe(true);
    expect(await currentViewAs(pool, u.dev.id)).toBeNull();
    expect(await platformRows(open.id)).toContain('brand.view_as_end');
    const ended = await pool.query<{ end_reason: string }>('select end_reason from staff_view_sessions where id = $1', [open.id]);
    expect(ended.rows[0]!.end_reason).toBe('ended_by_brand');
    const hist = await viewAsBrandHistory(pool, u.owner.id, a.workspaceId);
    expect(hist.sessions.length).toBe(2);
  });

  it('expired sessions end on next use and recent ones still block writes', async () => {
    expect(await assignBrand(pool, u.owner.id, salesId, a.workspaceId, true)).toBe(true);
    const s = await startViewAs(pool, u.sales.id, { workspaceId: a.workspaceId, reason: 'Walk the brand through setup' });
    await pool.query(
      `update staff_view_sessions set started_at = now() - interval '40 minutes', expires_at = now() - interval '10 minutes' where id = $1`,
      [s.id],
    );
    // Even before anyone closes it, the guard keeps a just-expired session from writing.
    await expect(asUser(u.sales.id, a.workspaceId, `insert into contacts (workspace_id, first_name) values ($1, 'Late')`, [a.workspaceId])).rejects.toMatchObject({
      code: VIEW_AS_READ_ONLY,
    });
    expect(await viewAsMembership(pool, u.sales.id, `ghee-${run}`, { path: '/', kind: 'view' })).toEqual({ expired: true, workspaceId: a.workspaceId });
    const row = await pool.query<{ end_reason: string }>('select end_reason from staff_view_sessions where id = $1', [s.id]);
    expect(row.rows[0]!.end_reason).toBe('expired');
    expect(await viewAsMembership(pool, u.sales.id, `ghee-${run}`, { path: '/', kind: 'view' })).toBeNull();
    expect((await brandRows(s.id)).map((x) => x.action)).toEqual(['support_view.started', 'support_view.ended']);

    // Unassigning a sales person ends their session on next use.
    const s2 = await startViewAs(pool, u.sales.id, { workspaceId: a.workspaceId, reason: 'Second look at setup' });
    await assignBrand(pool, u.owner.id, salesId, a.workspaceId, false);
    expect(await viewAsMembership(pool, u.sales.id, `ghee-${run}`, { path: '/', kind: 'view' })).toBeNull();
    const r2 = await pool.query<{ end_reason: string }>('select end_reason from staff_view_sessions where id = $1', [s2.id]);
    expect(r2.rows[0]!.end_reason).toBe('staff_removed');
  });

  it('staff who already joined the brand cannot also view as it', async () => {
    await pool.query(`insert into workspace_members (workspace_id, user_id, role, platform_staff) values ($1, $2, 'admin', true)`, [
      other.workspaceId,
      u.owner.id,
    ]);
    await expect(startViewAs(pool, u.owner.id, { workspaceId: other.workspaceId, reason: 'Already joined here' })).rejects.toMatchObject({
      code: 'already_member',
    });
  });

  it('tenant hygiene report is still empty', async () => {
    const r = await pool.query('select * from app.tenant_hygiene_report()');
    expect(r.rows).toEqual([]);
  });
});

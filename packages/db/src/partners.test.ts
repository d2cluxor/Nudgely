import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addAgencyMember,
  agencyByCode,
  agencyClients,
  agencyEarnings,
  billingOverview,
  brandAgency,
  createAgency,
  createPool,
  createWorkspace,
  linkAgency,
  listMembers,
  listPartners,
  markPartnerPaid,
  membershipBySlug,
  myAgency,
  openClientBrand,
  refreshPartnerCommissions,
  removeAgencyMember,
  setAgencyAccess,
  setPartner,
  unlinkAgency,
  updateAgency,
  workspaceAgencyBadge,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('agency and partner program against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 6).toUpperCase();
  const code = `AG${run}`;
  const keys = ['agencyOwner', 'agencyStaff', 'brand', 'brandAdmin', 'stranger', 'staffOwner'] as const;
  const u = Object.fromEntries(
    keys.map((k) => [k, { id: randomUUID(), email: `${k.toLowerCase()}-${run.toLowerCase()}@example.test` }]),
  ) as Record<(typeof keys)[number], { id: string; email: string }>;
  let brand: Membership;
  let made: Membership;

  beforeAll(async () => {
    for (const x of Object.values(u))
      await pool.query('insert into users (id, email, email_verified) values ($1, $2, true)', [x.id, x.email]);
    await pool.query(`insert into admin_users (user_id, level) values ($1, 'owner')`, [u.staffOwner.id]);
    brand = await createWorkspace(pool, u.brand.id, { name: `Saree ${run}`, slug: `saree-${run.toLowerCase()}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'admin')`, [
      brand.workspaceId,
      u.brandAdmin.id,
    ]);
  });
  afterAll(() => pool.end());

  it('a user creates an agency with a unique code and adds staff', async () => {
    expect(await myAgency(pool, u.agencyOwner.id)).toBeNull();
    await createAgency(pool, u.agencyOwner.id, { name: `Rose ${run} Digital`, code: code.toLowerCase(), website: 'rose.example' });
    await expect(createAgency(pool, u.stranger.id, { name: 'Copy', code })).rejects.toMatchObject({ code: 'code_taken' });
    await expect(createAgency(pool, u.agencyOwner.id, { name: 'Second', code: `X${run}` })).rejects.toMatchObject({
      code: 'in_agency',
    });
    const me = await myAgency(pool, u.agencyOwner.id);
    expect(me).toMatchObject({ code, tier: 'registered', ratePercent: 15, role: 'owner', website: 'https://rose.example/' });

    await addAgencyMember(pool, u.agencyOwner.id, u.agencyStaff.email);
    await expect(addAgencyMember(pool, u.agencyOwner.id, `nobody-${run}@example.test`)).rejects.toMatchObject({ code: 'no_user' });
    await expect(addAgencyMember(pool, u.agencyStaff.id, u.stranger.email)).rejects.toMatchObject({ code: 'forbidden' });
    expect((await myAgency(pool, u.agencyStaff.id))?.role).toBe('member');
    expect(await agencyByCode(pool, code.toLowerCase())).toEqual({ name: `Rose ${run} Digital`, code });
    expect(await agencyByCode(pool, 'NOPE-NOPE')).toBeNull();
  });

  it('a brand links by code and chooses access; agency staff open it as a partner seat', async () => {
    // Only the brand's owner/admin can link, and a wrong code is refused.
    await expect(linkAgency(pool, u.stranger.id, brand.workspaceId, code, 'marketer')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(linkAgency(pool, u.brand.id, brand.workspaceId, 'NOPE-NOPE', 'marketer')).rejects.toMatchObject({ code: 'not_found' });
    expect(await linkAgency(pool, u.brandAdmin.id, brand.workspaceId, code, 'none')).toBe(`Rose ${run} Digital`);
    await expect(linkAgency(pool, u.brand.id, brand.workspaceId, code, 'admin')).rejects.toMatchObject({ code: 'already_linked' });

    const clients = await agencyClients(pool, u.agencyStaff.id);
    expect(clients.map((c) => [c.name, c.access, c.myRole])).toEqual([[`Saree ${run}`, 'none', null]]);
    // With no access granted, the agency is credited but cannot open the brand.
    await expect(openClientBrand(pool, u.agencyStaff.id, brand.workspaceId)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(openClientBrand(pool, u.stranger.id, brand.workspaceId)).rejects.toMatchObject({ code: 'forbidden' });

    await setAgencyAccess(pool, u.brand.id, brand.workspaceId, 'marketer');
    expect(await openClientBrand(pool, u.agencyStaff.id, brand.workspaceId)).toBe(brand.slug);
    expect((await membershipBySlug(pool, u.agencyStaff.id, brand.slug))?.role).toBe('marketer');

    // An agency seat cannot widen its own access, even with admin rights later.
    await setAgencyAccess(pool, u.brand.id, brand.workspaceId, 'admin');
    expect((await membershipBySlug(pool, u.agencyStaff.id, brand.slug))?.role).toBe('admin');
    await expect(setAgencyAccess(pool, u.agencyStaff.id, brand.workspaceId, 'admin')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(brandAgency(pool, u.agencyStaff.id, brand.workspaceId)).rejects.toMatchObject({ code: 'forbidden' });

    const view = await brandAgency(pool, u.brand.id, brand.workspaceId);
    expect(view).toMatchObject({ code, access: 'admin', seats: [{ email: u.agencyStaff.email, role: 'admin' }] });

    // Partner seats are listed but do not use the plan's seats.
    const members = await listMembers(pool, { userId: u.brand.id, workspaceId: brand.workspaceId });
    expect(members.find((m) => m.email === u.agencyStaff.email)?.partnerSeat).toBe(true);
    const billing = await billingOverview(pool, { userId: u.brand.id, workspaceId: brand.workspaceId, role: 'owner' });
    expect(billing.usage.seats).toBe(2);
  });

  it('white label shows the agency name to brand members only when switched on', async () => {
    const actor = { userId: u.brand.id, workspaceId: brand.workspaceId };
    expect(await workspaceAgencyBadge(pool, actor)).toBeNull();
    await expect(
      updateAgency(pool, u.agencyStaff.id, { name: 'Hijack', whiteLabel: true }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      updateAgency(pool, u.agencyOwner.id, { name: `Rose ${run} Digital`, whiteLabel: true, brandColor: 'pink' }),
    ).rejects.toMatchObject({ code: 'invalid' });
    await updateAgency(pool, u.agencyOwner.id, { name: `Rose ${run} Digital`, whiteLabel: true, brandColor: '#DB2777' });
    expect(await workspaceAgencyBadge(pool, actor)).toEqual({ name: `Rose ${run} Digital`, color: '#db2777' });
  });

  it('commission: 15% of paid plan invoices in the first year, once per invoice; staff mark payouts', async () => {
    const insertInvoice = (n: string, subtotal: number, paidAt: string, purpose = 'plan') =>
      pool.query(
        `insert into invoices (workspace_id, invoice_number, billing_channel, status, subtotal, tax_total, total, paid_at, purpose)
         values ($1, $2, 'direct', 'paid', $3, $3 * 0.18, $3 * 1.18, $4, $5)`,
        [brand.workspaceId, `${n}-${run}`, subtotal, paidAt, purpose],
      );
    await insertInvoice('INV1', 2499, new Date().toISOString());
    await insertInvoice('TOPUP', 1000, new Date().toISOString(), 'topup');
    await insertInvoice('OLD', 2499, '2020-01-01T00:00:00Z'); // before the link
    await refreshPartnerCommissions(pool);
    await refreshPartnerCommissions(pool); // idempotent

    const earned = await agencyEarnings(pool, u.agencyStaff.id);
    expect(earned.rows.map((r) => [r.invoice, r.base, r.ratePercent, r.amount, r.status])).toEqual([
      [`INV1-${run}`, 2499, 15, 374.85, 'pending'],
    ]);
    expect(earned.pending).toBe(374.85);
    expect((await agencyClients(pool, u.agencyOwner.id))[0]?.earned).toBe(374.85);

    // Console: only Nudgely staff see agencies; a custom share applies to new invoices.
    await expect(listPartners(pool, u.agencyOwner.id)).rejects.toMatchObject({ code: 'forbidden' });
    const row = (await listPartners(pool, u.staffOwner.id)).find((p) => p.code === code)!;
    expect(row).toMatchObject({ clients: 1, members: 2, pending: 374.85, paid: 0 });
    await expect(
      setPartner(pool, u.staffOwner.id, row.id, { status: 'active', rateOverride: 30, reason: 'short' }),
    ).rejects.toMatchObject({ code: 'reason_required' });
    await setPartner(pool, u.staffOwner.id, row.id, { status: 'active', rateOverride: 30, reason: 'Launch partner deal' });
    await insertInvoice('INV2', 1000, new Date().toISOString());
    await refreshPartnerCommissions(pool);
    expect((await agencyEarnings(pool, u.agencyOwner.id)).pending).toBe(674.85);

    expect(await markPartnerPaid(pool, u.staffOwner.id, row.id, 'UTR 1234')).toEqual({ rows: 2, amount: 674.85 });
    const after = await agencyEarnings(pool, u.agencyOwner.id);
    expect([after.pending, after.paid, after.rows[0]?.reference]).toEqual([0, 674.85, 'UTR 1234']);
  });

  it('removing a staff member or unlinking drops agency seats; relinking keeps the first-link date', async () => {
    expect(await removeAgencyMember(pool, u.agencyOwner.id, u.agencyStaff.id)).toBe(true);
    expect(await membershipBySlug(pool, u.agencyStaff.id, brand.slug)).toBeNull();
    expect(await myAgency(pool, u.agencyStaff.id)).toBeNull();

    // The agency creates a brand for a client: the creator is its owner, marked as an agency seat.
    made = await createWorkspace(pool, u.agencyOwner.id, { name: `Client ${run}`, slug: `client-${run.toLowerCase()}` });
    await linkAgency(pool, u.agencyOwner.id, made.workspaceId, code, 'admin');
    const ownMembers = await listMembers(pool, { userId: u.agencyOwner.id, workspaceId: made.workspaceId });
    expect(ownMembers.map((m) => [m.role, m.partnerSeat])).toEqual([['owner', true]]);
    expect((await agencyClients(pool, u.agencyOwner.id)).map((c) => c.name).sort()).toEqual([`Client ${run}`, `Saree ${run}`]);

    await unlinkAgency(pool, u.brand.id, brand.workspaceId);
    expect(await brandAgency(pool, u.brand.id, brand.workspaceId)).toBeNull();
    expect((await agencyClients(pool, u.agencyOwner.id)).map((c) => c.name)).toEqual([`Client ${run}`]);
    const first = await pool.query<{ first_linked_at: Date }>(
      'select first_linked_at from partner_link_history where workspace_id = $1',
      [brand.workspaceId],
    );
    await linkAgency(pool, u.brand.id, brand.workspaceId, code, 'none');
    const again = await pool.query<{ first_linked_at: Date }>(
      'select first_linked_at from partner_link_history where workspace_id = $1',
      [brand.workspaceId],
    );
    expect(again.rows[0]!.first_linked_at).toEqual(first.rows[0]!.first_linked_at);

    const audit = await pool.query<{ action: string }>(
      `select action from audit_logs where workspace_id = $1 and action like 'partner.%' order by occurred_at, id`,
      [brand.workspaceId],
    );
    expect(audit.rows.map((r) => r.action)).toEqual([
      'partner.link',
      'partner.access',
      'partner.access',
      'partner.unlink',
      'partner.link',
    ]);
  });
});

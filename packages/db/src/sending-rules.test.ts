import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, createWorkspace, getSendingRules, saveSendingRules, type Membership } from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('sending rules against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `sr-owner-${run}@example.test` };
  let ws: Membership;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Rules Co', slug: `sr-${run}` });
  });
  afterAll(() => pool.end());

  it('shows the recommended rules until someone saves', async () => {
    const s = await getSendingRules(pool, as('analyst'));
    expect(s).toMatchObject({ quiet: { start: '21:00', end: '09:00' }, dailyCap: 2, weeklyCap: 5, quietHoursLength: 12 });
    expect(s.heldBack).toEqual({ frequencyCap: 0, quietHoursExpired: 0 });
  });

  it('lets owners and admins change them within the guardrails, keeping other settings', async () => {
    // Confirmation-reply settings already stored in the same row must survive.
    await pool.query(`insert into messaging_policies (workspace_id, auto_replies) values ($1, '{"enabled": false}')`, [ws.workspaceId]);
    await expect(
      saveSendingRules(pool, as('marketer'), { quiet: { start: '22:00', end: '08:00' }, dailyCap: 1, weeklyCap: 3 }),
    ).rejects.toMatchObject({ name: 'ForbiddenError' });
    await expect(
      saveSendingRules(pool, as(), { quiet: { start: '23:00', end: '06:00' }, dailyCap: 1, weeklyCap: 3 }),
    ).rejects.toMatchObject({ code: 'invalid', message: 'Quiet hours must last at least 8 hours.' });

    const saved = await saveSendingRules(pool, as('admin'), { quiet: { start: '22:00', end: '08:00' }, dailyCap: 1, weeklyCap: 3 });
    expect(saved).toMatchObject({ quiet: { start: '22:00', end: '08:00' }, dailyCap: 1, weeklyCap: 3, quietHoursLength: 10 });
    const row = (await pool.query(`select quiet_hours, freq_caps, auto_replies from messaging_policies where workspace_id = $1`, [ws.workspaceId])).rows[0];
    expect(row.auto_replies).toEqual({ enabled: false });
    expect(row.quiet_hours.marketing).toMatchObject({ start: '22:00', end: '08:00', timezone: 'contact_or_workspace', behaviour: 'defer' });
    expect(row.freq_caps.marketing).toEqual({ whatsapp: { max: 1, per: 'P1D', weekly_max: 3 }, email: { max: 3, per: 'P1D' } });

    // Saving the same values again changes nothing (no extra audit entry).
    const audits = async () =>
      Number((await pool.query(`select count(*) from audit_logs where workspace_id = $1 and target_type = 'messaging_policies'`, [ws.workspaceId])).rows[0].count);
    const before = await audits();
    expect(before).toBeGreaterThan(0);
    await saveSendingRules(pool, as(), { quiet: { start: '22:00', end: '08:00' }, dailyCap: 1, weeklyCap: 3 });
    expect(await audits()).toBe(before);
    await saveSendingRules(pool, as(), { quiet: { start: '22:00', end: '08:00' }, dailyCap: 2, weeklyCap: 3 });
    expect(await audits()).toBe(before + 1);
  });
});

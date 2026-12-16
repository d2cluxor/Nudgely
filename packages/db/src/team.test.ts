import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  acceptInvitation,
  changeMemberRole,
  createInvitation,
  createPool,
  createWorkspace,
  listAuditLogs,
  listMembers,
  listPendingInvitations,
  membershipBySlug,
  removeMember,
  revokeInvitation,
  summarise,
  type Membership,
} from './index';

describe('audit summaries', () => {
  it('describes role changes and invitation events in plain English', () => {
    expect(summarise('workspace_members.update', { role: 'analyst' }, { role: 'marketer' })).toBe('Role changed from analyst to marketer');
    expect(summarise('invitations.update', { email: 'a@x.in' }, { email: 'a@x.in', revoked_at: 'now' })).toBe('Invitation for a@x.in revoked');
    expect(summarise('campaign.cancelled', null, { name: 'Diwali', messages_cancelled: 3 })).toBe('Campaign “Diwali” cancelled; 3 messages not sent');
    expect(summarise('campaign.scheduled', null, { name: 'Diwali', sendable: 4, scheduled_at: '2026-12-20T05:00:00.000Z', deferred: true })).toBe('Campaign “Diwali” scheduled for 20 Dec 2026, 10:30 am to about 4 people (after quiet hours)');
    expect(summarise('journeys.update', null, null)).toBe('journeys: update');
  });
});

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('team management and audit log against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const users = Object.fromEntries(
    ['owner', 'admin', 'dev', 'analyst'].map((k) => [k, { id: randomUUID(), email: `${k}-${run}@example.test` }]),
  ) as Record<'owner' | 'admin' | 'dev' | 'analyst', { id: string; email: string }>;
  let ws: Membership;
  const as = (k: keyof typeof users, role: Membership['role']) => ({ userId: users[k].id, workspaceId: ws.workspaceId, role });

  beforeAll(async () => {
    for (const u of Object.values(users)) await pool.query('insert into users (id, email) values ($1, $2)', [u.id, u.email]);
    ws = await createWorkspace(pool, users.owner.id, { name: 'Team Test', slug: `team-${run}` });
    for (const [k, role] of [['admin', 'admin'], ['dev', 'developer'], ['analyst', 'analyst']] as const) {
      const { token } = await createInvitation(pool, as('owner', 'owner'), { email: users[k].email, role });
      await acceptInvitation(pool, users[k], token);
    }
  });
  afterAll(() => pool.end());

  it('lists and revokes pending invitations', async () => {
    const { invitationId } = await createInvitation(pool, as('admin', 'admin'), { email: `later-${run}@example.test`, role: 'support' });
    expect((await listPendingInvitations(pool, as('admin', 'admin'))).map((i) => i.email)).toEqual([`later-${run}@example.test`]);
    await revokeInvitation(pool, as('admin', 'admin'), invitationId);
    expect(await listPendingInvitations(pool, as('admin', 'admin'))).toEqual([]);
    await expect(revokeInvitation(pool, as('admin', 'admin'), invitationId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(listPendingInvitations(pool, as('analyst', 'analyst'))).rejects.toThrow(/lacks members.manage/);
  });

  it('changes roles, but never the owner and never to owner', async () => {
    await changeMemberRole(pool, as('admin', 'admin'), users.analyst.id, 'marketer');
    expect((await membershipBySlug(pool, users.analyst.id, ws.slug))?.role).toBe('marketer');
    await expect(changeMemberRole(pool, as('admin', 'admin'), users.owner.id, 'analyst')).rejects.toMatchObject({ code: 'owner_protected' });
    await expect(changeMemberRole(pool, as('admin', 'admin'), users.dev.id, 'owner' as never)).rejects.toMatchObject({ code: 'owner_protected' });
    await expect(changeMemberRole(pool, as('dev', 'developer'), users.analyst.id, 'admin')).rejects.toThrow(/lacks members.manage/);
  });

  it('removes members; access ends at once; owner cannot be removed; anyone else can leave', async () => {
    await expect(removeMember(pool, as('admin', 'admin'), users.owner.id)).rejects.toMatchObject({ code: 'owner_protected' });
    await expect(removeMember(pool, as('dev', 'developer'), users.analyst.id)).rejects.toThrow(/lacks members.manage/);

    await removeMember(pool, as('analyst', 'marketer'), users.analyst.id); // leave
    expect(await membershipBySlug(pool, users.analyst.id, ws.slug)).toBeNull();

    const emails = (await listMembers(pool, as('owner', 'owner'))).map((m) => m.email);
    expect(emails).toEqual([users.owner.email, users.admin.email, users.dev.email]);
  });

  it('owner sees the full audit trail with actors; developer sees developer events only', async () => {
    const { entries } = await listAuditLogs(pool, as('owner', 'owner'));
    const summaries = entries.map((e) => e.summary);
    expect(summaries).toContain('Role changed from analyst to marketer');
    expect(summaries).toContain('Member removed (was marketer)');
    expect(summaries).toContain(`Invitation for later-${run}@example.test revoked`);
    const roleChange = entries.find((e) => e.summary === 'Role changed from analyst to marketer');
    expect(roleChange?.actorEmail).toBe(users.admin.email);
    // token_hash is redacted by the trigger
    expect(JSON.stringify(entries)).not.toMatch(/token_hash/);

    // The analyst left, yet their own actions keep their email (actor_label, migration 014).
    const accepted = entries.find((e) => e.summary === `Invitation for ${users.analyst.email} accepted`);
    expect(accepted?.actorEmail).toBe(users.analyst.email);

    expect((await listAuditLogs(pool, as('dev', 'developer'))).entries).toEqual([]);
    await expect(listAuditLogs(pool, as('admin', 'marketer'))).rejects.toThrow(/lacks audit.read_developer/);
  });

  it('pages through the audit log without gaps or repeats', async () => {
    const all = (await listAuditLogs(pool, as('owner', 'owner'), { limit: 200 })).entries.map((e) => e.id);
    const seen: string[] = [];
    let before: { occurredAt: Date; id: string } | undefined;
    do {
      const page = await listAuditLogs(pool, as('owner', 'owner'), { limit: 3, before });
      seen.push(...page.entries.map((e) => e.id));
      before = page.next;
    } while (before);
    expect(seen).toEqual(all);
  });
});

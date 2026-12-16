import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  WorkspaceError,
  acceptInvitation,
  createInvitation,
  createPool,
  createWorkspace,
  listMembers,
  listMyWorkspaces,
  membershipBySlug,
  previewInvitation,
  slugify,
  withWorkspace,
} from './index';

describe('slugify', () => {
  it('makes URL-safe slugs', () => {
    expect(slugify("Rao's Organics!")).toBe('raos-organics');
    expect(slugify('  Café   Kerala ')).toBe('cafe-kerala');
    expect(slugify('!')).toMatch(/^ws-[0-9a-f]{6}$/);
  });
});

// Needs the database prepared by db/tests/run_validation.sh.
const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('workspaces against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `owner-${run}@example.test` };
  const invitee = { id: randomUUID(), email: `marketer-${run}@example.test` };
  const stranger = { id: randomUUID(), email: `stranger-${run}@example.test` };

  beforeAll(async () => {
    // Users are created by Better Auth in the app; here directly as the superuser.
    for (const u of [owner, invitee, stranger]) {
      await pool.query('insert into users (id, email) values ($1, $2)', [u.id, u.email]);
    }
  });
  afterAll(() => pool.end());

  it('creates a workspace with the creator as owner and a 14-day trial subscription', async () => {
    const ws = await createWorkspace(pool, owner.id, { name: 'Rao Organics', slug: `rao-${run}` });
    expect(ws).toMatchObject({ role: 'owner', status: 'trialing', slug: `rao-${run}` });
    const days = (ws.trialEndsAt!.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(13.9);
    expect(days).toBeLessThanOrEqual(14);

    const sub = await withWorkspace(pool, { workspaceId: ws.workspaceId, userId: owner.id, actorType: 'user' }, async (db) =>
      (await db.query(`select s.status, p.code from subscriptions s join plans p on p.id = s.plan_id`)).rows,
    );
    expect(sub).toEqual([{ status: 'trialing', code: 'trial' }]);
  });

  it('rejects a taken slug and bad slugs', async () => {
    await expect(createWorkspace(pool, owner.id, { name: 'Again', slug: `rao-${run}` })).rejects.toMatchObject({ code: 'slug_taken' });
    await expect(createWorkspace(pool, owner.id, { name: 'Bad', slug: 'Bad Slug' })).rejects.toMatchObject({ code: 'invalid_slug' });
  });

  it('lists only my workspaces and resolves memberships by slug', async () => {
    const mine = await listMyWorkspaces(pool, owner.id);
    expect(mine.map((m) => m.slug)).toEqual([`rao-${run}`]);
    expect(await listMyWorkspaces(pool, stranger.id)).toEqual([]);
    expect(await membershipBySlug(pool, stranger.id, `rao-${run}`)).toBeNull();
    // Another tenant's workspace from the SQL fixtures is invisible too.
    expect(await membershipBySlug(pool, owner.id, 'brand-a')).toBeNull();
  });

  it('invites a marketer who accepts with the matching account', async () => {
    const ws = (await membershipBySlug(pool, owner.id, `rao-${run}`))!;
    const { token } = await createInvitation(pool, { userId: owner.id, workspaceId: ws.workspaceId, role: 'owner' }, {
      email: invitee.email.toUpperCase(),
      role: 'marketer',
    });

    // Second open invite for the same email is refused.
    await expect(
      createInvitation(pool, { userId: owner.id, workspaceId: ws.workspaceId, role: 'owner' }, { email: invitee.email, role: 'analyst' }),
    ).rejects.toMatchObject({ code: 'invite_pending' });

    expect(await previewInvitation(pool, invitee.id, token)).toMatchObject({ workspaceName: 'Rao Organics', role: 'marketer' });

    // Someone else holding the link cannot use it.
    await expect(acceptInvitation(pool, stranger, token)).rejects.toMatchObject({ code: 'wrong_account' });

    const m = await acceptInvitation(pool, invitee, token);
    expect(m).toMatchObject({ slug: `rao-${run}`, role: 'marketer' });

    // Single use.
    await expect(acceptInvitation(pool, invitee, token)).rejects.toMatchObject({ code: 'invalid_invitation' });
    expect(await previewInvitation(pool, invitee.id, token)).toBeNull();

    const members = await listMembers(pool, { userId: owner.id, workspaceId: ws.workspaceId });
    expect(members.map((x) => [x.email, x.role])).toEqual([
      [owner.email, 'owner'],
      [invitee.email, 'marketer'],
    ]);
  });

  it('only roles with members.manage can invite', async () => {
    const ws = (await membershipBySlug(pool, invitee.id, `rao-${run}`))!;
    await expect(
      createInvitation(pool, { userId: invitee.id, workspaceId: ws.workspaceId, role: ws.role }, { email: 'x@example.test', role: 'analyst' }),
    ).rejects.toThrow(/marketer lacks members.manage/);
  });

  it('refuses garbage tokens without touching the database', async () => {
    expect(await previewInvitation(pool, invitee.id, "'; drop table invitations; --")).toBeNull();
    await expect(acceptInvitation(pool, invitee, 'short')).rejects.toBeInstanceOf(WorkspaceError);
  });
});

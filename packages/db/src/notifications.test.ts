import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  createPool,
  createWorkspace,
  listNotifications,
  markNotificationsRead,
  requestErasure,
  upsertContact,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('notifications against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `nt-owner-${run}@example.test` };
  const admin = { id: randomUUID(), email: `nt-admin-${run}@example.test` };
  const support = { id: randomUUID(), email: `nt-support-${run}@example.test` };
  let ws: Membership;
  const as = (u: { id: string }, role: Membership['role']) => ({ workspaceId: ws.workspaceId, userId: u.id, role });

  beforeAll(async () => {
    for (const u of [owner, admin, support]) await pool.query('insert into users (id, email) values ($1, $2)', [u.id, u.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Notify Co', slug: `nt-${run}` });
    await pool.query(
      `insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'admin'), ($1, $3, 'support')`,
      [ws.workspaceId, admin.id, support.id],
    );
  });
  afterAll(() => pool.end());

  it('shows each member only their own, newest first, and marks them read', async () => {
    const c = (await upsertContact(pool, hasher, as(owner, 'owner'), { firstName: 'Asha', phone: '9876543210', source: 'manual' })).contactId;
    // Support records a request: the owner and the admin hear about it, support does not.
    await requestErasure(pool, as(support, 'support'), c, { verification: 'Customer wrote from the email on file', customerAsked: true });
    await pool.query(`insert into notifications (workspace_id, user_id, type, payload) values ($1, $2, 'store_uninstalled', '{}')`, [ws.workspaceId, owner.id]);

    const o = await listNotifications(pool, as(owner, 'owner'));
    expect(o.unread).toBe(2);
    expect(o.items.map((i) => i.type)).toEqual(['store_uninstalled', 'erasure_requested']);
    expect(o.items[1]!.payload).toMatchObject({ origin: 'contact_request' });
    expect((await listNotifications(pool, as(admin, 'admin'))).unread).toBe(1);
    expect(await listNotifications(pool, as(support, 'support'))).toEqual({ unread: 0, items: [] });

    // Nobody can mark someone else's as read, even with the id.
    const adminItem = (await listNotifications(pool, as(admin, 'admin'))).items[0]!;
    expect(await markNotificationsRead(pool, as(owner, 'owner'), [adminItem.id])).toBe(0);
    expect(await markNotificationsRead(pool, as(support, 'support'), 'all')).toBe(0);
    expect((await listNotifications(pool, as(admin, 'admin'))).unread).toBe(1);

    expect(await markNotificationsRead(pool, as(owner, 'owner'), [o.items[0]!.id, 'not-an-id'])).toBe(1);
    expect(await markNotificationsRead(pool, as(owner, 'owner'), [o.items[0]!.id])).toBe(0); // already read
    const after = await listNotifications(pool, as(owner, 'owner'));
    expect(after.unread).toBe(1);
    expect(after.items[0]!.readAt).not.toBeNull();
    expect(await markNotificationsRead(pool, as(owner, 'owner'), 'all')).toBe(1);
    expect((await listNotifications(pool, as(owner, 'owner'))).unread).toBe(0);
    expect(await markNotificationsRead(pool, as(owner, 'owner'), [])).toBe(0);
  });

  it('caps the unread count and the page size', async () => {
    await pool.query(
      `insert into notifications (workspace_id, user_id, type, payload)
       select $1, $2, 'webhook_paused', '{}' from generate_series(1, 120)`,
      [ws.workspaceId, admin.id],
    );
    const a = await listNotifications(pool, as(admin, 'admin'), { limit: 500 });
    expect(a.unread).toBe(100);
    expect(a.items).toHaveLength(50);
    expect((await listNotifications(pool, as(admin, 'admin'))).items).toHaveLength(10);
  });
});

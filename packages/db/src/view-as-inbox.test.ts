import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  VIEW_AS_BLOCKED,
  VIEW_AS_NO_SEND,
  VIEW_AS_READ_ONLY,
  WorkspaceError,
  acceptInvitation,
  addSandboxWhatsApp,
  createInvitation,
  createPool,
  createWorkspace,
  currentViewAs,
  endViewAs,
  getPopupSite,
  isViewAsSendBlocked,
  isViewAsWriteBlocked,
  listConversations,
  noteViewAsInbox,
  setStaff,
  setSupportInboxAccess,
  setSupportWriteAccess,
  startViewAs,
  supportAccessState,
  viewAsBrandHistory,
  viewAsMembership,
  viewAsModeIn,
  withWorkspace,
  type Membership,
} from './index';

// Migration 109: support reads the inbox when the brand allows it, make-changes mode never starts
// sending, page-view bookkeeping skips itself, and staff can accept an invitation once a session
// is over.
const url = process.env.DATABASE_URL_TEST;

describe('view-as error codes', () => {
  it('NV003 is a send refusal and a view-as write refusal', () => {
    expect(isViewAsSendBlocked({ code: VIEW_AS_NO_SEND })).toBe(true);
    expect(isViewAsWriteBlocked({ code: VIEW_AS_NO_SEND })).toBe(true);
    expect(isViewAsSendBlocked({ code: VIEW_AS_BLOCKED })).toBe(false);
    expect(isViewAsSendBlocked(null)).toBe(false);
  });
});

describe.skipIf(!url)('view as brand follow-ups (migration 109) against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const keys = ['owner', 'dev', 'support', 'brandOwner', 'brandAdmin'] as const;
  const u = Object.fromEntries(keys.map((k) => [k, { id: randomUUID(), email: `vai-${k}-${run}@example.test` }])) as Record<
    (typeof keys)[number],
    { id: string; email: string }
  >;
  let a: Membership;
  let contactId: string;
  let otherContact: string;

  const asUser = (userId: string, sql: string, params: unknown[] = []) =>
    withWorkspace(pool, { workspaceId: a.workspaceId, userId, actorType: 'user' }, (db) => db.query(sql, params));
  const ownerActor = () => ({ workspaceId: a.workspaceId, userId: u.brandOwner.id, role: 'owner' as const });
  const adminActor = () => ({ workspaceId: a.workspaceId, userId: u.brandAdmin.id, role: 'admin' as const });
  const staffRead = (userId: string) => ({ workspaceId: a.workspaceId, userId, role: 'support' as const });
  const brandActions = async (sessionId: string) =>
    (
      await pool.query<{ action: string; metadata: { contact_id?: string } }>(
        `select action, metadata from audit_logs where workspace_id = $1 and target_id = $2 order by occurred_at, id`,
        [a.workspaceId, sessionId],
      )
    ).rows;
  const platformActions = async (sessionId: string) =>
    (await pool.query<{ action: string }>(`select action from platform_audit_logs where target_id = $1 order by occurred_at, id`, [sessionId])).rows.map(
      (r) => r.action,
    );
  const codeOf = async (p: Promise<unknown>) => ((await p.then(() => null).catch((e: unknown) => e)) as { code?: string } | null)?.code;

  beforeAll(async () => {
    for (const x of Object.values(u))
      await pool.query('insert into users (id, email, name, email_verified) values ($1, $2, $3, true)', [x.id, x.email, `Name ${x.email.split('@')[0]}`]);
    await pool.query(`insert into admin_users (user_id, level) values ($1, 'owner')`, [u.owner.id]);
    await setStaff(pool, u.owner.id, u.dev.email, 'developer');
    await setStaff(pool, u.owner.id, u.support.email, 'support');
    a = await createWorkspace(pool, u.brandOwner.id, { name: `Kurta ${run}`, slug: `kurta-${run}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'admin')`, [a.workspaceId, u.brandAdmin.id]);
    await addSandboxWhatsApp(pool, ownerActor());
    const ch = (await pool.query<{ id: string }>(`select id from channel_accounts where workspace_id = $1 limit 1`, [a.workspaceId])).rows[0]!.id;
    contactId = (
      await pool.query<{ id: string }>(
        `insert into contacts (workspace_id, first_name, phone_e164, email) values ($1, 'Asha', '+919876543210', 'asha@example.test') returning id`,
        [a.workspaceId],
      )
    ).rows[0]!.id;
    otherContact = (
      await pool.query<{ id: string }>(`insert into contacts (workspace_id, first_name, phone_e164) values ($1, 'Ravi', '+919812345678') returning id`, [
        a.workspaceId,
      ])
    ).rows[0]!.id;
    for (const [c, n] of [
      [contactId, 1],
      [otherContact, 2],
    ] as const)
      await pool.query(
        `insert into inbound_messages (workspace_id, channel_account_id, contact_id, from_address, provider_message_id, message_type, body, intent, received_at)
         values ($1, $2, $3, '91980000000' || $5::text, $4, 'text', 'Where is my order?', 'free_text', now() - interval '5 minutes')`,
        [a.workspaceId, ch, c, `wamid.vai.${run}.${n}`, n],
      );
  });
  afterAll(async () => {
    await pool.query(`update staff_view_sessions set ended_at = now(), end_reason = 'ended' where workspace_id = $1 and ended_at is null`, [a.workspaceId]);
    await pool.end();
  });

  it('the inbox switches are off by default and only the owner can change them', async () => {
    const s0 = await supportAccessState(pool, ownerActor());
    expect(s0).toMatchObject({ allowInbox: false, inboxShowContacts: false });
    await expect(setSupportInboxAccess(pool, adminActor(), { allowInbox: true, showContacts: false })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      asUser(u.brandAdmin.id, `insert into workspace_support_access (workspace_id, allow_inbox) values ($1, true)`, [a.workspaceId]),
    ).rejects.toThrow(/row-level security/);
  });

  it('read only without the switch: no inbox, nothing logged', async () => {
    const s = await startViewAs(pool, u.support.id, { workspaceId: a.workspaceId, reason: 'Customer says replies are missing' });
    expect(await currentViewAs(pool, u.support.id)).toMatchObject({ inbox: false, inboxContacts: false, inboxViews: 0 });
    expect(await noteViewAsInbox(pool, u.support.id, a.workspaceId, contactId)).toBe(false);
    expect((await brandActions(s.id)).map((x) => x.action)).toEqual(['support_view.started']);
    // Someone else cannot log views for the support person (the user id must be the caller's).
    expect(await noteViewAsInbox(pool, u.dev.id, a.workspaceId, contactId)).toBe(false);
  });

  it('with the switch: every inbox and conversation view is counted and logged, writes still refused, unread unchanged', async () => {
    await setSupportInboxAccess(pool, ownerActor(), { allowInbox: true, showContacts: false });
    const audit = await pool.query(`select after from audit_logs where workspace_id = $1 and action = 'support_access.inbox_changed'`, [a.workspaceId]);
    expect(audit.rows[0]!.after).toEqual({ allow_inbox: true, inbox_show_contacts: false });

    const m = await viewAsMembership(pool, u.support.id, `kurta-${run}`, { path: `/w/kurta-${run}/inbox`, kind: 'view' });
    expect(m).toMatchObject({ inbox: true, inboxContacts: false, effectiveMode: 'read' });
    const sid = (m as { id: string }).id;

    const before = await listConversations(pool, staffRead(u.support.id), {});
    expect(await noteViewAsInbox(pool, u.support.id, a.workspaceId, null)).toBe(true);
    expect(await noteViewAsInbox(pool, u.support.id, a.workspaceId, contactId)).toBe(true);
    // The same chat again within a minute: counted, not logged twice.
    expect(await noteViewAsInbox(pool, u.support.id, a.workspaceId, contactId)).toBe(true);
    expect(await noteViewAsInbox(pool, u.support.id, a.workspaceId, otherContact)).toBe(true);
    const after = await listConversations(pool, staffRead(u.support.id), {});
    expect(after.map((c) => [c.contactId, c.unread])).toEqual(before.map((c) => [c.contactId, c.unread]));
    expect(after.find((c) => c.contactId === contactId)?.unread).toBe(1);

    const brand = await brandActions(sid);
    expect(brand.filter((x) => x.action === 'support_view.inbox')).toHaveLength(1);
    expect(brand.filter((x) => x.action === 'support_view.conversation').map((x) => x.metadata.contact_id)).toEqual([contactId, otherContact]);
    expect((await platformActions(sid)).filter((x) => x === 'brand.view_as_conversation')).toHaveLength(2);
    expect((await currentViewAs(pool, u.support.id))?.inboxViews).toBe(4);

    // Reading is fine; notes, assignment and the brand's read state are not.
    for (const sql of [
      `insert into conversation_notes (workspace_id, contact_id, body) values ($1, $2, 'note by support')`,
      `insert into conversation_states (workspace_id, contact_id, assigned_user_id) values ($1, $2, null)`,
    ])
      expect(await codeOf(asUser(u.support.id, sql, [a.workspaceId, contactId]))).toBe(VIEW_AS_READ_ONLY);

    // The brand's access review lists the chats opened (newest first).
    const state = await supportAccessState(pool, ownerActor());
    const row = state.sessions.find((x) => x.id === sid)!;
    expect(row.inboxViews).toBe(4);
    expect(row.conversations.map((c) => c.label)).toEqual(['Ravi', 'Asha']);
    const hist = await viewAsBrandHistory(pool, u.owner.id, a.workspaceId);
    expect(hist).toMatchObject({ allowInbox: true, inboxShowContacts: false });
  });

  it('the contacts switch only counts with the inbox on', async () => {
    await setSupportInboxAccess(pool, ownerActor(), { allowInbox: true, showContacts: true });
    expect(await currentViewAs(pool, u.support.id)).toMatchObject({ inbox: true, inboxContacts: true });
    await setSupportInboxAccess(pool, ownerActor(), { allowInbox: false, showContacts: true });
    expect(await currentViewAs(pool, u.support.id)).toMatchObject({ inbox: false, inboxContacts: false });
    expect(await noteViewAsInbox(pool, u.support.id, a.workspaceId, contactId)).toBe(false);
    await setSupportInboxAccess(pool, ownerActor(), { allowInbox: true, showContacts: false });
  });

  it('page-view bookkeeping skips itself: view_as_mode and the popup lazy default', async () => {
    const mode = (userId: string) => withWorkspace(pool, { workspaceId: a.workspaceId, userId, actorType: 'user' }, (db) => viewAsModeIn(db));
    expect(await mode(u.support.id)).toBe('read');
    expect(await mode(u.brandOwner.id)).toBeNull();
    // No popup_sites row yet: support sees an empty one and nothing is written or refused.
    const site = await getPopupSite(pool, { workspaceId: a.workspaceId, userId: u.support.id, role: 'analyst' });
    expect(site).toMatchObject({ token: '', enabled: false });
    const rows = await pool.query('select 1 from popup_sites where workspace_id = $1', [a.workspaceId]);
    expect(rows.rowCount).toBe(0);
    await endViewAs(pool, u.support.id);
    expect(await mode(u.support.id)).toBeNull();
  });

  it('make-changes mode: drafts and settings yes, anything that starts sending no (NV003)', async () => {
    await setSupportWriteAccess(pool, ownerActor(), true);
    const s = await startViewAs(pool, u.dev.id, { workspaceId: a.workspaceId, reason: 'Fix the welcome journey copy', mode: 'write', minutes: 15 });
    expect(await withWorkspace(pool, { workspaceId: a.workspaceId, userId: u.dev.id, actorType: 'user' }, (db) => viewAsModeIn(db))).toBe('write');

    // Journeys: a draft is fine (and logged as a change); turning on is not.
    const j = await asUser(
      u.dev.id,
      `insert into journeys (workspace_id, name, status, trigger_type) values ($1, 'Draft by support', 'draft', 'order_created') returning id`,
      [a.workspaceId],
    );
    const jid = j.rows[0].id as string;
    await asUser(u.dev.id, `update journeys set name = 'Draft renamed' where id = $1`, [jid]);
    expect(await codeOf(asUser(u.dev.id, `update journeys set status = 'active' where id = $1`, [jid]))).toBe(VIEW_AS_NO_SEND);
    expect(await codeOf(asUser(u.dev.id, `update journeys set auto_activate = true where id = $1`, [jid]))).toBe(VIEW_AS_NO_SEND);
    expect(
      await codeOf(
        asUser(u.dev.id, `insert into journeys (workspace_id, name, status, trigger_type) values ($1, 'Live by support', 'active', 'order_created')`, [
          a.workspaceId,
        ]),
      ),
    ).toBe(VIEW_AS_NO_SEND);
    // Pausing a live journey stays allowed (it stops sending).
    const live = await pool.query<{ id: string }>(
      `insert into journeys (workspace_id, name, status, trigger_type) values ($1, 'Brand live', 'active', 'order_created') returning id`,
      [a.workspaceId],
    );
    await asUser(u.dev.id, `update journeys set status = 'paused' where id = $1`, [live.rows[0]!.id]);
    expect(await codeOf(asUser(u.dev.id, `update journeys set status = 'active' where id = $1`, [live.rows[0]!.id]))).toBe(VIEW_AS_NO_SEND);

    // Voice agent: settings edits yes, outbound calls going on no.
    const off = { enabled: true, purposes: { cod_confirmation: { enabled: false, waitHours: 4 } } };
    await asUser(u.dev.id, `insert into voice_agent_settings (workspace_id, settings) values ($1, $2)`, [a.workspaceId, off]);
    await asUser(u.dev.id, `update voice_agent_settings set settings = settings || '{"language": "hinglish"}'`);
    expect(
      await codeOf(
        asUser(u.dev.id, `update voice_agent_settings set settings = $1`, [{ ...off, purposes: { cod_confirmation: { enabled: true, waitHours: 4 } } }]),
      ),
    ).toBe(VIEW_AS_NO_SEND);

    // Calls and the inbox: never.
    expect(await codeOf(asUser(u.dev.id, 'update calls set status = status where false'))).toBe(VIEW_AS_NO_SEND);
    expect(await codeOf(asUser(u.dev.id, `insert into conversation_notes (workspace_id, contact_id, body) select $1::uuid, $2::uuid, 'x' where false`, [a.workspaceId, contactId]))).toBe(VIEW_AS_BLOCKED);
    // Campaigns: still the 103 guard.
    expect(
      await codeOf(
        asUser(u.dev.id, `insert into campaigns (workspace_id, name, channel, status) values ($1, 'Sent by support', 'whatsapp', 'scheduled')`, [
          a.workspaceId,
        ]),
      ),
    ).toBe(VIEW_AS_BLOCKED);

    // The brand itself is unaffected by the send guard.
    await withWorkspace(pool, { workspaceId: a.workspaceId, userId: u.brandOwner.id, actorType: 'user' }, (db) =>
      db.query(`update journeys set status = 'active' where id = $1`, [jid]),
    );
    expect((await platformActions(s.id)).filter((x) => x === 'brand.view_as_write').length).toBeGreaterThanOrEqual(3);
    await endViewAs(pool, u.dev.id);
    await setSupportWriteAccess(pool, ownerActor(), false);
  });

  it('staff invites: refused while a session is open, accepted once it ended or expired, with an audit row', async () => {
    // Open session: refused with plain words.
    const s = await startViewAs(pool, u.support.id, { workspaceId: a.workspaceId, reason: 'Second look before joining' });
    const inv = await createInvitation(pool, ownerActor(), { email: u.support.email, role: 'support' });
    const err = await acceptInvitation(pool, u.support, inv.token).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceError);
    expect(err).toMatchObject({ code: 'view_as_active' });
    // The invitation is still open (the claim rolled back).
    const open = await pool.query('select accepted_at from invitations where id = $1', [inv.invitationId]);
    expect(open.rows[0]!.accepted_at).toBeNull();

    // Expired but not yet closed: accepting works.
    await pool.query(`update staff_view_sessions set started_at = now() - interval '40 minutes', expires_at = now() - interval '1 minute' where id = $1`, [s.id]);
    const m = await acceptInvitation(pool, u.support, inv.token);
    expect(m).toMatchObject({ workspaceId: a.workspaceId, role: 'support' });
    const joined = await pool.query<{ actor_id: string; target_id: string }>(
      `select actor_id, target_id from audit_logs where workspace_id = $1 and action = 'support_view.joined_brand'`,
      [a.workspaceId],
    );
    const supportSessions = await pool.query<{ id: string }>(
      'select id from staff_view_sessions where staff_user_id = $1 and workspace_id = $2 order by started_at desc',
      [u.support.id, a.workspaceId],
    );
    expect(joined.rows).toEqual([{ actor_id: u.support.id, target_id: supportSessions.rows[0]!.id }]);
    // The session rows and their audit trail are untouched.
    expect((await brandActions(s.id)).map((x) => x.action)).toContain('support_view.started');
  });

  it('staff invites: the second wall still blocks other writes after a session for non-members', async () => {
    await setSupportWriteAccess(pool, ownerActor(), true);
    const s = await startViewAs(pool, u.dev.id, { workspaceId: a.workspaceId, reason: 'Late request check', mode: 'write' });
    await endViewAs(pool, u.dev.id);
    expect(await codeOf(asUser(u.dev.id, `insert into contacts (workspace_id, first_name) values ($1, 'Late')`, [a.workspaceId]))).toBe(VIEW_AS_READ_ONLY);
    // No invitation for the developer: writing invitations is refused too.
    expect(await codeOf(asUser(u.dev.id, `update invitations set accepted_at = now() where false`))).toBe(VIEW_AS_READ_ONLY);
    // Ended session + a real invitation: accepted.
    const inv = await createInvitation(pool, ownerActor(), { email: u.dev.email, role: 'developer' });
    expect(await acceptInvitation(pool, u.dev, inv.token)).toMatchObject({ role: 'developer' });
    expect(s.id).toBeTruthy();
    await setSupportWriteAccess(pool, ownerActor(), false);
  });

  it('tenant hygiene report is still empty', async () => {
    const r = await pool.query('select * from app.tenant_hygiene_report()');
    expect(r.rows).toEqual([]);
  });
});

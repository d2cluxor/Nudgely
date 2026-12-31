import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  VIEW_AS_CHAT_LEVELS,
  VIEW_AS_NO_SEND,
  addSandboxWhatsApp,
  assignBrand,
  createBlankJourney,
  createPool,
  createWorkspace,
  currentViewAs,
  endViewAs,
  isJourneyLive,
  noteViewAsInbox,
  publishJourneyDraft,
  setStaff,
  setSupportInboxAccess,
  setSupportWriteAccess,
  staffReadsChats,
  startViewAs,
  supportAccessState,
  viewAsBrandHistory,
  viewAsMembership,
  withWorkspace,
  type Membership,
} from './index';

// Migration 113: make-changes mode cannot publish onto (or apply a playbook update to) a live
// journey, and sales staff never read brand chats.
const url = process.env.DATABASE_URL_TEST;

describe('staff levels that read brand chats', () => {
  it('owner, developer and support yes; sales and anything else no', () => {
    expect([...VIEW_AS_CHAT_LEVELS]).toEqual(['owner', 'developer', 'support']);
    for (const l of ['owner', 'developer', 'support']) expect(staffReadsChats(l), l).toBe(true);
    for (const l of ['sales', '', null, undefined, 'superadmin']) expect(staffReadsChats(l), String(l)).toBe(false);
  });
});

describe.skipIf(!url)('view as brand: live journeys and sales inbox (migration 113) against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const keys = ['owner', 'dev', 'support', 'sales', 'brandOwner'] as const;
  const u = Object.fromEntries(keys.map((k) => [k, { id: randomUUID(), email: `valp-${k}-${run}@example.test` }])) as Record<
    (typeof keys)[number],
    { id: string; email: string }
  >;
  let a: Membership;
  let contactId: string;

  const ownerActor = () => ({ workspaceId: a.workspaceId, userId: u.brandOwner.id, role: 'owner' as const });
  const asUser = (userId: string, sql: string, params: unknown[] = []) =>
    withWorkspace(pool, { workspaceId: a.workspaceId, userId, actorType: 'user' }, (db) => db.query(sql, params));
  const codeOf = async (p: Promise<unknown>) => ((await p.then(() => null).catch((e: unknown) => e)) as { code?: string } | null)?.code;
  const journeyRow = async (id: string) =>
    (
      await pool.query<{ status: string; active_version_id: string | null; draft_definition: unknown }>(
        'select status::text as status, active_version_id, draft_definition from journeys where id = $1',
        [id],
      )
    ).rows[0]!;
  /** A brand journey with versions 1 and 2; live = on, with version 1 active. */
  const brandJourney = async (name: string, status: 'active' | 'paused') => {
    const id = await createBlankJourney(pool, ownerActor(), { name, triggerType: 'order_created' });
    const v1 = (await pool.query<{ id: string; definition: unknown }>('select id, definition from journey_versions where journey_id = $1', [id])).rows[0]!;
    const v2 = (
      await pool.query<{ id: string }>(
        `insert into journey_versions (workspace_id, journey_id, version, definition, checksum) values ($1, $2, 2, $3, 'x') returning id`,
        [a.workspaceId, id, v1.definition],
      )
    ).rows[0]!.id;
    await pool.query(`update journeys set status = $2, active_version_id = $3 where id = $1`, [id, status, v1.id]);
    return { id, v1: v1.id, v2, definition: v1.definition };
  };

  beforeAll(async () => {
    for (const x of Object.values(u))
      await pool.query('insert into users (id, email, name, email_verified) values ($1, $2, $3, true)', [x.id, x.email, `Name ${x.email.split('@')[0]}`]);
    await pool.query(`insert into admin_users (user_id, level) values ($1, 'owner')`, [u.owner.id]);
    await setStaff(pool, u.owner.id, u.dev.email, 'developer');
    await setStaff(pool, u.owner.id, u.support.email, 'support');
    const salesId = await setStaff(pool, u.owner.id, u.sales.email, 'sales');
    a = await createWorkspace(pool, u.brandOwner.id, { name: `Chai ${run}`, slug: `chai-${run}` });
    await assignBrand(pool, u.owner.id, salesId, a.workspaceId, true);
    await addSandboxWhatsApp(pool, ownerActor());
    contactId = (
      await pool.query<{ id: string }>(`insert into contacts (workspace_id, first_name, phone_e164) values ($1, 'Meera', '+919876500000') returning id`, [
        a.workspaceId,
      ])
    ).rows[0]!.id;
    await setSupportInboxAccess(pool, ownerActor(), { allowInbox: true, showContacts: false });
  });
  afterAll(async () => {
    await pool.query(`update staff_view_sessions set ended_at = now(), end_reason = 'ended' where workspace_id = $1 and ended_at is null`, [a.workspaceId]);
    await pool.end();
  });

  it('sales staff: the brand allows the inbox, but sales cannot open chats (nothing counted or logged)', async () => {
    const s = await startViewAs(pool, u.sales.id, { workspaceId: a.workspaceId, reason: 'Demo prep for renewal call' });
    expect(await currentViewAs(pool, u.sales.id)).toMatchObject({ inbox: true, staffInbox: false, level: 'sales' });
    const m = await viewAsMembership(pool, u.sales.id, `chai-${run}`, { path: `/w/chai-${run}/inbox`, kind: 'view' });
    expect(m).toMatchObject({ inbox: true, staffInbox: false });
    expect(await noteViewAsInbox(pool, u.sales.id, a.workspaceId, null)).toBe(false);
    expect(await noteViewAsInbox(pool, u.sales.id, a.workspaceId, contactId)).toBe(false);
    expect((await currentViewAs(pool, u.sales.id))?.inboxViews).toBe(0);
    const logged = await pool.query(
      `select 1 from audit_logs where workspace_id = $1 and target_id = $2 and action in ('support_view.inbox', 'support_view.conversation')`,
      [a.workspaceId, s.id],
    );
    expect(logged.rowCount).toBe(0);
    // The brand's access review and the console say the same.
    const state = await supportAccessState(pool, ownerActor());
    expect(state.sessions.find((x) => x.id === s.id)).toMatchObject({ staffInbox: false, inboxViews: 0 });
    const hist = await viewAsBrandHistory(pool, u.owner.id, a.workspaceId);
    expect(hist.sessions.find((x) => x.id === s.id)).toMatchObject({ staffInbox: false });
    await endViewAs(pool, u.sales.id);
  });

  it('support staff: still read chats when the brand allows it', async () => {
    await startViewAs(pool, u.support.id, { workspaceId: a.workspaceId, reason: 'Customer says replies are missing' });
    expect(await currentViewAs(pool, u.support.id)).toMatchObject({ inbox: true, staffInbox: true });
    expect(await noteViewAsInbox(pool, u.support.id, a.workspaceId, contactId)).toBe(true);
    await endViewAs(pool, u.support.id);
  });

  it('make-changes mode: drafts yes, a new version onto a live journey no (NV003), paused journeys yes', async () => {
    await setSupportWriteAccess(pool, ownerActor(), true);
    const live = await brandJourney('Live welcome', 'active');
    const paused = await brandJourney('Paused winback', 'paused');
    await startViewAs(pool, u.dev.id, { workspaceId: a.workspaceId, reason: 'Fix the welcome journey copy', mode: 'write', minutes: 15 });
    const devActor = { workspaceId: a.workspaceId, userId: u.dev.id, role: 'admin' as const };

    expect(await isJourneyLive(pool, devActor, live.id)).toBe(true);
    expect(await isJourneyLive(pool, devActor, paused.id)).toBe(false);
    expect(await isJourneyLive(pool, devActor, 'not-a-uuid')).toBe(false);

    // Saving a draft on the live journey is fine.
    await asUser(u.dev.id, `update journeys set draft_definition = $2, draft_base_version = 2 where id = $1`, [live.id, live.definition]);
    expect((await journeyRow(live.id)).draft_definition).not.toBeNull();

    // Switching the live journey's version (publish / playbook update): refused.
    expect(await codeOf(asUser(u.dev.id, `update journeys set active_version_id = $2 where id = $1`, [live.id, live.v2]))).toBe(VIEW_AS_NO_SEND);
    // Through the real publish: refused, nothing changed, the draft is kept.
    await expect(publishJourneyDraft(pool, devActor, live.id)).rejects.toMatchObject({ code: VIEW_AS_NO_SEND });
    const after = await journeyRow(live.id);
    expect(after).toMatchObject({ status: 'active', active_version_id: live.v1 });
    expect(after.draft_definition).not.toBeNull();
    const versions = await pool.query('select 1 from journey_versions where journey_id = $1', [live.id]);
    expect(versions.rowCount).toBe(2);

    // Same active version (no change): other edits on the live journey are allowed.
    await asUser(u.dev.id, `update journeys set name = 'Live welcome (copy fixed)' where id = $1`, [live.id]);
    // Pausing it stays allowed; the paused journey's version may change (it reaches nobody).
    await asUser(u.dev.id, `update journeys set active_version_id = $2 where id = $1`, [paused.id, paused.v2]);
    expect((await journeyRow(paused.id)).active_version_id).toBe(paused.v2);

    await endViewAs(pool, u.dev.id);
    // The brand itself publishes freely.
    await withWorkspace(pool, { workspaceId: a.workspaceId, userId: u.brandOwner.id, actorType: 'user' }, (db) =>
      db.query(`update journeys set active_version_id = $2 where id = $1`, [live.id, live.v2]),
    );
    expect((await journeyRow(live.id)).active_version_id).toBe(live.v2);
    await setSupportWriteAccess(pool, ownerActor(), false);
  });

  it('tenant hygiene report is still empty', async () => {
    const r = await pool.query('select * from app.tenant_hygiene_report()');
    expect(r.rows).toEqual([]);
  });
});

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  claimReleaseNotices,
  createPool,
  createWorkspace,
  deleteReleaseNote,
  dismissReleaseNote,
  finishReleaseNotices,
  getReleaseNote,
  listReleaseNotes,
  markReleaseNotesRead,
  publicReleaseNotes,
  publishReleaseNote,
  queueReleaseNotices,
  recordReleaseNotices,
  releaseNotesDue,
  saveReleaseNote,
  setReleaseEmails,
  setStaff,
  unpublishReleaseNote,
  unsubscribeReleaseEmails,
  whatsNewFeed,
  whatsNewSummary,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('release notes against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const people = ['owner', 'dev', 'sales', 'support', 'brandA', 'brandA2', 'brandB', 'stranger'] as const;
  const u = Object.fromEntries(
    people.map((k) => [k, { id: randomUUID(), email: `rn-${k.toLowerCase()}-${run}@example.test` }]),
  ) as Record<(typeof people)[number], { id: string; email: string }>;
  let trialWs: Membership; // brand A: on the trial
  let growthWs: Membership; // brand B: on Growth
  const note = (extra: Record<string, unknown> = {}) => ({
    title: `Faster inbox ${run}`,
    category: 'improved',
    summary: 'Replies now load faster.',
    body: '# Faster\n\n- One\n- Two',
    ...extra,
  });
  const A = () => ({ workspaceId: trialWs.workspaceId, userId: u.brandA.id });
  const A2 = () => ({ workspaceId: trialWs.workspaceId, userId: u.brandA2.id });
  const B = () => ({ workspaceId: growthWs.workspaceId, userId: u.brandB.id });
  const mine = (ids: string[], items: { id: string }[]) => items.filter((i) => ids.includes(i.id)).map((i) => i.id);

  beforeAll(async () => {
    for (const x of Object.values(u))
      await pool.query('insert into users (id, email, email_verified) values ($1, $2, true)', [x.id, x.email]);
    await pool.query(`insert into admin_users (user_id, level) values ($1, 'owner')`, [u.owner.id]);
    await setStaff(pool, u.owner.id, u.dev.email, 'developer');
    await setStaff(pool, u.owner.id, u.sales.email, 'sales');
    await setStaff(pool, u.owner.id, u.support.email, 'support');
    trialWs = await createWorkspace(pool, u.brandA.id, { name: `RN Trial ${run}`, slug: `rn-trial-${run}` });
    growthWs = await createWorkspace(pool, u.brandB.id, { name: `RN Growth ${run}`, slug: `rn-growth-${run}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role, status) values ($1, $2, 'marketer', 'active')`, [
      trialWs.workspaceId,
      u.brandA2.id,
    ]);
    await pool.query(
      `update subscriptions set plan_id = (select id from plans where code = 'growth'), status = 'active'
        where workspace_id = $1 and status in ('trialing', 'active', 'past_due', 'paused')`,
      [growthWs.workspaceId],
    );
    await pool.query(
      `insert into subscriptions (workspace_id, plan_id, billing_channel, status)
       select $1, (select id from plans where code = 'growth'), 'direct', 'active'
        where not exists (select 1 from subscriptions where workspace_id = $1 and status in ('trialing', 'active', 'past_due', 'paused'))`,
      [growthWs.workspaceId],
    );
  });
  afterAll(() => pool.end());

  it('only owner and developer staff write; sales and support read', async () => {
    await expect(saveReleaseNote(pool, u.sales.id, null, note())).rejects.toMatchObject({ code: 'forbidden' });
    await expect(saveReleaseNote(pool, u.brandA.id, null, note())).rejects.toMatchObject({ code: 'forbidden' });
    const id = await saveReleaseNote(pool, u.dev.id, null, note());
    await expect(publishReleaseNote(pool, u.sales.id, id, { publishAt: null, email: false, push: false })).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(publishReleaseNote(pool, u.support.id, id, { publishAt: null, email: false, push: false })).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(unpublishReleaseNote(pool, u.sales.id, id)).rejects.toMatchObject({ code: 'forbidden' });
    expect(mine([id], await listReleaseNotes(pool, u.sales.id))).toEqual([id]);
    expect((await getReleaseNote(pool, u.support.id, id))?.status).toBe('draft');
    await expect(listReleaseNotes(pool, u.brandA.id)).rejects.toMatchObject({ code: 'forbidden' });
    // Drafts never reach brands, and can be deleted.
    expect(mine([id], (await whatsNewFeed(pool, A())).items)).toEqual([]);
    expect(await deleteReleaseNote(pool, u.owner.id, id)).toBe(true);
    expect(await getReleaseNote(pool, u.owner.id, id)).toBeNull();
  });

  it('publishes, keeps history on edits, unpublishes, and logs every action', async () => {
    const id = await saveReleaseNote(pool, u.dev.id, null, note());
    expect(await publishReleaseNote(pool, u.dev.id, id, { publishAt: null, email: false, push: false })).toBe('published');
    await saveReleaseNote(pool, u.owner.id, id, note({ title: `Faster inbox, now on phones ${run}` }));
    let n = (await getReleaseNote(pool, u.owner.id, id))!;
    expect(n).toMatchObject({ status: 'published', version: 3, title: `Faster inbox, now on phones ${run}` });
    expect(n.history!.map((h) => h.action)).toEqual(['edited', 'published', 'created']);
    expect(n.history![2]!.snapshot).toMatchObject({ title: `Faster inbox ${run}` });
    expect(n.noticeDoneAt).not.toBeNull(); // in-app only: no notice to send
    expect(mine([id], (await whatsNewFeed(pool, A())).items)).toEqual([id]);

    expect(await unpublishReleaseNote(pool, u.dev.id, id)).toBe(true);
    n = (await getReleaseNote(pool, u.owner.id, id))!;
    expect(n.status).toBe('unpublished');
    expect(mine([id], (await whatsNewFeed(pool, A())).items)).toEqual([]);
    expect(await deleteReleaseNote(pool, u.owner.id, id)).toBe(false); // was published once

    const log = await pool.query<{ action: string }>(
      `select action from platform_audit_logs where target_type = 'release_note' and target_id = $1 order by occurred_at`,
      [id],
    );
    expect(log.rows.map((r) => r.action)).toEqual([
      'release_note.created',
      'release_note.published',
      'release_note.edited',
      'release_note.unpublished',
    ]);
  });

  it('shows notes only to brands on the chosen plans', async () => {
    const forGrowth = await saveReleaseNote(pool, u.dev.id, null, note({ title: `Growth only ${run}`, audience: 'plans', audiencePlans: ['growth'] }));
    const forAll = await saveReleaseNote(pool, u.dev.id, null, note({ title: `Everyone ${run}` }));
    for (const id of [forGrowth, forAll]) await publishReleaseNote(pool, u.dev.id, id, { publishAt: null, email: false, push: false });
    expect(mine([forGrowth, forAll], (await whatsNewFeed(pool, A())).items)).toEqual([forAll]);
    expect(mine([forGrowth, forAll], (await whatsNewFeed(pool, B())).items).sort()).toEqual([forGrowth, forAll].sort());
    // A brand user cannot read another brand's feed.
    await expect(whatsNewFeed(pool, { workspaceId: growthWs.workspaceId, userId: u.brandA.id })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(whatsNewFeed(pool, { workspaceId: trialWs.workspaceId, userId: u.stranger.id })).rejects.toMatchObject({ code: 'forbidden' });
    const stats = (await getReleaseNote(pool, u.owner.id, forGrowth))!.stats;
    expect(stats.brands).toBeGreaterThanOrEqual(1);
  });

  it('keeps read and dismissed state per user, with a banner for action-needed notes', async () => {
    const id = await saveReleaseNote(pool, u.dev.id, null, note({ title: `Reconnect WhatsApp ${run}`, category: 'action_needed' }));
    await publishReleaseNote(pool, u.dev.id, id, { publishAt: null, email: false, push: false });
    const s1 = await whatsNewSummary(pool, A());
    expect(s1.unread).toBeGreaterThanOrEqual(1);
    expect(s1.banners.map((b) => b.id)).toContain(id);

    expect(await markReleaseNotesRead(pool, A(), [id])).toBe(1);
    expect(await markReleaseNotesRead(pool, A(), [id])).toBe(0);
    const feedA = (await whatsNewFeed(pool, A())).items.find((i) => i.id === id)!;
    expect(feedA).toMatchObject({ read: true, dismissed: false });
    expect((await whatsNewFeed(pool, A2())).items.find((i) => i.id === id)).toMatchObject({ read: false });

    expect(await dismissReleaseNote(pool, A(), id)).toBe(true);
    expect((await whatsNewSummary(pool, A())).banners.map((b) => b.id)).not.toContain(id);
    expect((await whatsNewSummary(pool, A2())).banners.map((b) => b.id)).toContain(id);
    await markReleaseNotesRead(pool, A2(), 'all');
    expect((await whatsNewFeed(pool, A2())).items.every((i) => i.read)).toBe(true);
    const stats = (await getReleaseNote(pool, u.sales.id, id))!.stats;
    expect(stats).toMatchObject({ read: 2, dismissed: 1 });
  });

  it('queues each notice once per person, skips people who opted out, and closes the notice', async () => {
    const id = await saveReleaseNote(pool, u.dev.id, null, note({ title: `Email me ${run}` }));
    await setReleaseEmails(pool, B(), false);
    expect((await whatsNewFeed(pool, B())).emailOff).toBe(true);
    await publishReleaseNote(pool, u.owner.id, id, { publishAt: null, email: true, push: false });
    expect(await releaseNotesDue(pool, 500)).toContain(id);

    await queueReleaseNotices(pool, id);
    await queueReleaseNotices(pool, id); // idempotent
    const rows = await pool.query<{ user_id: string; status: string; reason: string | null; token: string }>(
      `select user_id, status, reason, token from release_note_deliveries where note_id = $1 and user_id = any($2::uuid[])`,
      [id, [u.brandA.id, u.brandA2.id, u.brandB.id]],
    );
    // Owners and admins only (brandA2 is a marketer); brandB opted out.
    expect(Object.fromEntries(rows.rows.map((r) => [r.user_id, [r.status, r.reason]]))).toEqual({
      [u.brandA.id]: ['pending', null],
      [u.brandB.id]: ['skipped', 'opted_out'],
    });

    // Claim everything pending (every brand in the test database gets this note).
    const claimed = [];
    for (let batch = await claimReleaseNotices(pool, id, 'email', 500); batch.length; batch = await claimReleaseNotices(pool, id, 'email', 500))
      claimed.push(...batch);
    expect(claimed.find((c) => c.userId === u.brandA.id)).toMatchObject({ email: u.brandA.email, brandSlug: `rn-trial-${run}` });
    expect(await claimReleaseNotices(pool, id, 'email', 500)).toEqual([]); // at most once
    await recordReleaseNotices(pool, claimed.map((c) => ({ id: c.id, status: 'sent' as const })));
    expect(await finishReleaseNotices(pool, id)).toBe(0);
    expect(await releaseNotesDue(pool, 500)).not.toContain(id);
    const n = (await getReleaseNote(pool, u.owner.id, id))!;
    expect(n.stats.email.sent).toBe(claimed.length);
    expect(n.stats.email.skipped).toBeGreaterThanOrEqual(1);

    // The unsubscribe link turns emails off for that person.
    await setReleaseEmails(pool, B(), true);
    const token = rows.rows.find((r) => r.user_id === u.brandA.id)!.token;
    expect(await unsubscribeReleaseEmails(pool, 'x'.repeat(40))).toBe(false);
    expect(await unsubscribeReleaseEmails(pool, token)).toBe(true);
    expect((await whatsNewFeed(pool, A())).emailOff).toBe(true);
    expect((await whatsNewFeed(pool, B())).emailOff).toBe(false);
  });

  it('refuses worker functions when a user is signed in', async () => {
    const c = await pool.connect();
    try {
      await c.query('begin');
      await c.query('set local role app_user');
      await c.query(`select set_config('app.user_id', $1, true)`, [u.brandA.id]);
      await expect(c.query('select app.rn_due(10)')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await c.query('rollback');
      c.release();
    }
  });

  it('publishes scheduled notes when due, and lists public notes', async () => {
    const id = await saveReleaseNote(pool, u.dev.id, null, note({ title: `Scheduled ${run}`, isPublic: true }));
    const at = new Date(Date.now() + 3_600_000).toISOString();
    expect(await publishReleaseNote(pool, u.dev.id, id, { publishAt: at, email: false, push: false })).toBe('scheduled');
    expect(mine([id], (await whatsNewFeed(pool, A())).items)).toEqual([]);
    expect(mine([id], await publicReleaseNotes(pool, 200))).toEqual([]);
    await pool.query(`update release_notes set publish_at = now() - interval '1 minute' where id = $1`, [id]);
    await releaseNotesDue(pool, 500);
    const n = (await getReleaseNote(pool, u.owner.id, id))!;
    expect(n.status).toBe('published');
    expect(n.history![0]!.action).toBe('auto_published');
    expect(mine([id], (await whatsNewFeed(pool, A())).items)).toEqual([id]);
    expect(mine([id], await publicReleaseNotes(pool, 200))).toEqual([id]);
    // Brand-only notes never reach the public page.
    const priv = (await listReleaseNotes(pool, u.owner.id)).find((x) => x.title === `Everyone ${run}`)!;
    expect(mine([priv.id], await publicReleaseNotes(pool, 200))).toEqual([]);
  });

  it('keeps brand users away from the tables themselves', async () => {
    const c = await pool.connect();
    try {
      await c.query('begin');
      await c.query('set local role app_user');
      await c.query(`select set_config('app.user_id', $1, true)`, [u.brandA.id]);
      await expect(c.query('select * from release_notes limit 1')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await c.query('rollback');
      c.release();
    }
    const h = await pool.query('select * from app.tenant_hygiene_report()');
    expect(h.rows).toEqual([]);
  });
});

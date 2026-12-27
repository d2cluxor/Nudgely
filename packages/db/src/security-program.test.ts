import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addIncidentNote,
  cleanIncident,
  completeStaffReview,
  completeTeamReview,
  createInvitation,
  acceptInvitation,
  createPool,
  createWorkspace,
  decideStaffAccess,
  decideTeamAccess,
  exportEvidence,
  getIncident,
  listIncidents,
  listMembers,
  recordTaskDone,
  retentionRuns,
  runRetention,
  saveIncident,
  securityOverview,
  setStaff,
  staffMe,
  staffReview,
  startStaffReview,
  startTeamReview,
  taskHistory,
  taskState,
  teamReviewState,
  toCsv,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe('security programme helpers', () => {
  it('task states and CSV', () => {
    expect(taskState('2026-12-01', '2026-12-27')).toBe('overdue');
    expect(taskState('2026-12-27', '2026-12-27')).toBe('overdue');
    expect(taskState('2027-01-05', '2026-12-27')).toBe('due_soon');
    expect(taskState('2027-03-01', '2026-12-27')).toBe('ok');
    expect(toCsv([{ a: 'x,y', b: '=SUM(A1)', c: null, d: { n: 1 } }])).toBe('a,b,c,d\n"x,y",\'=SUM(A1),,"{""n"":1}"\n');
    expect(toCsv([])).toBe('no rows\n');
  });

  it('incident form checks', () => {
    const now = Date.parse('2026-12-27T10:00:00Z');
    const ok = cleanIncident(
      { title: 'Leaked key', severity: 'sev2', summary: 'An API key was pasted in a public chat.', detectedAt: '2026-12-27T15:00:00+05:30', certInReportable: 'on' },
      now,
    );
    expect(ok).toMatchObject({ status: 'open', certInReportable: true, personalData: false, detectedAt: '2026-12-27T09:30:00.000Z', brandsAffected: null });
    expect(() => cleanIncident({ title: 'x', severity: 'sev2', summary: 'abc', detectedAt: '2026-12-27T09:00:00Z' }, now)).toThrow(/title/);
    expect(() => cleanIncident({ title: 'Leak', severity: 'sev9', summary: 'abc', detectedAt: '2026-12-27T09:00:00Z' }, now)).toThrow(/severity/);
    expect(() => cleanIncident({ title: 'Leak', severity: 'sev1', summary: 'abc', detectedAt: '2027-01-01T00:00:00Z' }, now)).toThrow(/future/);
    expect(() =>
      cleanIncident({ title: 'Leak', severity: 'sev1', summary: 'abc', detectedAt: '2026-12-27T09:00:00Z', certInReportedAt: '2026-12-27T08:00:00Z' }, now),
    ).toThrow(/before/);
    expect(() => cleanIncident({ title: 'Leak', severity: 'sev1', summary: 'abc', detectedAt: '2026-12-27T09:00:00Z', status: 'closed' }, now)).toThrow(/root cause/);
  });
});

describe.skipIf(!url)('security programme against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const keys = ['owner', 'dev', 'sales', 'brand', 'marketer', 'analyst'] as const;
  const u = Object.fromEntries(keys.map((k) => [k, { id: randomUUID(), email: `${k}-${run}@example.test` }])) as Record<
    (typeof keys)[number],
    { id: string; email: string }
  >;
  let ws: Membership;
  let salesStaffId: string;

  beforeAll(async () => {
    for (const x of Object.values(u)) await pool.query('insert into users (id, email, email_verified) values ($1, $2, true)', [x.id, x.email]);
    await pool.query(`insert into admin_users (user_id, level) values ($1, 'owner')`, [u.owner.id]);
    await setStaff(pool, u.owner.id, u.dev.email, 'developer');
    salesStaffId = await setStaff(pool, u.owner.id, u.sales.email, 'sales');
    await pool.query(`update users set two_factor_enabled = true where id = $1`, [u.owner.id]);
    ws = await createWorkspace(pool, u.brand.id, { name: `Sec ${run}`, slug: `sec-${run}` });
    for (const [who, role] of [
      [u.marketer, 'marketer'],
      [u.analyst, 'analyst'],
    ] as const) {
      const { token } = await createInvitation(pool, { userId: u.brand.id, workspaceId: ws.workspaceId, role: 'owner' }, { email: who.email, role });
      await acceptInvitation(pool, { id: who.id, email: who.email }, token);
    }
  });
  afterAll(() => pool.end());

  it('only owner and developer staff see the programme; brand users and sales are refused', async () => {
    const o = await securityOverview(pool, u.dev.id);
    expect(o.staff).toBeGreaterThanOrEqual(3);
    expect(o.tasks.map((t) => t.key)).toContain('access_review');
    await expect(securityOverview(pool, u.sales.id)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(securityOverview(pool, u.brand.id)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(listIncidents(pool, u.brand.id)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('records a task as done, moves its due date and keeps history', async () => {
    const today = new Date().toISOString().slice(0, 10);
    await expect(recordTaskDone(pool, u.dev.id, { key: 'restore_drill', notes: 'x' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(recordTaskDone(pool, u.dev.id, { key: 'restore_drill', notes: 'Restored', evidenceUrl: 'http://x' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(recordTaskDone(pool, u.dev.id, { key: 'nope_nope', notes: 'Restored' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(recordTaskDone(pool, u.sales.id, { key: 'restore_drill', notes: 'Restored' })).rejects.toMatchObject({ code: 'forbidden' });
    await recordTaskDone(pool, u.dev.id, {
      key: 'restore_drill',
      notes: `Restored backup into a scratch DB in 14 minutes (${run}).`,
      evidenceUrl: 'https://drive.example/restore',
    });
    const task = (await securityOverview(pool, u.owner.id)).tasks.find((t) => t.key === 'restore_drill')!;
    expect(task.lastDone).toBe(today);
    expect(task.lastBy).toBe(u.dev.email);
    expect(taskState(task.dueOn, today)).toBe('ok');
    const hist = await taskHistory(pool, u.owner.id, 'restore_drill', 50);
    expect(hist.some((h) => h.notes.includes(run))).toBe(true);
  });

  it('runs a staff access review: remove applies at once, completion counts as the task', async () => {
    await expect(startStaffReview(pool, u.dev.id)).rejects.toMatchObject({ code: 'forbidden' });
    const id = await startStaffReview(pool, u.owner.id);
    expect(await startStaffReview(pool, u.owner.id)).toBe(id); // one open review at a time
    let review = (await staffReview(pool, u.owner.id))!;
    const mine = review.items.find((i) => i.email === u.owner.email)!;
    expect(mine).toMatchObject({ me: true, twoFactor: true, level: 'owner' });
    await expect(decideStaffAccess(pool, u.owner.id, { reviewId: id, adminUserId: mine.adminUserId, decision: 'remove', note: 'leaving' })).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(decideStaffAccess(pool, u.owner.id, { reviewId: id, adminUserId: salesStaffId, decision: 'remove' })).rejects.toMatchObject({
      code: 'invalid',
    });
    await expect(completeStaffReview(pool, u.owner.id, id, '')).rejects.toMatchObject({ code: 'undecided' });

    await decideStaffAccess(pool, u.owner.id, { reviewId: id, adminUserId: salesStaffId, decision: 'remove', note: 'Left the company' });
    expect(await staffMe(pool, u.sales.id)).toBeNull();
    const dev = review.items.find((i) => i.email === u.dev.email)!;
    await decideStaffAccess(pool, u.owner.id, { reviewId: id, adminUserId: dev.adminUserId, decision: 'change', newLevel: 'support', note: 'Moved to support' });
    expect((await staffMe(pool, u.dev.id))?.level).toBe('support');
    // Everyone else in the shared test database (other runs): keep.
    review = (await staffReview(pool, u.owner.id, id))!;
    for (const i of review.items.filter((x) => !x.decision))
      await decideStaffAccess(pool, u.owner.id, { reviewId: id, adminUserId: i.adminUserId, decision: 'keep' });
    await completeStaffReview(pool, u.owner.id, id, `Quarterly review ${run}`);
    const done = (await staffReview(pool, u.owner.id, id))!;
    expect(done.completedAt).not.toBeNull();
    expect(done.items.find((i) => i.email === u.sales.email)).toMatchObject({ decision: 'remove', note: 'Left the company' });
    const o = await securityOverview(pool, u.owner.id);
    expect(o.openStaffReview).toBeNull();
    expect(o.tasks.find((t) => t.key === 'access_review')!.lastDone).toBe(new Date().toISOString().slice(0, 10));
    await setStaff(pool, u.owner.id, u.dev.email, 'developer');
  });

  it('keeps an incident register with a CERT-In clock, notes and status history', async () => {
    const detected = new Date(Date.now() - 7 * 3600_000).toISOString();
    const id = await saveIncident(pool, u.dev.id, null, {
      title: `Leaked API key ${run}`,
      severity: 'sev2',
      summary: 'A brand API key was posted in a public forum.',
      detectedAt: detected,
      certInReportable: true,
      personalData: true,
    });
    let inc = (await getIncident(pool, u.owner.id, id))!;
    expect(inc.ref).toMatch(/^INC-\d{4}-\d{3,}$/);
    expect(new Date(inc.certInDueAt!).getTime() - new Date(inc.detectedAt).getTime()).toBe(6 * 3600_000);
    expect((await securityOverview(pool, u.owner.id)).certInOverdue).toBeGreaterThanOrEqual(1);
    await addIncidentNote(pool, u.dev.id, id, 'Key revoked; brand told.');
    await saveIncident(pool, u.dev.id, id, {
      title: inc.title,
      severity: 'sev2',
      status: 'closed',
      summary: inc.summary,
      detectedAt: inc.detectedAt,
      certInReportable: true,
      certInReportedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
      personalData: true,
      rootCause: 'Key shared by the brand by mistake.',
      actions: 'Added a warning next to new keys.',
    });
    inc = (await getIncident(pool, u.owner.id, id))!;
    expect(inc).toMatchObject({ status: 'closed', rootCause: 'Key shared by the brand by mistake.' });
    expect(inc.closedAt).not.toBeNull();
    expect(inc.updates!.map((x) => x.note)).toEqual(['Incident recorded.', 'Key revoked; brand told.', 'Status changed from open to closed.']);
    expect((await listIncidents(pool, u.dev.id)).some((x) => x.id === id && !x.updates)).toBe(true);
    await expect(saveIncident(pool, u.sales.id, null, { title: 'x y z', severity: 'sev4', summary: 'abc', detectedAt: detected })).rejects.toMatchObject({
      code: 'forbidden',
    });
  });

  it('nightly retention removes only expired data and records the run', async () => {
    const live = randomUUID();
    const old = randomUUID();
    await pool.query(
      `insert into auth_sessions (user_id, token, expires_at) values ($1, $2, now() + interval '1 day'), ($1, $3, now() - interval '8 days')`,
      [u.brand.id, `live-${live}`, `old-${old}`],
    );
    await pool.query(
      `insert into inbound_events_unrouted (provider, signature_valid, reason, payload, received_at)
       values ('meta_whatsapp', true, $1, '{}', now() - interval '8 days'), ('meta_whatsapp', true, $2, '{}', now())`,
      [`old-${run}`, `new-${run}`],
    );
    // Partitioned inbound_events: an old processed row goes, a new waiting one and an old stuck one stay.
    const ws0 = await pool.query<{ id: string }>(`select workspace_id as id from workspace_members where user_id = $1 limit 1`, [u.brand.id]);
    const ev = (status: string, age: string, key: string) =>
      pool.query(
        `insert into inbound_events (workspace_id, received_at, provider, external_account_id, topic, dedupe_key, signature_valid, payload, status)
         values ($1, now() - $2::interval, 'shopify', 'x', 'orders/create', $3, true, '{}', $4::inbound_status)`,
        [ws0.rows[0]!.id, age, `${key}-${run}`, status],
      );
    await ev('processed', '40 days', 'old-done');
    await ev('received', '0 days', 'new-wait');
    await ev('received', '40 days', 'old-stuck');
    await ev('failed', '10 days', 'recent-failed');
    const removed = await runRetention(pool);
    const evLeft = await pool.query(`select dedupe_key from inbound_events where dedupe_key like $1 order by dedupe_key`, [`%-${run}`]);
    expect(evLeft.rows.map((r) => r.dedupe_key)).toEqual([`new-wait-${run}`, `old-stuck-${run}`, `recent-failed-${run}`]);
    expect(removed.auth_sessions).toBeGreaterThanOrEqual(1);
    expect(removed.inbound_events_unrouted).toBeGreaterThanOrEqual(1);
    const left = await pool.query(`select token from auth_sessions where token in ($1, $2)`, [`live-${live}`, `old-${old}`]);
    expect(left.rows.map((r) => r.token)).toEqual([`live-${live}`]);
    const unrouted = await pool.query(`select reason from inbound_events_unrouted where reason in ($1, $2)`, [`old-${run}`, `new-${run}`]);
    expect(unrouted.rows.map((r) => r.reason)).toEqual([`new-${run}`]);
    const runs = await retentionRuns(pool, u.owner.id, 5);
    expect(runs[0]!.finishedAt).not.toBeNull();
    expect(runs[0]!.error).toBeNull();
    // A signed-in person cannot trigger it.
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('set local role app_user');
      await client.query(`select set_config('app.user_id', $1, true)`, [u.owner.id]);
      await expect(client.query('select app.sec_retention_run(10)')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.query('rollback');
      client.release();
    }
  });

  it('exports evidence as CSV for the owner only, and logs the export', async () => {
    const from = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
    const to = new Date(Date.now() + 86400_000).toISOString().slice(0, 10);
    const e = await exportEvidence(pool, u.owner.id, 'incidents', from, to);
    expect(e.filename).toBe(`nudgely-incidents-${from}-to-${to}.csv`);
    expect(e.csv.split('\n')[0]).toContain('ref,title,severity');
    expect(e.csv).toContain(`Leaked API key ${run}`);
    const staff = await exportEvidence(pool, u.owner.id, 'staff', from, to);
    expect(staff.csv).toContain(u.owner.email);
    await expect(exportEvidence(pool, u.dev.id, 'incidents', from, to)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(exportEvidence(pool, u.owner.id, 'passwords', from, to)).rejects.toMatchObject({ code: 'not_found' });
    const audit = await exportEvidence(pool, u.owner.id, 'console_audit', from, to);
    expect(audit.csv).toContain('compliance.evidence_exported');
  });

  it('keeps the last sign-in on the user even after old sessions are cleaned up', async () => {
    await pool.query(`insert into auth_sessions (user_id, token, expires_at, created_at) values ($1, $2, now() - interval '20 days', now() - interval '30 days')`, [
      u.analyst.id,
      `sig-${run}`,
    ]);
    await runRetention(pool);
    const r = await pool.query(`select last_sign_in_at > now() - interval '31 days' as ok from users where id = $1`, [u.analyst.id]);
    expect(r.rows[0].ok).toBe(true);
  });

  it('a brand owner reviews their team; owner and self stay; other brands cannot see it', async () => {
    const owner = { workspaceId: ws.workspaceId, userId: u.brand.id, role: 'owner' as const };
    const analyst = { workspaceId: ws.workspaceId, userId: u.analyst.id, role: 'analyst' as const };
    await expect(startTeamReview(pool, analyst)).rejects.toThrow();
    const id = await startTeamReview(pool, owner);
    const state = await teamReviewState(pool, owner);
    expect(state.open!.items.map((i) => i.email).sort()).toEqual([u.analyst.email, u.brand.email, u.marketer.email].sort());
    await expect(decideTeamAccess(pool, owner, { reviewId: id, userId: u.brand.id, decision: 'remove', note: 'test' })).rejects.toMatchObject({
      code: 'forbidden',
    });
    await decideTeamAccess(pool, owner, { reviewId: id, userId: u.brand.id, decision: 'keep' });
    await decideTeamAccess(pool, owner, { reviewId: id, userId: u.marketer.id, decision: 'remove', note: 'Agency contract ended' });
    await decideTeamAccess(pool, owner, { reviewId: id, userId: u.analyst.id, decision: 'change', newRole: 'support', note: 'Now handles chats' });
    const members = await listMembers(pool, owner);
    expect(members.map((m) => [m.email, m.role]).sort()).toEqual(
      [
        [u.analyst.email, 'support'],
        [u.brand.email, 'owner'],
      ].sort(),
    );
    await completeTeamReview(pool, owner, id, 'Q4 review');
    const after = await teamReviewState(pool, owner);
    expect(after.open).toBeNull();
    expect(after.lastCompletedAt).not.toBeNull();
    expect(after.history[0]).toMatchObject({ people: 3, removed: 1, changed: 1 });
    // An owner of two brands can still start a review (only this brand's members are listed).
    const second = await createWorkspace(pool, u.brand.id, { name: `Second ${run}`, slug: `second-${run}` });
    const sid = await startTeamReview(pool, { workspaceId: second.workspaceId, userId: u.brand.id, role: 'owner' });
    const sState = await teamReviewState(pool, { workspaceId: second.workspaceId, userId: u.brand.id, role: 'owner' });
    expect(sState.open!.id).toBe(sid);
    expect(sState.open!.items.map((i) => i.email)).toEqual([u.brand.email]);
    // Another brand's owner sees nothing of it.
    const other = await createWorkspace(pool, u.marketer.id, { name: `Other ${run}`, slug: `other-${run}` });
    const otherState = await teamReviewState(pool, { workspaceId: other.workspaceId, userId: u.marketer.id, role: 'owner' });
    expect(otherState.history).toEqual([]);
  });
});

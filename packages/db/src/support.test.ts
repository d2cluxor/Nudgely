import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assignTicket,
  createPool,
  createStatusIncident,
  createWorkspace,
  getMyAttachment,
  getMyTicket,
  listMyTickets,
  listStatusIncidents,
  myTicketsWaiting,
  openStatusIncidents,
  openTicket,
  publicStatus,
  replyMyTicket,
  resolveMyTicket,
  setStaff,
  setTicketStatus,
  staffReplyTicket,
  staffTicketAttachment,
  supportQueue,
  supportStaffOptions,
  supportTicket,
  updateStatusIncident,
  withWorkspace,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

// A tiny but real PNG (8-byte signature + IHDR), enough for byte sniffing.
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
]);

describe.skipIf(!url)('support tickets and status page against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const people = ['brandA', 'brandA2', 'brandB', 'sOwner', 'sDev', 'sSupport', 'sSales'] as const;
  const u = Object.fromEntries(people.map((k) => [k, { id: randomUUID(), email: `sup-${k.toLowerCase()}-${run}@example.test` }])) as Record<
    (typeof people)[number],
    { id: string; email: string }
  >;
  let a: Membership;
  let b: Membership;
  const A = () => ({ workspaceId: a.workspaceId, userId: u.brandA.id });
  const A2 = () => ({ workspaceId: a.workspaceId, userId: u.brandA2.id });
  const B = () => ({ workspaceId: b.workspaceId, userId: u.brandB.id });
  let ticket = '';

  beforeAll(async () => {
    for (const x of Object.values(u)) await pool.query('insert into users (id, email, email_verified) values ($1, $2, true)', [x.id, x.email]);
    await pool.query(`insert into admin_users (user_id, level) values ($1, 'owner')`, [u.sOwner.id]);
    await setStaff(pool, u.sOwner.id, u.sDev.email, 'developer');
    await setStaff(pool, u.sOwner.id, u.sSupport.email, 'support');
    await setStaff(pool, u.sOwner.id, u.sSales.email, 'sales');
    a = await createWorkspace(pool, u.brandA.id, { name: `Sup A ${run}`, slug: `sup-a-${run}` });
    b = await createWorkspace(pool, u.brandB.id, { name: `Sup B ${run}`, slug: `sup-b-${run}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role, status) values ($1, $2, 'analyst', 'active')`, [a.workspaceId, u.brandA2.id]);
    // Brand B pays for Growth: the 4-business-hour target.
    await pool.query(
      `update subscriptions set plan_id = (select id from plans where code = 'growth'), status = 'active' where workspace_id = $1`,
      [b.workspaceId],
    );
  });
  afterAll(() => pool.end());

  it('opens a ticket with a screenshot; the first-reply target follows the plan', async () => {
    const monday9 = new Date('2026-12-21T09:00:00+05:30');
    await expect(openTicket(pool, A(), { subject: 'Hi', category: 'billing', description: 'Something long enough' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(
      openTicket(pool, A(), { subject: 'Template stuck', category: 'whatsapp', description: 'Pending for two days.' }, { screenshot: { bytes: new TextEncoder().encode('not an image'), name: 'x.png' } }),
    ).rejects.toThrow(/JPG, PNG or WebP/);
    ticket = await openTicket(
      pool,
      A(),
      { subject: `Template stuck ${run}`, category: 'whatsapp', description: 'Pending for two days.' },
      { screenshot: { bytes: PNG, name: 'meta screen' }, now: monday9 },
    );
    const t = (await getMyTicket(pool, A(), ticket, monday9))!;
    // Trial: 1 business day (9 support hours) from Monday 10:00 = Monday 19:00 IST.
    expect(t).toMatchObject({ status: 'open', planCode: 'trial', category: 'whatsapp', sla: 'on_track' });
    expect(t.firstReplyDueAt.toISOString()).toBe(new Date('2026-12-21T19:00:00+05:30').toISOString());
    expect(t.messages).toHaveLength(1);
    expect(t.messages[0]!.attachment).toMatchObject({ mime: 'image/png', filename: 'meta screen.png' });
    expect((await getMyAttachment(pool, A(), t.messages[0]!.attachment!.id))?.bytes.length).toBe(PNG.length);

    const tb = await openTicket(pool, B(), { subject: `Invoice GSTIN ${run}`, category: 'billing', description: 'Wrong GSTIN on invoice.' }, { now: monday9 });
    expect((await getMyTicket(pool, B(), tb, monday9))!.firstReplyDueAt.toISOString()).toBe(new Date('2026-12-21T14:00:00+05:30').toISOString());
  });

  it('brand users only see their own brand’s tickets (any member may)', async () => {
    expect((await listMyTickets(pool, A2())).map((t) => t.id)).toContain(ticket);
    expect((await listMyTickets(pool, B())).map((t) => t.id)).not.toContain(ticket);
    expect(await getMyTicket(pool, B(), ticket)).toBeNull();
    await expect(replyMyTicket(pool, B(), ticket, 'sneaky')).rejects.toMatchObject({ code: 'not_found' });
    expect(await resolveMyTicket(pool, B(), ticket)).toBe(false);
    const att = (await getMyTicket(pool, A(), ticket))!.messages[0]!.attachment!.id;
    expect(await getMyAttachment(pool, B(), att)).toBeNull();
    // Brand users are not staff.
    await expect(supportQueue(pool, u.brandA.id)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('staff work the queue: assign, reply, internal note, status; every action is logged', async () => {
    await expect(supportQueue(pool, u.sSales.id)).rejects.toMatchObject({ code: 'forbidden' });
    const q = await supportQueue(pool, u.sSupport.id, { status: 'open_any', q: run });
    expect(q.items.map((t) => t.id)).toContain(ticket);
    expect(q.items.find((t) => t.id === ticket)).toMatchObject({ brand: { id: a.workspaceId, plan: 'trial' }, overdue: true });
    expect((await supportQueue(pool, u.sSupport.id, { plan: 'paid', q: run })).items.every((t) => t.planCode !== 'trial')).toBe(true);
    expect((await supportQueue(pool, u.sSupport.id, { overdue: true, q: run })).items.map((t) => t.id)).toContain(ticket);

    const opts = await supportStaffOptions(pool, u.sSupport.id);
    const sales = opts.staff.find((s) => s.email === u.sSales.email);
    expect(sales).toBeUndefined();
    const dev = opts.staff.find((s) => s.email === u.sDev.email)!;
    expect(await assignTicket(pool, u.sOwner.id, ticket, dev.id)).toBe(true);

    expect(await staffReplyTicket(pool, u.sSupport.id, ticket, 'Internal: Meta rejected the header.', true)).toBeNull();
    const r = await staffReplyTicket(pool, u.sSupport.id, ticket, 'We are on it: please re-submit the template.', false);
    expect(r).toMatchObject({ number: expect.any(Number), brand: { slug: `sup-a-${run}` }, notify: [{ email: u.brandA.email }] });
    const n = await pool.query(`select payload from notifications where workspace_id = $1 and type = 'support_reply'`, [a.workspaceId]);
    expect(n.rows).toEqual([{ payload: expect.objectContaining({ ticket_id: ticket }) }]);

    const d = (await supportTicket(pool, u.sDev.id, ticket))!;
    expect(d).toMatchObject({ status: 'waiting_on_brand', assignedEmail: u.sDev.email, overdue: false });
    expect(d.firstRepliedAt).not.toBeNull();
    expect(d.messages.map((m) => [m.authorType, m.internal])).toEqual([
      ['brand', false],
      ['staff', true],
      ['staff', false],
    ]);
    const shot = await staffTicketAttachment(pool, u.sSupport.id, d.messages[0]!.attachment!.id);
    expect(shot?.mime).toBe('image/png');
    expect(await staffTicketAttachment(pool, u.sSales.id, d.messages[0]!.attachment!.id).catch((e) => e.code)).toBe('forbidden');
    // The staff view holds no secrets (keys, tokens, credentials).
    expect(JSON.stringify(d)).not.toMatch(/secret|token|credential|key_?id|password/i);

    expect(await setTicketStatus(pool, u.sSupport.id, ticket, 'waiting_on_nudgely')).toBe('waiting_on_nudgely');
    await expect(setTicketStatus(pool, u.sSales.id, ticket, 'resolved')).rejects.toMatchObject({ code: 'forbidden' });
    const log = await pool.query<{ action: string }>(
      `select action from platform_audit_logs where target_type = 'support_ticket' and target_id = $1 order by occurred_at`,
      [ticket],
    );
    expect(log.rows.map((x) => x.action)).toEqual(['support.assigned', 'support.note_added', 'support.replied', 'support.status_changed']);
  });

  it('brands never see internal notes, cannot write them, and reply or resolve their own tickets', async () => {
    const t = (await getMyTicket(pool, A(), ticket))!;
    expect(t.messages.map((m) => m.authorType)).toEqual(['brand', 'staff']);
    expect(t.messages[1]).toMatchObject({ author: 'Nudgely support', body: 'We are on it: please re-submit the template.' });
    expect(t.sla).toBe('missed'); // the first reply came after Monday 19:00
    const raw = await withWorkspace(pool, { workspaceId: a.workspaceId, userId: u.brandA.id, actorType: 'user' }, (db) =>
      db.query(`select count(*)::int as n from support_ticket_messages where internal`),
    );
    expect(raw.rows[0].n).toBe(0);
    await expect(
      withWorkspace(pool, { workspaceId: a.workspaceId, userId: u.brandA.id, actorType: 'user' }, (db) =>
        db.query(
          `insert into support_ticket_messages (workspace_id, ticket_id, author_type, author_user, body, internal) values ($1, $2, 'brand', $3, 'x', true)`,
          [a.workspaceId, ticket, u.brandA.id],
        ),
      ),
    ).rejects.toThrow();

    await setTicketStatus(pool, u.sSupport.id, ticket, 'waiting_on_brand');
    expect(await myTicketsWaiting(pool, A())).toBe(1);
    await replyMyTicket(pool, A2(), ticket, 'Re-submitted, thanks.', { bytes: PNG, name: 'after.png' });
    let mine = (await getMyTicket(pool, A(), ticket))!;
    expect(mine.status).toBe('waiting_on_nudgely');
    expect(mine.messages.at(-1)).toMatchObject({ author: u.brandA2.email, attachment: { filename: 'after.png' } });
    expect(await resolveMyTicket(pool, A(), ticket)).toBe(true);
    // Replying again reopens it.
    await replyMyTicket(pool, A(), ticket, 'Actually, one more thing.');
    mine = (await getMyTicket(pool, A(), ticket))!;
    expect(mine.status).toBe('waiting_on_nudgely');
  });

  it('status page: staff post incidents; the public page shows them and the health numbers, never brand data', async () => {
    const before = await publicStatus(pool);
    expect(Object.keys(before.components).sort()).toEqual(['email', 'sms', 'web', 'webhooks', 'whatsapp']);
    expect(JSON.stringify(before)).not.toContain(a.workspaceId);

    const input = { title: `SMS delays ${run}`, status: 'investigating', impact: 'outage', components: ['sms'], body: 'SMS are delayed; we are looking into it.' };
    await expect(createStatusIncident(pool, u.sSales.id, input)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(createStatusIncident(pool, u.brandA.id, input)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(createStatusIncident(pool, u.sSupport.id, { ...input, components: [] })).rejects.toMatchObject({ code: 'invalid' });
    const id = await createStatusIncident(pool, u.sSupport.id, input);
    let pub = await publicStatus(pool);
    expect(pub.components.sms).toBe('outage');
    expect(pub.overall).toBe('outage');
    expect(pub.incidents.find((i) => i.id === id)).toMatchObject({ status: 'investigating', updates: [{ body: input.body }] });
    expect((await openStatusIncidents(pool)).map((i) => i.id)).toContain(id);

    expect(await updateStatusIncident(pool, u.sDev.id, id, { status: 'monitoring', impact: 'degraded', components: [], body: 'Fix is out; watching.' })).toBe('monitoring');
    expect((await listStatusIncidents(pool, u.sSales.id)).find((i) => i.id === id)).toMatchObject({ status: 'monitoring', impact: 'degraded', components: ['sms'] });
    expect(await updateStatusIncident(pool, u.sOwner.id, id, { status: 'resolved', impact: '', components: [], body: 'All SMS delivered.' })).toBe('resolved');
    pub = await publicStatus(pool);
    const inc = pub.incidents.find((i) => i.id === id)!;
    expect(inc.resolvedAt).not.toBeNull();
    expect(inc.updates.map((x) => x.status)).toEqual(['resolved', 'monitoring', 'investigating']);
    expect((await openStatusIncidents(pool)).map((i) => i.id)).not.toContain(id);
    const log = await pool.query<{ action: string }>(`select action from platform_audit_logs where target_id = $1 order by occurred_at`, [id]);
    expect(log.rows.map((x) => x.action)).toEqual(['status.incident_created', 'status.incident_updated', 'status.incident_updated']);
  });
});

import { randomUUID } from 'node:crypto';
import {
  createPool,
  createWorkspace,
  getReleaseNote,
  publishReleaseNote,
  saveReleaseNote,
  type Membership,
} from '@nudgely/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TaskContext } from '../task';
import { releaseNoticePacing, releaseNotesNotify, releaseNotesSweep } from './release-notes';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('release-notes-notify task against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const staff = { id: randomUUID(), email: `rnj-staff-${run}@example.test` };
  const owner = { id: randomUUID(), email: `rnj-owner-${run}@example.test` };
  const admin = { id: randomUUID(), email: `rnj-admin-${run}@example.test` };
  let ws: Membership;
  const mails: { to: string; subject: string; html: string }[] = [];
  const pushes: { endpoint: string; url: string }[] = [];
  const queued: string[] = [];
  let failNext = false;

  const ctx = () =>
    ({
      pool,
      log: () => {},
      enqueue: (_t: unknown, p: { noteId: string }) => queued.push(p.noteId),
      attempt: 1,
      services: {
        systemMail: async (m: { to: string; subject: string; html: string }) => {
          if (failNext) {
            failNext = false;
            throw new Error('http_500');
          }
          mails.push(m);
        },
        pushSender: async (t: { endpoint: string }, p: { url: string }) => {
          pushes.push({ endpoint: t.endpoint, url: p.url });
          return { status: 201 };
        },
        expoPushSender: async () => ({ status: 200 }),
      },
    }) as unknown as TaskContext;

  beforeAll(async () => {
    releaseNoticePacing.emailGapMs = 0;
    releaseNoticePacing.pushGapMs = 0;
    for (const x of [staff, owner, admin])
      await pool.query('insert into users (id, email, email_verified) values ($1, $2, true)', [
        x.id,
        x.email,
      ]);
    await pool.query(`insert into admin_users (user_id, level) values ($1, 'owner')`, [staff.id]);
    ws = await createWorkspace(pool, owner.id, { name: `RNJ ${run}`, slug: `rnj-${run}` });
    await pool.query(
      `update subscriptions set plan_id = (select id from plans where code = 'enterprise'), status = 'active' where workspace_id = $1`,
      [ws.workspaceId],
    );
    await pool.query(
      `insert into workspace_members (workspace_id, user_id, role, status) values ($1, $2, 'admin', 'active')`,
      [ws.workspaceId, admin.id],
    );
    await pool.query(
      `insert into push_subscriptions (workspace_id, user_id, endpoint, p256dh, auth) values ($1, $2, $3, $4, $5)`,
      [
        ws.workspaceId,
        owner.id,
        `https://fcm.googleapis.com/fcm/send/${run}`,
        'B'.repeat(87),
        'a'.repeat(22),
      ],
    );
  });
  afterAll(() => pool.end());

  it('sends one email per person and one push per device, and never twice', async () => {
    const id = await saveReleaseNote(pool, staff.id, null, {
      title: `Heads up ${run}`,
      category: 'action_needed',
      summary: 'Reconnect your <store>.',
      // Only Enterprise brands, so other brands in the test database stay out of it.
      audience: 'plans',
      audiencePlans: ['enterprise'],
    });
    await publishReleaseNote(pool, staff.id, id, { publishAt: null, email: true, push: true });

    // The sweep finds the note.
    const swept: string[] = [];
    await releaseNotesSweep.run({
      pool,
      log: () => {},
      slot: new Date(),
      enqueue: ((_t: unknown, p: { noteId: string }) => swept.push(p.noteId)) as never,
    });
    expect(swept).toContain(id);

    failNext = true; // the first email fails: recorded as failed, not retried
    await releaseNotesNotify.run({ noteId: id }, ctx());
    await releaseNotesNotify.run({ noteId: id }, ctx());
    await releaseNotesNotify.run({ noteId: id }, ctx());

    const rows0 = await pool.query<{ n: number }>(
      `select count(*)::int as n from subscriptions where workspace_id = $1 and status = 'active'`,
      [ws.workspaceId],
    );
    expect(rows0.rows[0]!.n).toBe(1);
    const rows = await pool.query<{
      user_id: string;
      channel: string;
      status: string;
      reason: string | null;
    }>(
      `select user_id, channel, status, reason from release_note_deliveries where note_id = $1 and user_id = any($2::uuid[])`,
      [id, [owner.id, admin.id]],
    );
    const email = rows.rows.filter((r) => r.channel === 'email');
    expect(email.map((r) => r.user_id).sort()).toEqual([owner.id, admin.id].sort());
    const sentTo = email
      .filter((r) => r.status === 'sent')
      .map((r) => (r.user_id === owner.id ? owner.email : admin.email));
    const mine = mails.filter((m) => [owner.email, admin.email].includes(m.to));
    expect(mine.map((m) => m.to).sort()).toEqual(sentTo.sort()); // each sent exactly once
    expect(
      email.every((r) => r.status === 'sent' || (r.status === 'failed' && r.reason === 'http_500')),
    ).toBe(true);
    expect(mine[0]!.subject).toBe(`Action needed: Heads up ${run}`);
    expect(mine[0]!.html).toContain('Reconnect your &lt;store&gt;.');
    expect(mine[0]!.html).toMatch(/\/changelog\/unsubscribe\/[A-Za-z0-9_-]{32}/);
    expect(pushes.filter((p) => p.endpoint.endsWith(run))).toEqual([
      {
        endpoint: `https://fcm.googleapis.com/fcm/send/${run}`,
        url: `/w/rnj-${run}/whats-new#note-${id}`,
      },
    ]);
    const push = Object.fromEntries(
      rows.rows.filter((r) => r.channel === 'push').map((r) => [r.user_id, [r.status, r.reason]]),
    );
    expect(push).toEqual({ [owner.id]: ['sent', null], [admin.id]: ['skipped', 'no_device'] });

    const n = (await getReleaseNote(pool, staff.id, id))!;
    expect(n.stats.email).toMatchObject({ pending: 0, failed: 1 });
    expect(n.stats.push.pending).toBe(0);
    expect(n.noticeDoneAt).not.toBeNull();
    expect(queued).not.toContain(id);
  });

  it('does nothing for a note that is not published', async () => {
    const id = await saveReleaseNote(pool, staff.id, null, {
      title: `Draft ${run}`,
      category: 'new',
      summary: 'Not yet.',
    });
    const before = mails.length;
    await releaseNotesNotify.run({ noteId: id }, ctx());
    expect(mails.length).toBe(before);
  });
});

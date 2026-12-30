import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { emptyDraft } from '@nudgely/core';
import {
  IdentityHasher,
  addSandboxWhatsApp,
  changeConsentManually,
  createCampaign,
  createPool,
  createSegment,
  createTemplate,
  createWorkspace,
  saveAlertSettings,
  saveTemplate,
  scheduleCampaign,
  submitTemplate,
  updateCampaign,
  upsertContact,
  type Membership,
} from '@nudgely/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TaskContext } from '../task';
import { campaignSend, campaignStart } from './campaigns';
import { healthAlertPacing, healthAlertsCheck, healthAlertsSweep } from './health-alerts';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('health alerts worker and the safety brake in the sender', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `haj-owner-${run}@example.test` };
  const admin = { id: randomUUID(), email: `haj-admin-${run}@example.test` };
  let ws: Membership;
  const as = () => ({ workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' as const });
  let campaignId = '';
  const mails: { to: string; subject: string; text: string }[] = [];
  const pushes: { endpoint: string; title: string; url: string }[] = [];
  const queued: Array<{ task: string; payload: Record<string, string> }> = [];
  let failMail = false;

  const ctx = () =>
    ({
      pool,
      log: () => {},
      enqueue: (t: { name: string }, p: Record<string, string>) =>
        queued.push({ task: t.name, payload: p }),
      attempt: 1,
      services: {
        systemMail: async (m: { to: string; subject: string; text: string }) => {
          if (failMail) throw new Error('http_500');
          mails.push(m);
        },
        pushSender: async (t: { endpoint: string }, p: { title: string; url: string }) => {
          pushes.push({ endpoint: t.endpoint, title: p.title, url: p.url });
          return { status: 201 };
        },
        expoPushSender: async () => ({ status: 200 }),
      },
    }) as unknown as TaskContext;

  beforeAll(async () => {
    healthAlertPacing.emailGapMs = 0;
    healthAlertPacing.pushGapMs = 0;
    for (const u of [owner, admin])
      await pool.query('insert into users (id, email, name) values ($1, $2, $3)', [
        u.id,
        u.email,
        'Ravi Kumar',
      ]);
    ws = await createWorkspace(pool, owner.id, { name: 'Brake Co', slug: `haj-${run}` });
    await pool.query(
      `insert into workspace_members (workspace_id, user_id, role, status) values ($1, $2, 'admin', 'active')`,
      [ws.workspaceId, admin.id],
    );
    await pool.query(
      `update subscriptions set plan_id = (select id from plans where code = 'enterprise'), status = 'active' where workspace_id = $1`,
      [ws.workspaceId],
    );
    await pool.query(
      `insert into push_subscriptions (workspace_id, user_id, endpoint, p256dh, auth) values ($1, $2, $3, $4, $5)`,
      [
        ws.workspaceId,
        owner.id,
        `https://fcm.googleapis.com/fcm/send/haj-${run}`,
        'B'.repeat(87),
        'a'.repeat(22),
      ],
    );
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours) values ($1, jsonb_build_object('marketing', jsonb_build_object('start', '00:00', 'end', '00:00')))
       on conflict (workspace_id) do update set quiet_hours = excluded.quiet_hours`,
      [ws.workspaceId],
    );
    // The sandbox adapter refuses numbers ending in 0000: three in four customers fail, so any
    // batch of 50 has at least 20 failures (over the 30% brake limit) in any send order.
    for (let i = 1; i <= 120; i++) {
      const phone =
        i % 4 === 1
          ? `96${String(i).padStart(8, '0')}`.replace(/0000$/, '0001')
          : `8${String(i).padStart(5, '0')}0000`;
      const id = (
        await upsertContact(pool, hasher, as(), {
          firstName: `P${i}`,
          phone,
          tags: ['jobs-brake'],
          source: 'manual',
        })
      ).contactId;
      await changeConsentManually(pool, as(), id, {
        channel: 'whatsapp',
        purpose: 'marketing',
        action: 'grant',
        note: 'Signed up in store',
      });
    }
    const accountId = (await addSandboxWhatsApp(pool, as())).id;
    const sale = (
      await createTemplate(pool, as(), { name: 'Sale', category: 'marketing', language: 'en' })
    ).id;
    await saveTemplate(pool, as(), sale, {
      ...emptyDraft('haj_sale', 'marketing', 'en'),
      body: 'Big sale. Reply STOP to opt out.',
    });
    await submitTemplate(pool, as(), sale, accountId, async () => ({
      externalTemplateId: `sbx_hajs_${run}`,
      status: 'APPROVED',
    }));
    // A utility template with one value, for WhatsApp alerts to the owner's own phone.
    const alert = (
      await createTemplate(pool, as(), { name: 'Store alert', category: 'utility', language: 'en' })
    ).id;
    await saveTemplate(pool, as(), alert, {
      ...emptyDraft('haj_store_alert', 'utility', 'en'),
      body: 'Store alert: {{1}}. Open Nudgely to see more.',
      variables: { 'body.1': { sample: 'Sending stopped' } },
    });
    await submitTemplate(pool, as(), alert, accountId, async () => ({
      externalTemplateId: `sbx_haja_${run}`,
      status: 'APPROVED',
    }));
    await saveAlertSettings(pool, as(), {
      email: true,
      push: true,
      whatsapp: true,
      alertPhone: '9812345678',
      alertTemplateId: alert,
      // The first batch is also a failure spike; muted, it shows only in the app.
      muted: ['failure_spike'],
      thresholds: {},
      brake: { window: 50, minSample: 20 },
    });
    const segmentId = (
      await createSegment(pool, as(), {
        name: 'Jobs brake',
        kind: 'dynamic',
        definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'jobs-brake' }] },
      })
    ).id;
    campaignId = await createCampaign(pool, as(), { name: 'Flash sale', segmentId });
    await updateCampaign(pool, as(), campaignId, {
      name: 'Flash sale',
      segmentId,
      templateId: sale,
      sendAt: 'now',
      scheduledAt: null,
      quietHoursOverride: false,
    });
    await scheduleCampaign(pool, as(), campaignId);
  });
  afterAll(() => pool.end());

  it('the sender stops at the first bad batch and asks for the alert to go out', async () => {
    await campaignStart.run({ workspaceId: ws.workspaceId, campaignId }, ctx());
    const send = queued.find((q) => q.task === 'campaign-send');
    expect(send).toBeTruthy();
    await campaignSend.run(send!.payload as { workspaceId: string; runId: string }, ctx());
    const c = await pool.query<{ status: string; reason: string }>(
      `select status, brake->>'reason' as reason from campaigns where id = $1`,
      [campaignId],
    );
    expect(c.rows[0]).toEqual({ status: 'paused', reason: 'failure_rate' });
    const left = await pool.query<{ n: number }>(
      `select count(*)::int as n from messages where campaign_id = $1 and status = 'queued'`,
      [campaignId],
    );
    expect(left.rows[0]!.n).toBe(70); // one batch of 50 went, the rest waits
    expect(
      queued.some(
        (q) => q.task === 'health-alerts-check' && q.payload.workspaceId === ws.workspaceId,
      ),
    ).toBe(true);
  });

  it('emails owners and admins, pushes to their devices, and sends the WhatsApp alert', async () => {
    await healthAlertsCheck.run({ workspaceId: ws.workspaceId }, ctx());
    const kinds = await pool.query<{ kind: string }>(
      `select kind from health_alerts where workspace_id = $1 and status = 'open' order by kind`,
      [ws.workspaceId],
    );
    expect(kinds.rows.map((x) => x.kind)).toEqual(['failure_spike', 'safety_brake']);
    expect(mails.map((m) => m.to).sort()).toEqual([admin.email, owner.email].sort());
    expect(mails[0]!.subject).toMatch(
      /\[Action needed\] Brake Co: Campaign Flash sale paused by the safety brake/,
    );
    expect(mails[0]!.text).toMatch(
      /\d+ of the last 50 messages failed \(\d+%, your limit is 30%\)\./,
    );
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.url).toBe(`/w/haj-${run}/campaigns/${campaignId}`);
    const d = await pool.query<{ channel: string; status: string; reason: string | null }>(
      `select channel, status, reason from health_alert_deliveries where workspace_id = $1 order by channel, status`,
      [ws.workspaceId],
    );
    expect(d.rows).toEqual([
      { channel: 'email', status: 'sent', reason: null },
      { channel: 'email', status: 'sent', reason: null },
      { channel: 'push', status: 'sent', reason: null },
      { channel: 'push', status: 'skipped', reason: 'no_device' },
      { channel: 'whatsapp', status: 'sent', reason: null },
    ]);
  });

  it('does not repeat itself, and records a failed email', async () => {
    await healthAlertsCheck.run({ workspaceId: ws.workspaceId }, ctx());
    expect(mails).toHaveLength(2);
    // Cancelling the campaign clears the brake alert: "back to normal", but the mailer is down.
    await pool.query(`update campaigns set status = 'cancelled' where id = $1`, [campaignId]);
    await pool.query(
      `update health_check_state set last_checked_at = null where workspace_id = $1`,
      [ws.workspaceId],
    );
    failMail = true;
    await healthAlertsCheck.run({ workspaceId: ws.workspaceId }, ctx());
    failMail = false;
    const d = await pool.query<{ status: string; n: number }>(
      `select status, count(*)::int as n from health_alert_deliveries where workspace_id = $1 and event = 'resolved' and channel = 'email' group by status`,
      [ws.workspaceId],
    );
    expect(d.rows).toEqual([{ status: 'failed', n: 2 }]);
    expect(pushes.some((p) => p.title.startsWith('Back to normal'))).toBe(true);
  });

  it('the sweep queues brands that are due', async () => {
    queued.length = 0;
    await pool.query(
      `update health_check_state set check_requested_at = now() where workspace_id = $1`,
      [ws.workspaceId],
    );
    await healthAlertsSweep.run({ pool, log: () => {}, enqueue: ctx().enqueue, slot: new Date() });
    expect(
      queued.some(
        (q) => q.task === 'health-alerts-check' && q.payload.workspaceId === ws.workspaceId,
      ),
    ).toBe(true);
  });
});

import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { emptyDraft } from '@nudgely/core';
import {
  IdentityHasher,
  addSandboxWhatsApp,
  campaignRetryStats,
  changeConsentManually,
  createCampaign,
  createPool,
  createSegment,
  createTemplate,
  createWorkspace,
  recordMessageStatus,
  saveTemplate,
  scheduleCampaign,
  sendRunBatch,
  startCampaign,
  submitTemplate,
  updateCampaign,
  upsertContact,
  type Membership,
} from '@nudgely/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ScheduleContext, TaskContext } from '../task';
import { providerSend } from './campaigns';
import { smartRetriesSweep, smartRetriesWork } from './smart-retries';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('smart-retries-work task against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `srj-owner-${run}@example.test` };
  let ws: Membership;
  const as = () => ({ workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' as const });
  const ctx = () =>
    ({
      pool,
      log: () => {},
      enqueue: () => {},
      attempt: 1,
      services: {},
    }) as unknown as TaskContext;
  let campaignId = '';
  let contactId = '';

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Co', slug: `srj-${run}` });
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours) values ($1, '{"marketing": {"start": "00:00", "end": "00:00"}}')`,
      [ws.workspaceId],
    );
    contactId = (
      await upsertContact(pool, hasher, as(), {
        firstName: 'Asha',
        phone: '9876543210',
        tags: ['vip'],
        source: 'manual',
      })
    ).contactId;
    await changeConsentManually(pool, as(), contactId, {
      channel: 'whatsapp',
      purpose: 'marketing',
      action: 'grant',
      note: 'Signed up in store',
    });
    const segmentId = (
      await createSegment(pool, as(), {
        name: 'VIP',
        kind: 'dynamic',
        definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'vip' }] },
      })
    ).id;
    const accountId = (await addSandboxWhatsApp(pool, as())).id;
    const templateId = (
      await createTemplate(pool, as(), { name: 'Sale', category: 'marketing', language: 'en' })
    ).id;
    await saveTemplate(pool, as(), templateId, {
      ...emptyDraft('sale', 'marketing', 'en'),
      body: 'Hi {{1}}, 20% off today. Reply STOP to opt out.',
      variables: {
        'body.1': { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' },
      },
    });
    await submitTemplate(pool, as(), templateId, accountId, async () => ({
      externalTemplateId: 'sbx_srj',
      status: 'APPROVED',
    }));
    campaignId = await createCampaign(pool, as(), { name: 'Sale', segmentId });
    await updateCampaign(pool, as(), campaignId, {
      name: 'Sale',
      segmentId,
      templateId,
      sendAt: 'now',
      scheduledAt: null,
      quietHoursOverride: false,
    });
    await scheduleCampaign(pool, as(), campaignId);
    const runId = await startCampaign(pool, ws.workspaceId, campaignId);
    await sendRunBatch(pool, ws.workspaceId, runId!, providerSend(ws.workspaceId, { pool }));
  });

  afterAll(() => pool.end());

  it('plans the resend after a marketing-limit receipt, then sends it once on the sandbox number', async () => {
    const m = await pool.query<{ provider_message_id: string }>(
      `select provider_message_id from messages where campaign_id = $1 and contact_id = $2`,
      [campaignId, contactId],
    );
    await recordMessageStatus(pool, ws.workspaceId, {
      providerMessageId: m.rows[0]!.provider_message_id,
      status: 'failed',
      occurredAt: new Date(),
      errorCode: '131049',
    });
    const queued: string[] = [];
    await smartRetriesSweep.run({
      pool,
      log: () => {},
      slot: new Date(),
      enqueue: (_t: unknown, p: { workspaceId: string }) => queued.push(p.workspaceId),
    } as unknown as ScheduleContext);
    expect(queued).toContain(ws.workspaceId);

    await smartRetriesWork.run({ workspaceId: ws.workspaceId }, ctx());
    let stats = await campaignRetryStats(pool, as(), campaignId);
    expect(stats!.resend).toMatchObject({ waiting: 1, sent: 0 });

    await pool.query(
      `update message_retries set due_at = now() - interval '1 minute' where campaign_id = $1`,
      [campaignId],
    );
    await smartRetriesWork.run({ workspaceId: ws.workspaceId }, ctx());
    await smartRetriesWork.run({ workspaceId: ws.workspaceId }, ctx()); // a second run sends nothing more
    stats = await campaignRetryStats(pool, as(), campaignId);
    expect(stats!.resend).toMatchObject({ waiting: 0, sent: 1, delivered: 1 });
    const n = await pool.query<{ n: number }>(
      `select count(*)::int as n from messages where campaign_id = $1 and contact_id = $2`,
      [campaignId, contactId],
    );
    expect(n.rows[0]!.n).toBe(2);
  });
});

import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { emptyDraft } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addSandboxWhatsApp,
  changeCampaignState,
  changeConsentManually,
  createCampaign,
  createFollowUpCampaign,
  followUpCounts,
  createPool,
  createSegment,
  createTemplate,
  createWorkspace,
  dueCampaigns,
  getCampaign,
  recordMessageStatus,
  reviewCampaign,
  saveTemplate,
  scheduleCampaign,
  sendRunBatch,
  startCampaign,
  submitTemplate,
  updateCampaign,
  upsertContact,
  type Membership,
  type SendOutcome,
  type SendRequest,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('campaigns against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `c-owner-${run}@example.test` };
  let ws: Membership;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const c: Record<string, string> = {};
  let segmentId = '';
  let templateId = '';
  let accountId = '';
  const setQuiet = (start: string, end: string) =>
    pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours) values ($1, jsonb_build_object('marketing', jsonb_build_object('start', $2::text, 'end', $3::text)))
       on conflict (workspace_id) do update set quiet_hours = excluded.quiet_hours`,
      [ws.workspaceId, start, end],
    );
  const sent: SendRequest[] = [];
  const fakeSend = async (_provider: string, req: SendRequest): Promise<SendOutcome> => {
    sent.push(req);
    // The rejected number answers last, so parallel sends finish out of order.
    if (req.to.endsWith('0000')) await new Promise((r) => setTimeout(r, 15));
    if (req.to.endsWith('0000')) return { ok: false, errorKind: 'invalid_recipient', errorCode: '131026' };
    return { ok: true, providerMessageId: `test.${req.messageId}`, pricingCategory: 'marketing', route: 'mm_api' };
  };

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Co', slug: `cmp-${run}` });
    await setQuiet('00:00', '00:00'); // never quiet, so results do not depend on the clock
    const add = async (k: string, phone: string | null, consent: boolean) => {
      c[k] = (await upsertContact(pool, hasher, as(), { firstName: k === 'noname' ? undefined : k, phone: phone ?? undefined, email: phone ? undefined : `${k}@example.com`, tags: ['vip'], source: 'manual' })).contactId;
      if (consent && phone) await changeConsentManually(pool, as(), c[k]!, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    };
    await add('asha', '9876543210', true);
    await add('bharat', '9876543211', true);
    await add('noname', '9876543212', true);
    await add('chitra', '9876543213', false); // no consent
    await add('dev', null, false); // no phone
    await add('bad', '9800000000', true); // provider rejects
    await add('sup', '9876543214', true);
    await pool.query(`insert into suppression_list (workspace_id, channel, address_hmac, reason) values ($1, 'whatsapp', $2, 'invalid_number')`, [
      ws.workspaceId,
      await hasher.hash(ws.workspaceId, 'phone', '+919876543214'),
    ]);
    segmentId = (await createSegment(pool, as(), { name: 'VIP', kind: 'dynamic', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'vip' }] } })).id;
    templateId = (await createTemplate(pool, as(), { name: 'Diwali Sale', category: 'marketing', language: 'en' })).id;
    await saveTemplate(pool, as(), templateId, {
      ...emptyDraft('diwali_sale', 'marketing', 'en'),
      body: 'Hi {{1}}, {{2}} has 20% off this Diwali. Reply STOP to opt out.',
      variables: {
        'body.1': { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' },
        'body.2': { sample: 'Chai Co', binding: 'shop.name' },
      },
    });
  });

  afterAll(() => pool.end());

  it('keeps drafts without a channel and explains what blocks sending', async () => {
    const id = await createCampaign(pool, as(), { name: 'Diwali blast', segmentId });
    await updateCampaign(pool, as(), id, { name: 'Diwali blast', segmentId, templateId, sendAt: 'now', scheduledAt: null, quietHoursOverride: false });
    const r = await reviewCampaign(pool, as(), id);
    expect(r.problems.some((p) => /not approved/.test(p))).toBe(true);
    expect(r.problems.some((p) => /Connect a WhatsApp number/.test(p))).toBe(true);
    expect(r).toMatchObject({ audience: 7, sendable: 4, excluded: { noPhone: 1, noConsent: 1, suppressed: 1, frequencyCap: 0 } });
    await expect(scheduleCampaign(pool, as(), id)).rejects.toMatchObject({ code: 'blocked' });
    await expect(updateCampaign(pool, as('marketer'), id, { name: 'x', segmentId, templateId, sendAt: 'now', scheduledAt: null, quietHoursOverride: true })).rejects.toMatchObject({
      code: 'forbidden',
    });
    c.campaign = id;
  });

  it('approves the template on the sandbox number and schedules', async () => {
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    await expect(addSandboxWhatsApp(pool, as())).rejects.toMatchObject({ code: 'exists' });
    const res = await submitTemplate(pool, as(), templateId, accountId, async (t) => {
      expect(t).toMatchObject({ name: 'diwali_sale', language: 'en', category: 'marketing' });
      return { externalTemplateId: 'sbx_1', status: 'APPROVED' };
    });
    expect(res.status).toBe('approved');
    const r = await reviewCampaign(pool, as(), c.campaign!);
    expect(r.problems).toEqual([]);
    expect(r.account).toMatchObject({ id: accountId, sandbox: true });
    expect(r.estimatedCost).toBe(3.45); // 4 × ₹0.8631
    const s = await scheduleCampaign(pool, as('marketer'), c.campaign!);
    expect(s).toMatchObject({ deferred: false, sendable: 4 });
    expect(await dueCampaigns(pool, 1000)).toContainEqual({ workspaceId: ws.workspaceId, campaignId: c.campaign });
  });

  it('freezes the audience, re-checks consent per message and records outcomes', async () => {
    const runId = await startCampaign(pool, ws.workspaceId, c.campaign!);
    expect(runId).toBeTruthy();
    expect(await startCampaign(pool, ws.workspaceId, c.campaign!)).toBeNull(); // only once
    let d = await getCampaign(pool, as(), c.campaign!);
    expect(d!.status).toBe('running');
    expect(d!.run).toMatchObject({ audience: 7, queued: 4, skipped: { invalid_recipient: 1, no_consent: 1, suppressed: 1 } });

    // Consent withdrawn after the snapshot: skipped at send time (AC-09-04).
    await changeConsentManually(pool, as(), c.bharat!, { channel: 'whatsapp', purpose: 'marketing', action: 'withdraw', note: 'Replied STOP' });
    const states: string[] = [];
    let skippedAtSend = 0;
    for (let i = 0; i < 5; i++) {
      const b = await sendRunBatch(pool, ws.workspaceId, runId!, fakeSend, { limit: 3, concurrency: 3 });
      states.push(b.state);
      skippedAtSend += b.skipped;
      if (b.state === 'done') break;
    }
    expect(states).toEqual(['continue', 'done']);
    expect(skippedAtSend).toBe(1);
    d = await getCampaign(pool, as(), c.campaign!);
    expect(d!.status).toBe('completed');
    expect(d!.run).toMatchObject({ sent: 2, failed: 1, failedBy: { invalid_recipient: 1 }, skipped: { no_consent: 2, invalid_recipient: 1, suppressed: 1 } });
    const asha = sent.find((s) => s.to === '+919876543210')!;
    // Marketing templates carry their category so the adapter can use the Marketing Messages API.
    expect(asha).toMatchObject({ templateName: 'diwali_sale', language: 'en', category: 'marketing' });
    expect((await pool.query(`select send_route from messages where provider_message_id = $1`, [`test.${asha.messageId}`])).rows[0].send_route).toBe('mm_api');
    expect(asha.components).toEqual([{ type: 'body', parameters: [{ type: 'text', text: 'asha' }, { type: 'text', text: 'Chai Co' }] }]);
    const noname = sent.find((s) => s.to === '+919876543212')!;
    expect((noname.components[0] as { parameters: { text: string }[] }).parameters[0]!.text).toBe('there');

    // Receipts only move forward.
    const pid = `test.${asha.messageId}`;
    expect(await recordMessageStatus(pool, ws.workspaceId, { providerMessageId: pid, status: 'read', occurredAt: new Date() })).toBe(true);
    expect(await recordMessageStatus(pool, ws.workspaceId, { providerMessageId: pid, status: 'delivered', occurredAt: new Date() })).toBe(false);
    d = await getCampaign(pool, as(), c.campaign!);
    expect(d!.run).toMatchObject({ sent: 2, delivered: 1, read: 1 });
  });

  it('follows up with recipients who did not read or did not tap', async () => {
    expect(await followUpCounts(pool, as(), c.campaign!)).toEqual({ not_read: 1, not_clicked: 1, not_ordered: 0 });
    const f = await createFollowUpCampaign(pool, as(), c.campaign!, 'not_read');
    expect(f.members).toBe(1);
    const d = await getCampaign(pool, as(), f.campaignId);
    expect(d).toMatchObject({ status: 'draft', segmentId: f.segmentId });
    expect(d!.name).toMatch(/^Follow-up: /);
    // A second snapshot gets its own segment name.
    const g = await createFollowUpCampaign(pool, as(), c.campaign!, 'not_read');
    expect(g.segmentId).not.toBe(f.segmentId);
    await expect(createFollowUpCampaign(pool, as('analyst'), c.campaign!, 'not_read')).rejects.toThrow();
    await expect(createFollowUpCampaign(pool, as(), f.campaignId, 'not_read')).rejects.toMatchObject({ code: 'invalid' });
  });

  it('applies the frequency cap and cancels cleanly', async () => {
    await pool.query(`update messaging_policies set freq_caps = '{"marketing": {"whatsapp": {"max": 1, "per": "P1D"}}}' where workspace_id = $1`, [ws.workspaceId]);
    const id = await createCampaign(pool, as(), { name: 'Second blast' });
    await updateCampaign(pool, as(), id, { name: 'Second blast', segmentId, templateId, sendAt: 'now', scheduledAt: null, quietHoursOverride: false });
    const r = await reviewCampaign(pool, as(), id);
    expect(r.excluded.frequencyCap).toBe(2); // asha and noname got one today
    expect(r.sendable).toBe(1); // bad's earlier send failed, so it does not count toward the cap
    // The weekly limit applies on its own (set directly: the settings page would not allow a
    // weekly limit below the daily one).
    await pool.query(`update messaging_policies set freq_caps = '{"marketing": {"whatsapp": {"max": 5, "per": "P1D", "weekly_max": 1}}}' where workspace_id = $1`, [ws.workspaceId]);
    expect((await reviewCampaign(pool, as(), id)).excluded.frequencyCap).toBe(2);
    await pool.query(`update messaging_policies set freq_caps = '{"marketing": {"whatsapp": {"max": 5, "per": "P1D"}}}' where workspace_id = $1`, [ws.workspaceId]);
    await scheduleCampaign(pool, as(), id);
    const runId = await startCampaign(pool, ws.workspaceId, id);
    expect(await changeCampaignState(pool, as(), id, 'cancel')).toBe('cancelled');
    const log = await pool.query(`select action from audit_logs where target_id = $1 and action like 'campaign.%' order by occurred_at desc limit 1`, [id]);
    expect(log.rows[0].action).toBe('campaign.cancelled');
    expect(await sendRunBatch(pool, ws.workspaceId, runId!, fakeSend)).toMatchObject({ state: 'stopped' });
    const d = await getCampaign(pool, as(), id);
    expect(d!.run).toMatchObject({ status: 'cancelled', cancelled: 3, sent: 0 });
    await expect(changeCampaignState(pool, as(), id, 'resume')).rejects.toMatchObject({ code: 'locked' });
  });

  it('defers a marketing send that falls in quiet hours', async () => {
    const now = new Date(Date.now() + 330 * 60_000); // IST wall clock
    const hh = (d: number) => String((now.getUTCHours() + 24 + d) % 24).padStart(2, '0') + ':00';
    await setQuiet(hh(-1), hh(2)); // a window around the current time
    const id = await createCampaign(pool, as(), { name: 'Late night' });
    await updateCampaign(pool, as(), id, { name: 'Late night', segmentId, templateId, sendAt: 'now', scheduledAt: null, quietHoursOverride: false });
    const r = await reviewCampaign(pool, as(), id);
    expect(r.deferredTo).not.toBeNull();
    const s = await scheduleCampaign(pool, as(), id);
    expect(s.deferred).toBe(true);
    expect(s.scheduledAt.getTime()).toBeGreaterThan(Date.now());
    await setQuiet('00:00', '00:00');
  });
});

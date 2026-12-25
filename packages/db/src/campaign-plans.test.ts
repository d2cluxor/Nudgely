import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { emptyDraft } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addSandboxWhatsApp,
  campaignsAwaitingAbWinner,
  changeConsentManually,
  chooseAbWinner,
  createCampaign,
  createPool,
  createSegment,
  createTemplate,
  createWorkspace,
  decideAbWinner,
  dueDripSteps,
  getCampaign,
  listCampaigns,
  recordMessageStatus,
  reviewCampaign,
  runImport,
  saveTemplate,
  scheduleCampaign,
  sendRunBatch,
  startCampaign,
  startDripStep,
  submitTemplate,
  updateCampaign,
  upsertContact,
  type CampaignInput,
  type Membership,
  type SendOutcome,
  type SendRequest,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('campaign plans: A/B tests, repeats, follow-ups and uploaded lists', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `plan-owner-${run}@example.test` };
  let ws: Membership;
  const as = () => ({ workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' as const });
  let segmentId = '';
  let tA = '';
  let tB = '';
  let tFollow = '';
  const contacts: string[] = [];
  const sent: SendRequest[] = [];
  const fakeSend = async (_provider: string, req: SendRequest): Promise<SendOutcome> => {
    sent.push(req);
    return { ok: true, providerMessageId: `plan.${req.messageId}`, pricingCategory: 'marketing', route: 'mm_api' };
  };
  const base = (over: Partial<CampaignInput> = {}): CampaignInput => ({
    name: 'Plan',
    segmentId,
    templateId: tA,
    sendAt: 'now',
    scheduledAt: null,
    quietHoursOverride: false,
    ...over,
  });
  const drain = async (runId: string) => {
    for (let i = 0; i < 10; i++) {
      const b = await sendRunBatch(pool, ws.workspaceId, runId, fakeSend, { limit: 50 });
      if (b.state === 'done' || b.state === 'stopped') return b;
    }
    throw new Error('run did not finish');
  };
  const template = async (name: string, body: string) => {
    const id = (await createTemplate(pool, as(), { name, category: 'marketing', language: 'en' })).id;
    await saveTemplate(pool, as(), id, {
      ...emptyDraft(name.toLowerCase().replace(/\W+/g, '_'), 'marketing', 'en'),
      body,
      variables: { 'body.1': { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' } },
    });
    return id;
  };

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Plan Co', slug: `plan-${run}` });
    // Never quiet and no frequency cap, so results do not depend on the clock or on earlier sends.
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours, freq_caps)
       values ($1, '{"marketing": {"start": "00:00", "end": "00:00"}}', '{"marketing": {"whatsapp": {"max": 0, "weekly_max": 0}}}')
       on conflict (workspace_id) do update set quiet_hours = excluded.quiet_hours, freq_caps = excluded.freq_caps`,
      [ws.workspaceId],
    );
    for (let i = 0; i < 10; i++) {
      const id = (await upsertContact(pool, hasher, as(), { firstName: `P${i}`, phone: `98765400${String(i).padStart(2, '0')}`, tags: ['plan'], source: 'manual' })).contactId;
      await changeConsentManually(pool, as(), id, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
      contacts.push(id);
    }
    segmentId = (await createSegment(pool, as(), { name: 'Plan list', kind: 'dynamic', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'plan' }] } })).id;
    tA = await template('Offer A', 'Hi {{1}}, 20% off today. Reply STOP to opt out.');
    tB = await template('Offer B', 'Hi {{1}}, free shipping today. Reply STOP to opt out.');
    tFollow = await template('Offer reminder', 'Hi {{1}}, the offer ends tonight. Reply STOP to opt out.');
    const accountId = (await addSandboxWhatsApp(pool, as())).id;
    for (const t of [tA, tB, tFollow]) await submitTemplate(pool, as(), t, accountId, async () => ({ externalTemplateId: `sbx_${t}`, status: 'APPROVED' }));
  });

  afterAll(() => pool.end());

  it('rejects plans that do not fit together', async () => {
    const id = await createCampaign(pool, as(), { name: 'Bad', segmentId });
    await expect(updateCampaign(pool, as(), id, base({ ab: { variantTemplateId: tA, percent: 20, metric: 'read', waitHours: 4 } }))).rejects.toMatchObject({
      code: 'invalid',
    });
    await expect(
      updateCampaign(pool, as(), id, base({
        sendAt: 'repeat',
        recurrence: { freq: 'daily', time: '10:00', days: [], monthDay: 1, until: null },
        ab: { variantTemplateId: tB, percent: 20, metric: 'read', waitHours: 4 },
      })),
    ).rejects.toMatchObject({ code: 'invalid', message: expect.stringMatching(/one at a time/) });
    await expect(updateCampaign(pool, as(), id, base({ dripSteps: [{ delayDays: 3, templateId: tFollow, rule: 'all' }, { delayDays: 2, templateId: tFollow, rule: 'all' }] }))).rejects.toMatchObject({
      code: 'invalid',
    });
  });

  it('A/B test: splits a test group, picks the winner and sends it to everyone else', async () => {
    const id = await createCampaign(pool, as(), { name: 'AB', segmentId });
    await updateCampaign(pool, as(), id, base({ name: 'AB', ab: { variantTemplateId: tB, percent: 50, metric: 'read', waitHours: 2 } }));
    const r = await reviewCampaign(pool, as(), id);
    expect(r.problems).toEqual([]);
    expect(r.plan.join(' ')).toMatch(/50% of the audience \(about 5 people\).*After 2 hours.*other 5/);
    await scheduleCampaign(pool, as(), id);
    const runId = (await startCampaign(pool, ws.workspaceId, id))!;
    expect(runId).toBeTruthy();
    sent.length = 0;
    await drain(runId);
    expect(sent).toHaveLength(5);
    const names = sent.map((s) => s.templateName);
    expect(new Set(names)).toEqual(new Set(['offer_a', 'offer_b']));
    let d = (await getCampaign(pool, as(), id))!;
    expect(d.status).toBe('running');
    expect(d.statusReason).toMatch(/winner is picked 2 hours/);
    expect(d.abResult).toMatchObject({ percent: 50, winner: null });
    expect(d.abResult!.a.sent + d.abResult!.b.sent).toBe(5);

    // Version B gets read; A does not.
    const bSends = sent.filter((s) => s.templateName === 'offer_b');
    for (const s of bSends) await recordMessageStatus(pool, ws.workspaceId, { providerMessageId: `plan.${s.messageId}`, status: 'read', occurredAt: new Date() });

    // Not due yet: the wait is 2 hours.
    expect(await campaignsAwaitingAbWinner(pool, 1000)).not.toContainEqual({ workspaceId: ws.workspaceId, campaignId: id });
    await pool.query(`update campaign_runs set started_at = now() - interval '3 hours' where id = $1`, [runId]);
    expect(await campaignsAwaitingAbWinner(pool, 1000)).toContainEqual({ workspaceId: ws.workspaceId, campaignId: id });

    const w = await decideAbWinner(pool, ws.workspaceId, id);
    expect(w!.winner).toBe('b');
    expect(await decideAbWinner(pool, ws.workspaceId, id)).toBeNull(); // only once
    sent.length = 0;
    await drain(w!.runId!);
    expect(sent).toHaveLength(5);
    expect(sent.every((s) => s.templateName === 'offer_b')).toBe(true);
    const everyone = await pool.query<{ n: number }>(`select count(distinct contact_id)::int as n from messages where campaign_id = $1`, [id]);
    expect(everyone.rows[0]!.n).toBe(10); // nobody twice
    d = (await getCampaign(pool, as(), id))!;
    expect(d.status).toBe('completed');
    expect(d.abResult).toMatchObject({ winner: 'b' });
    expect(d.runs).toHaveLength(2);
    const list = await listCampaigns(pool, as());
    expect(list.find((x) => x.id === id)?.plan).toBe('ab');
  });

  it('A/B test: a person can pick the winner before the wait is over', async () => {
    const id = await createCampaign(pool, as(), { name: 'AB manual', segmentId });
    await updateCampaign(pool, as(), id, base({ name: 'AB manual', ab: { variantTemplateId: tB, percent: 20, metric: 'clicked', waitHours: 24 } }));
    await scheduleCampaign(pool, as(), id);
    const runId = (await startCampaign(pool, ws.workspaceId, id))!;
    sent.length = 0;
    await drain(runId);
    expect(sent).toHaveLength(2);
    const r = await chooseAbWinner(pool, as(), id, 'a');
    sent.length = 0;
    await drain(r.runId!);
    expect(sent).toHaveLength(8);
    expect(sent.every((s) => s.templateName === 'offer_a')).toBe(true);
    await expect(chooseAbWinner(pool, as(), id, 'b')).rejects.toMatchObject({ code: 'locked' });
  });

  it('repeats on a schedule, and once per person when asked', async () => {
    const id = await createCampaign(pool, as(), { name: 'Weekly', segmentId });
    await updateCampaign(pool, as(), id, base({
      name: 'Weekly',
      sendAt: 'repeat',
      recurrence: { freq: 'weekly', time: '18:30', days: [1, 4], monthDay: 1, until: null },
      oncePerContact: true,
    }));
    const r = await reviewCampaign(pool, as(), id);
    expect(r.plan.join(' ')).toMatch(/Every Monday and Thursday at 18:30.*only once/);
    const s = await scheduleCampaign(pool, as(), id);
    const at = (await getCampaign(pool, as(), id))!.scheduledAt!;
    expect(at.getTime()).toBeGreaterThan(Date.now());
    expect(s.sendable).toBe(10);
    // The worker starts it when due.
    await pool.query(`update campaigns set scheduled_at = now() - interval '1 minute' where id = $1`, [id]);
    const run1 = (await startCampaign(pool, ws.workspaceId, id))!;
    await drain(run1);
    let d = (await getCampaign(pool, as(), id))!;
    expect(d.status).toBe('scheduled'); // back to waiting for the next send
    expect(d.scheduledAt!.getTime()).toBeGreaterThan(Date.now());
    expect(d.recurrenceText).toBe('Every Monday and Thursday at 18:30');
    // A new contact joins; the next run sends only to them.
    const fresh = (await upsertContact(pool, hasher, as(), { firstName: 'New', phone: '9876549999', tags: ['plan'], source: 'manual' })).contactId;
    await changeConsentManually(pool, as(), fresh, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    await pool.query(`update campaigns set scheduled_at = now() - interval '1 minute' where id = $1`, [id]);
    sent.length = 0;
    const run2 = (await startCampaign(pool, ws.workspaceId, id))!;
    await drain(run2);
    expect(sent).toHaveLength(1);
    // Third time nobody new: the run is empty and it stays scheduled.
    await pool.query(`update campaigns set scheduled_at = now() - interval '1 minute' where id = $1`, [id]);
    expect(await startCampaign(pool, ws.workspaceId, id)).toBeNull();
    d = (await getCampaign(pool, as(), id))!;
    expect(d.status).toBe('scheduled');
    expect(d.runs.length).toBe(3);
    await pool.query(`update contacts set tags = '{}' where id = $1`, [fresh]);
  });

  it('a repeat with an end date in the past completes after its last send', async () => {
    const id = await createCampaign(pool, as(), { name: 'Daily', segmentId });
    const today = new Date().toISOString().slice(0, 10);
    const later = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    await updateCampaign(pool, as(), id, base({ name: 'Daily', sendAt: 'repeat', recurrence: { freq: 'daily', time: '23:59', days: [], monthDay: 1, until: later } }));
    await scheduleCampaign(pool, as(), id);
    // End date moves to today and the time to the past: nothing is left after this send.
    await pool.query(`update campaigns set recurrence_rule = 'FREQ=DAILY;BYHOUR=0;BYMINUTE=0;UNTIL=' || replace($2, '-', ''), scheduled_at = now() - interval '1 minute' where id = $1`, [id, today]);
    const r = (await startCampaign(pool, ws.workspaceId, id))!;
    await drain(r);
    expect((await getCampaign(pool, as(), id))!.status).toBe('completed');
  });

  it('follow-up messages go days later to the people who match the rule', async () => {
    const id = await createCampaign(pool, as(), { name: 'Launch', segmentId });
    await updateCampaign(pool, as(), id, base({ name: 'Launch', dripSteps: [{ delayDays: 2, templateId: tFollow, rule: 'not_read' }] }));
    const r = await reviewCampaign(pool, as(), id);
    expect(r.plan.join(' ')).toMatch(/Follow-up 1: 2 days after the first message/);
    await scheduleCampaign(pool, as(), id);
    const runId = (await startCampaign(pool, ws.workspaceId, id))!;
    sent.length = 0;
    await drain(runId);
    // Three people read it.
    for (const s of sent.slice(0, 3)) await recordMessageStatus(pool, ws.workspaceId, { providerMessageId: `plan.${s.messageId}`, status: 'read', occurredAt: new Date() });
    expect(await dueDripSteps(pool, 1000)).not.toContainEqual(expect.objectContaining({ campaignId: id }));
    await pool.query(`update campaign_runs set started_at = now() - interval '2 days 1 minute' where id = $1`, [runId]);
    expect(await dueDripSteps(pool, 1000)).toContainEqual({ workspaceId: ws.workspaceId, campaignId: id, step: 1 });
    const child = (await startDripStep(pool, ws.workspaceId, id, 1))!;
    expect(child).toBeTruthy();
    expect(await startDripStep(pool, ws.workspaceId, id, 1)).toBeNull(); // only once
    expect(await dueDripSteps(pool, 1000)).not.toContainEqual(expect.objectContaining({ campaignId: id }));
    const kidRun = (await startCampaign(pool, ws.workspaceId, child))!;
    sent.length = 0;
    await drain(kidRun);
    expect(sent).toHaveLength(7);
    expect(sent.every((s) => s.templateName === 'offer_reminder')).toBe(true);
    const parent = (await getCampaign(pool, as(), id))!;
    expect(parent.dripSteps[0]).toMatchObject({ campaignId: child, campaignStatus: 'completed', rule: 'not_read' });
    const kid = (await getCampaign(pool, as(), child))!;
    expect(kid.parent).toMatchObject({ id, step: 1 });
  });

  it('an uploaded file becomes a list to send a campaign to', async () => {
    const res = await runImport(pool, hasher, as(), {
      fileName: 'fair.csv',
      csvText: 'name,phone\nRavi,9811111111\nSita,9811111112\n',
      mapping: { first_name: 0, phone: 1 },
      declarations: [{ channel: 'whatsapp', method: 'in_store', noticeText: 'Get offers on WhatsApp from Plan Co. Reply STOP to opt out.', collectedOn: new Date().toISOString().slice(0, 10), attested: true }],
      listName: 'Diwali fair',
    });
    expect(res.segmentId).toBeTruthy();
    const seg = await pool.query<{ name: string; member_count: number; kind: string }>(`select name, member_count, kind::text from segments where id = $1`, [res.segmentId]);
    expect(seg.rows[0]).toMatchObject({ name: 'Diwali fair', member_count: 2, kind: 'static' });
    const again = await runImport(pool, hasher, as(), {
      fileName: 'fair.csv', csvText: 'name,phone\nRavi,9811111111\n', mapping: { first_name: 0, phone: 1 }, declarations: [], listName: 'Diwali fair',
    });
    const seg2 = await pool.query<{ name: string }>(`select name from segments where id = $1`, [again.segmentId]);
    expect(seg2.rows[0]!.name).toBe('Diwali fair (2)');
    const id = await createCampaign(pool, as(), { name: 'Fair thanks', segmentId: res.segmentId! });
    await updateCampaign(pool, as(), id, base({ name: 'Fair thanks', segmentId: res.segmentId! }));
    const rv = await reviewCampaign(pool, as(), id);
    expect(rv).toMatchObject({ audience: 2, sendable: 2 });
  });
});

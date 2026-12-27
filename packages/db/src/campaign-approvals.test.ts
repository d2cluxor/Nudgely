import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { emptyDraft } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addSandboxWhatsApp,
  approveCampaign,
  campaignApproval,
  changeCampaignState,
  changeConsentManually,
  createCampaign,
  createPool,
  createSegment,
  createTemplate,
  createWorkspace,
  getApprovalSettings,
  getCampaign,
  pendingApprovals,
  rejectCampaign,
  saveApprovalSettings,
  saveTemplate,
  scheduleCampaign,
  submitTemplate,
  updateCampaign,
  upsertContact,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('campaign approval against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `ap-owner-${run}@example.test` };
  const admin = { id: randomUUID(), email: `ap-admin-${run}@example.test` };
  const marketer = { id: randomUUID(), email: `ap-mkt-${run}@example.test` };
  let ws: Membership;
  const as = (u: { id: string }, role: Membership['role']) => ({ workspaceId: ws.workspaceId, userId: u.id, role });
  const O = () => as(owner, 'owner');
  const A = () => as(admin, 'admin');
  const M = () => as(marketer, 'marketer');
  let segmentId = '';
  let templateId = '';
  const draft = async (name: string) => {
    const id = await createCampaign(pool, M(), { name, segmentId });
    await updateCampaign(pool, M(), id, { name, segmentId, templateId, sendAt: 'now', scheduledAt: null, quietHoursOverride: false });
    return id;
  };
  const audit = async (id: string) =>
    (await pool.query<{ action: string; actor_id: string }>(`select action, actor_id from audit_logs where target_id = $1 order by occurred_at, id`, [id])).rows;
  const notes = async (userId: string, type: string) =>
    (await pool.query<{ payload: { campaign_id: string } }>(`select payload from notifications where workspace_id = $1 and user_id = $2 and type = $3`, [ws.workspaceId, userId, type])).rows;

  beforeAll(async () => {
    for (const u of [owner, admin, marketer]) await pool.query('insert into users (id, email) values ($1, $2)', [u.id, u.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Approve Co', slug: `ap-${run}` });
    for (const [u, role] of [[admin, 'admin'], [marketer, 'marketer']] as const)
      await pool.query(`insert into workspace_members (workspace_id, user_id, role, status) values ($1, $2, $3, 'active')`, [ws.workspaceId, u.id, role]);
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours) values ($1, '{"marketing": {"start": "00:00", "end": "00:00"}}')
       on conflict (workspace_id) do update set quiet_hours = excluded.quiet_hours`,
      [ws.workspaceId],
    );
    for (const [i, name] of ['asha', 'bharat', 'chitra'].entries()) {
      const c = await upsertContact(pool, hasher, O(), { firstName: name, phone: `987650000${i}`, tags: ['vip'], source: 'manual' });
      await changeConsentManually(pool, O(), c.contactId, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    }
    segmentId = (await createSegment(pool, O(), { name: 'VIP', kind: 'dynamic', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'vip' }] } })).id;
    const accountId = (await addSandboxWhatsApp(pool, O())).id;
    templateId = (await createTemplate(pool, O(), { name: 'Sale', category: 'marketing', language: 'en' })).id;
    await saveTemplate(pool, O(), templateId, { ...emptyDraft('sale', 'marketing', 'en'), body: 'Hi, 20% off today. Reply STOP to opt out.' });
    await submitTemplate(pool, O(), templateId, accountId, async () => ({ externalTemplateId: 'sbx_ap', status: 'APPROVED' }));
  });
  afterAll(() => pool.end());

  it('only owners and admins change the setting; it is off by default', async () => {
    expect(await getApprovalSettings(pool, M())).toEqual({ required: false, minRecipients: null });
    await expect(saveApprovalSettings(pool, M(), { required: true, minRecipients: null })).rejects.toThrow();
    await expect(saveApprovalSettings(pool, A(), { required: true, minRecipients: 0 })).rejects.toMatchObject({ code: 'invalid' });
    expect(await saveApprovalSettings(pool, A(), { required: true, minRecipients: null })).toEqual({ required: true, minRecipients: null });
  });

  it('a marketer asks, the admin approves and it is scheduled with fresh checks', async () => {
    const id = await draft('Diwali');
    const res = await scheduleCampaign(pool, M(), id);
    expect(res).toMatchObject({ status: 'pending_approval', sendable: 3 });
    expect((await getCampaign(pool, M(), id))!.status).toBe('pending_approval');
    await expect(scheduleCampaign(pool, M(), id)).rejects.toMatchObject({ code: 'locked' });
    // Owner and admin are told; the marketer is not.
    expect((await notes(owner.id, 'campaign_approval_requested')).map((n) => n.payload.campaign_id)).toContain(id);
    expect((await notes(admin.id, 'campaign_approval_requested')).map((n) => n.payload.campaign_id)).toContain(id);
    expect(await notes(marketer.id, 'campaign_approval_requested')).toEqual([]);
    expect((await pendingApprovals(pool, A())).map((x) => x.id)).toContain(id);
    expect(await campaignApproval(pool, M(), id)).toMatchObject({ requestedByMe: true, canDecide: false });
    expect(await campaignApproval(pool, A(), id)).toMatchObject({ requestedBy: marketer.email, canDecide: true });

    await expect(approveCampaign(pool, M(), id)).rejects.toMatchObject({ code: 'forbidden' });
    const ok = await approveCampaign(pool, A(), id);
    expect(ok).toMatchObject({ status: 'scheduled', sendable: 3 });
    const c = (await getCampaign(pool, A(), id))!;
    expect(c.status).toBe('scheduled');
    expect(c.scheduledAt!.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    expect((await notes(marketer.id, 'campaign_approved')).map((n) => n.payload.campaign_id)).toContain(id);
    const actions = (await audit(id)).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['campaign.approval_requested', 'campaign.scheduled', 'campaign.approved']));
    await expect(approveCampaign(pool, A(), id)).rejects.toMatchObject({ code: 'locked' });
  });

  it('re-runs the review when approving: a template that lost approval blocks it', async () => {
    const id = await draft('Blocked later');
    await scheduleCampaign(pool, M(), id);
    await pool.query(`update templates set status = 'paused' where id = $1`, [templateId]);
    await pool.query(`update template_versions set status = 'paused' where template_id = $1`, [templateId]);
    await expect(approveCampaign(pool, A(), id)).rejects.toMatchObject({ code: 'blocked' });
    expect((await getCampaign(pool, A(), id))!.status).toBe('pending_approval');
    await pool.query(`update templates set status = 'approved' where id = $1`, [templateId]);
    await pool.query(`update template_versions set status = 'approved' where template_id = $1`, [templateId]);
    await changeCampaignState(pool, M(), id, 'withdraw');
    expect((await getCampaign(pool, M(), id))!.status).toBe('draft');
  });

  it('reject returns it to draft with the note', async () => {
    const id = await draft('Too loud');
    await scheduleCampaign(pool, M(), id);
    await expect(rejectCampaign(pool, A(), id, '  ')).rejects.toMatchObject({ code: 'invalid' });
    await expect(rejectCampaign(pool, M(), id, 'no')).rejects.toMatchObject({ code: 'forbidden' });
    await rejectCampaign(pool, O(), id, 'Use the festive template instead.');
    const c = (await getCampaign(pool, M(), id))!;
    expect(c.status).toBe('draft');
    expect(c.statusReason).toBe('Not approved: Use the festive template instead.');
    expect((await notes(marketer.id, 'campaign_rejected')).map((n) => n.payload.campaign_id)).toContain(id);
    expect((await audit(id)).map((a) => a.action)).toContain('campaign.approval_rejected');
  });

  it('editing a waiting campaign takes it back to draft', async () => {
    const id = await draft('Edit me');
    await scheduleCampaign(pool, M(), id);
    await updateCampaign(pool, M(), id, { name: 'Edit me 2', segmentId, templateId, sendAt: 'now', scheduledAt: null, quietHoursOverride: false });
    const c = (await getCampaign(pool, M(), id))!;
    expect(c).toMatchObject({ status: 'draft', name: 'Edit me 2' });
    expect(await campaignApproval(pool, A(), id)).toBeNull();
    await expect(approveCampaign(pool, A(), id)).rejects.toMatchObject({ code: 'locked' });
    expect((await audit(id)).map((a) => a.action)).toContain('campaign.approval_withdrawn');
  });

  it('owners and admins send their own; the threshold lets small sends through', async () => {
    const own = await draft('Admin own');
    expect(await scheduleCampaign(pool, A(), own)).toMatchObject({ status: 'scheduled' });
    await saveApprovalSettings(pool, O(), { required: true, minRecipients: 3 });
    const small = await draft('Small');
    expect(await scheduleCampaign(pool, M(), small)).toMatchObject({ status: 'scheduled', sendable: 3 });
    await saveApprovalSettings(pool, O(), { required: true, minRecipients: 2 });
    const big = await draft('Big');
    expect(await scheduleCampaign(pool, M(), big)).toMatchObject({ status: 'pending_approval' });
    await changeCampaignState(pool, A(), big, 'cancel');
    expect((await getCampaign(pool, A(), big))!.status).toBe('cancelled');
  });

  it('a requester who is an admin cannot approve their own; a sole owner can', async () => {
    await saveApprovalSettings(pool, O(), { required: true, minRecipients: null });
    const id = await draft('Role changed');
    await scheduleCampaign(pool, M(), id);
    // The marketer is promoted while the request waits.
    await pool.query(`update workspace_members set role = 'admin' where workspace_id = $1 and user_id = $2`, [ws.workspaceId, marketer.id]);
    await expect(approveCampaign(pool, as(marketer, 'admin'), id)).rejects.toMatchObject({ code: 'forbidden' });
    await pool.query(`update workspace_members set role = 'marketer' where workspace_id = $1 and user_id = $2`, [ws.workspaceId, marketer.id]);
    expect(await approveCampaign(pool, A(), id)).toMatchObject({ status: 'scheduled' });
  });
});

import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { emptyDraft } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  acknowledgeHealthAlert,
  addSandboxWhatsApp,
  campaignBrake,
  changeCampaignState,
  changeConsentManually,
  checkCampaignBrake,
  claimHealthDeliveries,
  createCampaign,
  createPool,
  createSegment,
  createTemplate,
  createWorkspace,
  getAlertSettings,
  healthChecksDue,
  healthWhatsAppTarget,
  listHealthAlerts,
  openHealthAlertCount,
  recordHealthDeliveries,
  requestHealthCheck,
  resumeBrakedCampaign,
  runHealthCheck,
  saveAlertSettings,
  saveTemplate,
  scheduleCampaign,
  sendRunBatch,
  staffOpenHealthAlerts,
  startCampaign,
  submitTemplate,
  updateCampaign,
  upsertContact,
  type AlertSettingsInput,
  type Membership,
  type SendOutcome,
  type SendRequest,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('health alerts and the safety brake against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `ha-owner-${run}@example.test` };
  const admin = { id: randomUUID(), email: `ha-admin-${run}@example.test` };
  const marketer = { id: randomUUID(), email: `ha-mkt-${run}@example.test` };
  const staff = { id: randomUUID(), email: `ha-staff-${run}@example.test` };
  const other = { id: randomUUID(), email: `ha-other-${run}@example.test` };
  let ws: Membership;
  let otherWs: Membership;
  const as = (role: Membership['role'] = 'owner', userId = owner.id) => ({ workspaceId: ws.workspaceId, userId, role });
  let accountId = '';
  let templateId = '';
  let segmentId = '';
  let campaignId = '';
  let runId = '';
  let firstFailed = 0;

  // Like the sandbox adapter: numbers ending in 0000 are not on WhatsApp (131026).
  const sandboxLike = async (_p: string, req: SendRequest): Promise<SendOutcome> =>
    req.to.endsWith('0000')
      ? { ok: false, errorKind: 'invalid_recipient', errorCode: '131026', retryable: false }
      : { ok: true, providerMessageId: `sbx.${req.messageId}`, pricingCategory: 'marketing' };

  const settings = (over: Partial<AlertSettingsInput> = {}): AlertSettingsInput => ({
    email: true,
    push: true,
    whatsapp: false,
    alertPhone: '',
    alertTemplateId: null,
    muted: [],
    thresholds: { failurePct: 20, failureMinAttempts: 20 },
    brake: { window: 50, minSample: 20, failurePct: 30 },
    ...over,
  });
  const deliveries = async (where = 'true') =>
    (
      await pool.query<{ event: string; channel: string; user_id: string | null; status: string }>(
        `select d.event, d.channel, d.user_id, d.status from health_alert_deliveries d where d.workspace_id = $1 and ${where} order by d.created_at`,
        [ws.workspaceId],
      )
    ).rows;
  const openKinds = async () =>
    (await listHealthAlerts(pool, as(), { status: 'open' })).map((a) => `${a.kind}:${a.severity}`).sort();

  beforeAll(async () => {
    for (const u of [owner, admin, marketer, staff, other])
      await pool.query('insert into users (id, email, name) values ($1, $2, $3)', [u.id, u.email, 'Asha Rao']);
    ws = await createWorkspace(pool, owner.id, { name: 'Health Co', slug: `ha-${run}` });
    otherWs = await createWorkspace(pool, other.id, { name: 'Other Co', slug: `ha-o-${run}` });
    await pool.query(
      `insert into workspace_members (workspace_id, user_id, role, status) values ($1, $2, 'admin', 'active'), ($1, $3, 'marketer', 'active')`,
      [ws.workspaceId, admin.id, marketer.id],
    );
    await pool.query(`insert into admin_users (user_id, level) values ($1, 'support')`, [staff.id]);
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours) values ($1, jsonb_build_object('marketing', jsonb_build_object('start', '00:00', 'end', '00:00')))
       on conflict (workspace_id) do update set quiet_hours = excluded.quiet_hours`,
      [ws.workspaceId],
    );
    // 40 customers: three in four have a number that is not on WhatsApp, so any 20 of them
    // include at least 10 failures, whatever order the campaign sends in.
    for (let i = 1; i <= 40; i++) {
      const phone = i % 4 === 1 ? `97${String(i).padStart(8, '0')}`.replace(/0000$/, '0001') : `9${String(i).padStart(5, '0')}0000`;
      const id = (await upsertContact(pool, hasher, as(), { firstName: `C${i}`, phone, tags: ['brake'], source: 'manual' })).contactId;
      await changeConsentManually(pool, as(), id, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    }
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    templateId = (await createTemplate(pool, as(), { name: 'Sale', category: 'marketing', language: 'en' })).id;
    await saveTemplate(pool, as(), templateId, { ...emptyDraft('ha_sale', 'marketing', 'en'), body: 'Big sale today. Reply STOP to opt out.' });
    await submitTemplate(pool, as(), templateId, accountId, async () => ({ externalTemplateId: `sbx_ha_${run}`, status: 'APPROVED' }));
    segmentId = (await createSegment(pool, as(), { name: 'Brake', kind: 'dynamic', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'brake' }] } })).id;
  });
  afterAll(() => pool.end());

  it('keeps settings per brand; only owners and admins change them', async () => {
    const d = await getAlertSettings(pool, as('marketer', marketer.id));
    expect(d.settings).toMatchObject({ email: true, push: true, whatsapp: false, brake: { failurePct: 30, window: 200 } });
    await expect(saveAlertSettings(pool, as('marketer', marketer.id), settings())).rejects.toMatchObject({ name: 'ForbiddenError' });
    await expect(saveAlertSettings(pool, as(), settings({ whatsapp: true }))).rejects.toMatchObject({ code: 'invalid' });
    const saved = await saveAlertSettings(pool, as(), settings());
    expect(saved.brake).toMatchObject({ window: 50, minSample: 20, failurePct: 30 });
    expect(saved.thresholds).toMatchObject({ failurePct: 20, failureMinAttempts: 20 });
    const audit = await pool.query(`select 1 from audit_logs where workspace_id = $1 and action like 'health_alert_settings.%'`, [ws.workspaceId]);
    expect(audit.rowCount).toBeGreaterThan(0);
    expect(await healthChecksDue(pool, 2000)).toContain(ws.workspaceId);
  });

  it('pulls the safety brake when too many messages fail, and alerts owners and admins', async () => {
    campaignId = await createCampaign(pool, as(), { name: 'Big sale', segmentId });
    await updateCampaign(pool, as(), campaignId, { name: 'Big sale', segmentId, templateId, sendAt: 'now', scheduledAt: null, quietHoursOverride: false });
    await scheduleCampaign(pool, as(), campaignId);
    runId = (await startCampaign(pool, ws.workspaceId, campaignId))!;
    expect(runId).toBeTruthy();
    const b = await sendRunBatch(pool, ws.workspaceId, runId, sandboxLike, { limit: 20 });
    expect(b).toMatchObject({ state: 'continue' });
    expect(b.sent + b.failed).toBe(20);
    expect(b.failed).toBeGreaterThanOrEqual(10);
    firstFailed = b.failed;
    const r = await checkCampaignBrake(pool, ws.workspaceId, runId);
    expect(r).toMatchObject({ tripped: true, reason: 'failure_rate', campaignId });
    expect(r.text).toBe(`${firstFailed} of the last 20 messages failed (${firstFailed * 5}%, your limit is 30%).`);
    const c = await pool.query<{ status: string; status_reason: string; brake: { reason: string; detail: { pct: number } } }>(
      `select status, status_reason, brake from campaigns where id = $1`,
      [campaignId],
    );
    expect(c.rows[0]).toMatchObject({ status: 'paused', brake: { reason: 'failure_rate', detail: { pct: firstFailed * 5 } } });
    expect(c.rows[0]!.status_reason).toMatch(/^Paused by the safety brake/);
    // The sender stops; nothing else goes out.
    expect(await sendRunBatch(pool, ws.workspaceId, runId, sandboxLike, { limit: 20 })).toMatchObject({ state: 'stopped' });
    expect(await openKinds()).toEqual(['safety_brake:danger']);
    const notes = await pool.query<{ user_id: string }>(
      `select user_id from notifications where workspace_id = $1 and type = 'health_alert'`,
      [ws.workspaceId],
    );
    expect(notes.rows.map((x) => x.user_id).sort()).toEqual([owner.id, admin.id].sort());
    expect((await deliveries()).map((d) => `${d.event}:${d.channel}`).sort()).toEqual([
      'opened:email',
      'opened:email',
      'opened:push',
      'opened:push',
    ]);
    const view = await campaignBrake(pool, as('marketer', marketer.id), campaignId);
    expect(view).toMatchObject({ reason: 'failure_rate', active: true, canResume: false });
    expect((await campaignBrake(pool, as(), campaignId))?.canResume).toBe(true);
  });

  it('never resumes by itself; only an owner or admin who confirms', async () => {
    await expect(changeCampaignState(pool, as(), campaignId, 'resume')).rejects.toThrow(/safety brake/);
    await expect(resumeBrakedCampaign(pool, as('marketer', marketer.id), campaignId, { confirm: true })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(resumeBrakedCampaign(pool, as('admin', admin.id), campaignId, { confirm: false })).rejects.toMatchObject({ code: 'invalid' });
    await resumeBrakedCampaign(pool, as('admin', admin.id), campaignId, { confirm: true });
    const v = await campaignBrake(pool, as(), campaignId);
    expect(v).toMatchObject({ active: false, resumedBy: admin.email });
    expect(await openKinds()).toEqual([]);
    expect((await deliveries(`event = 'resolved'`)).length).toBe(4);
    // Old failures do not count after the resume.
    expect(await checkCampaignBrake(pool, ws.workspaceId, runId)).toEqual({ tripped: false });
    await expect(resumeBrakedCampaign(pool, as(), campaignId, { confirm: true })).rejects.toMatchObject({ code: 'locked' });
  });

  it('opens a failure-spike alert once, reminds daily, and resolves when it clears', async () => {
    const first = await runHealthCheck(pool, ws.workspaceId);
    expect(first.opened).toBe(1);
    expect(await openKinds()).toEqual(['failure_spike:danger']);
    const spike = (await listHealthAlerts(pool, as(), { status: 'open' }))[0]!;
    expect(spike.details).toMatchObject({ attempts: 20, failed: firstFailed, pct: firstFailed * 5 });
    expect(spike.copy.body).toContain('not on WhatsApp');
    const n1 = (await deliveries()).length;
    expect((await runHealthCheck(pool, ws.workspaceId)).opened).toBe(0);
    expect((await deliveries()).length).toBe(n1); // no spam
    await pool.query(`update health_alerts set last_notified_at = now() - interval '25 hours' where id = $1`, [spike.id]);
    expect((await runHealthCheck(pool, ws.workspaceId)).reminded).toBe(1);
    expect((await deliveries(`event = 'reminder'`)).length).toBe(4);
    // Acknowledged: no more reminders.
    await acknowledgeHealthAlert(pool, as(), spike.id);
    await pool.query(`update health_alerts set last_notified_at = now() - interval '25 hours' where id = $1`, [spike.id]);
    expect((await runHealthCheck(pool, ws.workspaceId)).reminded).toBe(0);
    // An hour later the failures are out of the window: back to normal.
    await pool.query(
      `update messages set failed_at = now() - interval '2 hours', sent_at = now() - interval '2 hours' where workspace_id = $1`,
      [ws.workspaceId],
    );
    expect((await runHealthCheck(pool, ws.workspaceId)).resolved).toBe(1);
    expect(await openKinds()).toEqual([]);
    expect((await deliveries(`event = 'resolved'`)).length).toBe(8);
  });

  it('trips the brake on red quality and raises the quality alert; cancelling closes the brake alert', async () => {
    await pool.query(`update channel_accounts set quality_rating = 'RED' where id = $1`, [accountId]);
    const r = await checkCampaignBrake(pool, ws.workspaceId, runId);
    expect(r).toMatchObject({ tripped: true, reason: 'quality_red' });
    await runHealthCheck(pool, ws.workspaceId);
    expect(await openKinds()).toEqual(['number_quality:danger', 'safety_brake:danger']);
    await changeCampaignState(pool, as(), campaignId, 'cancel');
    await pool.query(`update channel_accounts set quality_rating = 'GREEN' where id = $1`, [accountId]);
    await runHealthCheck(pool, ws.workspaceId);
    expect(await openKinds()).toEqual([]);
  });

  it('alerts on a template in use that Meta paused, a lowered limit, and a broken connection', async () => {
    const id = await createCampaign(pool, as(), { name: 'Later', segmentId });
    await updateCampaign(pool, as(), id, {
      name: 'Later',
      segmentId,
      templateId,
      sendAt: 'later',
      scheduledAt: new Date(Date.now() + 86_400_000).toISOString(),
      quietHoursOverride: false,
    });
    await scheduleCampaign(pool, as(), id);
    await pool.query(`update templates set status = 'paused' where id = $1`, [templateId]);
    await pool.query(`update channel_accounts set messaging_limit_tier = 'TIER_1K' where id = $1`, [accountId]);
    await runHealthCheck(pool, ws.workspaceId);
    expect(await openKinds()).toEqual(['template_blocked:warning']);
    const tpl = (await listHealthAlerts(pool, as(), { status: 'open' }))[0]!;
    expect(tpl.details).toMatchObject({ name: 'ha_sale', status: 'paused', campaigns: [{ id, name: 'Later' }] });

    await pool.query(`update channel_accounts set messaging_limit_tier = 'TIER_250' where id = $1`, [accountId]);
    await runHealthCheck(pool, ws.workspaceId);
    expect(await openKinds()).toEqual(['limit_reduced:warning', 'template_blocked:warning']);
    const lim = (await listHealthAlerts(pool, as(), { status: 'open' })).find((a) => a.kind === 'limit_reduced')!;
    await acknowledgeHealthAlert(pool, as(), lim.id); // accepts the new limit
    await pool.query(`update templates set status = 'approved' where id = $1`, [templateId]);
    await pool.query(`update channel_accounts set status = 'error', config = config || '{"last_error":"auth_expired"}' where id = $1`, [accountId]);
    await runHealthCheck(pool, ws.workspaceId);
    expect(await openKinds()).toEqual(['connection_broken:danger']);
    expect(await openHealthAlertCount(pool, as('marketer', marketer.id))).toEqual({ open: 1, danger: 1 });
    const history = await listHealthAlerts(pool, as());
    expect(history.filter((a) => a.status === 'resolved').length).toBeGreaterThanOrEqual(5);
  });

  it('shows open alerts to Nudgely staff, and to no other brand', async () => {
    const brands = await staffOpenHealthAlerts(pool, staff.id);
    const mine = brands.find((b) => b.workspaceId === ws.workspaceId);
    expect(mine).toMatchObject({ open: 1, danger: 1, owner: owner.email });
    expect(mine!.alerts[0]!.title).toMatch(/WhatsApp connection needs attention/);
    await expect(staffOpenHealthAlerts(pool, owner.id)).rejects.toThrow();
    const theirs = await listHealthAlerts(pool, { workspaceId: otherWs.workspaceId, userId: other.id, role: 'owner' });
    expect(theirs).toEqual([]);
  });

  it('hands notices to the worker once, and says why WhatsApp is skipped', async () => {
    const claims = await claimHealthDeliveries(pool, ws.workspaceId, 200);
    expect(claims.length).toBeGreaterThan(10);
    expect(claims.every((c) => c.brandSlug === `ha-${run}` && c.copy.title.length > 0)).toBe(true);
    expect(claims.filter((c) => c.channel === 'email').every((c) => c.email === owner.email || c.email === admin.email)).toBe(true);
    expect(await claimHealthDeliveries(pool, ws.workspaceId, 200)).toEqual([]);
    await recordHealthDeliveries(pool, ws.workspaceId, claims.map((c) => ({ id: c.id, status: 'sent' as const })));
    expect((await deliveries(`status <> 'sent'`)).length).toBe(0);
    expect(await healthWhatsAppTarget(pool, ws.workspaceId)).toEqual({ ok: false, reason: 'whatsapp_alerts_off' });
    await requestHealthCheck(pool, ws.workspaceId);
    expect(await healthChecksDue(pool, 2000)).toContain(ws.workspaceId);
  });
});

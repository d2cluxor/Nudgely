import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { emptyDraft, holdoutBucket, inQuietHours, istHour } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addSandboxWhatsApp,
  apiSendMessage,
  authenticateApiKey,
  createApiKey,
  changeConsentManually,
  computeEngagementScores,
  contactEngagement,
  createCampaign,
  createPool,
  createSegment,
  createTemplate,
  createWorkspace,
  getCampaignAudienceOptions,
  getHoldoutSettings,
  getLiftReport,
  journeyHoldoutStatus,
  journeyStepGate,
  reviewCampaign,
  saveCampaignAudienceOptions,
  saveHoldout,
  saveTemplate,
  scheduleCampaign,
  sendRunBatch,
  startCampaign,
  submitTemplate,
  updateCampaign,
  upsertContact,
  withWorkspace,
  type Membership,
  type SendOutcome,
} from './index';

const url = process.env.DATABASE_URL_TEST;
const DAY = 86_400_000;

describe.skipIf(!url)('holdouts, best time and block risk against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `h-owner-${run}@example.test` };
  let ws: Membership;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const ids: string[] = [];
  let segmentId = '';
  let templateId = '';
  let utilityId = '';
  let accountId = '';
  const ok = async (): Promise<SendOutcome> => ({ ok: true, providerMessageId: `t.${randomUUID()}`, pricingCategory: 'marketing' });
  const sys = () => ({ workspaceId: ws.workspaceId, actorType: 'system' as const });

  const newCampaign = async (name: string) => {
    const id = await createCampaign(pool, as(), { name, segmentId });
    await updateCampaign(pool, as(), id, { name, segmentId, templateId, sendAt: 'now', scheduledAt: null, quietHoursOverride: false });
    return id;
  };

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Lift Co', slug: `lift-${run}` });
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours) values ($1, '{"marketing": {"start": "00:00", "end": "00:00"}}')
       on conflict (workspace_id) do update set quiet_hours = excluded.quiet_hours`,
      [ws.workspaceId],
    );
    for (let i = 0; i < 40; i++) {
      const id = (await upsertContact(pool, hasher, as(), { firstName: `c${i}`, phone: String(9600000000 + i), tags: ['lift'], source: 'manual' })).contactId;
      await changeConsentManually(pool, as(), id, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
      ids.push(id);
    }
    segmentId = (await createSegment(pool, as(), { name: 'Lift', kind: 'dynamic', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'lift' }] } })).id;
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    templateId = (await createTemplate(pool, as(), { name: 'Sale', category: 'marketing', language: 'en' })).id;
    await saveTemplate(pool, as(), templateId, { ...emptyDraft('sale', 'marketing', 'en'), body: 'Big sale today. Reply STOP to opt out.' });
    await submitTemplate(pool, as(), templateId, accountId, async () => ({ externalTemplateId: 'sbx_sale', status: 'APPROVED' }));
    utilityId = (await createTemplate(pool, as(), { name: 'Shipped', category: 'utility', language: 'en' })).id;
  });
  afterAll(() => pool.end());

  it('SQL and core give the same bucket', async () => {
    const r = await pool.query<{ b: number }>(`select app.holdout_bucket($1, 'salt-1') as b`, [ids[0]]);
    expect(r.rows[0]!.b).toBe(holdoutBucket(ids[0]!, 'salt-1'));
  });

  it('only owners/admins set the account holdout; 0–20 %', async () => {
    await expect(saveHoldout(pool, as('marketer'), { scope: 'account', enabled: true, percent: 10 })).rejects.toThrow();
    await expect(saveHoldout(pool, as(), { scope: 'account', enabled: true, percent: 25 })).rejects.toMatchObject({ code: 'invalid' });
    const h = await saveHoldout(pool, as(), { scope: 'account', enabled: true, percent: 20 });
    expect(h).toMatchObject({ enabled: true, percent: 20, startedAt: null, assigned: 0 });
    const audit = await pool.query(`select count(*)::int as n from audit_logs where workspace_id = $1 and target_type = 'holdouts'`, [ws.workspaceId]);
    expect(audit.rows[0].n).toBeGreaterThan(0);
  });

  it('a campaign keeps held-out people in the audience but sends them nothing', async () => {
    const salt = (await pool.query<{ salt: string }>(`select salt from holdouts where workspace_id = $1`, [ws.workspaceId])).rows[0]!.salt;
    const expectedHeld = ids.filter((id) => holdoutBucket(id, salt) < 2000);
    expect(expectedHeld.length).toBeGreaterThan(0);
    const id = await newCampaign('Held out test');
    const r = await reviewCampaign(pool, as(), id);
    expect(r.audience).toBe(40);
    expect(r.heldOut).toBe(expectedHeld.length);
    expect(r.sendable).toBe(40 - expectedHeld.length);
    await scheduleCampaign(pool, as(), id);
    const runId = (await startCampaign(pool, ws.workspaceId, id))!;
    const m = await pool.query<{ contact_id: string; status: string; skip_reason: string | null }>(
      `select contact_id, status::text, skip_reason from messages where campaign_run_id = $1`,
      [runId],
    );
    const held = m.rows.filter((x) => x.skip_reason === 'held_out').map((x) => x.contact_id).sort();
    expect(held).toEqual([...expectedHeld].sort());
    const ev = await pool.query(`select count(*)::int as n from message_events where workspace_id = $1 and skip_reason = 'held_out'`, [ws.workspaceId]);
    expect(ev.rows[0].n).toBe(expectedHeld.length);
    const assigned = await pool.query(`select count(*)::int as n from holdout_assignments where workspace_id = $1`, [ws.workspaceId]);
    expect(assigned.rows[0].n).toBe(40);
    for (let i = 0; i < 3; i++) await sendRunBatch(pool, ws.workspaceId, runId, ok, { limit: 50 });
    const sentTo = await pool.query<{ contact_id: string }>(`select contact_id from messages where campaign_run_id = $1 and status = 'sent'`, [runId]);
    expect(sentTo.rows.some((x) => expectedHeld.includes(x.contact_id))).toBe(false);
  });

  it('locks groups: a new percentage only applies to new contacts', async () => {
    const h = await saveHoldout(pool, as(), { scope: 'account', enabled: true, percent: 0 });
    expect(h.startedAt).not.toBeNull();
    expect(h.heldOut).toBeGreaterThan(0);
    const id = await newCampaign('After change');
    const r = await reviewCampaign(pool, as(), id);
    expect(r.heldOut).toBe(h.heldOut); // stored groups win
    const newId = (await upsertContact(pool, hasher, as(), { firstName: 'new', phone: '9600009999', tags: ['lift'], source: 'manual' })).contactId;
    await changeConsentManually(pool, as(), newId, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    const st = await withWorkspace(pool, sys(), (db) => journeyHoldoutStatus(db, newId, null));
    expect(st.heldOut).toBe(false);
  });

  it('journeys: marketing steps are held out, order updates never', async () => {
    const heldId = (await pool.query<{ contact_id: string }>(`select contact_id from holdout_assignments where workspace_id = $1 and held_out limit 1`, [ws.workspaceId])).rows[0]!.contact_id;
    const gate = (tpl: string) =>
      withWorkspace(pool, sys(), (db) => journeyStepGate(db, { contactId: heldId, journeyId: randomUUID(), nodeType: 'send_whatsapp', config: { template_id: tpl } }));
    expect(await gate(templateId)).toBe('held_out');
    expect(await gate(utilityId)).toBeNull();
    expect(
      await withWorkspace(pool, sys(), (db) => journeyStepGate(db, { contactId: heldId, journeyId: randomUUID(), nodeType: 'send_whatsapp', config: { session_text: 'hi' } })),
    ).toBeNull();
  });

  it('API sends: marketing to a held-out contact is skipped as held_out', async () => {
    const heldId = (await pool.query<{ contact_id: string }>(`select contact_id from holdout_assignments where workspace_id = $1 and held_out limit 1`, [ws.workspaceId])).rows[0]!.contact_id;
    const pepper = randomBytes(32);
    const k = await createApiKey(pool, as(), pepper, { name: 'Backend', scopes: ['messages:send', 'contacts:read', 'templates:read'], environment: 'live', expiresInDays: null });
    const live = await authenticateApiKey(pool, pepper, `Bearer ${k.key}`, null);
    const r = await apiSendMessage(pool, hasher, live, 'r-held', { contact_id: heldId, template: { name: 'sale', language: 'en' } });
    expect(JSON.stringify(r.body)).toContain('held_out');
  });

  it('lift report: intent-to-treat numbers, maturing contacts, not enough data', async () => {
    const holdoutId = (await pool.query<{ id: string }>(`select id from holdouts where workspace_id = $1 and scope = 'account'`, [ws.workspaceId])).rows[0]!.id;
    // Pretend everyone was assigned 20 days ago, except one still inside the 14-day window.
    await pool.query(`update holdout_assignments set assigned_at = now() - interval '20 days' where holdout_id = $1`, [holdoutId]);
    const groups = await pool.query<{ contact_id: string; held_out: boolean }>(`select contact_id, held_out from holdout_assignments where holdout_id = $1 order by contact_id`, [holdoutId]);
    const treat = groups.rows.filter((x) => !x.held_out).map((x) => x.contact_id);
    const held = groups.rows.filter((x) => x.held_out).map((x) => x.contact_id);
    await pool.query(`update holdout_assignments set assigned_at = now() - interval '2 days' where holdout_id = $1 and contact_id = $2`, [holdoutId, treat[treat.length - 1]]);
    const store = (
      await pool.query<{ id: string }>(`insert into stores (workspace_id, platform, external_shop_id, shop_domain) values ($1, 'shopify', $2, $3) returning id`, [ws.workspaceId, `s-${run}`, `${run}.myshopify.com`])
    ).rows[0]!.id;
    let n = 0;
    const order = (contact: string, daysAgo: number, total: number, cancelled = false) =>
      pool.query(`insert into orders (workspace_id, store_id, external_id, contact_id, total, placed_at, cancelled_at) values ($1, $2, $3, $4, $5, $6, case when $7 then now() end)`, [
        ws.workspaceId, store, `${run}-${n++}`, contact, total, new Date(Date.now() - daysAgo * DAY), cancelled,
      ]);
    await order(treat[0]!, 15, 1000); // in window (assigned 20 days ago, window to 6 days ago)
    await order(treat[0]!, 10, 500);
    await order(treat[1]!, 10, 700);
    await order(treat[2]!, 3, 9999); // after the 14-day window
    await order(treat[3]!, 10, 400, true); // cancelled
    await order(held[0]!, 12, 300);
    const r = await getLiftReport(pool, as(), { scope: 'account', windowDays: 14 });
    expect(r.state).toBe('not_enough_data');
    expect(r.treatment.contacts).toBe(treat.length - 1);
    expect(r.holdout.contacts).toBe(held.length);
    expect(r.treatment.converters).toBe(2);
    expect(r.holdout.converters).toBe(1);
    expect(r.rawRevenue).toEqual({ treatment: 2200, holdout: 300 });
    expect(r.maturing).toBe(1);
    expect(r.revenueCap).toBe(1500);
    expect(r.srm.expectedHoldoutShare).toBeCloseTo(0.2, 6);
    const r30 = await getLiftReport(pool, as(), { scope: 'account', windowDays: 30 });
    expect(r30.treatment.contacts).toBe(0); // nobody has a full 30-day window yet
    const settings = await getHoldoutSettings(pool, as());
    expect(settings.account?.assigned).toBeGreaterThanOrEqual(40);
  });

  it('nightly scores: best hour with bias correction, block risk, segment filter', async () => {
    const [reader, ignorer] = [ids[30]!, ids[31]!];
    const at = (daysAgo: number, h: number, m = 0) => new Date(Date.UTC(2026, 11, 30, h, m) - 330 * 60_000 - daysAgo * DAY);
    const now = new Date(Date.UTC(2026, 11, 30, 6, 30));
    const msg = (contact: string, sent: Date, read: Date | null, key: string) =>
      pool.query(
        `insert into messages (workspace_id, created_at, channel, channel_account_id, contact_id, purpose, idempotency_key, status, sent_at, delivered_at, read_at)
         values ($1, $2, 'whatsapp', $3, $4, 'marketing', $5, $6, $2, $2, $7)`,
        [ws.workspaceId, sent, accountId, contact, key, read ? 'read' : 'delivered', read],
      );
    // Always sent at 11:00; read at once 8 times, but read late in the evening 3 times.
    for (let d = 1; d <= 8; d++) await msg(reader, at(d, 11), at(d, 11, 2), `t-r-${run}-${d}`);
    for (let d = 9; d <= 11; d++) await msg(reader, at(d, 11), at(d, 20, 30), `t-r-${run}-${d}`);
    // Delivered 12 times, never read.
    for (let d = 1; d <= 12; d++) await msg(ignorer, at(d * 2, 11), null, `t-i-${run}-${d}`);
    const res = await computeEngagementScores(pool, ws.workspaceId, { now });
    expect(res.contactsWithData).toBeGreaterThanOrEqual(1);
    const e = (await contactEngagement(pool, as(), reader))!;
    expect(e.source).toBe('contact');
    expect(e.bestHour).toBe(20);
    const bad = (await contactEngagement(pool, as(), ignorer))!;
    expect(bad.blockRisk?.level).toBe('high');
    expect(bad.blockRisk?.factors.map((f) => f.key)).toContain('never_read');
    const prof = await pool.query(`select best_hour, contacts_scored from engagement_profiles where workspace_id = $1`, [ws.workspaceId]);
    expect(prof.rowCount).toBe(1);
    const seg = await createSegment(pool, as(), { name: 'Risky', kind: 'dynamic', definition: { match: 'all', rules: [{ field: 'block_risk', op: 'is', value: 'high' }] } });
    expect(seg.memberCount).toBe(1);
    const safe = await createSegment(pool, as(), { name: 'Safe', kind: 'dynamic', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'lift' }, { field: 'block_risk', op: 'is_not', value: 'high' }] } });
    expect(safe.memberCount).toBe(40); // 41 tagged, one is high risk
  });

  it('campaign option: leave out people likely to block, with reasons', async () => {
    await saveHoldout(pool, as(), { scope: 'account', enabled: false, percent: 0 });
    const id = await newCampaign('Block risk');
    const before = await getCampaignAudienceOptions(pool, as(), id);
    expect(before?.blockRiskRecommended).toBe(false);
    expect(before?.skipBlockRisk).toBe(false); // quality green/unknown: off by default
    expect(before?.highRisk?.n).toBe(1);
    await saveCampaignAudienceOptions(pool, as(), id, { sendTimeMode: 'fixed', skipBlockRisk: true });
    const r = await reviewCampaign(pool, as(), id);
    expect(r.blockRisk).toMatchObject({ leftOut: 1, reasons: [{ label: 'Long unread streak', n: 1 }] });
    expect(r.warnings.some((w) => /likely to block is left out/.test(w))).toBe(true);
    // Yellow quality: new campaigns leave them out by default.
    await pool.query(`update channel_accounts set quality_rating = 'YELLOW' where id = $1`, [accountId]);
    const id2 = await createCampaign(pool, as(), { name: 'Yellow', segmentId });
    expect((await getCampaignAudienceOptions(pool, as(), id2))?.skipBlockRisk).toBe(true);
    await pool.query(`update channel_accounts set quality_rating = 'GREEN' where id = $1`, [accountId]);
  });

  it('best-time campaign: each message waits for its hour within 24 h', async () => {
    const id = await newCampaign('Best time');
    await saveCampaignAudienceOptions(pool, as(), id, { sendTimeMode: 'best_time', skipBlockRisk: false });
    const now = new Date();
    const later = (istHour(now) + 3) % 24;
    await pool.query(`update contacts set best_send_hour = $2, send_time_source = 'contact' where id = any($1::uuid[])`, [ids.slice(0, 10), later]);
    const r = await reviewCampaign(pool, as(), id);
    expect(r.sendTime?.distribution[later]).toBeGreaterThanOrEqual(10);
    expect(r.plan.some((p) => p.startsWith('Best time'))).toBe(true);
    await scheduleCampaign(pool, as(), id);
    const runId = (await startCampaign(pool, ws.workspaceId, id))!;
    const m = await pool.query<{ contact_id: string; scheduled_at: Date | null }>(
      `select contact_id, scheduled_at from messages where campaign_run_id = $1 and status = 'queued'`,
      [runId],
    );
    const forTen = m.rows.filter((x) => ids.slice(0, 10).includes(x.contact_id));
    expect(forTen.length).toBe(10);
    for (const x of forTen) {
      expect(x.scheduled_at).not.toBeNull();
      expect(istHour(x.scheduled_at!)).toBe(later);
      expect(x.scheduled_at!.getTime() - now.getTime()).toBeLessThan(24 * 3_600_000);
      expect(inQuietHours(x.scheduled_at!, { start: '00:00', end: '00:00' })).toBe(false);
    }
    // Send what is due; the rest waits (deferred to the earliest scheduled time).
    let b = await sendRunBatch(pool, ws.workspaceId, runId, ok, { limit: 500 });
    for (let i = 0; i < 3 && b.state === 'continue'; i++) b = await sendRunBatch(pool, ws.workspaceId, runId, ok, { limit: 500 });
    expect(b.state).toBe('deferred');
    const left = await pool.query<{ n: number }>(`select count(*)::int as n from messages where campaign_run_id = $1 and status = 'queued'`, [runId]);
    expect(left.rows[0]!.n).toBeGreaterThanOrEqual(10);
    await expect(saveCampaignAudienceOptions(pool, as(), id, { sendTimeMode: 'fixed', skipBlockRisk: false })).rejects.toMatchObject({ code: 'locked' });
  });
});

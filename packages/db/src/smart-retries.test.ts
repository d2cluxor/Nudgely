import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { emptyDraft } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addSandboxEmail,
  addSandboxSms,
  addSandboxWhatsApp,
  campaignRetrySettings,
  campaignRetryStats,
  changeCampaignState,
  changeConsentManually,
  createCampaign,
  createPool,
  createResendCampaign,
  createSegment,
  createTemplate,
  createWorkspace,
  emailGate,
  getRetrySettings,
  inboxRetryStates,
  planMarketingLimitRetries,
  processCampaignFallbacks,
  queueSms,
  recordMessageStatus,
  resendToFailedCounts,
  retryInboxMessage,
  saveCampaignRetrySettings,
  saveEmailTemplate,
  saveHoldout,
  saveRetrySettings,
  saveSmsTemplate,
  saveTemplate,
  scheduleCampaign,
  sendDueRetries,
  sendRunBatch,
  startCampaign,
  submitTemplate,
  updateCampaign,
  upsertContact,
  withWorkspace,
  workspacesWithSmartRetryWork,
  type EmailSendRequest,
  type Membership,
  type SendOutcome,
  type SendRequest,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('smart retries against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `sr-owner-${run}@example.test` };
  let ws: Membership;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const c: Record<string, string> = {};
  let segmentId = '';
  let templateId = '';
  let accountId = '';
  const sent: SendRequest[] = [];
  const fakeSend = async (_provider: string, req: SendRequest): Promise<SendOutcome> => {
    sent.push(req);
    if (req.to.endsWith('0000')) return { ok: false, errorKind: 'invalid_recipient', errorCode: '131026' };
    return { ok: true, providerMessageId: `test.${req.messageId}`, pricingCategory: 'marketing', route: 'mm_api' };
  };

  /** Creates, schedules, starts and sends a campaign to the segment; returns the campaign id. */
  async function sendCampaign(name: string, segment = segmentId): Promise<string> {
    const id = await createCampaign(pool, as(), { name, segmentId: segment });
    await updateCampaign(pool, as(), id, { name, segmentId: segment, templateId, sendAt: 'now', scheduledAt: null, quietHoursOverride: false });
    return id;
  }
  async function go(id: string) {
    await scheduleCampaign(pool, as(), id);
    const runId = await startCampaign(pool, ws.workspaceId, id);
    expect(runId).toBeTruthy();
    for (let i = 0; i < 5; i++) {
      const b = await sendRunBatch(pool, ws.workspaceId, runId!, fakeSend, { limit: 50 });
      if (b.state === 'done') break;
    }
  }
  const msgOf = async (campaignId: string, contactId: string) =>
    (
      await pool.query<{ id: string; status: string; sent_at: Date | null }>(
        `select id, status::text, sent_at from messages where campaign_id = $1 and contact_id = $2 and idempotency_key like 'campaign:%'`,
        [campaignId, contactId],
      )
    ).rows[0]!;
  const limitFail = async (messageId: string, code = '131049') =>
    recordMessageStatus(pool, ws.workspaceId, { providerMessageId: `test.${messageId}`, status: 'failed', occurredAt: new Date(), errorCode: code });

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Co', slug: `sr-${run}` });
    // Never quiet and no frequency cap, so results do not depend on the clock or earlier sends.
    await pool.query(
      `insert into messaging_policies (workspace_id, quiet_hours, freq_caps)
       values ($1, '{"marketing": {"start": "00:00", "end": "00:00"}}', '{"marketing": {"whatsapp": {"max": 0, "weekly_max": 0}}}')`,
      [ws.workspaceId],
    );
    const add = async (k: string, phone: string, email?: string) => {
      c[k] = (await upsertContact(pool, hasher, as(), { firstName: k, phone, email, tags: ['vip'], source: 'manual' })).contactId;
      await changeConsentManually(pool, as(), c[k]!, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    };
    await add('asha', '9876543210', 'asha@example.com');
    await add('bharat', '9876543211', 'bharat@example.com');
    await add('chitra', '9876543212', 'chitra@example.com');
    await add('bad', '9800000000', 'bad@example.com'); // not on WhatsApp (sandbox)
    c.noconsent = (await upsertContact(pool, hasher, as(), { firstName: 'noconsent', phone: '9876543213', email: 'nc@example.com', tags: ['vip'], source: 'manual' })).contactId;
    segmentId = (await createSegment(pool, as(), { name: 'VIP', kind: 'dynamic', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'vip' }] } })).id;
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    templateId = (await createTemplate(pool, as(), { name: 'Diwali Sale', category: 'marketing', language: 'en' })).id;
    await saveTemplate(pool, as(), templateId, {
      ...emptyDraft('diwali_sale', 'marketing', 'en'),
      body: 'Hi {{1}}, 20% off this Diwali. Reply STOP to opt out.',
      variables: { 'body.1': { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' } },
    });
    await submitTemplate(pool, as(), templateId, accountId, async () => ({ externalTemplateId: 'sbx_sr', status: 'APPROVED' }));
  });

  afterAll(() => pool.end());

  it('gives new WhatsApp campaigns the brand setting (48 hours unless changed)', async () => {
    expect(await getRetrySettings(pool, as())).toEqual({ autoRetryHours: 48 });
    const a = await createCampaign(pool, as(), { name: 'Default resend', segmentId });
    expect((await campaignRetrySettings(pool, as(), a))!.autoRetryHours).toBe(48);
    await saveRetrySettings(pool, as(), { autoRetryHours: 24 });
    const b = await createCampaign(pool, as(), { name: 'Brand 24', segmentId });
    expect((await campaignRetrySettings(pool, as(), b))!.autoRetryHours).toBe(24);
    await expect(saveRetrySettings(pool, as(), { autoRetryHours: 12 })).rejects.toMatchObject({ code: 'invalid' });
    await expect(saveRetrySettings(pool, as('marketer'), { autoRetryHours: 0 })).rejects.toThrow();
    await saveRetrySettings(pool, as(), { autoRetryHours: 48 });
    // Fallbacks need the channel set up first.
    await expect(saveCampaignRetrySettings(pool, as(), a, { autoRetryHours: 48, offerEndsAt: null, fallbackSmsTemplateId: randomUUID() })).rejects.toMatchObject({
      code: 'invalid',
    });
  });

  it('plans one automatic resend after the marketing limit and sends it when due, re-checking consent', async () => {
    const id = await sendCampaign('Diwali blast');
    await go(id);
    const a = await msgOf(id, c.asha!);
    const b = await msgOf(id, c.bharat!);
    expect(a.status).toBe('sent');
    await limitFail(a.id);
    await limitFail(b.id);
    expect(await workspacesWithSmartRetryWork(pool, 1000)).toContain(ws.workspaceId);

    const p = await planMarketingLimitRetries(pool, ws.workspaceId);
    expect(p).toEqual({ scheduled: 2, skipped: 0 });
    expect(await planMarketingLimitRetries(pool, ws.workspaceId)).toEqual({ scheduled: 0, skipped: 0 }); // once per message
    const r = await pool.query<{ due_at: Date; deadline: Date }>(`select due_at, deadline from message_retries where original_message_id = $1`, [a.id]);
    expect(r.rows[0]!.due_at.getTime()).toBe(a.sent_at!.getTime() + 48 * 3_600_000);
    expect(r.rows[0]!.deadline.getTime()).toBe(a.sent_at!.getTime() + 72 * 3_600_000);

    // Not due yet: nothing goes.
    sent.length = 0;
    expect(await sendDueRetries(pool, ws.workspaceId, fakeSend)).toMatchObject({ sent: 0, skipped: 0 });
    expect(sent).toHaveLength(0);

    // Bharat withdraws consent meanwhile; both become due.
    await changeConsentManually(pool, as(), c.bharat!, { channel: 'whatsapp', purpose: 'marketing', action: 'withdraw', note: 'Replied STOP' });
    await pool.query(`update message_retries set due_at = now() - interval '1 minute' where campaign_id = $1`, [id]);
    const s = await sendDueRetries(pool, ws.workspaceId, fakeSend);
    expect(s).toMatchObject({ sent: 1, skipped: 1, failed: 0 });
    expect(sent.map((x) => x.to)).toEqual(['+919876543210']);
    expect(sent[0]!.templateName).toBe('diwali_sale');
    // Running again sends nothing more.
    expect(await sendDueRetries(pool, ws.workspaceId, fakeSend)).toMatchObject({ sent: 0, skipped: 0 });
    expect(sent).toHaveLength(1);

    const retryMsg = (
      await pool.query<{ id: string; idempotency_key: string; campaign_id: string; campaign_run_id: string | null }>(
        `select id, idempotency_key, campaign_id, campaign_run_id from messages where idempotency_key = $1`,
        [`retry:${a.id}`],
      )
    ).rows[0]!;
    expect(retryMsg).toMatchObject({ campaign_id: id, campaign_run_id: null });
    const skipped = await pool.query<{ status: string; skip_reason: string }>(`select status, skip_reason from message_retries where original_message_id = $1`, [b.id]);
    expect(skipped.rows[0]).toEqual({ status: 'skipped', skip_reason: 'no_consent' });

    // The resend hits the limit again: it is never resent a second time.
    await limitFail(retryMsg.id);
    expect(await planMarketingLimitRetries(pool, ws.workspaceId)).toEqual({ scheduled: 0, skipped: 0 });

    const stats = await campaignRetryStats(pool, as(), id);
    expect(stats).toMatchObject({ autoRetryHours: 48, limitFailures: 2, resend: { sent: 1, failed: 1, waiting: 0, skipped: { no_consent: 1 } } });
    await changeConsentManually(pool, as(), c.bharat!, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up again in store' });
  });

  it('counts a delivered resend, and never resends a claimed one after a restart', async () => {
    const id = await sendCampaign('Weekend sale');
    await go(id);
    const a = await msgOf(id, c.asha!);
    const ch = await msgOf(id, c.chitra!);
    await limitFail(a.id);
    await limitFail(ch.id);
    await planMarketingLimitRetries(pool, ws.workspaceId);
    await pool.query(`update message_retries set due_at = now() - interval '1 minute' where campaign_id = $1`, [id]);
    // A worker crashes mid-call: the claim survives but no outcome was recorded.
    const crashing = async (): Promise<SendOutcome> => {
      throw new Error('should not be called twice');
    };
    let calls = 0;
    const once = async (p: string, req: SendRequest) => {
      calls++;
      return req.to === '+919876543212' ? crashing() : fakeSend(p, req);
    };
    const s = await sendDueRetries(pool, ws.workspaceId, once);
    expect(s.sent).toBe(1);
    expect(s.failed).toBe(1); // the throw is recorded as a failure, not retried
    // Simulate a claim left 'sending' by a dead worker: it is closed as outcome_unknown, not sent.
    const asha = await pool.query<{ retry_message_id: string }>(`select retry_message_id from message_retries where original_message_id = $1`, [a.id]);
    const delivered = await pool.query<{ provider_message_id: string }>(`select provider_message_id from messages where id = $1`, [asha.rows[0]!.retry_message_id]);
    await recordMessageStatus(pool, ws.workspaceId, { providerMessageId: delivered.rows[0]!.provider_message_id, status: 'delivered', occurredAt: new Date() });
    // (The updated_at trigger is switched off for this one statement to fake the age.)
    await pool.query(
      `begin; set local session_replication_role = replica;
       update message_retries set status = 'sending', updated_at = now() - interval '20 minutes' where original_message_id = '${ch.id}';
       commit;`,
    );
    const callsBefore = calls;
    await sendDueRetries(pool, ws.workspaceId, once);
    expect(calls).toBe(callsBefore);
    const st = await pool.query<{ status: string; skip_reason: string }>(`select status, skip_reason from message_retries where original_message_id = $1`, [ch.id]);
    expect(st.rows[0]).toEqual({ status: 'failed', skip_reason: 'outcome_unknown' });
    // Two resends were attempted (one delivered, one failed when sending).
    expect(await campaignRetryStats(pool, as(), id)).toMatchObject({ resend: { sent: 2, delivered: 1, failed: 1 } });
  });

  it('skips resends of cancelled campaigns and after the offer ends', async () => {
    const id = await sendCampaign('Flash sale');
    await go(id);
    const a = await msgOf(id, c.asha!);
    await limitFail(a.id);
    await planMarketingLimitRetries(pool, ws.workspaceId);
    await pool.query(`update message_retries set due_at = now() - interval '1 minute' where campaign_id = $1`, [id]);
    await pool.query(`update campaigns set status = 'cancelled' where id = $1`, [id]);
    expect(await sendDueRetries(pool, ws.workspaceId, fakeSend)).toMatchObject({ sent: 0, skipped: 1 });
    expect((await pool.query(`select skip_reason from message_retries where original_message_id = $1`, [a.id])).rows[0]).toEqual({ skip_reason: 'campaign_cancelled' });

    // The campaign's offer ends in an hour: a 48-hour resend is not planned.
    const id2 = await sendCampaign('Today only');
    await saveCampaignRetrySettings(pool, as(), id2, { autoRetryHours: 48, offerEndsAt: new Date(Date.now() + 3_600_000) });
    await go(id2);
    const a2 = await msgOf(id2, c.asha!);
    await limitFail(a2.id);
    expect(await planMarketingLimitRetries(pool, ws.workspaceId)).toEqual({ scheduled: 0, skipped: 1 });
    expect((await pool.query(`select status, skip_reason from message_retries where original_message_id = $1`, [a2.id])).rows[0]).toEqual({
      status: 'skipped',
      skip_reason: 'offer_expired',
    });

    // Off for this campaign: nothing is planned.
    const id3 = await sendCampaign('No resend');
    await saveCampaignRetrySettings(pool, as(), id3, { autoRetryHours: 0, offerEndsAt: null });
    await go(id3);
    await limitFail((await msgOf(id3, c.asha!)).id);
    expect(await planMarketingLimitRetries(pool, ws.workspaceId)).toEqual({ scheduled: 0, skipped: 0 });
  });

  it('counts failures per reason and makes a draft “resend to failed” without permanent failures', async () => {
    const id = await sendCampaign('Resend source');
    await saveCampaignRetrySettings(pool, as(), id, { autoRetryHours: 0, offerEndsAt: null });
    await go(id);
    await limitFail((await msgOf(id, c.asha!)).id);
    // Bharat's message failed for a temporary WhatsApp problem.
    await recordMessageStatus(pool, ws.workspaceId, {
      providerMessageId: `test.${(await msgOf(id, c.bharat!)).id}`,
      status: 'failed',
      occurredAt: new Date(),
      errorCode: '131000',
    });
    const counts = await resendToFailedCounts(pool, as(), id);
    expect(counts.total).toBe(2);
    expect(counts.included.map((x) => [x.code, x.n]).sort()).toEqual([
      ['131000', 1],
      ['131049', 1],
    ]);
    // Not on WhatsApp (bad) and no consent (noconsent) are left out.
    expect(counts.excluded.map((x) => x.cls).sort()).toEqual(['permanent', 'permanent']);
    const r = await createResendCampaign(pool, as(), id);
    expect(r.members).toBe(2);
    const members = await pool.query<{ contact_id: string }>(`select contact_id from segment_members where segment_id = $1 order by contact_id`, [r.segmentId]);
    expect(members.rows.map((x) => x.contact_id).sort()).toEqual([c.asha, c.bharat].sort());
    const draft = await pool.query<{ status: string; template_id: string; name: string }>(`select status, template_id, name from campaigns where id = $1`, [r.campaignId]);
    expect(draft.rows[0]).toEqual({ status: 'draft', template_id: templateId, name: 'Resend: Resend source' });
    await expect(createResendCampaign(pool, as('analyst'), id)).rejects.toThrow();
  });

  it('sends the campaign backup once: SMS when possible, else email', async () => {
    await addSandboxSms(pool, as());
    await pool.query(`update channel_accounts set dlt_entity_id = '120116000000001234', sms_promo_header = '600123' where workspace_id = $1 and channel = 'sms'`, [
      ws.workspaceId,
    ]);
    const smsTpl = await saveSmsTemplate(pool, as(), null, {
      name: 'Diwali SMS',
      purpose: 'marketing',
      body: '{{brand_name}}: 20% off for {{first_name}} today. Reply STOP to opt out',
      dltTemplateId: '1207160000000000002',
    });
    const badSms = await saveSmsTemplate(pool, as(), null, {
      name: 'Order SMS',
      purpose: 'transactional',
      body: 'Hi {{first_name}}, order {{order_name}} is on its way',
      dltTemplateId: '1207160000000000003',
    });
    await addSandboxEmail(pool, as());
    const emailTpl = await saveEmailTemplate(pool, as(), {
      name: 'Diwali email',
      purpose: 'marketing',
      subject: 'Hi {{first_name}}, Diwali sale',
      preheader: '20% off',
      blocks: [{ type: 'text', text: 'Hi {{first_name}}, 20% off this week.' }],
    });
    // Bad (not on WhatsApp) has SMS consent; no-consent has only email consent.
    await changeConsentManually(pool, as(), c.bad!, { channel: 'sms', purpose: 'marketing', action: 'grant', note: 'Checkout box' });
    await changeConsentManually(pool, as(), c.noconsent!, { channel: 'email', purpose: 'marketing', action: 'grant', note: 'Newsletter' });

    const id = await sendCampaign('Diwali with backup');
    const opts = await campaignRetrySettings(pool, as(), id);
    expect(opts!.sms.ready).toBe(true);
    expect(opts!.sms.templates.find((t) => t.id === badSms)!.usable).toBe(false);
    await expect(saveCampaignRetrySettings(pool, as(), id, { autoRetryHours: 48, offerEndsAt: null, fallbackSmsTemplateId: badSms })).rejects.toMatchObject({ code: 'invalid' });
    await saveCampaignRetrySettings(pool, as(), id, { autoRetryHours: 48, offerEndsAt: null, fallbackSmsTemplateId: smsTpl, fallbackEmailTemplateId: emailTpl });
    await go(id);
    // Backup channels are fixed once it has been sent.
    await expect(saveCampaignRetrySettings(pool, as(), id, { autoRetryHours: 48, offerEndsAt: null, fallbackSmsTemplateId: null })).rejects.toMatchObject({ code: 'locked' });

    const emails: EmailSendRequest[] = [];
    const fakeEmail = async (req: EmailSendRequest): Promise<SendOutcome> => {
      emails.push(req);
      return { ok: true, providerMessageId: `em.${req.messageId}` };
    };
    const f = await processCampaignFallbacks(pool, ws.workspaceId, fakeEmail);
    expect(f).toMatchObject({ found: 2, sms: 1, email: 1 });
    expect(emails.map((e) => e.to)).toEqual(['nc@example.com']);
    const sms = await pool.query<{ to_address: string; status: string }>(`select to_address, status::text from messages where idempotency_key like 'cfb:%' and channel = 'sms' and workspace_id = $1`, [
      ws.workspaceId,
    ]);
    expect(sms.rows).toEqual([{ to_address: '+919800000000', status: 'queued' }]);
    // Once per contact: running again finds nobody new.
    expect(await processCampaignFallbacks(pool, ws.workspaceId, fakeEmail)).toMatchObject({ found: 0, sms: 0, email: 0 });
    expect(emails).toHaveLength(1);
    const stats = await campaignRetryStats(pool, as(), id);
    expect(stats!.fallback).toMatchObject({ sms: { queued: 1 }, email: { sent: 1 } });
  });

  it('waits for a pending automatic resend before sending the backup', async () => {
    const smsTpl = (await pool.query<{ id: string }>(`select id from sms_templates where workspace_id = $1 and name = 'Diwali SMS'`, [ws.workspaceId])).rows[0]!.id;
    await changeConsentManually(pool, as(), c.chitra!, { channel: 'sms', purpose: 'marketing', action: 'grant', note: 'Checkout box' });
    const id = await sendCampaign('Backup after resend');
    await saveCampaignRetrySettings(pool, as(), id, { autoRetryHours: 24, offerEndsAt: null, fallbackSmsTemplateId: smsTpl });
    await go(id);
    const ch = await msgOf(id, c.chitra!);
    await limitFail(ch.id);
    const chitraBackup = async () =>
      (await pool.query<{ status: string }>(`select status from campaign_fallbacks where campaign_id = $1 and contact_id = $2`, [id, c.chitra])).rows[0]?.status ?? null;
    // Not planned yet, then planned: no backup while the resend is to come.
    await processCampaignFallbacks(pool, ws.workspaceId, null);
    expect(await chitraBackup()).toBeNull();
    await planMarketingLimitRetries(pool, ws.workspaceId);
    await processCampaignFallbacks(pool, ws.workspaceId, null);
    expect(await chitraBackup()).toBeNull();
    // The resend goes and fails too: now the SMS goes.
    await pool.query(`update message_retries set due_at = now() - interval '1 minute' where original_message_id = $1`, [ch.id]);
    await sendDueRetries(pool, ws.workspaceId, fakeSend);
    const retry = (await pool.query<{ id: string }>(`select id from messages where idempotency_key = $1`, [`retry:${ch.id}`])).rows[0]!;
    await limitFail(retry.id);
    await processCampaignFallbacks(pool, ws.workspaceId, null);
    expect(await chitraBackup()).toBe('queued');
  });

  it('retries a failed inbox reply once, inside the 24-hour window, and audit-logs it', async () => {
    await pool.query(
      `insert into inbound_messages (workspace_id, channel_account_id, contact_id, from_address, provider_message_id, message_type, body, intent, received_at)
       values ($1, $2, $3, '919876543210', $4, 'text', 'Is it in stock?', 'free_text', now() - interval '5 minutes')`,
      [ws.workspaceId, accountId, c.asha, `wamid.sr.${run}`],
    );
    const ins = async (code: string) =>
      (
        await pool.query<{ id: string }>(
          `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, pricing_category, rendered, error_code, failed_at)
           values ($1, 'whatsapp', $2, $3, '+919876543210', 'service', $4, 'failed', 'service', $5, $6, now()) returning id`,
          [ws.workspaceId, accountId, c.asha, `auto:agent:${randomUUID()}`, { kind: 'agent_reply', text: 'Yes, in stock!', by: owner.id }, code],
        )
      ).rows[0]!.id;
    const temp = await ins('provider_unavailable');
    const perm = await ins('131026');
    const states = await inboxRetryStates(pool, as(), c.asha!);
    expect(states[temp]).toMatchObject({ ok: true, reason: 'WhatsApp unavailable' });
    expect(states[perm]).toMatchObject({ ok: false, reason: 'Not on WhatsApp' });

    await expect(retryInboxMessage(pool, as(), perm)).rejects.toMatchObject({ code: 'not_allowed' });
    await expect(retryInboxMessage(pool, as('analyst'), temp)).rejects.toThrow();
    const r = await retryInboxMessage(pool, as('support'), temp);
    const m = await pool.query<{ status: string; idempotency_key: string; text: string; retry_of: string }>(
      `select status::text, idempotency_key, rendered->>'text' as text, rendered->>'retry_of' as retry_of from messages where id = $1`,
      [r.messageId],
    );
    expect(m.rows[0]).toEqual({ status: 'queued', idempotency_key: `auto:agent:retry:${temp}`, text: 'Yes, in stock!', retry_of: temp });
    expect((await pool.query(`select status::text from messages where id = $1`, [temp])).rows[0]).toEqual({ status: 'failed' }); // kept
    await expect(retryInboxMessage(pool, as(), temp)).rejects.toMatchObject({ code: 'not_allowed' }); // once
    expect((await inboxRetryStates(pool, as(), c.asha!))[temp]).toMatchObject({ ok: false });
    const audit = await pool.query(`select 1 from audit_logs where workspace_id = $1 and action = 'inbox.message_retried'`, [ws.workspaceId]);
    expect(audit.rowCount).toBe(1);

    // Outside the window a reply cannot be retried.
    await pool.query(`update inbound_messages set received_at = now() - interval '2 days' where workspace_id = $1`, [ws.workspaceId]);
    const late = await ins('provider_unavailable');
    expect((await inboxRetryStates(pool, as(), c.asha!))[late]).toMatchObject({ ok: false });
    await expect(retryInboxMessage(pool, as(), late)).rejects.toMatchObject({ code: 'not_allowed' });
  });

  it('turning the resend off cancels resends not yet sent', async () => {
    const id = await sendCampaign('Turn off later');
    await go(id);
    await limitFail((await msgOf(id, c.asha!)).id);
    await planMarketingLimitRetries(pool, ws.workspaceId);
    await saveCampaignRetrySettings(pool, as(), id, { autoRetryHours: 0, offerEndsAt: null });
    const r = await pool.query(`select status, skip_reason from message_retries where campaign_id = $1`, [id]);
    expect(r.rows).toEqual([{ status: 'skipped', skip_reason: 'off' }]);
    await changeCampaignState(pool, as(), id, 'cancel').catch(() => undefined);
  });

  it('G1: automatic resends, backups, resend to failed and promotional SMS leave out the holdout', async () => {
    const smsTpl = (await pool.query<{ id: string }>(`select id from sms_templates where workspace_id = $1 and name = 'Diwali SMS'`, [ws.workspaceId])).rows[0]!.id;
    const add = async (k: string, phone: string) => {
      c[k] = (await upsertContact(pool, hasher, as(), { firstName: k, phone, email: `${k}@example.com`, tags: ['g1'], source: 'manual' })).contactId;
      for (const channel of ['whatsapp', 'sms', 'email'] as const)
        await changeConsentManually(pool, as(), c[k]!, { channel, purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    };
    await add('held', '9876543220');
    await add('heldbad', '9811110000'); // not on WhatsApp: gets the SMS backup unless held out
    await add('free', '9876543221');
    const seg = (await createSegment(pool, as(), { name: 'G1', kind: 'dynamic', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'g1' }] } })).id;
    const id = await sendCampaign('Holdout resend', seg);
    await saveCampaignRetrySettings(pool, as(), id, { autoRetryHours: 24, offerEndsAt: null, fallbackSmsTemplateId: smsTpl });
    await go(id); // no holdout yet: all three were tried
    const held = await msgOf(id, c.held!);
    const free = await msgOf(id, c.free!);
    await limitFail(held.id);
    await limitFail(free.id);
    await planMarketingLimitRetries(pool, ws.workspaceId);

    // The brand turns on the account holdout; two of them land in it.
    const h = await saveHoldout(pool, as(), { scope: 'account', enabled: true, percent: 0 });
    await pool.query(
      `insert into holdout_assignments (workspace_id, holdout_id, contact_id, held_out, bucket, percent)
       select $1, $2, x, true, 0, 0 from unnest($3::uuid[]) x
       on conflict (workspace_id, holdout_id, contact_id) do update set held_out = true`,
      [ws.workspaceId, h.id, [c.held, c.heldbad]],
    );

    // Resend to failed counts them as left out.
    const counts = await resendToFailedCounts(pool, as(), id);
    expect(counts.excluded.find((x) => x.code === 'held_out')?.n).toBe(2); // held (limit) and heldbad (not on WhatsApp)
    expect(counts.included.reduce((n, x) => n + x.n, 0)).toBe(1); // only "free"

    // The automatic resend: held out → skipped; the other one goes.
    await pool.query(`update message_retries set due_at = now() - interval '1 minute' where campaign_id = $1`, [id]);
    sent.length = 0;
    await sendDueRetries(pool, ws.workspaceId, fakeSend);
    expect(sent.map((x) => x.to)).toEqual(['+919876543221']);
    const rs = await pool.query<{ status: string; skip_reason: string | null }>(`select status, skip_reason from message_retries where original_message_id = $1`, [held.id]);
    expect(rs.rows[0]).toEqual({ status: 'skipped', skip_reason: 'held_out' });

    // The SMS backup for the failed WhatsApp message is held out too.
    await processCampaignFallbacks(pool, ws.workspaceId, null);
    const fb = await pool.query<{ status: string; skip_reason: string | null }>(`select status, skip_reason from campaign_fallbacks where campaign_id = $1 and contact_id = $2`, [
      id, c.heldbad,
    ]);
    expect(fb.rows[0]).toEqual({ status: 'skipped', skip_reason: 'held_out' });
    expect((await campaignRetryStats(pool, as(), id))!.resend.skipped).toMatchObject({ held_out: 1 });

    // Promotional SMS anywhere (journey steps and their fallbacks) skip the holdout; others not.
    const promo = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      queueSms(db, ws.workspaceId, { contactId: c.held!, templateId: smsTpl, values: {}, key: `g1:${run}` }),
    );
    expect(promo).toEqual({ ok: false, reason: 'held_out' });
    const toFree = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      queueSms(db, ws.workspaceId, { contactId: c.free!, templateId: smsTpl, values: {}, key: `g1f:${run}` }),
    );
    expect(toFree.ok).toBe(true);

    // An inbox retry of a failed marketing template is refused for someone held out.
    const failed = (
      await pool.query<{ id: string }>(
        `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, template_id, idempotency_key, status, rendered, error_code, failed_at)
         values ($1, 'whatsapp', $2, $3, '+919876543220', 'marketing', $4, $5, 'failed', $6, 'provider_unavailable', now()) returning id`,
        [ws.workspaceId, accountId, c.held, templateId, `g1:inbox:${run}`, { kind: 'template', category: 'marketing', text: 'Diwali sale' }],
      )
    ).rows[0]!.id;
    await expect(retryInboxMessage(pool, as(), failed)).rejects.toMatchObject({ code: 'not_allowed', message: expect.stringContaining('holdout') });
    // …and the inbox says so up front instead of offering the retry button.
    const utility = (
      await pool.query<{ id: string }>(
        `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, rendered, error_code, failed_at)
         values ($1, 'whatsapp', $2, $3, '+919876543220', 'transactional', $4, 'failed', $5, 'provider_unavailable', now()) returning id`,
        [ws.workspaceId, accountId, c.held, `g1:inbox:u:${run}`, { kind: 'template', category: 'utility', template_name: 'order_update', components: [] }],
      )
    ).rows[0]!.id;
    const heldStates = await inboxRetryStates(pool, as(), c.held!);
    expect(heldStates[failed]).toMatchObject({ ok: false, why: 'Not retried: customer is in the holdout group' });
    // A utility (service) message to the same held-out customer can still be retried.
    expect(heldStates[utility]).toMatchObject({ ok: true, why: null });
    // Marketing email (campaign sends, backups, journeys) checks it at send time as well.
    const eg = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) => emailGate(db, c.held!, 'marketing'));
    expect(eg.reason).toBe('held_out');
    await saveHoldout(pool, as(), { scope: 'account', enabled: false, percent: 0 });
  });
});

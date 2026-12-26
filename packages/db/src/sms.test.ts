import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  IdentityHasher,
  addSandboxSms,
  addSandboxWhatsApp,
  advanceDueEnrollments,
  applySmsReports,
  changeConsentManually,
  claimSms,
  connectSms,
  createPool,
  createWorkspace,
  listSmsSenders,
  listSmsTemplates,
  processSmsEvents,
  queueSms,
  queueSmsFallbacks,
  recentSms,
  recordSmsResult,
  saveSmsTemplate,
  smsGate,
  testSmsTemplate,
  updateSmsSender,
  upsertContact,
  withRole,
  withWorkspace,
  workspacesWithPendingSmsReports,
  workspacesWithSmsWork,
  type JourneySender,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('sms against Postgres', () => {
  const pool = createPool(url ?? '');
  const keys = new LocalKeyProvider(randomBytes(32).toString('base64'));
  const vault = new CredentialVault(keys);
  const hasher = new IdentityHasher(keys);
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `sms-owner-${run}@example.test` };
  let ws: Membership;
  let sender = '';
  let orderTpl = '';
  let promoTpl = '';
  let buyer = '';
  let waAccount = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const sys = () => ({ workspaceId: ws.workspaceId, actorType: 'system' as const });
  const digits = String(Date.now()).slice(-4);
  const phone = (tail: string) => `+9198${digits}${tail.padStart(4, '0')}`;

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Chai Co', slug: `sms-${run}` });
    waAccount = (await addSandboxWhatsApp(pool, as())).id;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('connects senders with DLT details and checks headers', async () => {
    await expect(connectSms(pool, vault, as(), { provider: 'sms_msg91', key: 'k'.repeat(24), dltEntityId: '1201', header: 'CHAICO', promoHeader: '' })).rejects.toThrow();
    await expect(connectSms(pool, vault, as(), { provider: 'sms_msg91', key: 'k'.repeat(24), dltEntityId: '120116000000001234', header: 'chai', promoHeader: '' })).rejects.toThrow();
    await expect(connectSms(pool, vault, as('analyst'), { provider: 'sms_msg91', key: 'k'.repeat(24), dltEntityId: '120116000000001234', header: 'CHAICO', promoHeader: '' })).rejects.toThrow();
    const real = await connectSms(pool, vault, as(), { provider: 'sms_msg91', key: 'k'.repeat(24), dltEntityId: '120116000000001234', header: 'CHAICO', promoHeader: '' });
    const list = await listSmsSenders(pool, as());
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: real, provider: 'sms_msg91', header: 'CHAICO', promoHeader: null, dltEntityId: '120116000000001234' });
    expect(list[0]!.webhookKey).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect((await listSmsSenders(pool, as('marketer')))[0]!.webhookKey).toBeNull();
    await updateSmsSender(pool, as(), real, { dltEntityId: '120116000000001234', header: 'CHAICO', promoHeader: '600123' });
    expect((await listSmsSenders(pool, as()))[0]!.promoHeader).toBe('600123');
    // A real sender wins over a test one; with it off, the test sender is used.
    await pool.query(`update channel_accounts set status = 'disconnected' where id = $1`, [real]);
    sender = await addSandboxSms(pool, as());
    await expect(addSandboxSms(pool, as())).rejects.toThrow('already has');
    expect((await listSmsSenders(pool, as())).find((s) => s.id === sender)).toMatchObject({ provider: 'sms_sandbox', header: 'TESTSM', promoHeader: '100001' });
  });

  it('saves templates: tokens, DLT id, opt-out line for promotions', async () => {
    await expect(saveSmsTemplate(pool, as(), null, { name: 'Bad', purpose: 'transactional', body: 'Hi {#var#}', dltTemplateId: '' })).rejects.toThrow();
    await expect(saveSmsTemplate(pool, as(), null, { name: 'Bad', purpose: 'transactional', body: 'Hi {{nickname}}', dltTemplateId: '' })).rejects.toThrow();
    await expect(saveSmsTemplate(pool, as(), null, { name: 'Sale', purpose: 'marketing', body: 'Sale today at {{brand_name}}', dltTemplateId: '' })).rejects.toThrow(/stop|opt/i);
    orderTpl = await saveSmsTemplate(pool, as(), null, {
      name: 'Order shipped', purpose: 'transactional', body: 'Hi {{first_name}}, order {{order_name}} from {{brand_name}} is on its way: {{tracking_url}}', dltTemplateId: '',
    });
    await expect(saveSmsTemplate(pool, as(), null, { name: 'Order shipped', purpose: 'transactional', body: 'x', dltTemplateId: '' })).rejects.toThrow();
    promoTpl = await saveSmsTemplate(pool, as(), null, {
      name: 'Diwali sale', purpose: 'marketing', body: '{{brand_name}}: 20% off for {{first_name}} today. Reply STOP to opt out', dltTemplateId: '1207160000000000002',
    });
    const list = await listSmsTemplates(pool, as());
    expect(list.map((t) => t.name).sort()).toEqual(['Diwali sale', 'Order shipped']);
    expect(list.find((t) => t.id === orderTpl)).toMatchObject({ dltTemplateId: null, verifiedAt: null });
  });

  it('test send: needs a DLT id, then verifies the template when it goes out', async () => {
    await expect(testSmsTemplate(pool, as(), orderTpl, '9876543210')).rejects.toThrow(/DLT/);
    await saveSmsTemplate(pool, as(), orderTpl, {
      name: 'Order shipped', purpose: 'transactional', body: 'Hi {{first_name}}, order {{order_name}} from {{brand_name}} is on its way: {{tracking_url}}', dltTemplateId: '1207160000000000001',
    });
    await expect(testSmsTemplate(pool, as(), orderTpl, '+14155550100')).rejects.toThrow(/Indian/);
    const id = await testSmsTemplate(pool, as(), orderTpl, '98765 43210');
    expect(await workspacesWithSmsWork(pool, 1000)).toContain(ws.workspaceId);
    const jobs = await claimSms(pool, ws.workspaceId);
    const job = jobs.find((j) => j.id === id)!;
    expect(job).toMatchObject({ provider: 'sms_sandbox', to: '+919876543210', header: 'TESTSM', category: 'service_implicit', dltTemplateId: '1207160000000000001' });
    expect(job.text).toContain('Chai Co');
    expect(job.text).not.toContain('{{');
    await recordSmsResult(pool, ws.workspaceId, job, { ok: true, providerMessageId: `sbx${run}1`, delivered: 'delivered' });
    const t = (await listSmsTemplates(pool, as())).find((x) => x.id === orderTpl)!;
    expect(t.verifiedAt).toBeTruthy();
    expect(t.lastTestStatus).toBe('delivered');
    // Changing the text clears the check.
    await saveSmsTemplate(pool, as(), orderTpl, {
      name: 'Order shipped', purpose: 'transactional', body: 'Hi {{first_name}}, order {{order_name}} from {{brand_name}} has shipped: {{tracking_url}}', dltTemplateId: '1207160000000000001',
    });
    expect((await listSmsTemplates(pool, as())).find((x) => x.id === orderTpl)!.verifiedAt).toBeNull();
    const recent = await recentSms(pool, as());
    expect(recent[0]).toMatchObject({ id, status: 'delivered', test: true });
  });

  it('the gate: Indian mobile, a relationship for order updates, SMS consent for marketing', async () => {
    buyer = (await upsertContact(pool, hasher, as(), { phone: phone('01'), firstName: 'Asha', source: 'manual' })).contactId;
    const foreign = (await upsertContact(pool, hasher, as(), { phone: '+14155550123', firstName: 'Sam', source: 'manual' })).contactId;
    const gate = (id: string, p: 'transactional' | 'marketing') => withWorkspace(pool, sys(), (db) => smsGate(db, id, p));
    expect((await gate(foreign, 'transactional')).reason).toBe('not_indian_number');
    expect((await gate(buyer, 'transactional')).reason).toBe('no_consent');
    await pool.query(`insert into orders (workspace_id, external_id, contact_id, total, placed_at) values ($1, $2, $3, 499, now())`, [ws.workspaceId, `o-${run}`, buyer]).catch(async () => {
      await changeConsentManually(pool, as(), buyer, { channel: 'whatsapp', purpose: 'transactional', action: 'grant', note: 'Agreed at checkout' });
    });
    expect((await gate(buyer, 'transactional')).reason).toBeNull();
    expect((await gate(buyer, 'marketing')).reason).toBe('no_consent');
    await changeConsentManually(pool, as(), buyer, { channel: 'sms', purpose: 'marketing', action: 'grant', note: 'Signed up at the store' });
    expect((await gate(buyer, 'marketing')).reason).toBeNull();
    await changeConsentManually(pool, as(), buyer, { channel: 'sms', purpose: 'transactional', action: 'withdraw', note: 'Asked to stop' });
    expect((await gate(buyer, 'transactional')).reason).toBe('no_consent');
    await changeConsentManually(pool, as(), buyer, { channel: 'sms', purpose: 'transactional', action: 'grant', note: 'Asked again' });
  });

  it('queues with values, idempotent; promotions wait for 10:00–21:00 India time', async () => {
    const q = (key: string, templateId = orderTpl, values: Record<string, string | null> = { order_name: '#1042', tracking_url: 'https://t.co/x' }) =>
      withWorkspace(pool, sys(), (db) => queueSms(db, ws.workspaceId, { contactId: buyer, templateId, values, key }));
    const a = await q(`k1-${run}`);
    expect(a.ok).toBe(true);
    expect(await q(`k1-${run}`)).toEqual(a);
    expect(await q(`k2-${run}`, orderTpl, { order_name: null, tracking_url: 'https://t.co/x' })).toEqual({ ok: false, reason: 'missing_variable' });
    expect(await q(`k3-${run}`, orderTpl, { order_name: 'x'.repeat(40), tracking_url: 'https://t.co/x' })).toEqual({ ok: false, reason: 'variable_too_long' });
    const m = await pool.query(`select rendered, sms_segments, scheduled_at from messages where id = $1`, [a.ok ? a.messageId : '']);
    expect(m.rows[0].rendered).toMatchObject({ kind: 'sms', header: 'TESTSM', category: 'service_implicit' });
    expect(m.rows[0].rendered.text).toBe('Hi Asha, order #1042 from Chai Co has shipped: https://t.co/x');
    expect(m.rows[0].sms_segments).toBe(1);
    expect(m.rows[0].scheduled_at).toBeNull();

    const p = await q(`p1-${run}`, promoTpl, {});
    expect(p.ok).toBe(true);
    const pm = await pool.query(`select rendered->>'header' as header, scheduled_at from messages where id = $1`, [p.ok ? p.messageId : '']);
    expect(pm.rows[0].header).toBe('100001');
    const istHour = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' }).format(new Date()));
    if (istHour >= 10 && istHour < 21) expect(pm.rows[0].scheduled_at).toBeNull();
    else expect(new Date(pm.rows[0].scheduled_at).getTime()).toBeGreaterThan(Date.now());
  });

  it('sends, retries, fails; delivery reports and DND suppression', async () => {
    const jobs = await claimSms(pool, ws.workspaceId);
    const job = jobs.find((j) => j.text.includes('#1042'))!;
    expect(job).toBeTruthy();
    await recordSmsResult(pool, ws.workspaceId, job, { ok: false, error: 'rate_limited', retry: true });
    let row = await pool.query(`select status::text, scheduled_at from messages where id = $1`, [job.id]);
    expect(row.rows[0].status).toBe('queued');
    await pool.query(`update messages set scheduled_at = now() - interval '1 second' where id = $1`, [job.id]);
    const again = (await claimSms(pool, ws.workspaceId)).find((j) => j.id === job.id)!;
    await recordSmsResult(pool, ws.workspaceId, again, { ok: true, providerMessageId: `msg91-${run}` });
    row = await pool.query(`select status::text, pricing_category from messages where id = $1`, [job.id]);
    expect(row.rows[0]).toEqual({ status: 'sent', pricing_category: 'sms_trans' });

    // A report for another number is ignored; the right one marks it delivered.
    expect(await withWorkspace(pool, sys(), (db) => applySmsReports(db, ws.workspaceId, [{ providerMessageId: `msg91-${run}`, number: '919999999999', state: 'delivered', code: '1', occurredAt: new Date() }]))).toEqual({ applied: 0, unknown: 1 });
    const num = phone('01').slice(1);
    expect(await withWorkspace(pool, sys(), (db) => applySmsReports(db, ws.workspaceId, [{ providerMessageId: `msg91-${run}`, number: num, state: 'delivered', code: '1', occurredAt: new Date() }]))).toEqual({ applied: 1, unknown: 0 });

    // A DND report: failed, and the number is suppressed for promotions (not for order updates).
    const promo = await withWorkspace(pool, sys(), (db) => queueSms(db, ws.workspaceId, { contactId: buyer, templateId: promoTpl, values: {}, key: `p2-${run}` }));
    expect(promo.ok).toBe(true);
    await pool.query(`update messages set status = 'sent', provider_message_id = $2, scheduled_at = null where id = $1`, [promo.ok ? promo.messageId : '', `msg91-dnd-${run}`]);
    // Through the inbound queue, as the ingress stores it.
    await withRole(pool, 'app_ingress', async (db) => {
      const key = (await pool.query(`select sms_webhook_key from channel_accounts where id = $1`, [sender])).rows[0].sms_webhook_key;
      await db.query(`select * from app.ingest_inbound_event('sms_aggregator', $1, 'dlr', $2, true, '{}'::jsonb, $3::jsonb)`, [
        key, `dlr-${run}`, JSON.stringify({ provider: 'sms_sandbox', body: { id: `msg91-dnd-${run}`, number: num } }),
      ]);
    });
    expect(await workspacesWithPendingSmsReports(pool, 1000)).toContain(ws.workspaceId);
    const parse = (_p: string, body: unknown) => {
      const b = body as { id: string; number: string };
      return [{ providerMessageId: b.id, number: b.number, state: 'dnd' as const, code: '9', occurredAt: new Date() }];
    };
    expect(await processSmsEvents(pool, ws.workspaceId, parse)).toEqual({ processed: 1, failed: 0 });
    const pr = await pool.query(`select status::text, error_code from messages where id = $1`, [promo.ok ? promo.messageId : '']);
    expect(pr.rows[0]).toEqual({ status: 'failed', error_code: 'dnd' });
    const gate = (p: 'transactional' | 'marketing') => withWorkspace(pool, sys(), (db) => smsGate(db, buyer, p));
    expect((await gate('marketing')).reason).toBe('dnd');
    expect((await gate('transactional')).reason).toBeNull();
  });

  it('a failed WhatsApp message with an SMS fallback gets one SMS', async () => {
    const wa = await pool.query<{ id: string }>(
      `insert into messages (workspace_id, channel, channel_account_id, contact_id, to_address, purpose, idempotency_key, status, failed_at, error_code, rendered)
       values ($1, 'whatsapp', $6, $2, $3, 'transactional', $4, 'failed', now(), '131026', $5) returning id`,
      [ws.workspaceId, buyer, phone('01'), `wa-${run}`, { kind: 'template', sms_fallback: { template_id: orderTpl, values: { order_name: '#1043', tracking_url: 'https://t.co/y' } } }, waAccount],
    );
    expect(await workspacesWithSmsWork(pool, 1000)).toContain(ws.workspaceId);
    expect(await queueSmsFallbacks(pool, ws.workspaceId)).toEqual({ queued: 1, skipped: 0 });
    expect(await queueSmsFallbacks(pool, ws.workspaceId)).toEqual({ queued: 0, skipped: 0 });
    const sms = await pool.query(`select rendered from messages where channel = 'sms' and rendered->>'fallback_for' = $1`, [wa.rows[0]!.id]);
    expect(sms.rows).toHaveLength(1);
    expect(sms.rows[0].rendered.text).toContain('#1043');
    expect((await recentSms(pool, as())).some((r) => r.fallback)).toBe(true);
  });
  it('journeys: an SMS step, and the SMS backup of a WhatsApp step that cannot send', async () => {
    const def = {
      schema_version: '1.0',
      trigger: { type: 'order_created' },
      nodes: [
        { id: 'wa', type: 'send_whatsapp', config: { template_id: randomUUID(), sms_fallback_template_id: orderTpl } },
        { id: 'sms', type: 'send_sms', config: { sms_template_id: orderTpl } },
        { id: 'end', type: 'exit', config: {} },
      ],
      edges: [{ from: 'trigger', to: 'wa' }, { from: 'wa', to: 'sms' }, { from: 'sms', to: 'end' }],
    };
    const j = await pool.query<{ id: string }>(
      `insert into journeys (workspace_id, name, status, trigger_type) values ($1, 'Shipped', 'active', 'order_created') returning id`,
      [ws.workspaceId],
    );
    const v = await pool.query<{ id: string }>(
      `insert into journey_versions (workspace_id, journey_id, version, definition, checksum, published_at) values ($1, $2, 1, $3, 'x', now()) returning id`,
      [ws.workspaceId, j.rows[0]!.id, def],
    );
    await pool.query(`update journeys set active_version_id = $2 where id = $1`, [j.rows[0]!.id, v.rows[0]!.id]);
    await pool.query(
      `insert into journey_enrollments (workspace_id, journey_id, journey_version_id, contact_id, dedupe_key, current_node_id, context, next_run_at)
       values ($1, $2, $3, $4, 'sms-j', 'wa', $5, now())`,
      [ws.workspaceId, j.rows[0]!.id, v.rows[0]!.id, buyer, { order: { name: '#2001', total: '799.00' }, fulfillment: { tracking_url: 'https://t.co/z' } }],
    );
    const sender: JourneySender = {
      template: async () => ({ ok: false, errorKind: 'unknown' }),
      session: async () => ({ ok: false, errorKind: 'unknown' }),
    };
    for (let i = 0; i < 4; i++) await advanceDueEnrollments(pool, ws.workspaceId, sender);
    const steps = await pool.query<{ node_id: string; outcome: string }>(
      `select s.node_id, s.outcome from journey_step_runs s join journey_enrollments e on e.id = s.enrollment_id
        where e.journey_id = $1 order by s.started_at`,
      [j.rows[0]!.id],
    );
    expect(steps.rows.map((x) => `${x.node_id}:${x.outcome}`)).toEqual(['wa:skipped_template_not_approved+sms', 'sms:sent', 'end:done']);
    const sms = await pool.query<{ text: string; key: string }>(
      `select rendered->>'text' as text, idempotency_key as key from messages where channel = 'sms' and journey_id = $1 order by created_at`,
      [j.rows[0]!.id],
    );
    expect(sms.rows).toHaveLength(2);
    expect(sms.rows[0]!.key).toMatch(/^smsfb:jsr:/);
    expect(sms.rows[1]!.text).toBe('Hi Asha, order #2001 from Chai Co has shipped: https://t.co/z');
  });
});

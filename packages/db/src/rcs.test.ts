import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  IdentityHasher,
  addSandboxRcs,
  addSandboxSms,
  changeConsentManually,
  claimRcs,
  claimSms,
  connectRcs,
  createPool,
  createWorkspace,
  expiredRcs,
  listRcsAgents,
  listSmsTemplates,
  processRcsEvents,
  queueSms,
  queueSmsFallbacks,
  rcsAccountSecret,
  recordRcsResult,
  recordRcsRevoke,
  saveRcsCard,
  saveSmsTemplate,
  testRcsCard,
  upsertContact,
  withRole,
  withWorkspace,
  workspacesWithPendingRcsEvents,
  workspacesWithSmsWork,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('rcs against Postgres', () => {
  const pool = createPool(url ?? '');
  const keys = new LocalKeyProvider(randomBytes(32).toString('base64'));
  const vault = new CredentialVault(keys);
  const hasher = new IdentityHasher(keys);
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `rcs-owner-${run}@example.test` };
  let ws: Membership;
  let tpl = '';
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const sys = () => ({ workspaceId: ws.workspaceId, actorType: 'system' as const });
  const digits = String(Date.now()).slice(-4);
  const phone = (tail: string) => `+9197${digits}${tail.padStart(4, '0')}`;
  const card = {
    title: 'Order {{order_name}} is on its way',
    description: 'Hi {{first_name}}, it reaches you soon.',
    imageUrl: 'https://cdn.example/parcel.jpg',
    buttons: [{ kind: 'url', text: 'Track order', url: '{{tracking_url}}' }, { kind: 'reply', text: 'Talk to us' }],
  };
  const values = { order_name: '#77', tracking_url: 'https://t.example/77' };
  const msg = (id: string) =>
    withWorkspace(pool, sys(), async (db) => (await db.query<{ channel: string; status: string; error_code: string | null; rendered: Record<string, unknown> }>(
      `select channel::text, status::text, error_code, rendered from messages where id = $1`, [id])).rows[0]!);
  const contact = async (tail: string) => {
    const id = (await upsertContact(pool, hasher, as(), { phone: phone(tail), firstName: 'Asha', source: 'manual' })).contactId;
    await changeConsentManually(pool, as(), id, { channel: 'sms', purpose: 'transactional', action: 'grant', note: 'Agreed at checkout' });
    await changeConsentManually(pool, as(), id, { channel: 'sms', purpose: 'marketing', action: 'grant', note: 'Signed up at the store' });
    return id;
  };

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Rose Co', slug: `rcs-${run}` });
    await addSandboxSms(pool, as());
    tpl = await saveSmsTemplate(pool, as(), null, {
      name: 'Shipped', purpose: 'transactional', body: 'Hi {{first_name}}, order {{order_name}} is on its way: {{tracking_url}}', dltTemplateId: '1207160000000000001',
    });
  });
  afterAll(async () => {
    await pool.end();
  });

  it('connects agents and saves a card on an SMS template', async () => {
    await expect(connectRcs(pool, vault, as(), { agentId: 'not-an-agent', name: 'Rose', secret: '{}' })).rejects.toThrow('@rbm.goog');
    await expect(connectRcs(pool, vault, as('marketer'), { agentId: 'rose_agent@rbm.goog', name: 'Rose', secret: '{}' })).rejects.toThrow();
    const real = await connectRcs(pool, vault, as(), { agentId: 'Rose_Agent@rbm.goog', name: 'Rose Co', secret: '{"clientToken":"tok-12345678"}' });
    expect(await rcsAccountSecret(pool, vault, ws.workspaceId, real)).toContain('tok-12345678');
    const list = await listRcsAgents(pool, as());
    expect(list[0]).toMatchObject({ id: real, provider: 'rcs_google', agentId: 'rose_agent@rbm.goog' });
    expect(list[0]!.webhookKey).toMatch(/^[A-Za-z0-9_-]{24,}$/);
    expect((await listRcsAgents(pool, as('marketer')))[0]!.webhookKey).toBeNull();
    await pool.query(`update channel_accounts set status = 'disconnected' where id = $1`, [real]);
    await addSandboxRcs(pool, as());
    await expect(addSandboxRcs(pool, as())).rejects.toThrow('already has');

    await expect(saveRcsCard(pool, as(), tpl, { ...card, title: '' }, 300)).rejects.toThrow('title');
    await saveRcsCard(pool, as(), tpl, card, 10);
    const t = (await listSmsTemplates(pool, as())).find((x) => x.id === tpl)!;
    expect(t.rcsCard?.buttons).toHaveLength(2);
    expect(t.rcsWaitSeconds).toBe(60);
  });

  it('sends the card first and marks it delivered', async () => {
    const c = await contact('11');
    const q = await withWorkspace(pool, sys(), (db) => queueSms(db, ws.workspaceId, { contactId: c, templateId: tpl, values, key: `k1:${run}` }));
    if (!q.ok) throw new Error(q.reason);
    const m = await msg(q.messageId);
    expect(m.channel).toBe('rcs');
    expect((m.rendered.card as { title: string }).title).toBe('Order #77 is on its way');
    expect(JSON.stringify(m.rendered.body)).toContain('https://t.example/77');
    expect(await workspacesWithSmsWork(pool, 1000)).toContain(ws.workspaceId);
    // Idempotent on the key.
    const again = await withWorkspace(pool, sys(), (db) => queueSms(db, ws.workspaceId, { contactId: c, templateId: tpl, values, key: `k1:${run}` }));
    expect(again).toEqual({ ok: true, messageId: q.messageId });
    const jobs = await claimRcs(pool, ws.workspaceId);
    expect(jobs.map((j) => j.id)).toContain(q.messageId);
    await recordRcsResult(pool, ws.workspaceId, { id: q.messageId }, { kind: 'sent', delivered: true });
    expect(await msg(q.messageId)).toMatchObject({ status: 'delivered' });
    expect((await queueSmsFallbacks(pool, ws.workspaceId)).queued).toBe(0);
  });

  it('sends the SMS when the phone has no RCS, or the card is not delivered in time', async () => {
    const a = await contact('22');
    const qa = await withWorkspace(pool, sys(), (db) => queueSms(db, ws.workspaceId, { contactId: a, templateId: tpl, values, key: `k2:${run}` }));
    if (!qa.ok) throw new Error(qa.reason);
    await claimRcs(pool, ws.workspaceId);
    await recordRcsResult(pool, ws.workspaceId, { id: qa.messageId }, { kind: 'unreachable' });
    expect(await msg(qa.messageId)).toMatchObject({ status: 'failed', error_code: 'rcs_unreachable' });

    const b = await contact('33');
    const qb = await withWorkspace(pool, sys(), (db) => queueSms(db, ws.workspaceId, { contactId: b, templateId: tpl, values, key: `k3:${run}` }));
    if (!qb.ok) throw new Error(qb.reason);
    await claimRcs(pool, ws.workspaceId);
    await recordRcsResult(pool, ws.workspaceId, { id: qb.messageId }, { kind: 'sent' });
    expect((await expiredRcs(pool, ws.workspaceId)).map((j) => j.id)).not.toContain(qb.messageId);
    await pool.query(`update messages set rendered = rendered || '{"rcs_expires_at": "2020-01-01T00:00:00Z"}' where id = $1`, [qb.messageId]);
    const exp = await expiredRcs(pool, ws.workspaceId);
    expect(exp.map((j) => j.id)).toContain(qb.messageId);
    await recordRcsRevoke(pool, ws.workspaceId, qb.messageId, 'revoked');
    expect(await msg(qb.messageId)).toMatchObject({ status: 'failed', error_code: 'rcs_expired' });

    const fb = await queueSmsFallbacks(pool, ws.workspaceId);
    expect(fb.queued).toBe(2);
    const sms = await claimSms(pool, ws.workspaceId);
    const forA = sms.find((j) => j.to === phone('22'))!;
    expect(forA.text).toBe('Hi Asha, order #77 is on its way: https://t.example/77');
    expect(sms.some((j) => j.to === phone('33'))).toBe(true);
    expect((await msg(qa.messageId)).rendered.sms_fallback_done).toBeTruthy();
    // The fallback SMS is never upgraded to RCS again.
    expect((await msg(forA.id)).channel).toBe('sms');
  });

  it('sends a test card with sample values', async () => {
    const id = await testRcsCard(pool, as(), tpl, '98765 43210');
    const m = await msg(id);
    expect(m).toMatchObject({ channel: 'rcs', status: 'queued' });
    expect((m.rendered.card as { title: string }).title).toBe('Order #1042 is on its way');
    expect(m.rendered.sms_fallback).toBeUndefined();
  });

  it('applies webhook events: delivered/read, revoked, replies and STOP', async () => {
    const c = await contact('44');
    const q = await withWorkspace(pool, sys(), (db) => queueSms(db, ws.workspaceId, { contactId: c, templateId: tpl, values, key: `k4:${run}` }));
    if (!q.ok) throw new Error(q.reason);
    await claimRcs(pool, ws.workspaceId);
    await recordRcsResult(pool, ws.workspaceId, { id: q.messageId }, { kind: 'sent' });
    const agent = (await listRcsAgents(pool, as())).find((a) => a.provider === 'rcs_sandbox')!;
    const real = await withWorkspace(pool, sys(), async (db) =>
      (await db.query<{ id: string; rcs_webhook_key: string }>(`select id, rcs_webhook_key from channel_accounts where provider = 'rcs_google'`)).rows[0]!);
    let n = 0;
    const ingest = (key: string, provider: string, payload: Record<string, unknown>, sign?: string) =>
      withRole(pool, 'app_ingress', async (db) => {
        const data = Buffer.from(JSON.stringify(payload));
        const signature = sign ? createHmac('sha512', sign).update(data).digest('base64') : null;
        await db.query(`select * from app.ingest_inbound_event('google_rbm', $1, 'rbm', $2, true, '{}'::jsonb, $3::jsonb)`, [
          key, `rbm:${run}:${n++}`, JSON.stringify({ provider, key, data: data.toString('base64'), signature }),
        ]);
      });
    const base = { agentId: agent.agentId, senderPhoneNumber: phone('44') };
    await ingest(agent.webhookKey!, 'rcs_sandbox', { ...base, eventType: 'DELIVERED', eventId: 'e1', messageId: q.messageId });
    await ingest(agent.webhookKey!, 'rcs_sandbox', { ...base, eventType: 'READ', eventId: 'e2', messageId: q.messageId });
    await ingest(agent.webhookKey!, 'rcs_sandbox', { ...base, messageId: 'u1', suggestionResponse: { postbackData: 'nudgely:1:talk_to_us', text: 'Talk to us' } });
    await ingest(agent.webhookKey!, 'rcs_sandbox', { ...base, messageId: 'u2', text: 'STOP' });
    // A Google agent's events need the right signature.
    await ingest(real.rcs_webhook_key, 'rcs_google', { agentId: 'rose_agent@rbm.goog', eventType: 'DELIVERED', messageId: 'x' }, 'wrong-token');
    expect(await workspacesWithPendingRcsEvents(pool, 1000)).toContain(ws.workspaceId);
    const verify = async (accountId: string, data: Buffer, sig: string | null) =>
      accountId === real.id && sig === createHmac('sha512', 'tok-12345678').update(data).digest('base64');
    const r = await processRcsEvents(pool, ws.workspaceId, verify);
    expect(r).toEqual({ processed: 4, rejected: 1, failed: 0 });
    expect(await msg(q.messageId)).toMatchObject({ status: 'read' });
    const ev = await withWorkspace(pool, sys(), async (db) =>
      (await db.query<{ event_type: string }>(`select event_type::text from message_events where message_id = $1 order by occurred_at, event_type`, [q.messageId])).rows.map((x) => x.event_type));
    expect(ev).toEqual(expect.arrayContaining(['sent', 'delivered', 'read', 'clicked']));
    const consent = await withWorkspace(pool, sys(), async (db) =>
      (await db.query<{ status: string }>(`select status::text from consents where contact_id = $1 and channel = 'sms' and purpose = 'marketing'`, [c])).rows[0]!.status);
    expect(consent).toBe('withdrawn');

    // The messaging app's Unsubscribe button is an opt-out too, with no click credited.
    const c2 = await contact('45');
    const q2 = await withWorkspace(pool, sys(), (db) => queueSms(db, ws.workspaceId, { contactId: c2, templateId: tpl, values, key: `k5:${run}` }));
    if (!q2.ok) throw new Error(q2.reason);
    await claimRcs(pool, ws.workspaceId);
    await recordRcsResult(pool, ws.workspaceId, { id: q2.messageId }, { kind: 'sent' });
    await ingest(agent.webhookKey!, 'rcs_sandbox', { agentId: agent.agentId, senderPhoneNumber: phone('45'), eventType: 'UNSUBSCRIBE', eventId: 'e-unsub', messageId: q2.messageId });
    expect(await processRcsEvents(pool, ws.workspaceId, verify)).toMatchObject({ processed: 1, failed: 0 });
    const after = await withWorkspace(pool, sys(), async (db) => ({
      consent: (await db.query<{ status: string }>(`select status::text from consents where contact_id = $1 and channel = 'sms' and purpose = 'marketing'`, [c2])).rows[0]!.status,
      clicks: (await db.query(`select 1 from message_events where message_id = $1 and event_type = 'clicked'`, [q2.messageId])).rowCount,
    }));
    expect(after).toEqual({ consent: 'withdrawn', clicks: 0 });
  });
});

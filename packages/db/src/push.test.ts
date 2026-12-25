import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  PushError,
  addSandboxWhatsApp,
  assignConversation,
  createPool,
  createWorkspace,
  getPushSettings,
  processInboundMessage,
  removePushSubscription,
  runPushWork,
  savePushPrefs,
  savePushSubscription,
  sendAgentReply,
  setInboxAvailability,
  upsertContact,
  workspacesWithPushWork,
  type Membership,
  type PushTarget,
} from './index';
import { DEFAULT_PUSH_PREFS, type PushPayload } from '@nudgely/core';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('Push notifications against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `pn-owner-${run}@example.test` };
  const priya = { id: randomUUID(), email: `pn-a-${run}@example.test`, name: 'Priya' };
  const kabir = { id: randomUUID(), email: `pn-b-${run}@example.test`, name: 'Kabir' };
  const analyst = { id: randomUUID(), email: `pn-an-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  const tail = String(Date.now()).slice(-7);
  const phones = [`+91971${tail}`, `+91972${tail}`];
  const ids: string[] = [];
  const as = (u: { id: string }, role: Membership['role']) => ({ workspaceId: ws.workspaceId, userId: u.id, role });
  const own = () => as(owner, 'owner');
  const inbound = (from: string, text: string) =>
    processInboundMessage(pool, ws.workspaceId, { channelAccountId: accountId, providerMessageId: `wamid.${randomUUID()}`, from, type: 'text', text, receivedAt: new Date() });
  const sub = (n: string) => {
    const e = createECDH('prime256v1');
    e.generateKeys();
    return { endpoint: `https://fcm.googleapis.com/fcm/send/${n}-${run}`, p256dh: e.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url'), userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/131.0 Mobile Safari/537.36' };
  };
  const sent: { t: PushTarget; p: PushPayload }[] = [];
  let status = 201;
  const work = () => runPushWork(pool, ws.workspaceId, async (t, p) => {
    sent.push({ t, p });
    return { status };
  });
  const due = () => pool.query(`update push_events set run_after = now() where workspace_id = $1 and done_at is null`, [ws.workspaceId]);

  beforeAll(async () => {
    await pool.query('insert into users (id, email, name) values ($1, $2, null), ($3, $4, $5), ($6, $7, $8), ($9, $10, null)', [
      owner.id, owner.email, priya.id, priya.email, priya.name, kabir.id, kabir.email, kabir.name, analyst.id, analyst.email,
    ]);
    ws = await createWorkspace(pool, owner.id, { name: 'Push Co', slug: `pn-${run}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'support'), ($1, $3, 'support'), ($1, $4, 'analyst')`, [
      ws.workspaceId, priya.id, kabir.id, analyst.id,
    ]);
    accountId = (await addSandboxWhatsApp(pool, own())).id;
    for (const [i, p] of phones.entries()) ids.push((await upsertContact(pool, hasher, own(), { firstName: ['Asha', 'Ravi'][i]!, phone: p, source: 'manual' })).contactId);
  });
  afterAll(async () => {
    await pool.end();
  });

  it('queues nothing until someone turns notifications on', async () => {
    await inbound(phones[0]!, 'Hello?');
    const n = await pool.query(`select count(*)::int as n from push_events where workspace_id = $1`, [ws.workspaceId]);
    expect(n.rows[0].n).toBe(0);
  });

  it('keeps devices per member, refuses unknown push services and analysts', async () => {
    await expect(savePushSubscription(pool, as(priya, 'support'), { ...sub('x'), endpoint: 'https://evil.example/push' })).rejects.toBeInstanceOf(PushError);
    await expect(savePushSubscription(pool, as(analyst, 'analyst'), sub('an'))).rejects.toThrow();
    await savePushSubscription(pool, as(priya, 'support'), sub('priya'));
    await savePushSubscription(pool, as(priya, 'support'), sub('priya')); // same browser again: one row
    await savePushSubscription(pool, as(kabir, 'support'), sub('kabir'));
    const s = await getPushSettings(pool, as(priya, 'support'));
    expect(s.devices).toHaveLength(1);
    expect(s.devices[0]).toMatchObject({ device: 'Chrome on Android' });
    expect(s.prefs).toEqual(DEFAULT_PUSH_PREFS);
    // Kabir cannot see or remove Priya's device.
    expect((await getPushSettings(pool, as(kabir, 'support'))).devices.map((d) => d.endpoint)).toEqual([sub('kabir').endpoint.replace(/-.*/, '') + `-${run}`]);
    expect(await removePushSubscription(pool, as(kabir, 'support'), { id: s.devices[0]!.id })).toBe(false);
  });

  it('pings available teammates about unassigned chats, once per burst, with no message text', async () => {
    await inbound(phones[0]!, 'Is the kurta back in stock?');
    await inbound(phones[0]!, 'Size M please');
    expect(await workspacesWithPushWork(pool, 1000)).toContain(ws.workspaceId);
    const r = await work();
    expect(r).toMatchObject({ events: 2, notified: 2, sent: 2 });
    expect(sent.map((x) => x.p.body).sort()).toEqual(['2 new messages · nobody has this chat yet', '2 new messages · nobody has this chat yet']);
    expect(sent[0]!.p).toMatchObject({ title: 'Asha · Push Co', url: `/w/pn-${run}/inbox?c=${ids[0]}`, tag: `chat-${ids[0]}` });
    expect(JSON.stringify(sent)).not.toContain('kurta');
    // A third message within 30 s stays quiet.
    sent.length = 0;
    await inbound(phones[0]!, 'Hello??');
    expect((await work()).notified).toBe(0);
  });

  it('follows ownership, availability and preview prefs; skips answered chats', async () => {
    sent.length = 0;
    await assignConversation(pool, own(), ids[1]!, kabir.id);
    await setInboxAvailability(pool, as(kabir, 'support'), false);
    await savePushPrefs(pool, as(kabir, 'support'), { ...DEFAULT_PUSH_PREFS, showPreview: true });
    await work(); // the assignment push
    expect(sent.map((x) => [x.t.endpoint.includes('kabir'), x.p.body])).toEqual([[true, 'A teammate assigned you the chat with Ravi']]);
    sent.length = 0;
    await pool.query(`delete from push_marks where workspace_id = $1`, [ws.workspaceId]);
    await inbound(phones[1]!, 'Can I change my address?');
    await work();
    // Kabir owns it (even while away) and sees the text; Priya does not (owned by someone else).
    expect(sent.map((x) => [x.t.endpoint.includes('kabir'), x.p.body])).toEqual([[true, 'Can I change my address?']]);
    // Answered from the desktop before the worker ran: no ping.
    sent.length = 0;
    await pool.query(`delete from push_marks where workspace_id = $1`, [ws.workspaceId]);
    await inbound(phones[1]!, 'Thanks!');
    await sendAgentReply(pool, as(kabir, 'support'), ids[1]!, 'You are welcome!');
    await due();
    const r = await work();
    expect(r.notified).toBe(0);
    expect((await pool.query(`select outcome from push_events where workspace_id = $1 order by created_at desc limit 1`, [ws.workspaceId])).rows[0].outcome).toBe('answered');
  });

  it('drops devices the push service says are gone', async () => {
    sent.length = 0;
    status = 410;
    await pool.query(`delete from push_marks where workspace_id = $1`, [ws.workspaceId]);
    await inbound(phones[0]!, 'Anyone there?');
    const r = await work();
    expect(r.removed).toBeGreaterThan(0);
    expect((await getPushSettings(pool, as(priya, 'support'))).devices).toHaveLength(0);
  });
});

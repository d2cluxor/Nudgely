import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  MobileError,
  addSandboxWhatsApp,
  assignConversation,
  authenticateMobile,
  createMobilePairing,
  createPool,
  createWorkspace,
  listMobileSessions,
  mobileBrands,
  mobileChat,
  mobileConversations,
  mobileHome,
  mobilePushOn,
  processInboundMessage,
  redeemMobilePairing,
  revokeMobileSession,
  runPushWork,
  savePushPrefs,
  sendAgentReply,
  setMobilePush,
  upsertContact,
  type Membership,
  type PushTarget,
} from './index';
import { DEFAULT_PUSH_PREFS } from '@nudgely/core';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('Phone app against Postgres', () => {
  const pool = createPool(url ?? '');
  const pepper = randomBytes(32);
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `mb-owner-${run}@example.test` };
  const neha = { id: randomUUID(), email: `mb-neha-${run}@example.test` };
  const outsider = { id: randomUUID(), email: `mb-out-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  let contactId = '';
  const phone = `+91973${String(Date.now()).slice(-7)}`;
  const as = (u: { id: string }, role: Membership['role']) => ({ workspaceId: ws.workspaceId, userId: u.id, role });
  const pair = async (u: { id: string }, device = 'Pixel 8') => {
    const { code } = await createMobilePairing(pool, pepper, u.id);
    return redeemMobilePairing(pool, pepper, { code: `${code.slice(0, 4)}-${code.slice(4).toLowerCase()}`, device, platform: 'android', appVersion: '1.0.0' });
  };

  beforeAll(async () => {
    await pool.query('insert into users (id, email, name, email_verified) values ($1, $2, null, true), ($3, $4, $5, true), ($6, $7, null, true)', [
      owner.id, owner.email, neha.id, neha.email, 'Neha', outsider.id, outsider.email,
    ]);
    ws = await createWorkspace(pool, owner.id, { name: 'Mobile Co', slug: `mb-${run}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'support')`, [ws.workspaceId, neha.id]);
    accountId = (await addSandboxWhatsApp(pool, as(owner, 'owner'))).id;
    contactId = (await upsertContact(pool, hasher, as(owner, 'owner'), { firstName: 'Asha', phone, source: 'manual' })).contactId;
    await processInboundMessage(pool, ws.workspaceId, { channelAccountId: accountId, providerMessageId: `wamid.${randomUUID()}`, from: phone, type: 'text', text: 'Where is my order?', receivedAt: new Date() });
  });
  afterAll(async () => {
    await pool.end();
  });

  it('pairs once with a code, then signs in with the token', async () => {
    const { code } = await createMobilePairing(pool, pepper, neha.id);
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    const { token, principal } = await redeemMobilePairing(pool, pepper, { code, device: 'iPhone 15\n<b>', platform: 'ios' });
    expect(token).toMatch(/^nmt_[A-Za-z0-9_-]{43}$/);
    expect(principal.userId).toBe(neha.id);
    expect(principal.device).toBe('iPhone 15 <b>');
    // Used codes, wrong codes and expired codes do not work.
    await expect(redeemMobilePairing(pool, pepper, { code, device: 'x' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(redeemMobilePairing(pool, pepper, { code: 'ABCD-EFGH' })).rejects.toBeInstanceOf(MobileError);
    const old = await createMobilePairing(pool, pepper, neha.id);
    await pool.query(`update mobile_pairings set expires_at = now() - interval '1 second' where user_id = $1 and used_at is null`, [neha.id]);
    await expect(redeemMobilePairing(pool, pepper, { code: old.code })).rejects.toMatchObject({ code: 'invalid' });

    const p = await authenticateMobile(pool, pepper, `Bearer ${token}`);
    expect(p).toMatchObject({ userId: neha.id, sessionId: principal.sessionId });
    await expect(authenticateMobile(pool, pepper, `Bearer nmt_${'x'.repeat(43)}`)).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(authenticateMobile(pool, randomBytes(32), `Bearer ${token}`)).rejects.toMatchObject({ code: 'unauthorized' });
    expect((await listMobileSessions(pool, neha.id)).map((s) => s.device)).toContain('iPhone 15 <b>');
    // Someone else cannot see or sign out Neha's phone.
    expect(await listMobileSessions(pool, outsider.id)).toEqual([]);
    expect(await revokeMobileSession(pool, outsider.id, principal.sessionId)).toBe(false);
    expect(await revokeMobileSession(pool, neha.id, principal.sessionId)).toBe(true);
    await expect(authenticateMobile(pool, pepper, `Bearer ${token}`)).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('blocks an address after 10 wrong codes', async () => {
    const ip = `10.9.${run.length}.${Date.now() % 250}`;
    for (let i = 0; i < 10; i++)
      await expect(redeemMobilePairing(pool, pepper, { code: 'ZZZZ-ZZZ' + (i % 10) }, ip)).rejects.toMatchObject({ code: 'invalid' });
    const { code } = await createMobilePairing(pool, pepper, outsider.id);
    await expect(redeemMobilePairing(pool, pepper, { code }, ip)).rejects.toMatchObject({ code: 'rate_limited' });
    // Another address is not affected, and the code was not used up.
    await expect(redeemMobilePairing(pool, pepper, { code }, '10.200.0.1')).resolves.toMatchObject({ principal: { userId: outsider.id } });
  });

  it('expires idle phones and keeps at most 10 per person', async () => {
    const a = await pair(owner, 'Old phone');
    await pool.query(`update mobile_sessions set expires_at = now() - interval '1 minute' where id = $1`, [a.principal.sessionId]);
    await expect(authenticateMobile(pool, pepper, `Bearer ${a.token}`)).rejects.toMatchObject({ code: 'unauthorized' });
    for (let i = 0; i < 11; i++) await pair(owner, `Phone ${i}`);
    const left = await listMobileSessions(pool, owner.id);
    expect(left).toHaveLength(10);
    expect(left.map((s) => s.device)).not.toContain('Phone 0');
  });

  it('shows the brand screens with the member’s role', async () => {
    const brands = await mobileBrands(pool, neha.id);
    expect(brands.map((b) => b.slug)).toEqual([ws.slug]);
    expect(await mobileBrands(pool, outsider.id)).toEqual([]);
    const actor = as(neha, 'support');
    await assignConversation(pool, as(owner, 'owner'), contactId, neha.id);
    const home = await mobileHome(pool, actor);
    expect(home.brand.slug).toBe(ws.slug);
    expect(home.counts.mine).toBe(1);
    expect(home.today.received).toBeGreaterThanOrEqual(1);
    const mine = await mobileConversations(pool, actor, 'mine');
    expect(mine.map((c) => c.contactId)).toEqual([contactId]);
    expect(mine[0]!.lastText).toBe('Where is my order?');
    await sendAgentReply(pool, actor, contactId, 'It ships today.');
    const chat = await mobileChat(pool, actor, contactId);
    expect(chat.window.open).toBe(true);
    expect(chat.assignee?.userId).toBe(neha.id);
    expect(chat.canReply).toBe(true);
    const kinds = chat.messages.map((m) => [m.kind, m.kind === 'note' || m.kind === 'event' ? m.text : m.text]);
    expect(kinds).toEqual([
      ['in', 'Where is my order?'],
      ['out', 'It ships today.'],
    ]);
    await expect(mobileChat(pool, actor, randomUUID())).rejects.toMatchObject({ code: 'not_found' });
  });

  it('registers the phone for notifications and the worker sends to it', async () => {
    const { principal } = await pair(neha, 'Galaxy S24');
    const actor = as(neha, 'support');
    await expect(setMobilePush(pool, actor, principal.sessionId, 'https://fcm.googleapis.com/x')).rejects.toMatchObject({ code: 'invalid' });
    await setMobilePush(pool, actor, principal.sessionId, 'ExponentPushToken[abcdefghijklmnopqrstuv]');
    expect(await mobilePushOn(pool, actor, principal.sessionId)).toBe(true);
    await savePushPrefs(pool, actor, { ...DEFAULT_PUSH_PREFS, mine: true });
    await processInboundMessage(pool, ws.workspaceId, { channelAccountId: accountId, providerMessageId: `wamid.${randomUUID()}`, from: phone, type: 'text', text: 'Thanks!', receivedAt: new Date() });
    await pool.query(`update push_events set run_after = now() where workspace_id = $1 and done_at is null`, [ws.workspaceId]);
    await pool.query(`delete from push_marks where workspace_id = $1`, [ws.workspaceId]);
    const sent: PushTarget[] = [];
    await runPushWork(pool, ws.workspaceId, async (t) => {
      sent.push(t);
      return { status: 410 };
    });
    expect(sent.map((t) => [t.kind, t.endpoint])).toEqual([['expo', 'ExponentPushToken[abcdefghijklmnopqrstuv]']]);
    // The push service said the app was uninstalled: the registration is gone.
    expect(await mobilePushOn(pool, actor, principal.sessionId)).toBe(false);
    // Someone else signs in on the same phone: the token moves to their session only.
    await setMobilePush(pool, actor, principal.sessionId, 'ExponentPushToken[abcdefghijklmnopqrstuv]');
    const other = await pair(owner, 'Galaxy S24');
    await setMobilePush(pool, as(owner, 'owner'), other.principal.sessionId, 'ExponentPushToken[abcdefghijklmnopqrstuv]');
    expect(await mobilePushOn(pool, actor, principal.sessionId)).toBe(false);
    expect(await mobilePushOn(pool, as(owner, 'owner'), other.principal.sessionId)).toBe(true);
    // Signing the phone out removes its registrations too.
    await setMobilePush(pool, actor, principal.sessionId, 'ExponentPushToken[abcdefghijklmnopqrstuv]');
    await revokeMobileSession(pool, neha.id, principal.sessionId);
    const n = await pool.query(`select count(*)::int as n from push_subscriptions where mobile_session_id = $1`, [principal.sessionId]);
    expect(n.rows[0].n).toBe(0);
  });
});

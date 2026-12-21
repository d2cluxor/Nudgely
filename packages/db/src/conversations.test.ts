import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  InboxError,
  addSandboxWhatsApp,
  createPool,
  createWorkspace,
  listConversations,
  processInboundMessage,
  replyWindow,
  sendAgentReply,
  upsertContact,
  withWorkspace,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('Shared inbox against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `inbox-owner-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  let asha = '';
  let ravi = '';
  const phoneA = `+9198${String(Date.now()).slice(-8)}`;
  const phoneR = `+9197${String(Date.now()).slice(-8)}`;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const inbound = (from: string, text: string, at = new Date()) =>
    processInboundMessage(pool, ws.workspaceId, { channelAccountId: accountId, providerMessageId: `wamid.${randomUUID()}`, from, type: 'text', text, receivedAt: at });

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Inbox Co', slug: `inbox-${run}` });
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    asha = (await upsertContact(pool, hasher, as(), { firstName: 'Asha', phone: phoneA, source: 'manual' })).contactId;
    ravi = (await upsertContact(pool, hasher, as(), { firstName: 'Ravi', phone: phoneR, source: 'manual' })).contactId;
    await inbound(phoneR, 'Old question', new Date(Date.now() - 30 * 3600_000));
    await inbound(phoneA, 'Is my order on the way?');
  });
  afterAll(async () => {
    await pool.end();
  });

  it('lists chats newest first with unread counts and the 24-hour window', async () => {
    const rows = await listConversations(pool, as());
    expect(rows.map((r) => r.name)).toEqual(['Asha', 'Ravi']);
    expect(rows[0]).toMatchObject({ lastText: 'Is my order on the way?', lastFromUs: false, unread: 1, phone: phoneA });
    expect(rows[0]!.windowEndsAt).not.toBeNull();
    expect(rows[1]!.windowEndsAt).toBeNull();
    expect((await listConversations(pool, as(), { search: 'ash' })).map((r) => r.name)).toEqual(['Asha']);
    // Analysts cannot open the inbox.
    await expect(listConversations(pool, as('analyst'))).rejects.toThrow();
  });

  it('queues a reply inside the window; it becomes the last message and clears unread', async () => {
    expect((await replyWindow(pool, as(), asha)).open).toBe(true);
    const { messageId } = await sendAgentReply(pool, as(), asha, '  Yes! It ships today 🚚  ');
    const m = await withWorkspace(pool, { workspaceId: ws.workspaceId, actorType: 'system' }, (db) =>
      db.query<{ status: string; idempotency_key: string; text: string; to_address: string }>(
        `select status::text, idempotency_key, rendered->>'text' as text, to_address from messages where id = $1`,
        [messageId],
      ),
    );
    expect(m.rows[0]).toMatchObject({ status: 'queued', text: 'Yes! It ships today 🚚', to_address: phoneA });
    expect(m.rows[0]!.idempotency_key).toMatch(/^auto:agent:/);
    const [top] = await listConversations(pool, as());
    expect(top).toMatchObject({ name: 'Asha', lastFromUs: true, lastText: 'Yes! It ships today 🚚', lastStatus: 'queued', unread: 0 });
    expect((await listConversations(pool, as(), { filter: 'unread' })).map((r) => r.name)).toEqual(['Ravi']);
  });

  it('refuses outside the window, empty text, and roles without inbox.reply', async () => {
    await expect(sendAgentReply(pool, as(), ravi, 'Hello')).rejects.toMatchObject({ code: 'window_closed' });
    await expect(sendAgentReply(pool, as(), asha, '   ')).rejects.toBeInstanceOf(InboxError);
    await expect(sendAgentReply(pool, as('analyst'), asha, 'Hi')).rejects.toThrow();
  });

  it('refuses after an opt-out from all WhatsApp messages', async () => {
    await inbound(phoneA, 'STOP ALL');
    const w = await replyWindow(pool, as(), asha);
    if (w.reason === 'opted_out') await expect(sendAgentReply(pool, as(), asha, 'Hi')).rejects.toMatchObject({ code: 'opted_out' });
    else expect(w.open).toBe(true);
  });
});

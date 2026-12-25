import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { parseInteractive } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ChatMenuError,
  IdentityHasher,
  addSandboxWhatsApp,
  advanceDueEnrollments,
  contactTimeline,
  createPool,
  createWorkspace,
  getChatMenu,
  processInboundMessage,
  saveAiSettings,
  saveChatMenu,
  sendChatMenu,
  upsertContact,
  type Membership,
} from './index';
import { DEFAULT_AI_SETTINGS } from '@nudgely/core';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('chat menu against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `menu-owner-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  let contactId = '';
  const phone = `+9197${String(Date.now()).slice(-8)}`;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const inbound = (m: { type?: string; text?: string; payload?: string }) =>
    processInboundMessage(pool, ws.workspaceId, {
      channelAccountId: accountId, providerMessageId: `wamid.${randomUUID()}`, from: phone,
      type: m.type ?? 'text', text: m.text ?? null, payload: m.payload ?? null, receivedAt: new Date(),
    });
  const queued = async () =>
    (
      await pool.query<{ kind: string; text: string; interactive: unknown; key: string }>(
        `select rendered->>'kind' as kind, rendered->>'text' as text, rendered->'interactive' as interactive, idempotency_key as key
           from messages where workspace_id = $1 and status = 'queued' order by created_at`,
        [ws.workspaceId],
      )
    ).rows;

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Asha Organics', slug: `menu-${run}` });
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    contactId = (await upsertContact(pool, hasher, as(), { firstName: 'Asha', phone, source: 'manual' })).contactId;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('is off by default, and refuses bad settings', async () => {
    expect((await getChatMenu(pool, as())).enabled).toBe(false);
    const r = await inbound({ text: 'hi' });
    expect(r.menu).toBeNull();
    await expect(saveChatMenu(pool, as(), { enabled: true, items: [{ id: 'shop', title: 'Shop now', action: 'reply' }] })).rejects.toBeInstanceOf(ChatMenuError);
    await expect(saveChatMenu(pool, as('marketer'), { enabled: true })).rejects.toThrow();
  });

  it('opens on "hi" (before the AI assistant) and answers choices', async () => {
    await saveAiSettings(pool, as(), { ...DEFAULT_AI_SETTINGS, enabled: true });
    await saveChatMenu(pool, as(), {
      enabled: true,
      items: [
        { id: 'track', title: 'Track my order', action: 'track_order' },
        { id: 'returns', title: 'Returns', action: 'returns' },
        { id: 'shop', title: 'Shop now', action: 'reply', reply: 'Browse our bestsellers: https://asha.example/best' },
        { id: 'human', title: 'Talk to a person', action: 'human' },
      ],
    });
    await pool.query(`update messages set status = 'cancelled' where workspace_id = $1 and status = 'queued'`, [ws.workspaceId]);

    const hi = await inbound({ text: 'Hi!' });
    expect(hi).toMatchObject({ menu: { kind: 'menu_sent' }, aiQueued: false });
    let q = await queued();
    expect(q).toHaveLength(1);
    const menu = parseInteractive(q[0]!.interactive);
    expect(menu?.kind).toBe('list');
    expect(menu && 'header' in menu ? menu.header : null).toBe('Asha Organics');
    expect(q[0]!.text).toContain('• Track my order');

    expect((await inbound({ type: 'interactive', text: 'Track my order', payload: 'menu:track' })).menu).toEqual({ kind: 'answered', action: 'track_order' });
    expect((await inbound({ type: 'interactive', text: 'Shop now', payload: 'menu:shop' })).menu).toEqual({ kind: 'answered', action: 'reply' });
    expect((await inbound({ type: 'interactive', text: 'Talk to a person', payload: 'menu:human' })).menu).toEqual({ kind: 'answered', action: 'human' });
    q = await queued();
    expect(q.map((x) => x.text)).toEqual([
      expect.any(String),
      expect.stringMatching(/could not find an order/),
      'Browse our bestsellers: https://asha.example/best',
      expect.stringMatching(/team will reply/),
    ]);
    const st = await pool.query(`select handoff_reason, paused_until > now() as paused from ai_chat_state where contact_id = $1`, [contactId]);
    expect(st.rows[0]).toEqual({ handoff_reason: 'asked for a person (chat menu)', paused: true });

    // Ordinary questions still go on to journeys and the AI.
    const other = await inbound({ text: 'hi, is this in stock?' });
    expect(other.menu).toBeNull();
  });

  it('sends the menu as an interactive message, and from the inbox', async () => {
    const sent: Array<{ text: string; interactive?: unknown }> = [];
    const r = await advanceDueEnrollments(pool, ws.workspaceId, {
      template: () => Promise.reject(new Error('no templates')),
      session: async (_p, req) => {
        sent.push({ text: req.text, interactive: req.interactive });
        return { ok: true, providerMessageId: `wamid.${req.messageId}`, pricingCategory: 'service' };
      },
    });
    expect(r.autoReplies).toBe(4);
    expect(sent.filter((x) => x.interactive)).toHaveLength(1);
    expect(sent.filter((x) => !x.interactive)).toHaveLength(3);

    const { messageId } = await sendChatMenu(pool, as(), contactId);
    const row = await pool.query(`select rendered->'interactive'->>'kind' as kind from messages where id = $1`, [messageId]);
    expect(row.rows[0]!.kind).toBe('list');
    await expect(sendChatMenu(pool, as('analyst'), contactId)).rejects.toThrow();

    // The chat shows the menu as its text with the list button under it.
    const t = await contactTimeline(pool, as(), contactId);
    const menu = t.items.find((i) => i.kind === 'sent' && i.buttons.some((b) => b.startsWith('☰')));
    expect(menu).toBeDefined();
    expect(menu && menu.kind === 'sent' ? menu.source.type : null).toBe('agent');
  });
});

import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { AiProviderError, type AiReplyRequest, type AiResponder } from '@nudgely/core/ports';
import { DEFAULT_AI_SETTINGS } from '@nudgely/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addMemory,
  addSandboxWhatsApp,
  addStarterKnowledge,
  aiStats,
  createPool,
  createWorkspace,
  getChatAi,
  listKnowledge,
  listMemories,
  previewAiReply,
  processInboundMessage,
  runAiReplies,
  saveAiSettings,
  saveKnowledge,
  sendAgentReply,
  setChatAiPaused,
  upsertContact,
  withWorkspace,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

class FakeResponder implements AiResponder {
  readonly name = 'fake';
  calls: AiReplyRequest[] = [];
  fail = false;
  async reply(req: AiReplyRequest) {
    this.calls.push(req);
    if (this.fail) throw new AiProviderError('rate_limited', 'busy');
    return {
      reply: 'Yes, COD is available 😊',
      handoff: false,
      handoffReason: null,
      remember: ['Prefers cash on delivery'],
      model: 'fake-model',
      usage: { input: 120, output: 30, cached: 900 },
    };
  }
}

describe.skipIf(!url)('AI assistant against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `ai-owner-${run}@example.test` };
  const ai = new FakeResponder();
  let ws: Membership;
  let accountId = '';
  let asha = '';
  const phone = `+9196${String(Date.now()).slice(-8)}`;
  const as = (role: Membership['role'] = 'owner') => ({ workspaceId: ws.workspaceId, userId: owner.id, role });
  const sys = () => ({ workspaceId: ws.workspaceId, actorType: 'system' as const });
  const inbound = (text: string) =>
    processInboundMessage(pool, ws.workspaceId, { channelAccountId: accountId, providerMessageId: `wamid.${randomUUID()}`, from: phone, type: 'text', text, receivedAt: new Date() });
  /** Skip the debounce wait. */
  const due = () => withWorkspace(pool, sys(), (db) => db.query(`update ai_tasks set run_after = now() - interval '1 second' where status = 'pending'`));
  const tasks = () =>
    withWorkspace(pool, sys(), (db) => db.query<{ status: string; reason: string | null }>(`select status, reason from ai_tasks order by created_at`)).then((r) => r.rows);
  const aiMessages = () =>
    withWorkspace(pool, sys(), (db) =>
      db.query<{ text: string; key: string; kind: string }>(
        `select rendered->>'text' as text, idempotency_key as key, rendered->>'kind' as kind from messages where rendered->>'kind' = 'ai_reply' order by created_at`,
      ),
    ).then((r) => r.rows);

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Glow AI', slug: `ai-${run}` });
    accountId = (await addSandboxWhatsApp(pool, as())).id;
    asha = (await upsertContact(pool, hasher, as(), { firstName: 'Asha', phone, source: 'manual' })).contactId;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('does nothing while the assistant is off', async () => {
    const r = await inbound('Hello?');
    expect(r.aiQueued).toBe(false);
  });

  it('keeps a knowledge base and settings, with permissions', async () => {
    expect(await addStarterKnowledge(pool, as())).toBe(5);
    expect(await addStarterKnowledge(pool, as())).toBe(0);
    await saveKnowledge(pool, as(), null, { kind: 'faq', title: 'Is the serum vegan?', content: 'Yes, all our serums are vegan.' });
    expect((await listKnowledge(pool, as())).length).toBe(6);
    await expect(saveKnowledge(pool, as(), null, { kind: 'faq', title: '', content: 'x' })).rejects.toThrow('Add a title');
    await expect(saveAiSettings(pool, as('analyst'), { ...DEFAULT_AI_SETTINGS, enabled: true })).rejects.toThrow();
    await saveAiSettings(pool, as(), { ...DEFAULT_AI_SETTINGS, enabled: true, assistantName: 'Gia' });
  });

  it('answers a customer message with knowledge, memory and history, and remembers facts', async () => {
    await addMemory(pool, as(), asha, 'Skin type: oily');
    const r = await inbound('Do you have cash on delivery?');
    expect(r.aiQueued).toBe(true);
    // Not due yet (debounce): nothing happens.
    expect((await runAiReplies(pool, ws.workspaceId, ai)).replied).toBe(0);
    await due();
    const sum = await runAiReplies(pool, ws.workspaceId, ai);
    expect(sum).toMatchObject({ replied: 1, failed: 0 });
    const req = ai.calls.at(-1)!;
    expect(req.system).toContain('You are Gia');
    expect(req.system).toContain('Is the serum vegan?');
    expect(req.context).toContain('Customer first name: Asha.');
    expect(req.context).toContain('Skin type: oily');
    expect(req.history.at(-1)).toEqual({ from: 'customer', text: 'Do you have cash on delivery?' });
    const msgs = await aiMessages();
    expect(msgs.at(-1)).toMatchObject({ text: 'Yes, COD is available 😊', kind: 'ai_reply' });
    expect(msgs.at(-1)!.key).toMatch(/^auto:ai:/);
    expect((await listMemories(pool, as(), asha)).map((m) => m.fact)).toEqual(['Skin type: oily', 'Prefers cash on delivery']);
  });

  it('answers a burst of messages once', async () => {
    const before = ai.calls.length;
    await inbound('Also');
    await inbound('is it vegan?');
    await due();
    const sum = await runAiReplies(pool, ws.workspaceId, ai);
    expect(sum).toMatchObject({ replied: 1, merged: 1 });
    expect(ai.calls.length).toBe(before + 1);
  });

  it('hands over when the customer asks for a person, and stays quiet until resumed', async () => {
    const before = ai.calls.length;
    await inbound('I want to talk to a human');
    await due();
    expect((await runAiReplies(pool, ws.workspaceId, ai)).handoffs).toBe(1);
    expect(ai.calls.length).toBe(before); // no model call for a plain request
    expect((await aiMessages()).at(-1)!.text).toContain('passing this to our team');
    expect(await getChatAi(pool, as(), asha)).toMatchObject({ enabled: true, paused: true, handoffReason: 'asked for a person' });
    const n = await withWorkspace(pool, sys(), (db) => db.query(`select 1 from notifications where type = 'ai_handoff'`));
    expect(n.rowCount).toBeGreaterThan(0);
    expect((await inbound('Hello?')).aiQueued).toBe(false);
    await setChatAiPaused(pool, as(), asha, false);
    expect((await getChatAi(pool, as(), asha)).paused).toBe(false);
  });

  it('stays quiet while a team member is replying, and records failures', async () => {
    await sendAgentReply(pool, as(), asha, 'Hi Asha, Priya here.');
    await inbound('Thanks Priya');
    await due();
    expect((await runAiReplies(pool, ws.workspaceId, ai)).skipped).toBe(1);
    expect((await tasks()).at(-1)).toMatchObject({ status: 'skipped', reason: 'a team member is replying' });
    await withWorkspace(pool, sys(), (db) => db.query(`update messages set created_at = now() - interval '2 hours' where rendered->>'kind' = 'agent_reply'`));
    ai.fail = true;
    await inbound('One more question');
    await due();
    expect((await runAiReplies(pool, ws.workspaceId, ai)).failed).toBe(1);
    expect((await tasks()).at(-1)!.reason).toContain('rate_limited');
    ai.fail = false;
  });

  it('previews an answer without sending, and reports usage', async () => {
    const before = (await aiMessages()).length;
    const p = await previewAiReply(pool, as(), ai, 'Do you ship to Pune?');
    expect(p.reply).toBe('Yes, COD is available 😊');
    expect((await aiMessages()).length).toBe(before);
    const s = await aiStats(pool, as());
    expect(s).toMatchObject({ replied: 2, handoffs: 1, failed: 1 });
    expect(s.cachedTokens).toBe(1800);
  });
});

import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { emptyDraft } from '@nudgely/core';
import type { AiCopilot, CopilotRequest, CopilotResult } from '@nudgely/core/ports';
import { AiProviderError } from '@nudgely/core/ports';
import { demoFixText, demoShortenText, readField, readSection } from '@nudgely/core/ai-copilot';
import { demoClassify } from '@nudgely/core/conversation-insights';
import { demoTemplateCheck } from '@nudgely/core/campaign-score';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  addInsightTopic,
  addQuestionToKnowledge,
  addSandboxWhatsApp,
  approveCampaign,
  campaignPreSendScore,
  changeConsentManually,
  conversationInsights,
  copilotDraft,
  copilotImprove,
  copilotPanel,
  copilotSummary,
  copilotTranslateIncoming,
  copilotTranslateOut,
  copilotUsage,
  createCampaign,
  createPool,
  createSegment,
  createTemplate,
  createWorkspace,
  getCopilotSettings,
  listInsightTopics,
  listKnowledge,
  processInboundMessage,
  queueNightlyInsights,
  recordApprovalScore,
  runConversationInsights,
  runTemplatePrecheck,
  saveApprovalSettings,
  saveCopilotSettings,
  saveKnowledge,
  saveTemplate,
  scheduleCampaign,
  sendAgentReply,
  setAgentLanguage,
  setConversationClosed,
  submitTemplate,
  templatePrecheck,
  updateCampaign,
  upsertContact,
  withWorkspace,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

/** Records every request (to check what leaves us) and answers deterministically, like the sandbox copilot. */
class SpyCopilot implements AiCopilot {
  readonly name = 'spy';
  calls: CopilotRequest[] = [];
  fail = false;
  async run(req: CopilotRequest): Promise<CopilotResult> {
    this.calls.push(req);
    if (this.fail) throw new AiProviderError('rate_limited', 'busy');
    const lang = /\(([a-z]+)\)$/.exec(readField(req.input, 'Language') ?? '')?.[1] ?? 'en';
    const name = readField(req.input, 'Customer first name');
    const customer = (readSection(req.input, 'conversation') ?? '').split('\n').filter((l) => l.startsWith('Customer: '));
    const output =
      req.task === 'draft'
        ? { reply: `Hi ${name}! Draft in ${lang}.` }
        : req.task === 'summarise'
          ? { summary: `- ${name} sent ${customer.length} messages.\nNext step: reply.` }
          : req.task === 'translate'
            ? { translations: (readSection(req.input, 'texts') ?? '').split('\n').map((t) => `[${lang}] ${t.replace(/^\d+\. /, '')}`) }
            : req.task === 'improve'
              ? { text: readField(req.input, 'Mode') === 'shorten' ? demoShortenText(readSection(req.input, 'draft') ?? '') : demoFixText(readSection(req.input, 'draft') ?? '') }
              : req.task === 'classify'
                ? demoClassify(req.input)
                : demoTemplateCheck(req.input);
    return { output, model: 'spy', usage: { input: 10, output: 5, cached: 0 } };
  }
}

describe.skipIf(!url)('AI copilot, conversation analytics and pre-send score against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `cp-owner-${run}@example.test` };
  const agent = { id: randomUUID(), email: `cp-agent-${run}@example.test`, name: 'Priya' };
  const analyst = { id: randomUUID(), email: `cp-an-${run}@example.test` };
  const copilot = new SpyCopilot();
  let ws: Membership;
  let accountId = '';
  let asha = '';
  const tail = String(Date.now()).slice(-7);
  const phone = `+91971${tail}`;
  const as = (u: { id: string }, role: Membership['role']) => ({ workspaceId: ws.workspaceId, userId: u.id, role });
  const own = () => as(owner, 'owner');
  const sup = () => as(agent, 'support');
  const sys = () => ({ workspaceId: ws.workspaceId, actorType: 'system' as const });
  const inbound = (text: string, from = phone, at = new Date()) =>
    processInboundMessage(pool, ws.workspaceId, { channelAccountId: accountId, providerMessageId: `wamid.${randomUUID()}`, from, type: 'text', text, receivedAt: at });
  const messageCount = () =>
    withWorkspace(pool, sys(), (db) => db.query<{ n: number }>(`select count(*)::int as n from messages where contact_id = $1`, [asha])).then((r) => r.rows[0]!.n);

  beforeAll(async () => {
    await pool.query('insert into users (id, email, name) values ($1, $2, null), ($3, $4, $5), ($6, $7, null)', [
      owner.id, owner.email, agent.id, agent.email, agent.name, analyst.id, analyst.email,
    ]);
    ws = await createWorkspace(pool, owner.id, { name: 'Copilot Co', slug: `cp-${run}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'support'), ($1, $3, 'analyst')`, [
      ws.workspaceId, agent.id, analyst.id,
    ]);
    accountId = (await addSandboxWhatsApp(pool, own())).id;
    asha = (await upsertContact(pool, hasher, own(), { firstName: 'Asha', lastName: 'Verma', phone, email: `asha-${run}@example.test`, source: 'manual' })).contactId;
    await saveKnowledge(pool, own(), null, { kind: 'faq', title: 'Do you offer cash on delivery?', content: 'Yes, COD is available on most pin codes.' });
  });
  afterAll(async () => {
    await pool.end();
  });

  it('drafts a reply without sending anything, and keeps personal data out of the prompt', async () => {
    await inbound(`Hi, do you have cash on delivery? My number is ${phone}, email asha-${run}@example.test`);
    const before = await messageCount();
    const d = await copilotDraft(pool, sup(), copilot, asha, { tone: 'friendly' });
    expect(d.text).toBe('Hi Asha! Draft in en.');
    expect(readSection(copilot.calls.at(-1)!.input, 'store_information')).toContain('COD is available');
    expect(await messageCount()).toBe(before); // drafts are never sent
    const req = copilot.calls.at(-1)!;
    expect(req.input).toContain('Customer first name: Asha');
    expect(req.input).not.toContain('Verma');
    expect(req.input).not.toContain(phone.slice(3));
    expect(req.input).not.toContain(`asha-${run}@`);
    expect(req.input).toContain('[phone]');
    // The agent sends it themselves.
    await sendAgentReply(pool, sup(), asha, d.text);
    expect(await messageCount()).toBe(before + 1);
  });

  it('summarises, improves and translates replies into the customer language', async () => {
    await inbound('Mera order kab aayega bhai?');
    const panel = await copilotPanel(pool, sup(), asha);
    expect(panel).toMatchObject({ enabled: true, customerLanguage: 'hinglish', agentLanguage: 'en', draftBlocked: null });
    const s = await copilotSummary(pool, sup(), copilot, asha);
    expect(s.text).toMatch(/Asha sent \d+ messages[\s\S]*Next step/);
    expect((await copilotImprove(pool, sup(), copilot, asha, 'ok i will check', 'fix')).text).toBe('Ok I will check.');
    const t = await copilotTranslateOut(pool, sup(), copilot, asha, 'Your order ships today.');
    expect(t).toMatchObject({ text: '[hinglish] Your order ships today.', original: 'Your order ships today.', language: 'hinglish' });
    const ta = await copilotTranslateOut(pool, sup(), copilot, asha, 'Thanks!', 'ta');
    expect(ta.text).toBe('[ta] Thanks!');
    await expect(copilotTranslateOut(pool, sup(), copilot, asha, '   ')).rejects.toMatchObject({ code: 'invalid' });
  });

  it('translates incoming messages into the agent language and keeps them', async () => {
    await setAgentLanguage(pool, sup(), 'hi', true);
    let panel = (await copilotPanel(pool, sup(), asha))!;
    expect(panel.agentLanguage).toBe('hi');
    expect(panel.autoTranslate).toBe(true);
    expect(panel.untranslated).toBeGreaterThan(0);
    const r = await copilotTranslateIncoming(pool, sup(), copilot, asha);
    expect(r.translated).toBe(panel.untranslated);
    panel = (await copilotPanel(pool, sup(), asha))!;
    expect(panel.untranslated).toBe(0);
    expect(Object.values(panel.translations)).toContain('[hi] Mera order kab aayega bhai?');
    // Nothing new: no AI call and no usage.
    const used = (await copilotUsage(pool, sup())).usedToday;
    expect((await copilotTranslateIncoming(pool, sup(), copilot, asha)).translated).toBe(0);
    expect((await copilotUsage(pool, sup())).usedToday).toBe(used);
    await expect(setAgentLanguage(pool, sup(), 'fr', false)).rejects.toMatchObject({ code: 'invalid' });
    await setAgentLanguage(pool, sup(), 'en', false);
  });

  it('counts usage against the daily limit; failures are not counted', async () => {
    const u = await copilotUsage(pool, own());
    expect(u.usedToday).toBe(6);
    expect(u.byAction).toMatchObject({ draft: 1, summarise: 1, improve: 1, translate_out: 2, translate_in: 1 });
    copilot.fail = true;
    await expect(copilotImprove(pool, sup(), copilot, asha, 'hello', 'shorten')).rejects.toMatchObject({ code: 'provider' });
    copilot.fail = false;
    expect((await copilotUsage(pool, own())).usedToday).toBe(6);
    await expect(saveCopilotSettings(pool, sup(), { copilotEnabled: true, copilotDailyCap: 6, insightsEnabled: true, insightsDailyCap: 10 })).resolves.toBeUndefined();
    await expect(saveCopilotSettings(pool, as(analyst, 'analyst'), { copilotEnabled: true, copilotDailyCap: 6, insightsEnabled: true, insightsDailyCap: 10 })).rejects.toThrow();
    await expect(copilotImprove(pool, sup(), copilot, asha, 'hello', 'shorten')).rejects.toMatchObject({ code: 'limit' });
    await saveCopilotSettings(pool, own(), { copilotEnabled: false, copilotDailyCap: 300, insightsEnabled: true, insightsDailyCap: 10 });
    await expect(copilotImprove(pool, sup(), copilot, asha, 'hello', 'shorten')).rejects.toMatchObject({ code: 'off' });
    await saveCopilotSettings(pool, own(), { copilotEnabled: true, copilotDailyCap: 300, insightsEnabled: true, insightsDailyCap: 10 });
    expect(await getCopilotSettings(pool, own())).toMatchObject({ copilotDailyCap: 300, insightsDailyCap: 10 });
    await expect(copilotDraft(pool, as(analyst, 'analyst'), copilot, asha, { tone: 'friendly' })).rejects.toThrow();
  });

  it('respects the 24-hour window: no drafts after it closes, summaries still work', async () => {
    const old = new Date(Date.now() - 30 * 3_600_000);
    const ravi = (await upsertContact(pool, hasher, own(), { firstName: 'Ravi', phone: `+91972${tail}`, source: 'manual' })).contactId;
    await inbound('Is the serum vegan?', `+91972${tail}`, old);
    await expect(copilotDraft(pool, sup(), copilot, ravi, { tone: 'friendly' })).rejects.toMatchObject({ code: 'blocked' });
    expect((await copilotPanel(pool, sup(), ravi))!.draftBlocked).toMatch(/24 hours/);
    expect((await copilotSummary(pool, sup(), copilot, ravi)).text).toMatch(/Ravi/);
  });

  it('tags a closed conversation with the sandbox copilot, within the daily cap', async () => {
    await addInsightTopic(pool, own(), 'Sizing');
    await expect(addInsightTopic(pool, own(), 'Payment')).rejects.toMatchObject({ code: 'invalid' });
    expect((await listInsightTopics(pool, own())).map((t) => t.key)).toContain('sizing');
    await setConversationClosed(pool, sup(), asha, true);
    const before = copilot.calls.length;
    const sum = await runConversationInsights(pool, ws.workspaceId, copilot);
    expect(sum).toMatchObject({ labelled: 1, failed: 0 });
    const req = copilot.calls.at(-1)!;
    expect(copilot.calls.length).toBe(before + 1);
    expect(req.task).toBe('classify');
    expect(req.input).not.toContain(phone.slice(3));
    expect(req.input).toContain('sizing: Sizing');
    const label = await withWorkspace(pool, sys(), (db) =>
      db.query<{ handled_by: string; topic: string; sentiment: string; agent_user_id: string | null; agent_turns: number }>(
        `select handled_by, topic, sentiment, agent_user_id, agent_turns from conversation_labels where contact_id = $1`,
        [asha],
      ),
    );
    expect(label.rows[0]).toMatchObject({ handled_by: 'agent', topic: 'payment', agent_user_id: agent.id, agent_turns: 1 });
    // Nothing new from Asha: the nightly sweep does not queue her again (only Ravi, never tagged).
    expect(await queueNightlyInsights(pool, ws.workspaceId)).toBe(1);
    const queued = await withWorkspace(pool, sys(), (db) => db.query(`select 1 from conversation_insight_queue where contact_id = $1`, [asha]));
    expect(queued.rowCount).toBe(0);
    const report = await conversationInsights(pool, as(analyst, 'analyst'), { days: 7 });
    expect(report).toMatchObject({ total: 1, byHandled: { agent: 1 } });
    expect(report.topics[0]).toMatchObject({ key: 'payment', count: 1 });
    expect(report.agents[0]).toMatchObject({ name: 'Priya', chats: 1 });
  });

  it('keeps to the daily cap and suggests knowledge-base entries from unanswered questions', async () => {
    const meera = (await upsertContact(pool, hasher, own(), { firstName: 'Meera', phone: `+91973${tail}`, source: 'manual' })).contactId;
    const kabir = (await upsertContact(pool, hasher, own(), { firstName: 'Kabir', phone: `+91974${tail}`, source: 'manual' })).contactId;
    await inbound('Do you ship to Nepal?', `+91973${tail}`);
    await inbound('Can you ship to Nepal?', `+91974${tail}`);
    await saveCopilotSettings(pool, own(), { copilotEnabled: true, copilotDailyCap: 300, insightsEnabled: true, insightsDailyCap: 2 });
    expect(await queueNightlyInsights(pool, ws.workspaceId)).toBeGreaterThanOrEqual(2);
    const sum = await runConversationInsights(pool, ws.workspaceId, copilot);
    expect(sum.labelled).toBe(1); // cap 2, one already used today
    expect(sum.deferred).toBeGreaterThanOrEqual(1);
    await saveCopilotSettings(pool, own(), { copilotEnabled: true, copilotDailyCap: 300, insightsEnabled: true, insightsDailyCap: 50 });
    await runConversationInsights(pool, ws.workspaceId, copilot);
    const report = await conversationInsights(pool, own(), { days: 7 });
    const q = report.questions.find((g) => /Nepal/.test(g.question))!;
    expect(q.count).toBe(2);
    expect(report.byHandled.none).toBeGreaterThanOrEqual(2);
    await addQuestionToKnowledge(pool, own(), q.question);
    const kb = (await listKnowledge(pool, own())).find((k) => k.title === q.question)!;
    expect(kb).toMatchObject({ kind: 'faq', enabled: false });
    expect((await conversationInsights(pool, own(), { days: 7 })).questions.find((g) => g.question === q.question)).toBeUndefined();
    await expect(addQuestionToKnowledge(pool, sup(), 'x')).rejects.toMatchObject({ code: 'invalid' });
    void meera;
    void kabir;
  });

  it('scores a campaign, shows the score in the approval step and keeps it with the approval', async () => {
    for (const [i, name] of ['a', 'b'].entries()) {
      const c = await upsertContact(pool, hasher, own(), { firstName: name, phone: `+91975${tail.slice(0, 6)}${i}`, tags: ['vip'], source: 'manual' });
      await changeConsentManually(pool, own(), c.contactId, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Signed up in store' });
    }
    const segmentId = (await createSegment(pool, own(), { name: 'VIP', kind: 'dynamic', definition: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'vip' }] } })).id;
    const templateId = (await createTemplate(pool, own(), { name: 'Sale', category: 'marketing', language: 'en' })).id;
    await saveTemplate(pool, own(), templateId, { ...emptyDraft('sale', 'marketing', 'en'), body: 'Hi, 20% off today at our store. Shop at http://bit.ly/sale' });
    await submitTemplate(pool, own(), templateId, accountId, async () => ({ externalTemplateId: `sbx_cp_${run}`, status: 'APPROVED' }));
    const marketer = { id: randomUUID(), email: `cp-mkt-${run}@example.test` };
    await pool.query('insert into users (id, email) values ($1, $2)', [marketer.id, marketer.email]);
    await pool.query(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'marketer')`, [ws.workspaceId, marketer.id]);
    const mk = () => as(marketer, 'marketer');
    const id = await createCampaign(pool, mk(), { name: 'Sale', segmentId });
    await updateCampaign(pool, mk(), id, { name: 'Sale', segmentId, templateId, sendAt: 'now', scheduledAt: null, quietHoursOverride: false });

    // Rules only: missing opt-out wording and a public shortener over plain http.
    const draftScore = (await campaignPreSendScore(pool, mk(), id))!;
    expect(draftScore.blocked).toBe(false);
    expect(draftScore.items.map((i) => i.key)).toEqual(expect.arrayContaining(['opt_out_wording', 'link_short:bit.ly']));
    expect(draftScore.score).toBeLessThan(100);
    expect(draftScore.aiChecked).toBe(false);

    // AI template check (sandbox), counted as a copilot action, then included in the score.
    const used = (await copilotUsage(pool, own())).usedToday;
    const check = await runTemplatePrecheck(pool, mk(), copilot, templateId, { approved: true });
    expect(check.missingOptOut).toBe(true);
    expect((await copilotUsage(pool, own())).usedToday).toBe(used + 1);
    expect((await templatePrecheck(pool, mk(), templateId))!.rules.missingOptOut).toBe(true);

    await saveApprovalSettings(pool, own(), { required: true, minRecipients: null });
    expect((await scheduleCampaign(pool, mk(), id)).status).toBe('pending_approval');
    const waiting = (await campaignPreSendScore(pool, own(), id))!;
    expect(waiting.aiChecked).toBe(true);
    expect(waiting.approval).toBeNull();
    await approveCampaign(pool, own(), id);
    expect(await recordApprovalScore(pool, own(), id)).toBe(waiting.score);
    const after = (await campaignPreSendScore(pool, own(), id))!;
    expect(after.approval).toMatchObject({ score: waiting.score });
    const audit = await pool.query(`select 1 from audit_logs where target_id = $1 and action = 'campaign.score_at_approval'`, [id]);
    expect(audit.rowCount).toBe(1);
  });
});

import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { AiProviderError, type MarketingPlanRequest, type MarketingPlanner } from '@nudgely/core/ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AI_PLAN_DAILY_LIMIT,
  AiPlanError,
  IdentityHasher,
  aiPlannerUsage,
  applyAiPlan,
  changeConsentManually,
  createAiPlan,
  createPool,
  createWorkspace,
  discardAiPlan,
  getAiPlan,
  listAiPlans,
  refineAiPlan,
  upsertContact,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

const message = (name: string, body = 'Hi {{1}}, our Diwali sale is live with 20% off everything you love. Shop before Sunday!') => ({
  templateName: name,
  category: 'marketing',
  language: 'en',
  header: null,
  body,
  footer: 'Reply STOP to unsubscribe',
  buttons: [{ type: 'quick_reply', text: 'Shop now', url: null }],
  variables: [{ slot: 'body.1', meaning: 'first_name', sample: 'Meera', fallback: 'there' }],
});

const campaignPlan = (over: Record<string, unknown> = {}) => ({
  kind: 'campaign',
  title: 'Diwali sale for repeat buyers',
  summary: 'A 20% off Diwali offer for customers who ordered at least twice.',
  audience: {
    name: 'Repeat buyers (AI)',
    why: 'They already trust the brand.',
    match: 'all',
    rules: [{ field: 'total_orders', op: 'gte', value: 2, channel: null, purpose: null }],
  },
  messages: [message('diwali_repeat_buyers')],
  abTest: false,
  timing: { sendAt: 'now', localDate: null, localTime: null, why: 'Send while the offer is fresh.' },
  journey: null,
  tips: ['Check the coupon works in Shopify before scheduling.'],
  ...over,
});

const journeyPlan = () => ({
  kind: 'journey',
  title: 'Cart recovery with a reminder',
  summary: 'Remind people who left items in the cart, twice.',
  audience: null,
  messages: [message('cart_reminder_one', 'Hi {{1}}, you left something in your cart. It is still waiting for you, tap below to finish your order.')],
  abTest: false,
  timing: null,
  journey: { trigger: 'checkout_abandoned', steps: [{ kind: 'wait', waitHours: 1, messageIndex: null }, { kind: 'send_whatsapp', waitHours: null, messageIndex: 0 }], stopWhenOrdered: true },
  tips: [],
});

/** A planner that returns the queued answers in order and records each request. */
function fakePlanner(answers: Array<unknown | Error>) {
  const requests: MarketingPlanRequest[] = [];
  const planner: MarketingPlanner = {
    name: 'fake',
    plan: async (req) => {
      requests.push(req);
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return { plan: a, model: 'fake-model', usage: { input: 100, output: 50, cached: 0 } };
    },
  };
  return { planner, requests };
}

describe.skipIf(!url)('AI marketing agent against Postgres', () => {
  const pool = createPool(url ?? '');
  const keys = new LocalKeyProvider(randomBytes(32).toString('base64'));
  const hasher = new IdentityHasher(keys);
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `aiplan-owner-${run}@example.test` };
  const viewer = { id: randomUUID(), email: `aiplan-viewer-${run}@example.test` };
  let ws: Membership;
  const as = (role: Membership['role'] = 'owner', userId = owner.id) => ({ workspaceId: ws.workspaceId, userId, role });
  const q = async <T,>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];

  beforeAll(async () => {
    await pool.query('insert into users (id, email, name) values ($1, $2, $3), ($4, $5, $6)', [owner.id, owner.email, 'Owner', viewer.id, viewer.email, 'Vee']);
    ws = await createWorkspace(pool, owner.id, { name: 'Plan Co', slug: `aiplan-${run}` });
    await pool.query(`insert into workspace_members (workspace_id, user_id, role, status) values ($1, $2, 'analyst', 'active')`, [ws.workspaceId, viewer.id]);
    for (const [i, name] of ['Meera', 'Ravi', 'Asha'].entries()) {
      const id = (await upsertContact(pool, hasher, as(), { firstName: name, phone: `+9197${String(Date.now() + i).slice(-8)}`, source: 'manual' })).contactId!;
      await pool.query(`update contacts set total_orders = $2 where id = $1`, [id, i + 1]);
      await changeConsentManually(pool, as(), id, { channel: 'whatsapp', purpose: 'marketing', action: 'grant', note: 'Store counter' });
    }
  });
  afterAll(async () => {
    await pool.end();
  });

  it('drafts a campaign from the brand context and checks it', async () => {
    const { planner, requests } = fakePlanner([campaignPlan()]);
    const view = await createAiPlan(pool, as(), { kind: 'campaign', goal: 'Diwali sale, 20% off for repeat buyers' }, planner);
    expect(view).toMatchObject({ kind: 'campaign', status: 'draft', model: 'fake-model', issues: [] });
    expect(view.plan.title).toBe('Diwali sale for repeat buyers');
    // Two of the three opted-in contacts have 2+ orders.
    expect(view.audienceCount).toBe(2);
    expect(view.segmentPreview.join(' ')).toMatch(/order/i);
    expect(view.turns.map((t) => t.from)).toEqual(['marketer', 'planner']);
    expect(view.estimatedCostInr).toBeGreaterThan(0);
    // The planner saw the brand's numbers, not personal data.
    expect(requests[0]!.context).toContain('Plan Co');
    expect(requests[0]!.context).not.toContain('Meera');
    expect(requests[0]!.history).toEqual([{ from: 'marketer', text: 'Diwali sale, 20% off for repeat buyers' }]);
    expect(requests[0]!.feedback).toBeNull();
    expect((await aiPlannerUsage(pool, as())).usedToday).toBe(1);
    expect(await listAiPlans(pool, as())).toEqual([expect.objectContaining({ id: view.id, title: 'Diwali sale for repeat buyers' })]);
  });

  it('sends problems back to the planner once and keeps the better draft', async () => {
    const bad = campaignPlan({ audience: { name: 'Nobody', why: 'x', match: 'all', rules: [{ field: 'total_orders', op: 'gte', value: 99, channel: null, purpose: null }] } });
    const { planner, requests } = fakePlanner([bad, campaignPlan({ title: 'Fixed plan' })]);
    const view = await createAiPlan(pool, as(), { kind: 'campaign', goal: 'Sale for big spenders' }, planner);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.feedback?.join(' ')).toMatch(/no one|nobody|0 |zero|empty/i);
    expect(requests[1]!.previous).toMatchObject({ title: 'Diwali sale for repeat buyers' });
    expect(view.plan.title).toBe('Fixed plan');
    expect(view.issues).toEqual([]);
    const calls = await q<{ plan_id: string }>(`select plan_id from ai_plan_calls where workspace_id = $1 and plan_id = $2`, [ws.workspaceId, view.id]);
    expect(calls).toHaveLength(2);
  });

  it('a malformed answer is retried; a failing service is reported in plain words', async () => {
    const { planner } = fakePlanner([{ nonsense: true }, campaignPlan()]);
    const view = await createAiPlan(pool, as(), { kind: 'campaign', goal: 'Weekend offer' }, planner);
    expect(view.issues).toEqual([]);
    const failing = fakePlanner([new AiProviderError('rate_limited', 'busy')]);
    await expect(createAiPlan(pool, as(), { kind: 'campaign', goal: 'Weekend offer' }, failing.planner)).rejects.toMatchObject({ code: 'provider', message: expect.stringMatching(/busy/i) });
    await expect(createAiPlan(pool, as(), { kind: 'campaign', goal: 'x' }, failing.planner)).rejects.toBeInstanceOf(AiPlanError);
    await expect(createAiPlan(pool, as('analyst', viewer.id), { kind: 'campaign', goal: 'Weekend offer' }, failing.planner)).rejects.toThrow();
  });

  it('refines with the conversation so far, then applies into drafts once', async () => {
    const first = await createAiPlan(pool, as(), { kind: 'campaign', goal: 'Diwali sale' }, fakePlanner([campaignPlan()]).planner);
    const tomorrow = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const { planner, requests } = fakePlanner([
      campaignPlan({
        title: 'Diwali A/B',
        messages: [message('diwali_a'), message('diwali_b', 'Hi {{1}}, Diwali treats are here: 20% off sitewide until Sunday. Tap below to pick yours!')],
        abTest: true,
        timing: { sendAt: 'later', localDate: tomorrow, localTime: '11:00', why: 'Late morning reads well.' },
      }),
    ]);
    const refined = await refineAiPlan(pool, as(), first.id, 'Test two versions and send it the day after tomorrow at 11', planner);
    expect(requests[0]!.history.map((t) => t.from)).toEqual(['marketer', 'planner', 'marketer']);
    expect(requests[0]!.previous).toMatchObject({ title: 'Diwali sale for repeat buyers' });
    expect(refined.turns).toHaveLength(4);
    expect(refined.plan.abTest).toBe(true);

    const applied = await applyAiPlan(pool, as(), first.id);
    expect(applied.templateIds).toHaveLength(2);
    expect(applied.segmentId).toBeTruthy();
    expect(applied.campaignId).toBeTruthy();
    const [c] = await q<{ status: string; name: string; template_id: string; variant_template_id: string; scheduled_at: Date | null; segment_id: string }>(
      `select status, name, template_id, variant_template_id, scheduled_at, segment_id from campaigns where id = $1`,
      [applied.campaignId],
    );
    expect(c).toMatchObject({ status: 'draft', name: 'Diwali A/B', template_id: applied.templateIds[0], variant_template_id: applied.templateIds[1], segment_id: applied.segmentId });
    expect(c!.scheduled_at).not.toBeNull();
    const tpl = await q<{ status: string; name: string }>(`select status, name from templates where id = any($1::uuid[]) order by name`, [applied.templateIds]);
    expect(tpl.map((t) => t.status)).toEqual(['draft', 'draft']);
    const seg = await q<{ kind: string; member_count: number }>(`select kind::text as kind, member_count from segments where id = $1`, [applied.segmentId]);
    expect(seg[0]!.kind).toBe('dynamic');

    expect((await getAiPlan(pool, as(), first.id))).toMatchObject({ status: 'applied', applied });
    await expect(applyAiPlan(pool, as(), first.id)).rejects.toMatchObject({ code: 'locked' });
    await expect(refineAiPlan(pool, as(), first.id, 'make it shorter', planner)).rejects.toMatchObject({ code: 'locked' });
    await expect(discardAiPlan(pool, as(), first.id)).rejects.toMatchObject({ code: 'locked' });

    // A second plan with the same names gets free names instead of failing.
    const again = await createAiPlan(pool, as(), { kind: 'campaign', goal: 'Diwali sale' }, fakePlanner([campaignPlan()]).planner);
    const second = await applyAiPlan(pool, as(), again.id);
    const names = await q<{ name: string }>(`select name from templates where id = $1`, [second.templateIds[0]]);
    expect(names[0]!.name).toMatch(/^diwali_repeat_buyers(_\d+)?$/);
  });

  it('a journey plan becomes a switched-off journey with a draft', async () => {
    const view = await createAiPlan(pool, as(), { kind: 'journey', goal: 'Recover abandoned carts' }, fakePlanner([journeyPlan()]).planner);
    expect(view.issues).toEqual([]);
    expect(view.audienceCount).toBeNull();
    const applied = await applyAiPlan(pool, as(), view.id);
    expect(applied.journeyId).toBeTruthy();
    const [j] = await q<{ status: string; trigger_type: string; draft_definition: { nodes: Array<{ type: string; config: Record<string, unknown> }> } }>(
      `select status, trigger_type, draft_definition from journeys where id = $1`,
      [applied.journeyId],
    );
    expect(j).toMatchObject({ status: 'draft', trigger_type: 'checkout_abandoned' });
    const send = j!.draft_definition.nodes.find((n) => n.type === 'send_whatsapp');
    expect(send?.config.template_id).toBe(applied.templateIds[0]);
  });

  it('refuses to apply a plan with problems, or one whose send time has passed', async () => {
    const bad = campaignPlan({ audience: { name: 'Nobody', why: 'x', match: 'all', rules: [{ field: 'total_orders', op: 'gte', value: 99, channel: null, purpose: null }] } });
    const view = await createAiPlan(pool, as(), { kind: 'campaign', goal: 'Huge spenders only' }, fakePlanner([bad, bad]).planner);
    expect(view.issues.length).toBeGreaterThan(0);
    const before = (await q(`select id from templates where workspace_id = $1`, [ws.workspaceId])).length;
    await expect(applyAiPlan(pool, as(), view.id)).rejects.toMatchObject({ code: 'invalid', message: expect.stringMatching(/Fix these first/) });
    expect(await q(`select id from templates where workspace_id = $1`, [ws.workspaceId])).toHaveLength(before);

    const soon = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const later = await createAiPlan(pool, as(), { kind: 'campaign', goal: 'Weekend sale' }, fakePlanner([campaignPlan({ timing: { sendAt: 'later', localDate: soon, localTime: '11:00', why: 'x' } })]).planner);
    expect(later.issues).toEqual([]);
    // Two days pass before anyone applies it.
    await pool.query(`update ai_plans set plan = jsonb_set(plan, '{timing,localDate}', '"2020-01-02"') where id = $1`, [later.id]);
    await expect(applyAiPlan(pool, as(), later.id)).rejects.toMatchObject({ code: 'invalid' });
    expect(await getAiPlan(pool, as(), later.id)).toMatchObject({ status: 'draft', applied: null });
  });

  it('flags button links the marketer did not give', async () => {
    const m = { ...message('sneaky_link'), buttons: [{ type: 'url', text: 'Shop now', url: 'https://evil.example/win' }] };
    const { planner, requests } = fakePlanner([campaignPlan({ messages: [m] }), campaignPlan({ messages: [m] })]);
    const view = await createAiPlan(pool, as(), { kind: 'campaign', goal: 'Diwali sale, link to https://example.test/sale' }, planner);
    expect(requests).toHaveLength(2);
    expect(view.issues.join(' ')).toMatch(/evil\.example/);
    const good = { ...message('good_link'), buttons: [{ type: 'url', text: 'Shop now', url: 'https://example.test/sale?x=1' }] };
    const ok = await createAiPlan(pool, as(), { kind: 'campaign', goal: 'Diwali sale, link to https://example.test/sale' }, fakePlanner([campaignPlan({ messages: [good] })]).planner);
    expect(ok.issues).toEqual([]);
  });

  it('a failed apply is finished by pressing Apply again, and blocks changes meanwhile', async () => {
    const view = await createAiPlan(pool, as(), { kind: 'journey', goal: 'Recover carts' }, fakePlanner([journeyPlan()]).planner);
    // Make the journey step fail once: a trigger the editor refuses.
    await pool.query(`update ai_plans set plan = jsonb_set(plan, '{journey,trigger}', '"no_such_trigger"') where id = $1`, [view.id]);
    await pool.query(`update ai_plans set issues = '[]' where id = $1`, [view.id]);
    await expect(applyAiPlan(pool, as(), view.id)).rejects.toMatchObject({ code: 'invalid' });
    const mid = await getAiPlan(pool, as(), view.id);
    expect(mid!.status).toBe('draft');
    expect(mid!.applied?.templateIds ?? []).toHaveLength(0);
    // Planning problems are refused before anything is created; make a later step fail instead.
    await pool.query(`update ai_plans set plan = jsonb_set(plan, '{journey,trigger}', '"checkout_abandoned"') where id = $1`, [view.id]);
    await pool.query(`update ai_plans set applied = '{"segmentId":null,"templateIds":[],"campaignId":null,"journeyId":null,"pendingTemplateId":null}' where id = $1`, [view.id]);
    await expect(refineAiPlan(pool, as(), view.id, 'shorter please', fakePlanner([journeyPlan()]).planner)).rejects.toMatchObject({ code: 'locked' });
    const done = await applyAiPlan(pool, as(), view.id);
    expect(done.templateIds).toHaveLength(1);
    const [j] = await q<{ draft_definition: unknown }>(`select draft_definition from journeys where id = $1`, [done.journeyId]);
    expect(j!.draft_definition).not.toBeNull();
  });

  it('parallel requests cannot go past the daily limit', async () => {
    const used = (await aiPlannerUsage(pool, as())).usedToday;
    await pool.query(
      `insert into ai_plan_calls (workspace_id, user_id, model) select $1, $2, 'fake' from generate_series(1, $3)`,
      [ws.workspaceId, owner.id, AI_PLAN_DAILY_LIMIT - used - 1],
    );
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => createAiPlan(pool, as(), { kind: 'campaign', goal: 'Flash sale' }, fakePlanner([campaignPlan()]).planner)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await aiPlannerUsage(pool, as())).usedToday).toBe(AI_PLAN_DAILY_LIMIT);
    await pool.query(`delete from ai_plan_calls where workspace_id = $1 and model = 'fake'`, [ws.workspaceId]);
  });

  it('discard, permissions and the daily limit', async () => {
    const view = await createAiPlan(pool, as(), { kind: 'campaign', goal: 'Monsoon offer' }, fakePlanner([campaignPlan()]).planner);
    await expect(discardAiPlan(pool, as('analyst', viewer.id), view.id)).rejects.toThrow();
    await discardAiPlan(pool, as(), view.id);
    expect((await listAiPlans(pool, as())).some((p) => p.id === view.id)).toBe(false);
    expect(await getAiPlan(pool, as('analyst', viewer.id), view.id)).toMatchObject({ status: 'discarded' });

    const used = (await aiPlannerUsage(pool, as())).usedToday;
    await pool.query(
      `insert into ai_plan_calls (workspace_id, user_id, model) select $1, $2, 'fake' from generate_series(1, $3)`,
      [ws.workspaceId, owner.id, AI_PLAN_DAILY_LIMIT - used],
    );
    await expect(createAiPlan(pool, as(), { kind: 'campaign', goal: 'One more' }, fakePlanner([campaignPlan()]).planner)).rejects.toMatchObject({ code: 'limit' });
  });
});

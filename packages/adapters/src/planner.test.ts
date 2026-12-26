import type Anthropic from '@anthropic-ai/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PLAN_OUTPUT_SCHEMA,
  parseMarketingPlan,
  planIssues,
  planToJourneyDefinition,
  planToSegmentDefinition,
  plannerContext,
  plannerSystemPrompt,
  type BrandContext,
  type MarketingPlan,
  type PlanKind,
} from '@nudgely/core/marketing-plan';
import { validateDefinition } from '@nudgely/core/journeys';
import { AiProviderError, type MarketingPlanRequest } from '@nudgely/core/ports';
import { AnthropicPlanner } from './anthropic-planner';
import { DemoPlanner } from './demo-planner';
import { aiPlanner } from './index';

const today = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
}).format(new Date());

const brand: BrandContext = {
  brandName: 'Glow Naturals',
  timezone: 'Asia/Kolkata',
  today,
  currency: 'INR',
  contacts: 5000,
  whatsappMarketing: 3200,
  emailMarketing: 1500,
  cohorts: [
    { cohort: 'champions', count: 300 },
    { cohort: 'loyal', count: 500 },
  ],
  churnHigh: 400,
  orderDueNext7: 80,
  codShare: 0.55,
  medianOrderValue: 899,
  topCities: [
    { city: 'Mumbai', count: 900 },
    { city: 'Pune', count: 300 },
  ],
  products: [{ title: 'Vitamin C serum', price: 649 }],
  recentCampaigns: [],
  templates: [{ name: 'checkout_abandoned_1', category: 'marketing', status: 'approved' }],
  liveJourneys: [],
  quietHours: { start: '21:00', end: '09:00' },
};

const request = (
  kind: PlanKind,
  asks: string[],
  extra: Partial<MarketingPlanRequest> = {},
): MarketingPlanRequest => ({
  kind,
  system: plannerSystemPrompt(),
  context: plannerContext(brand),
  history: asks.flatMap((text, i) => [
    ...(i ? [{ from: 'planner' as const, text: 'Drafted a plan.' }] : []),
    { from: 'marketer' as const, text },
  ]),
  feedback: null,
  previous: null,
  ...extra,
});

const checkCtx = () => ({
  audienceCount: 500,
  now: new Date(),
  timezone: 'Asia/Kolkata',
  quietHours: brand.quietHours,
});

async function demo(kind: PlanKind, ...asks: string[]): Promise<MarketingPlan> {
  const out = await new DemoPlanner().plan(request(kind, asks));
  expect(out.model).toBe('demo');
  const plan = parseMarketingPlan(out.plan, kind);
  expect(plan).toEqual(out.plan); // the demo plan is already clean
  expect(planIssues(plan, checkCtx())).toEqual([]);
  if (plan.audience) planToSegmentDefinition(plan.audience);
  if (plan.journey) {
    const ids = plan.messages.map((_, i) => `0000000${i}-0000-4000-8000-000000000000`);
    expect(validateDefinition(planToJourneyDefinition(plan, ids))).toEqual([]);
  }
  return plan;
}

describe('DemoPlanner', () => {
  it('drafts issue-free campaigns for many goals', async () => {
    const diwali = await demo('campaign', 'Diwali sale, 20% off for repeat buyers');
    expect(diwali.audience!.rules).toContainEqual(
      expect.objectContaining({ field: 'total_orders', op: 'gte', value: 2 }),
    );
    expect(diwali.messages[0]!.body).toContain('20% off');
    expect(diwali.messages[0]!.body).toContain('Diwali');
    expect(diwali.messages[0]!.variables.find((v) => v.meaning === 'coupon_code')!.sample).toBe(
      'DIWALI20',
    );
    expect(diwali.timing).toMatchObject({ sendAt: 'later', localTime: '11:00' });

    const winback = await demo('campaign', 'Win back inactive customers with 15% off');
    expect(winback.audience!.rules[0]).toMatchObject({
      field: 'last_order_at',
      op: 'more_than_days_ago',
    });

    const loyal = await demo('campaign', 'Early access to the new range for our loyal customers');
    expect(loyal.audience!.match).toBe('any');
    expect(planToSegmentDefinition(loyal.audience!).match).toBe('all');

    const city = await demo('campaign', 'Holi offer for VIPs in Pune, 10% off');
    expect(city.audience!.rules).toContainEqual(
      expect.objectContaining({ field: 'city', value: 'Pune' }),
    );
    await demo('campaign', 'Tell everyone about our new launch');
    await demo('campaign', 'Second order nudge for new customers');
  });

  it('drafts issue-free journeys for many goals', async () => {
    const cart = await demo(
      'journey',
      'Recover abandoned carts with 10% off on the second reminder',
    );
    expect(cart.journey).toMatchObject({ trigger: 'checkout_abandoned', stopWhenOrdered: true });
    expect(cart.journey!.steps.map((s) => s.kind)).toEqual([
      'wait',
      'send_whatsapp',
      'wait',
      'send_whatsapp',
    ]);
    // An existing template already has the obvious name.
    expect(cart.messages[0]!.templateName).toBe('checkout_abandoned_1_2');
    expect((await demo('journey', 'Welcome new customers')).journey!.trigger).toBe(
      'customer_created',
    );
    expect(
      (await demo('journey', 'Replenishment reminder when they run out')).journey!.trigger,
    ).toBe('order_due');
    expect((await demo('journey', 'Birthday wishes with 15% off')).journey!.trigger).toBe(
      'birthday',
    );
    expect((await demo('journey', 'Back in stock alerts')).journey!.trigger).toBe('back_in_stock');
    expect((await demo('journey', 'Price drop alert')).journey!.trigger).toBe('price_drop');
    expect((await demo('journey', 'Win back customers who are lapsing')).journey!.trigger).toBe(
      'churn_risk_high',
    );
  });

  it('applies refines from later turns', async () => {
    const goal = 'Diwali sale, 20% off for repeat buyers';
    const base = await demo('campaign', goal);
    const shorter = await demo('campaign', goal, 'make it shorter');
    expect(shorter.messages[0]!.body.length).toBeLessThan(base.messages[0]!.body.length);

    const hinglish = await demo('campaign', goal, 'in Hinglish please');
    expect(hinglish.messages[0]!.language).toBe('en');
    expect(hinglish.messages[0]!.body).toMatch(/shuru ho gayi/);

    const hindi = await demo('campaign', goal, 'write it in Hindi');
    expect(hindi.messages[0]!.language).toBe('hi');
    expect(hindi.messages[0]!.body).toMatch(/[ऀ-ॿ]/);

    const evening = await demo('campaign', goal, 'send tomorrow evening');
    expect(evening.timing!.localTime).toBe('19:00');

    const ab = await demo('campaign', goal, 'run an A/B test');
    expect(ab.abTest).toBe(true);
    expect(ab.messages).toHaveLength(2);
    expect(ab.messages[0]!.templateName).not.toBe(ab.messages[1]!.templateName);

    const mumbai = await demo('campaign', goal, 'only Mumbai');
    expect(mumbai.audience!.rules).toContainEqual(
      expect.objectContaining({ field: 'city', op: 'is', value: 'Mumbai' }),
    );
    expect(mumbai.audience!.name).toContain('Mumbai');

    const hindiCart = await demo('journey', 'Cart recovery', 'shorter and in Hindi');
    expect(hindiCart.messages.every((m) => m.language === 'hi')).toBe(true);

    // A fix pass with feedback still returns a valid plan.
    const fixed = await new DemoPlanner().plan(
      request('campaign', [goal], { feedback: ['The send time is in the past.'], previous: base }),
    );
    expect(planIssues(parseMarketingPlan(fixed.plan, 'campaign'), checkCtx())).toEqual([]);
  });

  it('refuses an empty conversation', async () => {
    await expect(
      new DemoPlanner().plan({ ...request('campaign', ['x']), history: [] }),
    ).rejects.toBeInstanceOf(AiProviderError);
  });
});

function fakeClient(response: Partial<Anthropic.Beta.BetaMessage>, seen: unknown[]) {
  return {
    beta: {
      messages: {
        create: async (body: unknown, opts?: { timeout?: number }) => {
          seen.push(body);
          if (opts) expect(opts.timeout).toBeGreaterThan(0);
          return {
            model: 'claude-opus-5-5',
            stop_reason: 'end_turn',
            usage: {
              input_tokens: 300,
              output_tokens: 900,
              cache_read_input_tokens: 4000,
              cache_creation_input_tokens: 10,
            },
            content: [],
            ...response,
          };
        },
      },
    },
  } as unknown as Anthropic;
}

describe('AnthropicPlanner', () => {
  it('sends the cached prompt, context and feedback as system messages, and the schema', async () => {
    const seen: unknown[] = [];
    const plan = { kind: 'campaign', title: 'Diwali' };
    const p = new AnthropicPlanner({
      client: fakeClient(
        { content: [{ type: 'text', text: JSON.stringify(plan) } as Anthropic.Beta.BetaTextBlock] },
        seen,
      ),
    });
    const out = await p.plan(
      request('campaign', ['Diwali sale 20% off', 'shorter'], {
        system: 'SYSTEM',
        context: 'Brand: Glow',
        feedback: ['Message: put words between variables, not just a space.'],
        previous: { title: 'old' },
      }),
    );
    expect(out).toEqual({
      plan,
      model: 'claude-opus-5-5',
      usage: { input: 310, output: 900, cached: 4000 },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- request body shape checked field by field
    const body = seen[0] as Record<string, any>;
    expect(body.model).toBe('claude-opus-5-5');
    expect(body.max_tokens).toBe(16000);
    expect(body.betas).toEqual(['server-side-fallback-2026-07-01']);
    expect(body.fallbacks).toBe('default');
    expect(body.output_config).toEqual({
      effort: 'medium',
      format: { type: 'json_schema', schema: PLAN_OUTPUT_SCHEMA },
    });
    expect(body.system).toEqual([
      { type: 'text', text: 'SYSTEM', cache_control: { type: 'ephemeral' } },
    ]);
    expect(body.messages.slice(0, 3)).toEqual([
      { role: 'user', content: 'Diwali sale 20% off' },
      { role: 'assistant', content: 'Drafted a plan.' },
      { role: 'user', content: 'shorter' },
    ]);
    expect(body.messages[3].role).toBe('system');
    expect(body.messages[3].content).toContain('Brand: Glow');
    expect(body.messages[3].content).toContain('campaign');
    expect(body.messages[3].content).toContain('<brand_data>');
    expect(body.messages[3].content).toContain('{"title":"old"}');
    expect(body.messages[3].content).toContain('- Message: put words between variables');
    // One system message only: two in a row are not allowed.
    expect(body.messages).toHaveLength(4);
  });

  it('sends no draft message on a first request', async () => {
    const seen: unknown[] = [];
    await new AnthropicPlanner({
      model: 'claude-test',
      client: fakeClient(
        { content: [{ type: 'text', text: '{"kind":"journey"}' } as Anthropic.Beta.BetaTextBlock] },
        seen,
      ),
    }).plan(request('journey', ['Welcome series']));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- request body shape
    const body = seen[0] as Record<string, any>;
    expect(body.model).toBe('claude-test');
    expect(body.messages).toHaveLength(2);
    expect(body.messages[1].content).toContain('journey');
  });

  it('maps refusals, cut-offs and bad output to provider errors', async () => {
    const req = request('campaign', ['Diwali sale']);
    await expect(
      new AnthropicPlanner({ client: fakeClient({ stop_reason: 'refusal' }, []) }).plan(req),
    ).rejects.toMatchObject({ kind: 'refused' });
    await expect(
      new AnthropicPlanner({ client: fakeClient({ stop_reason: 'refusal' }, []) }).plan(req),
    ).rejects.toBeInstanceOf(AiProviderError);
    await expect(
      new AnthropicPlanner({ client: fakeClient({ stop_reason: 'max_tokens' }, []) }).plan(req),
    ).rejects.toMatchObject({ kind: 'invalid_output' });
    await expect(
      new AnthropicPlanner({
        client: fakeClient(
          { content: [{ type: 'text', text: 'not json' } as Anthropic.Beta.BetaTextBlock] },
          [],
        ),
      }).plan(req),
    ).rejects.toMatchObject({ kind: 'invalid_output' });
    await expect(
      new AnthropicPlanner({ client: fakeClient({}, []) }).plan({ ...req, history: [] }),
    ).rejects.toMatchObject({ kind: 'invalid_output' });
  });
});

describe('aiPlanner', () => {
  const key = process.env.ANTHROPIC_API_KEY;
  afterEach(() => {
    if (key === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = key;
  });
  it('uses Claude with a key and the demo planner without', () => {
    delete process.env.ANTHROPIC_API_KEY;
    expect(aiPlanner().name).toBe('demo');
    process.env.ANTHROPIC_API_KEY = 'sk-test';
    expect(aiPlanner().name).toBe('anthropic');
  });
});

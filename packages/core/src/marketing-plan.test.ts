import { describe, expect, it } from 'vitest';
import { cleanDraft } from './journey-editor';
import { validateDefinition } from './journeys';
import {
  PLAN_LIMITS,
  PLAN_OUTPUT_SCHEMA,
  PlanError,
  describePlanAudience,
  describePlanForHistory,
  estimatePlanCostInr,
  parseMarketingPlan,
  planIssues,
  planSendAt,
  planToJourneyDefinition,
  planToSegmentDefinition,
  planToTemplateDraft,
  plannerContext,
  plannerSystemPrompt,
  type BrandContext,
  type MarketingPlan,
  type PlanMessage,
} from './marketing-plan';
import { hasErrors, lintTemplate } from './templates';

const message = (over: Partial<PlanMessage> = {}): PlanMessage => ({
  templateName: 'diwali_repeat_20',
  category: 'marketing',
  language: 'en',
  header: 'Diwali sale is live',
  body: 'Hi {{1}}, our Diwali sale is here! Use code {{2}} for 20% off your next order at {{3}}. See you soon.',
  footer: 'Reply STOP to unsubscribe',
  buttons: [{ type: 'quick_reply', text: 'Shop now', url: null }],
  variables: [
    { slot: 'body.1', meaning: 'first_name', sample: 'Asha', fallback: null },
    { slot: 'body.2', meaning: 'coupon_code', sample: 'DIWALI20', fallback: null },
    { slot: 'body.3', meaning: 'store_name', sample: 'Glow', fallback: null },
  ],
  ...over,
});

const campaign = (over: Partial<MarketingPlan> = {}): MarketingPlan => ({
  kind: 'campaign',
  title: 'Diwali sale for repeat buyers',
  summary: 'Repeat buyers get 20% off two days before Diwali.',
  audience: {
    name: 'Repeat buyers',
    why: 'They already trust the brand.',
    match: 'all',
    rules: [{ field: 'total_orders', op: 'gte', value: 2, channel: null, purpose: null }],
  },
  messages: [message()],
  abTest: false,
  timing: { sendAt: 'later', localDate: '2027-01-10', localTime: '11:00', why: 'Late morning.' },
  journey: null,
  tips: [],
  ...over,
});

const journey = (over: Partial<MarketingPlan> = {}): MarketingPlan => ({
  kind: 'journey',
  title: 'Cart recovery',
  summary: 'Two nudges after a cart is left.',
  audience: null,
  messages: [
    message({ templateName: 'cart_nudge_1', header: null }),
    message({ templateName: 'cart_nudge_2', header: null }),
  ],
  abTest: false,
  timing: null,
  journey: {
    trigger: 'checkout_abandoned',
    steps: [
      { kind: 'wait', waitHours: 1, messageIndex: null },
      { kind: 'send_whatsapp', waitHours: null, messageIndex: 0 },
      { kind: 'wait', waitHours: 23, messageIndex: null },
      { kind: 'send_whatsapp', waitHours: null, messageIndex: 1 },
    ],
    stopWhenOrdered: true,
  },
  tips: [],
  ...over,
});

const ctx = {
  audienceCount: 1200,
  now: new Date('2027-01-01T06:00:00Z'),
  timezone: 'Asia/Kolkata',
  quietHours: { start: '21:00', end: '09:00' },
};

const UUIDS = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];

describe('PLAN_OUTPUT_SCHEMA', () => {
  it('closes every object and requires every key', () => {
    const walk = (s: unknown): void => {
      if (Array.isArray(s)) return s.forEach(walk);
      if (!s || typeof s !== 'object') return;
      const o = s as Record<string, unknown>;
      if (o.type === 'object') {
        expect(o.additionalProperties).toBe(false);
        expect([...(o.required as string[])].sort()).toEqual(
          Object.keys(o.properties as object).sort(),
        );
      }
      for (const k of ['minLength', 'maxLength', 'minimum', 'maximum', 'pattern', '$ref'])
        expect(o[k]).toBeUndefined();
      Object.values(o).forEach(walk);
    };
    walk(PLAN_OUTPUT_SCHEMA);
  });
});

describe('parseMarketingPlan', () => {
  it('trims, clamps and drops what does not belong to the kind', () => {
    const raw = {
      ...campaign(),
      title: `  ${'x'.repeat(200)}  `,
      tips: ['a', '', 'b', 'c', 'd', 'e', 'f', 7],
      audience: {
        name: ' Repeat ',
        why: 'w',
        match: 'weird',
        rules: Array.from({ length: 12 }, () => ({
          field: 'Total_Orders',
          op: 'GTE',
          value: 2,
          channel: 'sms',
          purpose: null,
        })),
      },
      messages: [
        { ...message(), templateName: 'Diwali Sale!!', language: 'english', category: 'promo' },
        message({ templateName: 'b' }),
        message({ templateName: 'c' }),
        message({ templateName: 'd' }),
      ],
      journey: { trigger: 'birthday', steps: [], stopWhenOrdered: true },
      extra: 'ignored',
    };
    const p = parseMarketingPlan(raw, 'campaign');
    expect(p.title).toHaveLength(PLAN_LIMITS.titleMax);
    expect(p.tips).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(p.audience!.match).toBe('all');
    expect(p.audience!.name).toBe('Repeat');
    expect(p.audience!.rules).toHaveLength(PLAN_LIMITS.maxRules);
    expect(p.audience!.rules[0]).toEqual({
      field: 'total_orders',
      op: 'gte',
      value: 2,
      channel: null,
      purpose: null,
    });
    expect(p.messages).toHaveLength(1); // no A/B: one message
    expect(p.messages[0]).toMatchObject({
      templateName: 'diwali_sale',
      language: 'en',
      category: 'marketing',
    });
    expect(p.journey).toBeNull();
    expect('extra' in p).toBe(false);
  });

  it('keeps two versions for an A/B test and fixes times', () => {
    const p = parseMarketingPlan(
      {
        ...campaign(),
        abTest: true,
        messages: [message(), message({ templateName: 'b' }), message({ templateName: 'c' })],
        timing: { sendAt: 'later', localDate: '10-01-2027', localTime: '9:30', why: '' },
      },
      'campaign',
    );
    expect(p.messages).toHaveLength(2);
    expect(p.timing).toEqual({ sendAt: 'later', localDate: null, localTime: '09:30', why: '' });
  });

  it('cleans journeys: waits clamped, bad steps dropped, campaign parts nulled', () => {
    const p = parseMarketingPlan(
      {
        ...journey(),
        audience: campaign().audience,
        abTest: true,
        journey: {
          trigger: ' Checkout_Abandoned ',
          steps: [
            { kind: 'wait', waitHours: 5000, messageIndex: 3 },
            { kind: 'wait', waitHours: 0.2, messageIndex: null },
            { kind: 'condition' },
            { kind: 'send_whatsapp', waitHours: 4, messageIndex: 1.5 },
            ...Array.from({ length: 10 }, () => ({ kind: 'send_whatsapp', messageIndex: 0 })),
          ],
          stopWhenOrdered: 'yes',
        },
      },
      'journey',
    );
    expect(p.audience).toBeNull();
    expect(p.abTest).toBe(false);
    expect(p.journey!.trigger).toBe('checkout_abandoned');
    expect(p.journey!.steps).toHaveLength(PLAN_LIMITS.maxSteps);
    expect(p.journey!.steps[0]).toEqual({ kind: 'wait', waitHours: 720, messageIndex: null });
    expect(p.journey!.steps[1]!.waitHours).toBe(1);
    expect(p.journey!.steps[2]).toEqual({
      kind: 'send_whatsapp',
      waitHours: null,
      messageIndex: null,
    });
    expect(p.journey!.stopWhenOrdered).toBe(true);
  });

  it('drops invalid buttons and variables', () => {
    const p = parseMarketingPlan(
      {
        ...campaign(),
        messages: [
          {
            ...message(),
            buttons: [
              { type: 'url', text: 'Shop', url: null },
              { type: 'url', text: 'Shop', url: 'https://glow.in/sale' },
              { type: 'call', text: 'x', url: null },
              { type: 'quick_reply', text: 'A very very long button label here', url: null },
            ],
            variables: [
              { slot: 'body.1', meaning: 'nickname', sample: 'Asha', fallback: '' },
              { slot: 'body.1', meaning: 'first_name', sample: 'Dup', fallback: null },
              { slot: 'footer.1', meaning: 'static', sample: 'x', fallback: null },
            ],
          },
        ],
      },
      'campaign',
    );
    const m = p.messages[0]!;
    expect(m.buttons).toEqual([
      { type: 'url', text: 'Shop', url: 'https://glow.in/sale' },
      { type: 'quick_reply', text: 'A very very long button l', url: null },
    ]);
    expect(m.variables).toEqual([
      { slot: 'body.1', meaning: 'static', sample: 'Asha', fallback: null },
    ]);
  });

  it('rejects plans missing required parts', () => {
    expect(() => parseMarketingPlan(null, 'campaign')).toThrow(PlanError);
    expect(() => parseMarketingPlan('{}', 'campaign')).toThrow(PlanError);
    expect(() => parseMarketingPlan({ ...campaign(), title: ' ' }, 'campaign')).toThrow(/title/);
    expect(() => parseMarketingPlan({ ...campaign(), messages: [] }, 'campaign')).toThrow(
      /message/,
    );
    expect(() =>
      parseMarketingPlan({ ...campaign(), messages: [{ ...message(), body: '  ' }] }, 'campaign'),
    ).toThrow(/message/);
    expect(() => parseMarketingPlan({ ...campaign(), audience: null }, 'campaign')).toThrow(
      /audience/,
    );
    expect(() => parseMarketingPlan({ ...campaign(), timing: null }, 'campaign')).toThrow(/timing/);
    expect(() => parseMarketingPlan(campaign(), 'journey')).toThrow(/trigger/);
  });

  it('round-trips a good plan unchanged', () => {
    expect(parseMarketingPlan(JSON.parse(JSON.stringify(campaign())), 'campaign')).toEqual(
      campaign(),
    );
    expect(parseMarketingPlan(JSON.parse(JSON.stringify(journey())), 'journey')).toEqual(journey());
  });
});

describe('planToSegmentDefinition', () => {
  it('adds WhatsApp marketing consent to an "all" audience', () => {
    expect(planToSegmentDefinition(campaign().audience!)).toEqual({
      match: 'all',
      rules: [
        { field: 'total_orders', op: 'gte', value: 2 },
        { field: 'consent', channel: 'whatsapp', purpose: 'marketing', op: 'is', value: 'granted' },
      ],
    });
  });

  it('does not add consent twice', () => {
    const g = planToSegmentDefinition({
      name: 'x',
      why: '',
      match: 'all',
      rules: [
        { field: 'consent', op: 'is', value: 'granted', channel: 'whatsapp', purpose: 'marketing' },
      ],
    });
    expect(g.rules).toHaveLength(1);
  });

  it('wraps an "any" audience, coerces values and handles "never"', () => {
    const g = planToSegmentDefinition({
      name: 'Loyal',
      why: '',
      match: 'any',
      rules: [
        { field: 'rfm_segment', op: 'is', value: 'Champions', channel: null, purpose: null },
        {
          field: 'last_order_at',
          op: 'more_than_days_ago',
          value: '90',
          channel: null,
          purpose: null,
        },
        { field: 'first_order_at', op: 'never', value: null, channel: null, purpose: null },
      ],
    });
    expect(g).toEqual({
      match: 'all',
      rules: [
        {
          match: 'any',
          rules: [
            { field: 'rfm_segment', op: 'is', value: 'champions' },
            { field: 'last_order_at', op: 'more_than_days_ago', value: 90 },
            { field: 'first_order_at', op: 'never' },
          ],
        },
        { field: 'consent', channel: 'whatsapp', purpose: 'marketing', op: 'is', value: 'granted' },
      ],
    });
    expect(describePlanAudience({ name: 'x', why: '', match: 'any', rules: [] })).toEqual([
      'WhatsApp marketing consent is opted in',
    ]);
  });

  it('throws PlanError for unknown fields and bad values', () => {
    const a = (field: string, op: string, value: string | number | null) => ({
      name: 'x',
      why: '',
      match: 'all' as const,
      rules: [{ field, op, value, channel: null, purpose: null }],
    });
    expect(() => planToSegmentDefinition(a('favourite_colour', 'is', 'red'))).toThrow(PlanError);
    expect(() => planToSegmentDefinition(a('rfm_segment', 'is', 'vips'))).toThrow(/RFM/);
    expect(() => planToSegmentDefinition(a('total_orders', 'between', 2))).toThrow(PlanError);
    expect(describePlanAudience(a('favourite_colour', 'is', 'red'))[0]).toMatch(/unknown field/);
  });
});

describe('planToTemplateDraft', () => {
  it('builds a draft that passes the template lint with no errors', () => {
    const d = planToTemplateDraft(message());
    expect(lintTemplate(d).filter((i) => i.severity !== 'info')).toEqual([]);
    expect(d.header).toEqual({ type: 'text', text: 'Diwali sale is live' });
    expect(d.variables).toEqual({
      'body.1': { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' },
      'body.2': { sample: 'DIWALI20', binding: 'static', fallback: 'DIWALI20' },
      'body.3': { sample: 'Glow', binding: 'shop.name', fallback: 'Glow' },
    });
    expect(planToTemplateDraft(message({ header: null, footer: null })).header).toEqual({
      type: 'none',
    });
  });

  it('lint catches a placeholder at the end', () => {
    const d = planToTemplateDraft(message({ body: 'Your code is {{2}}, {{1}}' }));
    expect(hasErrors(lintTemplate(d))).toBe(true);
  });
});

describe('planToJourneyDefinition', () => {
  it('chains trigger -> steps -> finish, with an order goal, and survives cleanDraft', () => {
    const def = planToJourneyDefinition(journey(), UUIDS);
    expect(def.trigger.type).toBe('checkout_abandoned');
    expect(def.nodes.map((n) => [n.id, n.type])).toEqual([
      ['wait_1', 'wait_delay'],
      ['whatsapp_2', 'send_whatsapp'],
      ['wait_3', 'wait_delay'],
      ['whatsapp_4', 'send_whatsapp'],
      ['finish', 'exit'],
    ]);
    expect(def.nodes[0]!.config).toEqual({ duration: 'PT1H' });
    expect(def.nodes[2]!.config).toEqual({ duration: 'PT23H' });
    expect(def.nodes[3]!.config).toEqual({ template_id: UUIDS[1] });
    expect(def.edges[0]).toEqual({ from: 'trigger', to: 'wait_1' });
    expect(def.edges.at(-1)).toEqual({ from: 'whatsapp_4', to: 'finish' });
    expect(def.goals).toEqual([
      {
        id: 'goal_order_created',
        event: 'order_created',
        action: 'exit',
        counts_as_conversion: true,
      },
    ]);
    expect(validateDefinition(def)).toEqual([]);
    expect(cleanDraft(def, def)).toEqual(def);
  });

  it('has no goal when it should not stop on orders', () => {
    const p = journey();
    p.journey!.stopWhenOrdered = false;
    expect(planToJourneyDefinition(p, UUIDS).goals).toEqual([]);
  });

  it('throws PlanError on unknown triggers and missing templates', () => {
    const bad = journey();
    bad.journey!.trigger = 'moon_phase';
    expect(() => planToJourneyDefinition(bad, UUIDS)).toThrow(PlanError);
    expect(() => planToJourneyDefinition(journey(), [UUIDS[0]!])).toThrow(/Step 4/);
    expect(() => planToJourneyDefinition(campaign(), UUIDS)).toThrow(PlanError);
  });
});

describe('planIssues', () => {
  it('finds nothing wrong with good plans', () => {
    expect(planIssues(campaign(), ctx)).toEqual([]);
    expect(planIssues(journey(), { ...ctx, audienceCount: null })).toEqual([]);
  });

  it('finds each kind of problem', () => {
    const has = (p: MarketingPlan, re: RegExp, c = ctx) =>
      expect(planIssues(p, c).some((i) => re.test(i))).toBe(true);
    const badRules = campaign();
    badRules.audience!.rules[0]!.field = 'shoe_size';
    has(badRules, /unknown field/);
    has(campaign(), /No one matches/, { ...ctx, audienceCount: 0 });
    has(
      campaign({ messages: [message({ body: 'Hi {{1}} {{2}} and welcome to {{3}} today' })] }),
      /between variables/,
    );
    has(
      campaign({
        timing: { sendAt: 'later', localDate: '2026-12-01', localTime: '11:00', why: '' },
      }),
      /past/,
    );
    has(
      campaign({
        timing: { sendAt: 'later', localDate: '2027-01-10', localTime: '22:30', why: '' },
      }),
      /quiet hours/,
    );
    has(
      campaign({
        timing: { sendAt: 'later', localDate: '2027-06-10', localTime: '11:00', why: '' },
      }),
      /90 days/,
    );
    has(
      campaign({ timing: { sendAt: 'later', localDate: null, localTime: null, why: '' } }),
      /date and time/,
    );
    const unknownTrigger = journey();
    unknownTrigger.journey!.trigger = 'moon_phase';
    has(unknownTrigger, /not a journey trigger/);
    const outOfRange = journey();
    outOfRange.journey!.steps[3]!.messageIndex = 5;
    has(outOfRange, /not in the plan/);
    has(outOfRange, /Message 2 is never sent/);
    has(
      journey({ messages: [message({ templateName: 'same' }), message({ templateName: 'same' })] }),
      /used twice/,
    );
    has(
      campaign({
        messages: [message({ variables: message().variables.slice(0, 2) })],
      }),
      /body\.3 has no variable details/,
    );
    has(
      campaign({
        messages: [
          message({
            variables: [
              ...message().variables,
              { slot: 'body.4', meaning: 'static', sample: 'x', fallback: null },
            ],
          }),
        ],
      }),
      /body\.4 is not used/,
    );
    has(campaign({ abTest: true }), /two versions/);
  });

  it('does not check the clock for "send now"', () => {
    expect(
      planIssues(
        campaign({ timing: { sendAt: 'now', localDate: null, localTime: null, why: '' } }),
        ctx,
      ),
    ).toEqual([]);
  });

  it('works out the send instant in the brand time zone', () => {
    expect(planSendAt(campaign().timing!, 'Asia/Kolkata')!.toISOString()).toBe(
      '2027-01-10T05:30:00.000Z',
    );
  });
});

describe('prompt, context, history and cost', () => {
  const brand: BrandContext = {
    brandName: 'Glow',
    timezone: 'Asia/Kolkata',
    today: '2026-12-26',
    currency: 'INR',
    contacts: 5000,
    whatsappMarketing: 3200,
    emailMarketing: 1200,
    cohorts: [{ cohort: 'champions', count: 300 }],
    churnHigh: 400,
    orderDueNext7: 90,
    codShare: 0.62,
    medianOrderValue: 899,
    topCities: [{ city: 'Mumbai', count: 800 }],
    products: [{ title: 'Vitamin C serum', price: 649 }],
    recentCampaigns: [
      {
        name: 'Black Friday',
        sentAt: '2026-11-27',
        sent: 2000,
        readRate: 0.81,
        clickRate: 0.12,
        orders: 40,
        revenue: 36000,
      },
    ],
    templates: [{ name: 'welcome_1', category: 'marketing', status: 'approved' }],
    liveJourneys: ['checkout_abandoned'],
    quietHours: { start: '21:00', end: '09:00' },
  };

  it('keeps the system prompt stable and free of dates', () => {
    const s = plannerSystemPrompt();
    expect(s).toBe(plannerSystemPrompt());
    expect(s).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(s).toContain('last_order_at');
    expect(s).toContain('checkout_abandoned');
    expect(s).toContain('Reply STOP to unsubscribe');
  });

  it('puts the brand data in the context', () => {
    const c = plannerContext(brand);
    expect(c).toContain('Today: 2026-12-26 (Saturday)');
    expect(c).toContain('Top cities: Mumbai (800)');
    expect(c).toContain('Cash-on-delivery share of orders: 62%');
    expect(c).toContain('- Vitamin C serum, ₹649');
    expect(c).toContain('Journeys already live (trigger types): checkout_abandoned');
  });

  it('describes a plan compactly', () => {
    const h = describePlanForHistory(campaign());
    expect(h).toContain('Drafted campaign "Diwali sale for repeat buyers"');
    expect(h).toContain('total_orders gte 2');
    expect(h).toContain('Timing: 2027-01-10 11:00.');
    expect(describePlanForHistory(journey())).toContain(
      'Journey on checkout_abandoned: wait 1h -> send message 1 -> wait 23h -> send message 2; stops when they order.',
    );
  });

  it('estimates campaign cost at the India marketing rate', () => {
    expect(estimatePlanCostInr(campaign(), 1000)).toBe(863.1);
    expect(estimatePlanCostInr(campaign(), 0)).toBe(0);
    expect(estimatePlanCostInr(journey(), 1000)).toBeNull();
  });
});

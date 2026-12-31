import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BROADCAST_SOURCES, buildSendComponents } from './campaigns';
import {
  definitionChanges,
  describeDuration,
  evaluateRules,
  formatButtonPayload,
  formatInr,
  isReorderSlotTrigger,
  REORDER_SLOT_DEFAULT_DAYS,
  reorderSlotDays,
  reorderSlotNote,
  reorderSlotShortNote,
  reorderSlotTaken,
  matchTextChoice,
  nextNodeId,
  objectLookup,
  describeRules,
  orderedNodes,
  parseButtonPayload,
  parseDuration,
  renderPlaceholders,
  validateDefinition,
  type JourneyDefinition,
  type WaitChoice,
} from './journeys';
import { emptyDraft } from './templates';

const seed = readFileSync(
  fileURLToPath(new URL('../../../db/seed/001_seed.sql', import.meta.url)),
  'utf8',
);
function playbook(key: string): JourneyDefinition {
  const at = seed.indexOf(`('${key}'`);
  const start = seed.indexOf('$j$', at) + 3;
  return JSON.parse(seed.slice(start, seed.indexOf('$j$', start))) as JourneyDefinition;
}

describe('durations', () => {
  it('parses ISO-8601 durations', () => {
    expect(parseDuration('PT30M')).toBe(30 * 60_000);
    expect(parseDuration('P1D')).toBe(86_400_000);
    expect(parseDuration('P1DT12H')).toBe(36 * 3_600_000);
    expect(parseDuration('P2W')).toBe(14 * 86_400_000);
    for (const bad of ['P', 'PT', '1D', 'P1H', '', null, 5]) expect(parseDuration(bad)).toBeNull();
    expect(describeDuration('PT12H')).toBe('12 hours');
    expect(describeDuration('P1D')).toBe('1 day');
  });
});

describe('playbook definitions', () => {
  it('the seeded cart and COD playbooks pass the validator', () => {
    expect(validateDefinition(playbook('abandoned_cart_3_step'))).toEqual([]);
    expect(validateDefinition(playbook('cod_confirmation'))).toEqual([]);
  });

  it('the COD-to-prepaid payment wait needs only "paid" and "timeout" paths', () => {
    const c2p = playbook('cod_to_prepaid');
    expect(validateDefinition(c2p)).toEqual([]);
    expect(nextNodeId(c2p, 'n_wait_pay', 'event')).toBe('n_mark_paid');
    c2p.edges = c2p.edges.filter((e) => !(e.from === 'n_wait_pay' && e.port === 'event'));
    expect(validateDefinition(c2p).map((p) => p.message)).toContain(
      '"Wait for the payment" has no path for “Paid”.',
    );
  });

  it('fills payment amounts, and the payment link button with its short-link code', () => {
    const d = {
      ...emptyDraft(),
      body: 'Save {{1}}, pay {{2}}',
      buttons: [{ type: 'url' as const, text: 'Pay', url: 'https://go.test/l/{{1}}' }],
      variables: {
        'body.1': { sample: '₹50', binding: 'payment.saving' as const },
        'body.2': { sample: '₹949', binding: 'payment.amount' as const },
        'button.0.1': { sample: 'x', binding: 'payment.url' as const },
      },
    };
    const out = buildSendComponents(d, {
      paymentSaving: '₹50',
      paymentAmount: '₹1,249',
      paymentUrl: 'https://go.test/pay/abc',
      linkCode: 'Ab12Cd34Ef',
    });
    expect(out.missing).toEqual([]);
    expect(JSON.stringify(out.components)).toContain('₹1,249');
    expect(JSON.stringify(out.components)).toContain('Ab12Cd34Ef');
    expect(buildSendComponents(d, { paymentAmount: '₹1,249' }).missing).toEqual([
      'body.1',
      'button.0.1',
    ]);
  });

  it('follows ports and orders steps from the trigger', () => {
    const cod = playbook('cod_confirmation');
    expect(nextNodeId(cod, 'trigger')).toBe('n_ask');
    expect(nextNodeId(cod, 'n_wait1', 'choice:cancel')).toBe('n_tag_cancel_req');
    expect(nextNodeId(cod, 'n_wait1', 'timeout')).toBe('n_remind');
    expect(nextNodeId(cod, 'n_wait1', 'choice:nope')).toBeNull();
    expect(orderedNodes(cod)[0]!.id).toBe('n_ask');
    expect(orderedNodes(cod)).toHaveLength(cod.nodes.length);
  });

  it('reports structural problems', () => {
    const d = playbook('abandoned_cart_3_step');
    d.edges = d.edges.filter((e) => e.from !== 'n_tag');
    d.nodes.push({ id: 'n_lonely', type: 'exit', config: {} });
    d.edges.push({ from: 'n_cart3', to: 'n_cart1' });
    const msgs = validateDefinition(d).map((p) => p.message);
    expect(msgs.some((m) => m.includes('leads nowhere'))).toBe(true);
    expect(msgs.some((m) => m.includes('never be reached'))).toBe(true);
    expect(msgs).toContain('The journey loops back on itself.');
    const unsupported = playbook('cod_confirmation');
    unsupported.nodes[0]!.type = 'split_random';
    expect(validateDefinition(unsupported).map((p) => p.message)).toContain(
      'Random split steps are not supported yet.',
    );
  });
});

describe('rules', () => {
  const lookup = objectLookup({
    context: {
      checkout: { total: 1299, has_contact: true },
      order: { financial_status: 'pending' },
    },
    enrollment: { contact_id: 'c1' },
    order: { contact_id: 'c1' },
  });
  it('evaluates the playbook filters and goal matches', () => {
    expect(evaluateRules(playbook('abandoned_cart_3_step').trigger.filters, lookup)).toBe(true);
    expect(
      evaluateRules(
        { op: 'and', rules: [{ field: 'context.checkout.total', operator: 'gt', value: 5000 }] },
        lookup,
      ),
    ).toBe(false);
    expect(
      evaluateRules(
        {
          op: 'and',
          rules: [
            { field: 'order.contact_id', operator: 'eq', value: '{{enrollment.contact_id}}' },
          ],
        },
        lookup,
      ),
    ).toBe(true);
    expect(
      evaluateRules(
        {
          op: 'or',
          rules: [
            { field: 'x', operator: 'exists' },
            { field: 'context.order.financial_status', operator: 'in', value: ['pending'] },
          ],
        },
        lookup,
      ),
    ).toBe(true);
    expect(evaluateRules(undefined, lookup)).toBe(true);
    expect(renderPlaceholders('checkout:{{context.checkout.total}}:{{missing}}', lookup)).toBe(
      'checkout:1299:',
    );
  });
});

describe('replies', () => {
  it('formats and parses quick-reply payloads', () => {
    const p = formatButtonPayload('0123456789', 'n_ask', 'confirm', 'ab12');
    expect(p).toBe('j1.0123456789.n_ask.confirm.ab12');
    expect(parseButtonPayload(p)).toEqual({
      shortId: '0123456789',
      nodeId: 'n_ask',
      choice: 'confirm',
      mac: 'ab12',
    });
    expect(parseButtonPayload('j1.xyz.n.c.ab12')).toBeNull();
    expect(parseButtonPayload('optout:marketing')).toBeNull();
  });

  it('matches typed answers to exactly one choice', () => {
    const choices = playbook('cod_confirmation').nodes.find((n) => n.id === 'n_wait1')!.config
      .choices as WaitChoice[];
    expect(matchTextChoice(choices, 'Haan!')).toBe('confirm');
    expect(matchTextChoice(choices, ' nahi ')).toBe('cancel');
    expect(matchTextChoice(choices, 'yes please')).toBeNull();
    expect(matchTextChoice(choices, '')).toBeNull();
  });
});

describe('journey send values', () => {
  it('names the items in a parcel, with a fallback when they are unknown', () => {
    const d = emptyDraft('order_shipped_partial', 'utility');
    d.body = 'Your parcel has {{1}}.';
    d.variables = {
      'body.1': {
        sample: 'Kurta ×1',
        binding: 'fulfillment.items',
        fallback: 'some of your items',
      },
    };
    const text = (v: Parameters<typeof buildSendComponents>[1]) =>
      JSON.stringify(buildSendComponents(d, v).components);
    expect(text({ parcelItems: 'Cotton kurta ×1, Dupatta ×2' })).toContain(
      'Cotton kurta ×1, Dupatta ×2',
    );
    expect(text({ parcelItems: null })).toContain('some of your items');
  });

  it('fills the welcome code, which a broadcast cannot use', () => {
    const d = emptyDraft('welcome_code_offer', 'marketing');
    d.body = 'Use code {{1}}.';
    d.variables = { 'body.1': { sample: 'WELCOME10', binding: 'shop.welcome_code' } };
    expect(
      JSON.stringify(buildSendComponents(d, { welcomeCode: 'SPRING15' }).components),
    ).toContain('SPRING15');
    expect(buildSendComponents(d, {}).missing).toEqual(['body.1']);
    expect(BROADCAST_SOURCES.has('shop.welcome_code')).toBe(false);
  });

  it('fills order fields, the recovery link and quick-reply payloads', () => {
    const d = emptyDraft('cod_confirm', 'utility');
    d.body = 'Hi {{1}}, confirm order {{2}} of {{3}}?';
    d.buttons = [
      { type: 'quick_reply', text: 'Yes, confirm' },
      { type: 'quick_reply', text: 'Cancel' },
    ];
    d.variables = {
      'body.1': { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' },
      'body.2': { sample: '#1001', binding: 'order.name' },
      'body.3': { sample: '₹999', binding: 'order.total' },
    };
    const { components, missing } = buildSendComponents(d, {
      firstName: null,
      orderName: '#7506',
      orderTotal: formatInr(1299),
      quickReplyPayloads: {
        0: 'j1.0123456789.n_ask.confirm.ab12',
        1: 'j1.0123456789.n_ask.cancel.cd34',
      },
    });
    expect(missing).toEqual([]);
    expect(components).toEqual([
      {
        type: 'body',
        parameters: [
          { type: 'text', text: 'there' },
          { type: 'text', text: '#7506' },
          { type: 'text', text: '₹1,299' },
        ],
      },
      {
        type: 'button',
        sub_type: 'quick_reply',
        index: '0',
        parameters: [{ type: 'payload', payload: 'j1.0123456789.n_ask.confirm.ab12' }],
      },
      {
        type: 'button',
        sub_type: 'quick_reply',
        index: '1',
        parameters: [{ type: 'payload', payload: 'j1.0123456789.n_ask.cancel.cd34' }],
      },
    ]);

    const cart = emptyDraft('cart_reminder_1', 'marketing');
    cart.body = 'You left {{1}} in your cart';
    cart.buttons = [{ type: 'url', text: 'Finish order', url: 'https://go.nudgely.test/l/{{1}}' }];
    cart.variables = {
      'body.1': { sample: 'tea', binding: 'checkout.first_item', fallback: 'your items' },
      'button.0.1': { sample: 'abc', binding: 'checkout.recovery_url' },
    };
    const r = buildSendComponents(cart, {
      checkoutFirstItem: 'Masala chai',
      linkCode: 'Ab12Cd34Ef',
      checkoutRecoveryUrl: 'https://shop.test/r',
    });
    expect(r.missing).toEqual([]);
    expect(JSON.stringify(r.components)).toContain('Masala chai');
    expect(JSON.stringify(r.components)).toContain('Ab12Cd34Ef');
    expect(formatInr('1299.5')).toBe('₹1,299.50');
    expect(formatInr(null)).toBe('');
  });
});

describe('describeRules', () => {
  it('reads like a sentence', () => {
    expect(
      describeRules({
        op: 'and',
        rules: [{ field: 'event.shipment_status', operator: 'eq', value: 'out_for_delivery' }],
      }),
    ).toBe('Parcel status is out for delivery');
    expect(
      describeRules({
        op: 'or',
        rules: [
          { field: 'workspace.settings.prepaid_incentive_enabled', operator: 'is_true' },
          { field: 'contact.orders_count', operator: 'gt', value: 0 },
        ],
      }),
    ).toBe('Prepaid incentive is turned on or Orders placed is more than 0');
    expect(
      describeRules({
        op: 'and',
        rules: [{ field: 'context.fulfillment.partial', operator: 'eq', value: true }],
      }),
    ).toBe('The order ships in more than one parcel');
    expect(describeRules(undefined)).toBe('Always');
  });
});

describe('orderedNodes', () => {
  it('lists a step after every step that leads to it', () => {
    const def = {
      schema_version: '1.0',
      trigger: { type: 'marketing_consent_granted' },
      nodes: ['a', 'check', 'yes', 'no', 'tag', 'end'].map((id) => ({
        id,
        type: 'exit',
        config: {},
      })),
      edges: [
        { from: 'trigger', to: 'a' },
        { from: 'a', to: 'check' },
        { from: 'check', to: 'tag', port: 'true' },
        { from: 'check', to: 'no', port: 'false' },
        { from: 'no', to: 'tag' },
        { from: 'tag', to: 'end' },
      ],
    } as unknown as JourneyDefinition;
    expect(orderedNodes(def).map((n) => n.id)).toEqual(['a', 'check', 'no', 'tag', 'end', 'yes']);
  });
});

describe('playbook update changes', () => {
  const base = (): JourneyDefinition =>
    ({
      schema_version: '1.0',
      trigger: { type: 'order_created' },
      goals: [{ id: 'g', type: 'order_created' }],
      nodes: [
        { id: 'w', type: 'wait_delay', config: { duration: 'PT1H' } },
        {
          id: 's',
          type: 'send_whatsapp',
          label: 'Reminder',
          config: { template_key: 'a', template_id: 't1' },
        },
        { id: 'x', type: 'exit', config: {} },
      ],
      edges: [
        { from: 'trigger', to: 'w' },
        { from: 'w', to: 's' },
        { from: 's', to: 'x' },
      ],
    }) as unknown as JourneyDefinition;

  it('says nothing when only key order differs', () => {
    const after = base();
    after.nodes[1]!.config = { template_id: 't1', template_key: 'a' };
    expect(definitionChanges(base(), after)).toEqual([]);
  });

  it('notices steps that swap places', () => {
    const after = base();
    after.edges = [
      { from: 'trigger', to: 's' },
      { from: 's', to: 'w' },
      { from: 'w', to: 'x' },
    ];
    expect(definitionChanges(base(), after)).toEqual(['Changes the order of the steps.']);
  });

  it('describes renamed, re-timed, removed and re-filtered steps in plain words', () => {
    const after = base();
    after.nodes[0]!.config.duration = 'P1D';
    after.nodes[1]!.label = 'Last call';
    after.nodes[1]!.config.template_key = 'b';
    after.nodes = after.nodes.filter((n) => n.id !== 'x');
    after.edges = after.edges.filter((e) => e.to !== 'x');
    after.trigger.filters = {
      op: 'and',
      rules: [{ field: 'order.total', operator: 'gte', value: 500 }],
    };
    after.goals = [];
    after.settings = { respect_quiet_hours: false };
    const out = definitionChanges(base(), after);
    expect(out.slice(0, 3)).toEqual([
      '“Wait” waits 1 day instead of 1 hour.',
      '“Reminder” is renamed “Last call”, sends a different message.',
      'Removes the step “Finish”.',
    ]);
    expect(out[3]).toMatch(/^Changes who starts it: /);
    expect(out.slice(4)).toEqual([
      'Changes when people leave early.',
      'Changes its sending rules (quiet hours, message limits or how long someone can stay in it).',
    ]);
  });
});

describe('shared reorder slot', () => {
  const now = new Date('2026-12-31T06:00:00Z');
  const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);
  it('covers the two reorder triggers only', () => {
    expect(isReorderSlotTrigger('order_due')).toBe(true);
    expect(isReorderSlotTrigger('reorder_due')).toBe(true);
    expect(isReorderSlotTrigger('churn_risk_high')).toBe(false);
  });
  it('uses the larger of the two windows, 21 days by default', () => {
    expect(reorderSlotDays(undefined, undefined)).toBe(REORDER_SLOT_DEFAULT_DAYS);
    expect(reorderSlotDays(30, undefined)).toBe(30);
    expect(reorderSlotDays(10, 45)).toBe(45);
    expect(reorderSlotDays('bad', 0, 999)).toBe(21);
  });
  it('is taken while the other journey runs or sent within the window', () => {
    expect(reorderSlotTaken([], undefined, now)).toBe(false);
    expect(reorderSlotTaken([{ active: true, lastSentAt: null }], undefined, now)).toBe(true);
    expect(reorderSlotTaken([{ active: false, lastSentAt: daysAgo(20) }], undefined, now)).toBe(
      true,
    );
    expect(reorderSlotTaken([{ active: false, lastSentAt: daysAgo(22) }], undefined, now)).toBe(
      false,
    );
    expect(
      reorderSlotTaken([{ active: false, lastSentAt: daysAgo(22), slotDays: 30 }], undefined, now),
    ).toBe(true);
    expect(reorderSlotTaken([{ active: false, lastSentAt: daysAgo(22) }], 30, now)).toBe(true);
  });
  it('explains on each card which one wins and how they differ', () => {
    expect(reorderSlotNote('order_due_reminder')).toContain('only the one that triggers first');
    expect(reorderSlotNote('order_due_reminder')).toContain('own predicted next order date');
    expect(reorderSlotNote('product_reorder')).toContain('each product’s usual reorder time');
    expect(reorderSlotNote(null, 'reorder_due')).toBe(reorderSlotNote('product_reorder'));
    expect(reorderSlotNote('win_back')).toBeNull();
    expect(reorderSlotShortNote(null, 'order_due')).toContain('first to trigger wins');
  });
});

import { describe, expect, it } from 'vitest';
import {
  DraftError,
  addNode,
  autoLayout,
  blankDefinition,
  choiceId,
  cleanDraft,
  cleanLayout,
  connect,
  fromDuration,
  nodePorts,
  removeNode,
  replyStepAfter,
  sameDefinition,
  setGoals,
  toDuration,
  updateNode,
} from './journey-editor';
import { validateDefinition, type JourneyDefinition } from './journeys';

function build(): JourneyDefinition {
  let def = blankDefinition('order_created');
  let r = addNode(def, 'send_whatsapp');
  def = r.def;
  const send = r.id;
  r = addNode(def, 'wait_until_event');
  def = r.def;
  const reply = r.id;
  def = connect(def, 'trigger', '', send);
  def = connect(def, send, '', reply);
  def = connect(def, reply, 'choice:yes', 'finish');
  def = connect(def, reply, 'choice:no', 'finish');
  def = connect(def, reply, 'timeout', 'finish');
  return def;
}

describe('journey editor operations', () => {
  it('builds a valid journey from the palette and keeps one path per port', () => {
    const def = build();
    expect(def.nodes.map((n) => n.id)).toEqual(['finish', 'whatsapp_1', 'reply_1']);
    expect(def.edges.filter((e) => e.from === 'trigger')).toEqual([
      { from: 'trigger', to: 'whatsapp_1' },
    ]);
    // A send with no template is a database-level problem; structurally the graph is complete.
    expect(validateDefinition(def)).toEqual([]);
    expect(replyStepAfter(def, 'whatsapp_1')?.id).toBe('reply_1');
    expect(nodePorts(def.nodes[2]!).map((p) => p.label)).toEqual(['Yes', 'No', 'No reply']);
    // Re-pointing a port replaces its path rather than adding a second one.
    const again = connect(def, 'reply_1', 'timeout', 'whatsapp_1');
    expect(again.edges.filter((e) => e.from === 'reply_1' && e.port === 'timeout')).toEqual([
      { from: 'reply_1', to: 'whatsapp_1', port: 'timeout' },
    ]);
    expect(validateDefinition(again).map((p) => p.message)).toContain(
      'The journey loops back on itself.',
    );
    // Nothing points back at the trigger, and the input is never changed in place.
    expect(connect(def, 'finish', '', 'trigger')).toBe(def);
    expect(def.edges).toHaveLength(5);
  });

  it('drops paths for removed choices and removed steps', () => {
    const def = build();
    const reply = def.nodes.find((n) => n.id === 'reply_1')!;
    const one = updateNode(def, 'reply_1', {
      config: { ...reply.config, choices: [{ id: 'yes', label: 'Yes' }] },
    });
    expect(one.edges.some((e) => e.port === 'choice:no')).toBe(false);
    expect(one.edges.some((e) => e.port === 'choice:yes')).toBe(true);
    const gone = removeNode(def, 'reply_1');
    expect(gone.edges.some((e) => e.from === 'reply_1' || e.to === 'reply_1')).toBe(false);
    expect(validateDefinition(gone).map((p) => p.message)).toContain(
      '"Send WhatsApp" leads nowhere.',
    );
  });

  it('lays out columns by path length with branches in port order', () => {
    const def = build();
    const layout = autoLayout(def);
    expect(layout.trigger).toEqual({ x: 0, y: 0 });
    expect(layout.whatsapp_1!.x).toBe(300);
    expect(layout.reply_1!.x).toBe(600);
    expect(layout.finish!.x).toBe(900);
    // Saved positions win; a step nothing leads to goes after the rest.
    const extra = addNode(def, 'wait_delay').def;
    const l2 = autoLayout(extra, { finish: { x: 5, y: 6 } });
    expect(l2.finish).toEqual({ x: 5, y: 6 });
    expect(l2.wait_1!.x).toBe(1200);
    expect(
      cleanLayout(
        { finish: { x: 1.4, y: '2' }, nope: { x: 1, y: 1 }, trigger: { x: 'a', y: 0 } },
        def,
      ),
    ).toEqual({ finish: { x: 1, y: 2 } });
  });

  it('turns durations and choice labels into stored values', () => {
    expect(toDuration(90, 'minutes')).toBe('PT90M');
    expect(toDuration(2, 'days')).toBe('P2D');
    expect(fromDuration('PT120M')).toEqual({ amount: 2, unit: 'hours' });
    expect(fromDuration('PT45M')).toEqual({ amount: 45, unit: 'minutes' });
    expect(choiceId('Yes, confirm!')).toBe('yes_confirm');
    expect(choiceId('Yes', ['yes'])).toBe('yes_2');
    expect(choiceId('🙂')).toBe('choice');
  });

  it('sets goals from the offered list and keeps playbook goals it does not know', () => {
    const def = {
      ...blankDefinition('checkout_abandoned'),
      goals: [{ id: 'g', event: 'custom_event' }],
    };
    const next = setGoals(def, ['order_created', 'bogus']);
    expect(next.goals!.map((g) => g.event)).toEqual(['custom_event', 'order_created']);
    expect(setGoals(next, []).goals!.map((g) => g.event)).toEqual(['custom_event']);
  });
});

describe('cleanDraft', () => {
  const base = build();

  it('keeps known settings per step type and drops the rest', () => {
    const input = JSON.parse(JSON.stringify(base)) as JourneyDefinition & Record<string, unknown>;
    input.nodes[1]!.config = {
      template_id: '0193f0c1-0000-7000-8000-000000000001',
      button_payloads: { 0: 'yes', 1: 'no', x: 'bad', 2: 'Bad Id' },
      evil: '<script>',
    };
    input.nodes.push({
      id: 'tag_1',
      type: 'update_contact',
      label: 'Tag',
      config: {
        add_tags: ['vip', 'bad tag!', 'x'.repeat(70)],
        set_attributes: { tier: 'gold', 'Bad Key': 'x' },
      },
    });
    input.edges.push(
      { from: 'reply_1', to: 'finish', port: 'choice:maybe' },
      { from: 'ghost', to: 'finish' },
      { from: 'finish', to: 'finish' },
    );
    const out = cleanDraft(input, base);
    expect(out.nodes[1]!.config).toEqual({
      template_id: '0193f0c1-0000-7000-8000-000000000001',
      button_payloads: { 0: 'yes', 1: 'no' },
    });
    expect(out.nodes[3]!.config).toEqual({ add_tags: ['vip'], set_attributes: { tier: 'gold' } });
    expect(out.edges).toEqual(base.edges);
    expect(out.trigger).toEqual(base.trigger);
  });

  it('keeps hidden playbook settings and refuses steps the editor cannot create', () => {
    const withLink: JourneyDefinition = {
      ...base,
      nodes: [
        ...base.nodes,
        {
          id: 'link',
          type: 'webhook_call',
          label: 'Payment link',
          config: { action: 'create_payment_link', discount: 50 },
        },
      ],
    };
    const input = JSON.parse(JSON.stringify(withLink)) as JourneyDefinition;
    input.nodes[3]!.config = { action: 'something_else' };
    input.nodes[1]!.config = { session_text: 'Hi {{contact.first_name}}' };
    const out = cleanDraft(input, {
      ...withLink,
      nodes: withLink.nodes.map((n) =>
        n.id === 'whatsapp_1'
          ? {
              ...n,
              config: {
                template_key: 'cart_1',
                template_id: '0193f0c1-0000-7000-8000-000000000001',
              },
            }
          : n,
      ),
    });
    expect(out.nodes[3]!.config).toEqual({ action: 'create_payment_link', discount: 50 });
    expect(out.nodes[1]!.config).toEqual({
      template_key: 'cart_1',
      session_text: 'Hi {{contact.first_name}}',
    });
    expect(() =>
      cleanDraft(
        { ...input, nodes: [...input.nodes, { id: 'hook', type: 'webhook_call', config: {} }] },
        withLink,
      ),
    ).toThrow(DraftError);
    expect(() =>
      cleanDraft({ nodes: [{ id: 'trigger', type: 'exit', config: {} }], edges: [] }, base),
    ).toThrow('invalid id');
    expect(() =>
      cleanDraft(
        {
          nodes: Array.from({ length: 81 }, (_, i) => ({ id: `n${i}`, type: 'exit', config: {} })),
          edges: [],
        },
        base,
      ),
    ).toThrow('at most 80');
    expect(() => cleanDraft('nope', base)).toThrow(DraftError);
  });

  it('cleans check rules and reply choices', () => {
    const input = JSON.parse(JSON.stringify(base)) as JourneyDefinition;
    input.nodes.push({
      id: 'check_1',
      type: 'condition',
      config: {
        if: {
          op: 'or',
          rules: [
            { field: 'contact.orders_count', operator: 'gt', value: 2 },
            { field: 'bad field!', operator: 'eq' },
            { op: 'and', rules: [] },
          ],
        },
      },
    });
    input.nodes[2]!.config = {
      choices: [
        { id: 'yes', label: 'Yes please', text_intents: ['yes', ' ', 'haan'] },
        { id: 'yes' },
        { id: 'Bad' },
      ],
      timeout: 'nope',
    };
    const out = cleanDraft(input, base);
    expect(out.nodes[3]!.config.if).toEqual({
      op: 'or',
      rules: [
        { field: 'contact.orders_count', operator: 'gt', value: 2 },
        { op: 'and', rules: [] },
      ],
    });
    expect(out.nodes[2]!.config).toEqual({
      event: 'button_reply',
      timeout: 'P1D',
      choices: [{ id: 'yes', label: 'Yes please', text_intents: ['yes', 'haan'] }],
    });
    // The removed "no" choice takes its path with it.
    expect(out.edges.some((e) => e.port === 'choice:no')).toBe(false);
    expect(sameDefinition(base, JSON.parse(JSON.stringify(base)) as JourneyDefinition)).toBe(true);
    expect(sameDefinition(base, out)).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AI_SETTINGS,
  buildContext,
  buildSystemPrompt,
  historyToMessages,
  knowledgeProblems,
  newFacts,
  parseAiOutput,
  settingsProblems,
  splitKnowledge,
  wantsHuman,
} from './ai';

describe('ai prompt', () => {
  const kb = [
    { kind: 'faq' as const, title: 'Do you ship COD?', content: 'Yes, across India.' },
    { kind: 'policy' as const, title: 'Returns', content: '7-day returns on unused items.' },
  ];
  it('builds a stable system prompt with policies before FAQs', () => {
    const a = buildSystemPrompt({
      brand: 'Glow',
      settings: DEFAULT_AI_SETTINGS,
      knowledge: kb,
      products: [{ title: 'Serum', price: '499' }],
    });
    const b = buildSystemPrompt({
      brand: 'Glow',
      settings: DEFAULT_AI_SETTINGS,
      knowledge: [...kb].reverse(),
      products: [{ title: 'Serum', price: '499' }],
    });
    expect(a).toBe(b);
    expect(a.indexOf('Returns')).toBeLessThan(a.indexOf('Do you ship COD?'));
    expect(a).toContain('- Serum — ₹499');
    expect(
      buildSystemPrompt({
        brand: 'G',
        settings: { ...DEFAULT_AI_SETTINGS, includeProducts: false },
        knowledge: [],
        products: [{ title: 'Serum' }],
      }),
    ).not.toContain('Serum');
  });
  it('keeps big knowledge out of the cached prompt', () => {
    const big = Array.from({ length: 10 }, (_, i) => ({
      kind: 'doc' as const,
      title: `Doc ${i}`,
      content: 'x'.repeat(9000),
    }));
    const { inPrompt, overflow } = splitKnowledge(big);
    expect(inPrompt.length).toBe(6);
    expect(overflow.length).toBe(4);
  });
  it('describes the customer and their orders', () => {
    const c = buildContext({
      firstName: 'Asha',
      memories: ['Prefers Hindi'],
      orders: [
        {
          name: '#1042',
          placedAt: new Date('2026-12-01T10:00:00Z'),
          total: '1,299',
          payment: 'COD',
          status: 'shipped',
          courier: 'Delhivery',
        },
      ],
      moreKnowledge: [],
      now: new Date('2026-12-21T10:00:00Z'),
    });
    expect(c).toContain('Asha');
    expect(c).toContain('Prefers Hindi');
    expect(c).toContain('#1042');
    expect(c).toContain('courier: Delhivery');
  });
  it('turns history into alternating turns that end with the customer', () => {
    expect(
      historyToMessages([
        { from: 'business', text: 'Order shipped' },
        { from: 'customer', text: 'Hi' },
        { from: 'customer', text: 'Where is it?' },
        { from: 'business', text: 'Checking' },
        { from: 'customer', text: 'Thanks' },
      ]),
    ).toEqual([
      { role: 'user', content: 'Hi\nWhere is it?' },
      { role: 'assistant', content: 'Checking' },
      { role: 'user', content: 'Thanks' },
    ]);
  });
});

describe('ai output and rules', () => {
  it('validates and tidies the answer', () => {
    expect(
      parseAiOutput({
        reply: ' Hi! ',
        handoff: false,
        handoff_reason: '',
        remember: ['Prefers evening delivery', 'Phone +91 98765 43210', 'x'],
      }),
    ).toEqual({
      reply: 'Hi!',
      handoff: false,
      handoffReason: null,
      remember: ['Prefers evening delivery'],
    });
    expect(
      parseAiOutput({ reply: '', handoff: true, handoff_reason: '', remember: [] }),
    ).toMatchObject({ handoffReason: 'needs a person' });
    expect(
      parseAiOutput({ reply: '', handoff: false, handoff_reason: '', remember: [] }),
    ).toBeNull();
    expect(parseAiOutput('nope')).toBeNull();
  });
  it('spots requests for a person in English and Hindi', () => {
    for (const t of [
      'Can I talk to a human?',
      'please call me',
      'mujhe insaan se baat karni hai',
      'कस्टमर केयर से बात',
    ])
      expect(wantsHuman(t)).toBe(true);
    for (const t of ['Where is my order?', 'Is this serum good for oily skin?'])
      expect(wantsHuman(t)).toBe(false);
  });
  it('dedupes facts and checks settings and knowledge', () => {
    expect(newFacts(['Likes rose', 'likes ROSE', 'Size M'], ['Size m'])).toEqual(['Likes rose']);
    expect(settingsProblems({ ...DEFAULT_AI_SETTINGS, assistantName: '' })).toHaveLength(1);
    expect(knowledgeProblems({ kind: 'faq', title: '', content: '' })).toHaveLength(2);
  });
});

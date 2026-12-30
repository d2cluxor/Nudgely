import { describe, expect, it } from 'vitest';
import { readSection } from './ai-copilot';
import {
  BUILT_IN_TOPICS,
  buildClassifyPrompt,
  demoClassify,
  groupQuestions,
  guessSentiment,
  guessTopic,
  handledBy,
  insightBatchSize,
  parseClassification,
  sampleTurns,
  topicKeyFrom,
  topicProblems,
} from './conversation-insights';

const topics = BUILT_IN_TOPICS.map((t) => ({ ...t, builtIn: true }));
const keys = topics.map((t) => t.key);

describe('handled by (rules)', () => {
  it('tells AI only, handover, team only and no reply apart', () => {
    expect(handledBy({ aiReplies: 2, aiHandoff: false, agentReplies: 0 })).toBe('ai');
    expect(handledBy({ aiReplies: 1, aiHandoff: true, agentReplies: 0 })).toBe('handover');
    expect(handledBy({ aiReplies: 1, aiHandoff: false, agentReplies: 1 })).toBe('handover');
    expect(handledBy({ aiReplies: 0, aiHandoff: false, agentReplies: 3 })).toBe('agent');
    expect(handledBy({ aiReplies: 0, aiHandoff: false, agentReplies: 0 })).toBe('none');
  });
});

describe('classification prompt', () => {
  const turns = Array.from({ length: 30 }, (_, i) => ({
    from: (i % 2 ? 'business' : 'customer') as 'customer' | 'business',
    text: `message ${i} from 9876543210`,
  }));
  it('samples the first and last turns and strips personal data', () => {
    expect(sampleTurns(turns)).toHaveLength(13);
    const r = buildClassifyPrompt({ topics, turns, handledBy: 'agent', handoffReason: null });
    expect(r.input).not.toContain('9876543210');
    expect(r.input).toContain('message 0');
    expect(r.input).toContain('message 29');
    expect(r.input).not.toContain('message 10 ');
    expect(readSection(r.input, 'topics')).toContain('order_status: Order status');
  });
  it('parses and validates the answer, unknown topics become other', () => {
    expect(
      parseClassification(
        {
          topic: 'nope',
          sentiment: 'negative',
          resolved: false,
          unanswered_question: 'Do you ship to Nepal?',
          handover_reason: '',
        },
        keys,
      ),
    ).toEqual({
      topic: 'other',
      sentiment: 'negative',
      resolved: false,
      unansweredQuestion: 'Do you ship to Nepal?',
      handoverReason: null,
    });
    expect(
      parseClassification({ topic: 'payment', sentiment: 'angry', resolved: true }, keys),
    ).toBeNull();
  });
});

describe('demo classification (sandbox) is deterministic', () => {
  it('labels a refund complaint that was handed over', () => {
    const turns = [
      { from: 'customer' as const, text: 'I want a refund, the product is damaged' },
      { from: 'business' as const, text: 'Passing you to the team' },
      { from: 'customer' as const, text: 'Can I get my money back today? This is the worst' },
    ];
    const r = buildClassifyPrompt({
      topics,
      turns,
      handledBy: 'handover',
      handoffReason: 'refund request',
    });
    const out = parseClassification(demoClassify(r.input), keys)!;
    expect(out).toMatchObject({
      topic: 'complaint',
      sentiment: 'negative',
      resolved: false,
      handoverReason: 'refund request',
    });
    expect(out.unansweredQuestion).toMatch(/money back/);
    expect(demoClassify(r.input)).toEqual(demoClassify(r.input));
  });
  it('guesses topics and sentiment from words', () => {
    expect(guessTopic('where is my order, track it', keys)).toBe('order_status');
    expect(guessTopic('size M available?', keys)).toBe('product_question');
    expect(guessTopic('hello', keys)).toBe('other');
    expect(guessSentiment('Thank you so much 🙏')).toBe('positive');
    expect(guessSentiment('ok')).toBe('neutral');
  });
});

describe('topics, cap and questions', () => {
  it('checks brand topics', () => {
    expect(topicKeyFrom('Sizing & Fit')).toBe('sizing_fit');
    expect(topicProblems('Payment', topics)).toMatch(/already/);
    expect(topicProblems('', topics)).toMatch(/Name/);
    expect(topicProblems('Sizing', topics)).toBeNull();
  });
  it('batches within the daily cap', () => {
    expect(insightBatchSize(100, 0, 300)).toBe(25);
    expect(insightBatchSize(100, 290, 300)).toBe(10);
    expect(insightBatchSize(100, 300, 300)).toBe(0);
    expect(insightBatchSize(3, 0, 300)).toBe(3);
  });
  it('groups similar unanswered questions and spots existing answers', () => {
    const g = groupQuestions(
      [
        'Do you ship to Nepal?',
        'Can you ship to Nepal',
        'Shipping to Nepal possible?',
        'Is the serum vegan?',
        'Do you have COD?',
      ],
      ['Do you offer cash on delivery? COD'],
    );
    expect(g[0]).toMatchObject({ count: 2 });
    expect(g[0]!.question).toMatch(/Nepal/);
    expect(g.find((x) => /COD/.test(x.question))?.coveredBy).toMatch(/cash on delivery/);
  });
});

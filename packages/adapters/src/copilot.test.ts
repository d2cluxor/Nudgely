import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import {
  buildDraftPrompt,
  buildImprovePrompt,
  buildSummaryPrompt,
  buildTranslatePrompt,
  parseCopilotText,
  parseTranslations,
} from '@nudgely/core/ai-copilot';
import { AiProviderError } from '@nudgely/core/ports';
import { AnthropicCopilot } from './anthropic-copilot';
import { DemoCopilot } from './demo-copilot';

const history = [{ from: 'customer' as const, text: 'Do you have cash on delivery?' }];
const knowledge = [
  {
    kind: 'faq' as const,
    title: 'Do you offer cash on delivery?',
    content: 'Yes, COD is available on most pin codes.',
  },
];

describe('DemoCopilot (sandbox)', () => {
  const demo = new DemoCopilot();
  it('drafts from the knowledge base, in the chosen language, deterministically', async () => {
    const req = buildDraftPrompt({
      brand: 'Acme',
      tone: 'friendly',
      language: 'en',
      firstName: 'Asha',
      knowledge,
      orders: [],
      history,
    });
    const a = await demo.run(req);
    const b = await demo.run(req);
    expect(a).toEqual(b);
    expect(parseCopilotText(a.output, 'reply', 1000)).toBe(
      'Hi Asha! Yes, COD is available on most pin codes.',
    );
    const hi = await demo.run(
      buildDraftPrompt({
        brand: 'Acme',
        tone: 'apologetic',
        language: 'hi',
        firstName: null,
        knowledge,
        orders: [],
        history,
      }),
    );
    expect(parseCopilotText(hi.output, 'reply', 1000)).toBe(
      '[hi] Hi! Sorry for the trouble. Yes, COD is available on most pin codes.',
    );
  });
  it('translates each text, tagged with the language', async () => {
    const r = await demo.run(
      buildTranslatePrompt({
        texts: ['Your order shipped', 'Thanks'],
        to: 'ta',
        direction: 'outgoing',
      }),
    );
    expect(parseTranslations(r.output, 2)).toEqual(['[ta] Your order shipped', '[ta] Thanks']);
  });
  it('summarises and improves', async () => {
    const s = await demo.run(buildSummaryPrompt({ firstName: 'Asha', orders: [], history }));
    expect(parseCopilotText(s.output, 'summary', 2000)).toMatch(
      /Asha sent 1 message[\s\S]*Next step/,
    );
    const i = await demo.run(buildImprovePrompt({ text: 'ok i will check', mode: 'fix' }));
    expect(parseCopilotText(i.output, 'text', 100)).toBe('Ok I will check.');
    expect(s.model).toBe('demo');
  });
});

function fakeClient(response: Partial<Anthropic.Beta.BetaMessage>, seen: unknown[]) {
  return {
    beta: {
      messages: {
        create: async (body: unknown) => {
          seen.push(body);
          return {
            model: 'claude-opus-5-5',
            stop_reason: 'end_turn',
            usage: {
              input_tokens: 50,
              output_tokens: 10,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 5,
            },
            content: [],
            ...response,
          };
        },
      },
    },
  } as unknown as Anthropic;
}

describe('AnthropicCopilot', () => {
  it('sends the cached system block, the input and the schema, and returns JSON', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const c = new AnthropicCopilot({
      client: fakeClient({ content: [{ type: 'text', text: '{"text":"Done."}' }] as never }, seen),
    });
    const req = buildImprovePrompt({ text: 'done', mode: 'fix' });
    const r = await c.run(req);
    expect(r.output).toEqual({ text: 'Done.' });
    expect(r.usage).toEqual({ input: 55, output: 10, cached: 0 });
    const body = seen[0]!;
    expect(body.messages).toEqual([{ role: 'user', content: req.input }]);
    expect(JSON.stringify(body.system)).toContain('ephemeral');
    expect(JSON.stringify(body.output_config)).toContain('json_schema');
  });
  it('maps refusals and bad JSON to provider errors', async () => {
    const refuse = new AnthropicCopilot({ client: fakeClient({ stop_reason: 'refusal' }, []) });
    await expect(refuse.run(buildImprovePrompt({ text: 'x', mode: 'fix' }))).rejects.toBeInstanceOf(
      AiProviderError,
    );
    const bad = new AnthropicCopilot({
      client: fakeClient({ content: [{ type: 'text', text: 'nope' }] as never }, []),
    });
    await expect(bad.run(buildImprovePrompt({ text: 'x', mode: 'fix' }))).rejects.toMatchObject({
      kind: 'invalid_output',
    });
  });
});

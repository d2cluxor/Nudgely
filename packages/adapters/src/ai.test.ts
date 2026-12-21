import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { DEFAULT_AI_SETTINGS, buildSystemPrompt } from '@nudgely/core/ai';
import { AiProviderError } from '@nudgely/core/ports';
import { AnthropicResponder } from './anthropic-ai';
import { DemoResponder } from './demo-ai';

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
              input_tokens: 100,
              output_tokens: 20,
              cache_read_input_tokens: 900,
              cache_creation_input_tokens: 0,
            },
            content: [],
            ...response,
          };
        },
      },
    },
  } as unknown as Anthropic;
}

const req = {
  system: 'SYSTEM',
  context: 'Customer first name: Asha.',
  history: [{ from: 'customer' as const, text: 'Do you ship COD?' }],
};

describe('AnthropicResponder', () => {
  it('sends a cached system prompt, the context as a system message, and parses JSON', async () => {
    const seen: unknown[] = [];
    const r = new AnthropicResponder({
      client: fakeClient(
        {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                reply: 'Yes!',
                handoff: false,
                handoff_reason: '',
                remember: ['Asks about COD'],
              }),
            } as Anthropic.Beta.BetaTextBlock,
          ],
        },
        seen,
      ),
    });
    const out = await r.reply(req);
    expect(out).toMatchObject({
      reply: 'Yes!',
      handoff: false,
      remember: ['Asks about COD'],
      usage: { input: 100, output: 20, cached: 900 },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- request body shape checked field by field
    const body = seen[0] as Record<string, any>;
    expect(body.model).toBe('claude-opus-5-5');
    expect(body.fallbacks).toBe('default');
    expect(body.system[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(body.output_config.format.type).toBe('json_schema');
    expect(body.messages.at(-1)).toMatchObject({ role: 'system' });
    expect(body.messages[0]).toEqual({ role: 'user', content: 'Do you ship COD?' });
  });
  it('maps refusals and bad output to provider errors', async () => {
    await expect(
      new AnthropicResponder({ client: fakeClient({ stop_reason: 'refusal' }, []) }).reply(req),
    ).rejects.toBeInstanceOf(AiProviderError);
    await expect(
      new AnthropicResponder({
        client: fakeClient(
          { content: [{ type: 'text', text: 'not json' } as Anthropic.Beta.BetaTextBlock] },
          [],
        ),
      }).reply(req),
    ).rejects.toMatchObject({ kind: 'invalid_output' });
  });
});

describe('DemoResponder', () => {
  const d = new DemoResponder();
  it('answers from FAQs, orders and greetings, and hands over the rest', async () => {
    const system =
      '## Frequently asked questions\n\nQ: Do you offer cash on delivery?\nA: Yes, COD is available across India.';
    expect(
      (
        await d.reply({
          system,
          context: 'Customer first name: Asha.',
          history: [{ from: 'customer', text: 'Is cash on delivery available?' }],
        })
      ).reply,
    ).toBe('Hi Asha! Yes, COD is available across India.');
    const ctx =
      'Customer first name: Ravi.\n\nTheir recent orders (newest first):\n- #1042, placed 1 Dec 2026, ₹1,299, cod, status: shipped, courier: Delhivery';
    expect(
      (
        await d.reply({
          system: '',
          context: ctx,
          history: [{ from: 'customer', text: 'where is my order' }],
        })
      ).reply,
    ).toContain('*shipped* with Delhivery');
    expect(
      await d.reply({
        system: '',
        context: '',
        history: [{ from: 'customer', text: 'talk to a human please' }],
      }),
    ).toMatchObject({ handoff: true, reply: '' });
    expect(
      await d.reply({
        system: '',
        context: '',
        history: [{ from: 'customer', text: 'Can you gift wrap?' }],
      }),
    ).toMatchObject({ handoff: true });
  });

  it('reads FAQ entries written as several Q:/A: pairs', async () => {
    const system = buildSystemPrompt({
      brand: 'Glow',
      settings: DEFAULT_AI_SETTINGS,
      products: [],
      knowledge: [
        {
          kind: 'faq',
          title: 'Skin care questions',
          content:
            'Q: Does the face wash suit oily skin?\nA: Yes, it is made for oily skin.\n\nQ: Is the serum safe in pregnancy?\nA: Please ask your doctor.',
        },
      ],
    });
    const out = await new DemoResponder().reply({
      system,
      context: 'Customer first name: Bharat.',
      history: [{ from: 'customer', text: 'does the face wash suit oily skin?' }],
    });
    expect(out.reply).toBe('Hi Bharat! Yes, it is made for oily skin.');
  });
});

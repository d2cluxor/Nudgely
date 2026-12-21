import Anthropic from '@anthropic-ai/sdk';
import { AI_OUTPUT_SCHEMA, historyToMessages, parseAiOutput } from '@nudgely/core/ai';
import {
  AiProviderError,
  type AiReplyRequest,
  type AiReplyResult,
  type AiResponder,
} from '@nudgely/core/ports';

export const DEFAULT_AI_MODEL = 'claude-opus-5-5';
type Effort = 'low' | 'medium' | 'high';

/**
 * WhatsApp replies from Claude (Messages API):
 *   - the workspace's stable prompt (persona, rules, knowledge base) is the cached system block;
 *   - the customer's details go in a mid-conversation system message after their latest message,
 *     so they never invalidate the cache and carry operator authority, not the customer's;
 *   - the answer is JSON matching AI_OUTPUT_SCHEMA (structured outputs);
 *   - low effort by default: chat replies do not need deep reasoning;
 *   - server-side fallback ("default") retries a declined request on Anthropic's recommended model.
 */
export class AnthropicResponder implements AiResponder {
  readonly name = 'anthropic';
  private readonly client: Anthropic;
  private readonly model: string;
  private readonly effort: Effort;

  constructor(opts: { apiKey?: string; model?: string; effort?: Effort; client?: Anthropic } = {}) {
    this.client = opts.client ?? new Anthropic(opts.apiKey ? { apiKey: opts.apiKey } : {});
    this.model = opts.model || DEFAULT_AI_MODEL;
    this.effort = opts.effort ?? 'low';
  }

  async reply(req: AiReplyRequest): Promise<AiReplyResult> {
    const turns = historyToMessages(req.history);
    if (!turns.length) throw new AiProviderError('invalid_output', 'nothing to answer');
    let res: Anthropic.Beta.BetaMessage;
    try {
      res = await this.client.beta.messages.create({
        model: this.model,
        max_tokens: 8000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: {
          effort: this.effort,
          format: {
            type: 'json_schema',
            schema: AI_OUTPUT_SCHEMA as unknown as Record<string, unknown>,
          },
        },
        system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
        messages: [
          ...turns,
          { role: 'system', content: `Customer context for this reply:\n\n${req.context}` },
        ] as Anthropic.Beta.BetaMessageParam[],
      });
    } catch (err) {
      if (
        err instanceof Anthropic.AuthenticationError ||
        err instanceof Anthropic.PermissionDeniedError
      )
        throw new AiProviderError('auth', 'The AI key was rejected.');
      if (err instanceof Anthropic.RateLimitError)
        throw new AiProviderError('rate_limited', 'The AI service is busy.');
      if (err instanceof Anthropic.APIError)
        throw new AiProviderError('unavailable', `AI service error ${err.status ?? ''}`.trim());
      throw new AiProviderError('unavailable', 'Could not reach the AI service.');
    }
    if (res.stop_reason === 'refusal')
      throw new AiProviderError('refused', 'The model declined to answer.');
    const text = res.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');
    let parsed: ReturnType<typeof parseAiOutput>;
    try {
      parsed = parseAiOutput(JSON.parse(text));
    } catch {
      parsed = null;
    }
    if (!parsed) throw new AiProviderError('invalid_output', 'The model answer was not usable.');
    return {
      ...parsed,
      model: res.model,
      usage: {
        input: res.usage.input_tokens + (res.usage.cache_creation_input_tokens ?? 0),
        output: res.usage.output_tokens,
        cached: res.usage.cache_read_input_tokens ?? 0,
      },
    };
  }
}

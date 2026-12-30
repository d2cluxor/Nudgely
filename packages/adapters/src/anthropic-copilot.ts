import Anthropic from '@anthropic-ai/sdk';
import {
  AiProviderError,
  type AiCopilot,
  type CopilotRequest,
  type CopilotResult,
} from '@nudgely/core/ports';
import { DEFAULT_AI_MODEL } from './anthropic-ai';

type Effort = 'low' | 'medium' | 'high';

/**
 * Copilot tasks (inbox drafts, summaries, translations, conversation labels, template checks)
 * from Claude (Messages API), in the same style as the WhatsApp responder and the planner:
 *   - the task's stable instructions are the cached system block;
 *   - the data (already stripped of phone numbers and emails) is the user message;
 *   - the answer is JSON matching the task's schema (structured outputs);
 *   - low effort: these are short, well-defined tasks;
 *   - server-side fallback ("default") retries a declined request on Anthropic's recommended model.
 * Same key and model settings as the responder (ANTHROPIC_API_KEY, AI_MODEL).
 */
export class AnthropicCopilot implements AiCopilot {
  readonly name = 'anthropic';
  private readonly client: Anthropic;
  private readonly model: string;
  private readonly effort: Effort;
  private readonly timeoutMs: number;

  constructor(
    opts: {
      apiKey?: string;
      model?: string;
      effort?: Effort;
      client?: Anthropic;
      timeoutMs?: number;
    } = {},
  ) {
    this.client = opts.client ?? new Anthropic(opts.apiKey ? { apiKey: opts.apiKey } : {});
    this.model = opts.model || DEFAULT_AI_MODEL;
    this.effort = opts.effort ?? 'low';
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  async run(req: CopilotRequest): Promise<CopilotResult> {
    let res: Anthropic.Beta.BetaMessage;
    try {
      res = await this.client.beta.messages.create(
        {
          model: this.model,
          max_tokens: 4000,
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          output_config: {
            effort: this.effort,
            format: { type: 'json_schema', schema: req.schema },
          },
          system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
          messages: [{ role: 'user', content: req.input }],
        },
        { timeout: this.timeoutMs, maxRetries: 1 },
      );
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
    let output: unknown;
    try {
      output = JSON.parse(text);
    } catch {
      throw new AiProviderError('invalid_output', 'The model answer was not usable.');
    }
    return {
      output,
      model: res.model,
      usage: {
        input: res.usage.input_tokens + (res.usage.cache_creation_input_tokens ?? 0),
        output: res.usage.output_tokens,
        cached: res.usage.cache_read_input_tokens ?? 0,
      },
    };
  }
}

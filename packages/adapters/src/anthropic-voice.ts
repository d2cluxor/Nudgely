import Anthropic from '@anthropic-ai/sdk';
import { VOICE_OUTPUT_SCHEMA } from '@nudgely/core/voice-agent';
import {
  AiProviderError,
  type VoiceBrain,
  type VoiceBrainRequest,
  type VoiceBrainResult,
} from '@nudgely/core/ports';
import { DEFAULT_AI_MODEL } from './anthropic-ai';

type Effort = 'low' | 'medium' | 'high';

/**
 * The voice agent's reasoning step from Claude (Messages API), in the same style as the WhatsApp
 * responder and the copilot:
 *   - the brand's stable prompt (persona, rules, knowledge base) is the cached system block;
 *   - the call so far is the conversation (customer = user, agent = assistant);
 *   - the per-turn context (order, time left, pending question) is a mid-conversation system
 *     message after the customer's latest words, so it never breaks the cache and carries
 *     operator authority, not the caller's;
 *   - the answer is JSON matching VOICE_OUTPUT_SCHEMA (structured outputs);
 *   - low effort and a short timeout: a caller is waiting on the line;
 *   - server-side fallback ("default") retries a declined request on Anthropic's recommended model.
 * Model from AI_VOICE_MODEL, else AI_COPILOT_MODEL, else AI_MODEL (see voiceBrain() in index.ts).
 */
export class AnthropicVoiceBrain implements VoiceBrain {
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
    this.timeoutMs = opts.timeoutMs ?? 8_000;
  }

  async respond(req: VoiceBrainRequest): Promise<VoiceBrainResult> {
    const turns: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    for (const t of req.transcript) {
      if (t.from === 'system' || !t.text.trim()) continue;
      const role = t.from === 'customer' ? 'user' : 'assistant';
      const last = turns.at(-1);
      if (last?.role === role) last.content += `\n${t.text}`;
      else turns.push({ role, content: t.text });
    }
    // The opening line is ours: the conversation must start with the customer.
    if (turns[0]?.role === 'assistant')
      turns.unshift({ role: 'user', content: '(The call connected.)' });
    if (turns.at(-1)?.role !== 'user') turns.push({ role: 'user', content: '(silence)' });

    let res: Anthropic.Beta.BetaMessage;
    try {
      res = await this.client.beta.messages.create(
        {
          model: this.model,
          max_tokens: 1500,
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          output_config: {
            effort: this.effort,
            format: {
              type: 'json_schema',
              schema: VOICE_OUTPUT_SCHEMA as unknown as Record<string, unknown>,
            },
          },
          system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
          messages: [
            ...turns,
            { role: 'system', content: `Context for this reply:\n\n${req.context}` },
          ] as Anthropic.Beta.BetaMessageParam[],
        },
        { timeout: this.timeoutMs, maxRetries: 0 },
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
    if ((res.stop_reason as string) === 'schema_enforcement_failed')
      throw new AiProviderError('invalid_output', 'The model answer did not match the schema.');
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

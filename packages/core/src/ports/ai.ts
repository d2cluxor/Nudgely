/**
 * Port for the model that writes WhatsApp replies. The Anthropic adapter implements it; tests and
 * workspaces without an API key use the demo responder in @nudgely/adapters.
 */
export interface AiTurn {
  from: 'customer' | 'business';
  text: string;
}

export interface AiReplyRequest {
  /** Stable per workspace (persona, rules, knowledge base): cached by the provider. */
  system: string;
  /** Changes per message: customer profile, memory, orders, matching knowledge. */
  context: string;
  /** Oldest first; the last turn is the customer's message being answered. */
  history: AiTurn[];
}

export interface AiReplyResult {
  /** Empty when the assistant hands the chat to the team without answering. */
  reply: string;
  handoff: boolean;
  handoffReason: string | null;
  /** New facts worth remembering about this customer. */
  remember: string[];
  model: string;
  usage: { input: number; output: number; cached: number };
}

export interface AiResponder {
  readonly name: string;
  reply(req: AiReplyRequest): Promise<AiReplyResult>;
}

export class AiProviderError extends Error {
  constructor(
    public readonly kind: 'auth' | 'rate_limited' | 'refused' | 'invalid_output' | 'unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'AiProviderError';
  }
}

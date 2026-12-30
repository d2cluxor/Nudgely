import type { PlanKind } from '../marketing-plan';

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

// ---------------------------------------------------------------------------
// Marketing planner (C9): drafts campaign and journey plans from a marketer's goal.
// ---------------------------------------------------------------------------
export interface PlannerTurn {
  from: 'marketer' | 'planner';
  text: string;
}

export interface MarketingPlanRequest {
  kind: PlanKind;
  /** Stable instructions (plannerSystemPrompt): cached by the provider. */
  system: string;
  /** The brand's data for this request (plannerContext). */
  context: string;
  /** Oldest first; the last turn is the marketer's latest ask. */
  history: PlannerTurn[];
  /** Problems our checks found in the previous draft: fix them. */
  feedback: string[] | null;
  /** The draft being fixed or refined (raw plan JSON). */
  previous: unknown | null;
}

export interface MarketingPlanResult {
  /** Raw plan JSON; the caller validates it with parseMarketingPlan. */
  plan: unknown;
  model: string;
  usage: { input: number; output: number; cached: number };
}

export interface MarketingPlanner {
  readonly name: string;
  plan(req: MarketingPlanRequest): Promise<MarketingPlanResult>;
}

// ---------------------------------------------------------------------------
// Copilot (A1, A2, A4): one-shot text tasks for agents and marketers: draft a reply, summarise,
// translate, improve, classify a conversation, check a template. The prompt builders in
// core/ai-copilot.ts, core/conversation-insights.ts and core/campaign-score.ts make the request;
// the adapter only runs it and returns the JSON. Nothing a copilot returns is ever sent by itself.
// ---------------------------------------------------------------------------
export const COPILOT_TASKS = [
  'draft',
  'summarise',
  'translate',
  'improve',
  'classify',
  'template_check',
] as const;
export type CopilotTask = (typeof COPILOT_TASKS)[number];

export interface CopilotRequest {
  task: CopilotTask;
  /** Stable instructions for the task (cached by the provider). */
  system: string;
  /** The data for this request: already stripped of phone numbers and emails. */
  input: string;
  /** JSON schema the answer must match (structured output). */
  schema: Record<string, unknown>;
}

export interface CopilotResult {
  /** Raw JSON; the caller validates it with the task's parse function. */
  output: unknown;
  model: string;
  usage: { input: number; output: number; cached: number };
}

export interface AiCopilot {
  readonly name: string;
  run(req: CopilotRequest): Promise<CopilotResult>;
}

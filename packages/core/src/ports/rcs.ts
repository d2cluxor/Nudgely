import type { AdapterContext } from './common';

/**
 * RCS Business Messaging through Google's RBM API (BUILD-PLAN C2, part 2). The brand's agent is
 * verified and launched with the Indian operators by its RCS partner; the credential is the
 * agent's service-account key plus the webhook client token, stored together as JSON:
 * `{"serviceAccount": {...key file...}, "clientToken": "..."}`.
 */
export interface RcsSendRequest {
  agentId: string;
  /** E.164. */
  to: string;
  /** Our message id: RBM's messageId, so a retry never sends twice. */
  messageId: string;
  /** The AgentMessage body (rbmAgentMessage). */
  body: Record<string, unknown>;
}

export interface RcsProvider {
  readonly id: 'rcs_google' | 'rcs_sandbox';
  /** Can this phone get RCS cards from the agent right now? (404 from RBM = no.) */
  reachable(
    ctx: AdapterContext,
    agentId: string,
    to: string,
  ): Promise<{ reachable: boolean; richCards: boolean }>;
  send(ctx: AdapterContext, req: RcsSendRequest): Promise<{ providerMessageId: string }>;
  /** Take back a card that was not delivered: 'revoked', or 'delivered' when it already arrived. */
  revoke(
    ctx: AdapterContext,
    agentId: string,
    to: string,
    messageId: string,
  ): Promise<'revoked' | 'delivered'>;
  /** Check a key file without sending anything. */
  checkCredentials(secret: string, agentId: string): Promise<{ ok: boolean; error?: string }>;
}

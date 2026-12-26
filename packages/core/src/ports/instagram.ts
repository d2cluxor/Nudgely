import type { AdapterContext } from './common';

/** Instagram Direct through Meta's Instagram API with Instagram Login (BUILD-PLAN C1). */
export interface InstagramSendRequest {
  /** A customer's IGSID, or `comment:<id>` for the one private reply to a comment. */
  to: string;
  text: string;
  /** Past 24 hours (inside 7 days): sent by a person with the HUMAN_AGENT tag. */
  humanAgent?: boolean;
  /** One link button under the text. */
  button?: { title: string; url: string } | null;
}

export interface InstagramAccountInfo {
  igUserId: string;
  username: string;
  name: string | null;
}

export interface InstagramProvider {
  readonly id: 'meta_instagram' | 'instagram_sandbox';
  /** Check a token and return the professional account it belongs to. */
  describeAccount(token: string): Promise<InstagramAccountInfo>;
  /** Subscribe the account to messages and comments webhooks. */
  subscribe(ctx: AdapterContext): Promise<void>;
  sendMessage(
    ctx: AdapterContext,
    req: InstagramSendRequest,
  ): Promise<{ providerMessageId: string }>;
  /** Public reply under a comment. */
  replyToComment(
    ctx: AdapterContext,
    commentId: string,
    text: string,
  ): Promise<{ commentId: string }>;
  /** Name and username of someone who wrote to us. */
  getProfile(
    ctx: AdapterContext,
    igsid: string,
  ): Promise<{ name: string | null; username: string | null }>;
}

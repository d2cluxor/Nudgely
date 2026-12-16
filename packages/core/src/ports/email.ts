import type { AdapterContext, NormalizedEvent, SendResult } from './common';

export interface EmailProvider {
  readonly id: 'ses' | 'resend';
  verifyDomain(
    ctx: AdapterContext,
    domain: string,
  ): Promise<{ records: Array<{ type: 'TXT' | 'CNAME' | 'MX'; name: string; value: string }> }>;
  getDomainStatus(
    ctx: AdapterContext,
    domain: string,
  ): Promise<{ spf: boolean; dkim: boolean; dmarc: boolean; verified: boolean }>;
  send(
    ctx: AdapterContext,
    msg: {
      from: string;
      to: string;
      replyTo?: string;
      subject: string;
      html: string;
      text: string;
      headers?: Record<string, string>; // List-Unsubscribe + List-Unsubscribe-Post [EXT-VERIFY bulk sender rules]
      tags: { workspaceId: string; messageId: string; channelAccountId: string };
    },
  ): Promise<SendResult>;
  verifyWebhook(rawBody: Uint8Array, headers: Headers): Promise<boolean>; // SNS / Svix [EXT-VERIFY]
  parseWebhook(payload: unknown): NormalizedEvent[];
}

import type { DnsRecord } from '../email';
import type { AdapterContext, NormalizedEvent, SendResult } from './common';

/**
 * Email provider (doc 04 §10, doc 07 §5.1). One platform account; each brand's sending domain is
 * added to it. DMARC is read from public DNS by us, not the provider.
 */
export interface EmailProvider {
  readonly id: 'resend' | 'sandbox' | 'ses';
  createDomain(
    ctx: AdapterContext,
    domain: string,
  ): Promise<{ providerDomainId: string; records: DnsRecord[] }>;
  getDomain(
    ctx: AdapterContext,
    providerDomainId: string,
  ): Promise<{ status: string; records: DnsRecord[] }>;
  /** Asks the provider to look at the DNS records again (results arrive on the next getDomain). */
  verifyDomain(ctx: AdapterContext, providerDomainId: string): Promise<void>;
  deleteDomain(ctx: AdapterContext, providerDomainId: string): Promise<void>;
  send(
    ctx: AdapterContext,
    msg: {
      from: string;
      to: string;
      replyTo?: string;
      subject: string;
      html: string;
      text: string;
      /** List-Unsubscribe + List-Unsubscribe-Post for marketing (RFC 8058). */
      headers?: Record<string, string>;
      /** Echoed back on webhooks: routes events to the workspace (app.ingest_inbound_event). */
      tags: { workspaceId: string; messageId: string; channelAccountId: string };
      /** Provider-side de-duplication of retries. */
      idempotencyKey?: string;
    },
  ): Promise<SendResult>;
  verifyWebhook(rawBody: string, headers: Headers): boolean;
  parseWebhook(payload: unknown): NormalizedEvent[];
}

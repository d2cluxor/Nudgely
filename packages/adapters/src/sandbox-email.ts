import { randomUUID } from 'node:crypto';
import type { DnsRecord } from '@nudgely/core';
import type {
  AdapterContext,
  EmailProvider,
  NormalizedEvent,
  SendResult,
} from '@nudgely/core/ports';

/**
 * Test email sender: nothing leaves the server. Its "domain" is verified at once, and every
 * email gets a simulated delivered receipt, so a brand can try email campaigns and journeys
 * before setting up DNS. Addresses ending in bounce@… / complaint@… simulate those events.
 */
export class SandboxEmailProvider implements EmailProvider {
  readonly id = 'sandbox' as const;

  async createDomain(_ctx: AdapterContext, domain: string) {
    return { providerDomainId: `sandbox:${domain}`, records: sandboxRecords(domain) };
  }
  async getDomain(_ctx: AdapterContext, id: string) {
    return { status: 'verified', records: sandboxRecords(id.replace(/^sandbox:/, '')) };
  }
  async verifyDomain() {}
  async deleteDomain() {}

  async send(_ctx: AdapterContext, msg: Parameters<EmailProvider['send']>[1]): Promise<SendResult> {
    return {
      providerMessageId: `sbx-email-${msg.tags.messageId}-${randomUUID().slice(0, 8)}`,
      acceptedAt: new Date(),
    };
  }
  verifyWebhook() {
    return false;
  }
  parseWebhook(): NormalizedEvent[] {
    return [];
  }

  /** The receipts a real provider would send a little later. */
  receiptsFor(
    providerMessageId: string,
    to: string,
    sentAt: Date,
    messageId: string,
  ): NormalizedEvent[] {
    const at = new Date(sentAt.getTime() + 2_000);
    const local = to.split('@')[0]?.toLowerCase() ?? '';
    const ev = (
      type: Extract<NormalizedEvent, { kind: 'email_event' }>['type'],
      extra: object = {},
    ): NormalizedEvent => ({
      kind: 'email_event',
      providerMessageId,
      type,
      occurredAt: at,
      messageId,
      ...extra,
    });
    if (local.endsWith('softbounce'))
      return [ev('bounced', { bounceType: 'soft', detail: 'Temporary:MailboxFull' })];
    if (local.endsWith('bounce'))
      return [ev('bounced', { bounceType: 'hard', detail: 'Permanent:General' })];
    if (local.endsWith('complaint')) return [ev('delivered'), ev('complained')];
    return [ev('delivered')];
  }
}

function sandboxRecords(domain: string): DnsRecord[] {
  return [
    {
      purpose: 'DKIM',
      type: 'TXT',
      name: `sandbox._domainkey.${domain}`,
      value: 'p=(test sender: no DNS needed)',
      status: 'verified',
    },
    {
      purpose: 'SPF',
      type: 'TXT',
      name: `send.${domain}`,
      value: 'v=spf1 (test sender) ~all',
      status: 'verified',
    },
  ];
}

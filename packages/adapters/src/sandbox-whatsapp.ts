import { createHash, randomUUID } from 'node:crypto';
import {
  ProviderError,
  type AdapterContext,
  type NormalizedEvent,
  type SendResult,
  type WhatsAppProvider,
  type WhatsAppTemplateInput,
} from '@nudgely/core/ports';

/**
 * Simulated WhatsApp number for development, demos and tests (doc 12 §9 "sim" providers).
 * Nothing leaves the process: templates are approved on submission, sends return a fake
 * message id, and delivery/read receipts are produced by `receiptsFor` for the worker to apply
 * through the same status path real webhooks will use.
 *
 * Deterministic behaviour for tests:
 * - recipients ending in 0000 fail as `invalid_recipient` (not retryable);
 * - about 60% of delivered messages are read (by message id hash);
 * - session (free-form) messages are text only.
 * The web app only offers sandbox numbers when ENABLE_SANDBOX_CHANNEL=1.
 */
const unsupported = (what: string) =>
  new ProviderError('bad_request', false, `sandbox:${what}_unsupported`);

export class SandboxWhatsAppProvider implements WhatsAppProvider {
  readonly id = 'bsp_sandbox' as const;
  readonly billingModes = ['merchant_direct_meta'] as const;
  readonly throughputMps = 20;

  async completeSignup(): Promise<never> {
    throw unsupported('signup');
  }
  async registerPhone(): Promise<void> {}
  async subscribeAppToWaba(): Promise<void> {}
  async getPhoneHealth() {
    return {
      status: 'CONNECTED',
      billingCurrency: 'INR',
      qualityRating: 'GREEN',
      messagingLimitTier: 'TIER_1K',
      throughputMps: this.throughputMps,
    };
  }

  async submitTemplate(_ctx: AdapterContext, t: WhatsAppTemplateInput) {
    return {
      externalTemplateId: `sbx_${createHash('sha256').update(`${t.name}:${t.language}`).digest('hex').slice(0, 16)}`,
      status: 'APPROVED',
    };
  }
  async listTemplates() {
    return { items: [] };
  }
  async deleteTemplate(): Promise<void> {}

  async sendTemplate(
    ctx: AdapterContext,
    msg: {
      to: string;
      templateName: string;
      language: string;
      components: unknown[];
      clientReference: string;
    },
  ): Promise<SendResult> {
    if (ctx.signal?.aborted) throw new ProviderError('provider_unavailable', true, 'aborted');
    if (!/^\+[1-9]\d{7,14}$/.test(msg.to) || msg.to.endsWith('0000'))
      throw new ProviderError('invalid_recipient', false, '131026');
    if (!msg.templateName) throw new ProviderError('bad_request', false, '132000');
    return {
      providerMessageId: `sbx.${randomUUID()}`,
      acceptedAt: new Date(),
      pricingHint: { category: 'marketing', billable: true },
    };
  }
  /** Free-form text inside the 24-hour window (the caller checks the window). */
  async sendSessionMessage(
    ctx: AdapterContext,
    msg: { to: string; body: { type: string; payload: unknown }; clientReference: string },
  ): Promise<SendResult> {
    if (ctx.signal?.aborted) throw new ProviderError('provider_unavailable', true, 'aborted');
    // Text and interactive (buttons, list, link button) like the Cloud API; media is not simulated.
    if (msg.body.type !== 'text' && msg.body.type !== 'interactive')
      throw unsupported('session_message');
    if (msg.body.type === 'interactive') {
      const t = (msg.body.payload as { type?: unknown } | null)?.type;
      if (t !== 'button' && t !== 'list' && t !== 'cta_url')
        throw new ProviderError('bad_request', false, 'interactive_type');
    }
    if (!/^\+[1-9]\d{7,14}$/.test(msg.to) || msg.to.endsWith('0000'))
      throw new ProviderError('invalid_recipient', false, '131026');
    return {
      providerMessageId: `sbx.${randomUUID()}`,
      acceptedAt: new Date(),
      pricingHint: { category: 'service', billable: false },
    };
  }
  async uploadMedia(): Promise<never> {
    throw unsupported('media');
  }
  async markRead(): Promise<void> {}

  verifyWebhook(): boolean {
    return false; // the sandbox never receives webhooks
  }
  routeKeys() {
    return [];
  }
  parseWebhook(): NormalizedEvent[] {
    return [];
  }

  /** Simulated receipts for an accepted message: delivered, and read for ~60%. */
  receiptsFor(
    providerMessageId: string,
    sentAt: Date,
  ): Extract<NormalizedEvent, { kind: 'message_status' }>[] {
    const h = createHash('sha256').update(providerMessageId).digest()[0]! % 10;
    const delivered = {
      kind: 'message_status' as const,
      providerMessageId,
      status: 'delivered' as const,
      occurredAt: new Date(sentAt.getTime() + 1000),
    };
    return h < 6
      ? [
          delivered,
          { ...delivered, status: 'read' as const, occurredAt: new Date(sentAt.getTime() + 2000) },
        ]
      : [delivered];
  }
}

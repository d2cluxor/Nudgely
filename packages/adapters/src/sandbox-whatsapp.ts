import { createHash, randomUUID } from 'node:crypto';
import { templateMediaIds, type CatalogProduct, type PaymentLookup } from '@nudgely/core';

export const SANDBOX_CATALOG_ID = '100000000000001';
const SANDBOX_PRODUCTS: CatalogProduct[] = [
  ['masala-chai-250', 'Masala Chai 250 g', '₹349.00'],
  ['kashmiri-kahwa-100', 'Kashmiri Kahwa 100 g', '₹449.00'],
  ['darjeeling-first-flush', 'Darjeeling First Flush 100 g', '₹599.00'],
  ['ginger-lemon-green', 'Ginger Lemon Green Tea 25 bags', '₹299.00'],
  ['chai-gift-box', 'Chai Lovers Gift Box', '₹1,199.00'],
].map(([retailerId, name, priceText]) => ({
  retailerId: retailerId!,
  name: name!,
  priceText: priceText!,
  currency: 'INR',
  imageUrl: null,
  url: null,
  availability: 'in stock',
}));
import {
  ProviderError,
  type AdapterContext,
  type CallAction,
  type CallPermissionState,
  type FlowInfo,
  type FlowValidationError,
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
    // Like Meta: every media header needs its sample file.
    for (const id of templateMediaIds(t.components))
      if (!t.media?.[id]) throw new ProviderError('bad_request', false, 'missing_template_media');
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
  /** Max price (G11): the test number has no Meta template; remember what was asked. */
  readonly templateMaxPrices = new Map<string, number | null>();
  async setTemplateMaxPrice(
    _ctx: AdapterContext,
    externalTemplateId: string,
    bidAmount: number | null,
  ): Promise<void> {
    this.templateMaxPrices.set(externalTemplateId, bidAmount);
  }
  /** Free-form text inside the 24-hour window (the caller checks the window). */
  async sendSessionMessage(
    ctx: AdapterContext,
    msg: { to: string; body: { type: string; payload: unknown }; clientReference: string },
  ): Promise<SendResult> {
    if (ctx.signal?.aborted) throw new ProviderError('provider_unavailable', true, 'aborted');
    // Text, interactive (buttons, list, link button), and photos, videos, stickers and documents
    // sent by media id (or, except stickers, by an https link).
    const MEDIA = ['image', 'document', 'video', 'sticker'];
    if (!['text', 'interactive', ...MEDIA].includes(msg.body.type))
      throw unsupported('session_message');
    if (MEDIA.includes(msg.body.type)) {
      const p = (msg.body.payload as { id?: unknown; link?: unknown } | null) ?? {};
      const byId = typeof p.id === 'string' && p.id.startsWith('sbx-media.');
      const byLink =
        msg.body.type !== 'sticker' && typeof p.link === 'string' && /^https:\/\/\S+$/.test(p.link);
      if (!byId && !byLink) throw new ProviderError('bad_request', false, 'media_id');
      if (msg.body.type === 'sticker' && 'caption' in p)
        throw new ProviderError('bad_request', false, 'sticker_caption');
    }
    if (msg.body.type === 'interactive') {
      const t = (msg.body.payload as { type?: unknown } | null)?.type;
      const ok = [
        'button',
        'list',
        'cta_url',
        'flow',
        'order_details',
        'order_status',
        'call_permission_request',
        'voice_call',
      ];
      if (typeof t !== 'string' || !ok.includes(t))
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
  async uploadMedia(
    _ctx: AdapterContext,
    file: { bytes: Uint8Array; mime: string },
  ): Promise<{ mediaId: string }> {
    if (!file.bytes.length || file.bytes.length > 16 * 1024 * 1024)
      throw new ProviderError('bad_request', false, 'media_size');
    return { mediaId: `sbx-media.${randomUUID()}` };
  }
  async downloadMedia(): Promise<never> {
    throw unsupported('media_download'); // the simulator stores its files directly
  }
  async markRead(): Promise<void> {}

  // The test number has a small demo catalog, so the inbox product picker can be tried.
  async listCatalogs(): Promise<Array<{ id: string; name: string }>> {
    return [{ id: SANDBOX_CATALOG_ID, name: 'Test catalog' }];
  }
  async connectCatalog(): Promise<void> {}
  async setCommerceSettings(): Promise<void> {}
  async listCatalogProducts(): Promise<{ items: CatalogProduct[] }> {
    return { items: SANDBOX_PRODUCTS };
  }

  // Forms: kept in memory per process; publishing checks the JSON like Meta would (basics).
  readonly #flows = new Map<string, { name: string; status: string; json: string }>();
  async createFlow(
    _ctx: AdapterContext,
    f: { name: string; categories: string[]; flowJson: string },
  ): Promise<{ flowId: string; validationErrors: FlowValidationError[] }> {
    if (!f.categories.length) throw new ProviderError('bad_request', false, 'flow_categories');
    const flowId = `9${createHash('sha256').update(`${f.name}:${randomUUID()}`).digest('hex').replace(/\D/g, '').slice(0, 14).padEnd(14, '7')}`;
    this.#flows.set(flowId, { name: f.name, status: 'draft', json: f.flowJson });
    return { flowId, validationErrors: sandboxFlowErrors(f.flowJson) };
  }
  async updateFlowJson(_ctx: AdapterContext, flowId: string, flowJson: string) {
    const f = this.#flows.get(flowId) ?? { name: 'Form', status: 'draft', json: '' };
    if (f.status !== 'draft') throw new ProviderError('bad_request', false, '139001');
    this.#flows.set(flowId, { ...f, json: flowJson });
    return { validationErrors: sandboxFlowErrors(flowJson) };
  }
  async publishFlow(_ctx: AdapterContext, flowId: string): Promise<void> {
    const f = this.#flows.get(flowId);
    // A worker restart forgets drafts; treat an unknown id as valid so demos keep working.
    if (f && sandboxFlowErrors(f.json).length)
      throw new ProviderError('bad_request', false, '139002');
    this.#flows.set(flowId, { name: f?.name ?? 'Form', json: f?.json ?? '', status: 'published' });
  }
  async deprecateFlow(_ctx: AdapterContext, flowId: string): Promise<void> {
    const f = this.#flows.get(flowId);
    this.#flows.set(flowId, { name: f?.name ?? 'Form', json: f?.json ?? '', status: 'deprecated' });
  }
  async deleteFlow(_ctx: AdapterContext, flowId: string): Promise<void> {
    this.#flows.delete(flowId);
  }
  async getFlow(_ctx: AdapterContext, flowId: string): Promise<FlowInfo> {
    const f = this.#flows.get(flowId);
    return {
      id: flowId,
      name: f?.name ?? 'Form',
      status: f?.status ?? 'published',
      validationErrors: f ? sandboxFlowErrors(f.json) : [],
    };
  }
  async setFlowPublicKey(): Promise<void> {}
  /** Sandbox payments are simulated in the database (Inbox → Simulate payment). */
  async getPayment(): Promise<PaymentLookup | null> {
    return null;
  }

  // Calling: the test number accepts everything; the database simulates the customer's side
  // (Inbox → Test phone), including permission replies, so getCallPermission never grants.
  readonly #callingSettings = new Map<string, Record<string, unknown>>();
  async updateCallingSettings(
    ctx: AdapterContext,
    body: { calling: Record<string, unknown> },
  ): Promise<void> {
    if (!body?.calling || typeof body.calling !== 'object')
      throw new ProviderError('bad_request', false, '100');
    this.#callingSettings.set(ctx.channelAccountId, body.calling);
  }
  async getCallingSettings(ctx: AdapterContext): Promise<Record<string, unknown> | null> {
    return this.#callingSettings.get(ctx.channelAccountId) ?? null;
  }
  async getCallPermission(_ctx: AdapterContext, userWaId: string): Promise<CallPermissionState> {
    const bad = sandboxBadRecipient(userWaId);
    return {
      status: 'no_permission',
      expiresAt: null,
      canRequest: !bad,
      canCall: false,
      requestLimitResetsAt: null,
      callLimitResetsAt: null,
    };
  }
  async callAction(
    ctx: AdapterContext,
    input: { callId: string; action: CallAction; sdp?: string },
  ): Promise<void> {
    if (ctx.signal?.aborted) throw new ProviderError('provider_unavailable', true, 'aborted');
    if (!input.callId) throw new ProviderError('bad_request', false, 'bad_call_id');
    if ((input.action === 'accept' || input.action === 'pre_accept') && !input.sdp)
      throw new ProviderError('bad_request', false, 'missing_sdp');
  }
  async startCall(
    ctx: AdapterContext,
    input: { to: string; sdp: string; opaque?: string },
  ): Promise<{ callId: string }> {
    if (ctx.signal?.aborted) throw new ProviderError('provider_unavailable', true, 'aborted');
    if (sandboxBadRecipient(input.to))
      throw new ProviderError('invalid_recipient', false, '138001');
    if (!input.sdp) throw new ProviderError('bad_request', false, 'missing_sdp');
    return { callId: `sbxcall.${randomUUID()}` };
  }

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

/** Like sends: not an E.164 number, or one ending in 0000 (the "unreachable" test numbers). */
function sandboxBadRecipient(to: string): boolean {
  return !/^\+[1-9]\d{7,14}$/.test(to) || to.endsWith('0000');
}

/** The few checks the test number makes on Flow JSON (Meta checks far more). */
function sandboxFlowErrors(json: string): FlowValidationError[] {
  let o: { version?: unknown; screens?: unknown };
  try {
    o = JSON.parse(json) as typeof o;
  } catch {
    return [{ message: 'INVALID_JSON: The Flow JSON is not valid JSON.' }];
  }
  if (typeof o.version !== 'string') return [{ message: 'MISSING_REQUIRED_PROPERTY: version' }];
  if (!Array.isArray(o.screens) || !o.screens.length)
    return [{ message: 'MISSING_REQUIRED_PROPERTY: screens' }];
  return [];
}

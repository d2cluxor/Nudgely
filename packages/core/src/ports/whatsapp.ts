import type { PaymentLookup } from '../wa-payments';
import type { CatalogProduct } from '../catalog';
import type { AdapterContext, NormalizedEvent, SendResult } from './common';

export interface WhatsAppTemplateInput {
  name: string;
  language: string;
  category: 'marketing' | 'utility' | 'authentication';
  components: unknown[]; // header/body/footer/buttons (Graph API shape)
  /** Marketing only: stop delivering after this many seconds (12 h to 30 days; MM API only). */
  messageTtlSeconds?: number;
  /**
   * Files the components point at (header and carousel cards), by media file id. The adapter
   * uploads each as a review sample and puts the returned handle in `example.header_handle`.
   */
  media?: Record<string, { bytes: Uint8Array; mime: string; filename: string }>;
}

/** One problem Meta found in Flow JSON. */
export interface FlowValidationError {
  message: string;
  line?: number;
  column?: number;
  /** JSON pointer-ish path, e.g. screens[0].layout.children[1]. */
  path?: string;
}

export interface FlowInfo {
  id: string;
  name: string;
  /** Lower case: draft, published, deprecated, blocked, throttled. */
  status: string;
  validationErrors: FlowValidationError[];
  /** A web preview link Meta generates (expires). */
  previewUrl?: string;
}

/** Whether we may call a customer on WhatsApp (GET /{phone-number-id}/call_permissions). */
export interface CallPermissionState {
  status: 'no_permission' | 'temporary' | 'permanent';
  /** When a temporary permission runs out (7 days after it was given). */
  expiresAt: Date | null;
  /** We may send a call permission request now (1 a day, 2 a week). */
  canRequest: boolean;
  /** We may place a call now. */
  canCall: boolean;
  requestLimitResetsAt: Date | null;
  callLimitResetsAt: Date | null;
}

export type CallAction = 'pre_accept' | 'accept' | 'reject' | 'terminate';

/**
 * Ask Meta to record a call (H2 voice agent, brand opt-in). Meta speaks an announcement with the
 * purpose before recording starts and sends call_recording_available when the file is ready.
 * Fields per Meta's call-recording doc: recording.status/purpose/announcement_language
 * (checked 2 Jan 2027: developers.facebook.com/documentation/business-messaging/whatsapp/calling/call-recording).
 */
export interface CallRecordingRequest {
  /** Spoken to both sides; at most 250 characters, in the announcement language. */
  purpose: string;
  /** Meta locale, e.g. en_US or hi. */
  language: string;
}

export type WhatsAppBillingMode = 'merchant_direct_meta' | 'platform_wallet';

export interface WhatsAppProvider {
  readonly id: 'meta_cloud' | `bsp_${string}`;
  readonly billingModes: ReadonlyArray<WhatsAppBillingMode>;

  // onboarding (Embedded Signup for meta_cloud): exchange the code, subscribe the app to the WABA,
  // register the number (checked 2 Jan 2027: embedded-signup/onboarding-customers-as-a-tech-provider)
  completeSignup(
    code: string,
    ctx: Omit<AdapterContext, 'channelAccountId' | 'credentials'>,
  ): Promise<{
    wabaId: string;
    phoneNumberId: string;
    phoneE164: string;
    credentialSecret: string;
  }>;
  registerPhone(ctx: AdapterContext, pin: string): Promise<void>;
  subscribeAppToWaba(ctx: AdapterContext): Promise<void>;
  getPhoneHealth(ctx: AdapterContext): Promise<{
    qualityRating?: string;
    messagingLimitTier?: string;
    throughputMps?: number;
    status: string;
    /** The WhatsApp Business Account's billing currency (ISO code), when Meta returns it. */
    billingCurrency?: string;
  }>;

  // templates
  submitTemplate(
    ctx: AdapterContext,
    t: WhatsAppTemplateInput,
  ): Promise<{ externalTemplateId: string; status: string }>;
  listTemplates(
    ctx: AdapterContext,
    cursor?: string,
  ): Promise<{
    items: Array<{
      externalTemplateId: string;
      name: string;
      language: string;
      status: string;
      category: string;
      /** Meta-format components (used to import approved templates). */
      components?: unknown[];
    }>;
    next?: string;
  }>;
  deleteTemplate(ctx: AdapterContext, name: string): Promise<void>;

  // messaging
  sendTemplate(
    ctx: AdapterContext,
    msg: {
      to: string;
      templateName: string;
      language: string;
      components: unknown[];
      clientReference: string; // our message id
      /** Our stored template category; marketing goes to the Marketing Messages API. */
      category?: string;
      /**
       * Max price (G11): bid_spec.per_message_bid_multiplier, scaling the template's cap. Sent
       * only on the Marketing Messages API route, never on the plain Cloud API.
       */
      bidMultiplier?: number;
    },
  ): Promise<SendResult>;
  /**
   * Max price (G11): set the template's cap (optimization_spec bid_amount, paise per 1,000
   * deliveries) or, with null, return it to the rate card. Takes up to an hour to apply at Meta.
   */
  setTemplateMaxPrice?(
    ctx: AdapterContext,
    externalTemplateId: string,
    bidAmount: number | null,
  ): Promise<void>;
  /** Only inside the 24-hour customer service window (checked 2 Jan 2027: error 131047). */
  sendSessionMessage(
    ctx: AdapterContext,
    msg: {
      to: string;
      body: {
        type: 'text' | 'interactive' | 'image' | 'document' | 'video' | 'sticker';
        payload: unknown;
      };
      clientReference: string;
    },
  ): Promise<SendResult>;
  uploadMedia(
    ctx: AdapterContext,
    file: { bytes: Uint8Array; mime: string },
  ): Promise<{ mediaId: string }>;
  /**
   * Fetch a file a customer sent (Meta's links expire within minutes, so the worker stores it).
   * Throws ProviderError('bad_request', false, 'too_large') when it is over maxBytes.
   */
  downloadMedia(
    ctx: AdapterContext,
    mediaId: string,
    opts: { maxBytes: number },
  ): Promise<{ bytes: Uint8Array; mime: string | null }>;
  markRead(ctx: AdapterContext, providerMessageId: string): Promise<void>;

  // catalog (needs the catalog_management permission on the Meta app)
  // (checked 2 Jan 2027: developers.facebook.com/docs/graph-api/reference/whats-app-business-account/product_catalogs)
  /** Catalogs connected to the WhatsApp Business Account. */
  listCatalogs(ctx: AdapterContext): Promise<Array<{ id: string; name: string }>>;
  /** Connect a catalog the business owns to the WhatsApp Business Account. */
  connectCatalog(ctx: AdapterContext, catalogId: string): Promise<void>;
  /** Cart on/off and catalog shown on the business profile, for the phone number. */
  setCommerceSettings(
    ctx: AdapterContext,
    s: { cartEnabled: boolean; catalogVisible: boolean },
  ): Promise<void>;
  /** One page of products (only those Meta approved). */
  listCatalogProducts(
    ctx: AdapterContext,
    catalogId: string,
    after?: string,
  ): Promise<{ items: CatalogProduct[]; next?: string }>;

  // flows (WhatsApp Flows, shown as "forms") (checked 2 Jan 2027: flows/guides/flowsapi)
  /** Create a draft Flow with its JSON. Meta keeps the draft even when the JSON has errors. */
  createFlow(
    ctx: AdapterContext,
    f: { name: string; categories: string[]; flowJson: string; endpointUri?: string },
  ): Promise<{ flowId: string; validationErrors: FlowValidationError[] }>;
  /** Replace a draft Flow's JSON (published Flows cannot change). */
  updateFlowJson(
    ctx: AdapterContext,
    flowId: string,
    flowJson: string,
  ): Promise<{ validationErrors: FlowValidationError[] }>;
  publishFlow(ctx: AdapterContext, flowId: string): Promise<void>;
  /** Retire a published Flow (it can no longer be sent). */
  deprecateFlow(ctx: AdapterContext, flowId: string): Promise<void>;
  /** Delete a draft Flow. */
  deleteFlow(ctx: AdapterContext, flowId: string): Promise<void>;
  getFlow(ctx: AdapterContext, flowId: string): Promise<FlowInfo>;
  /** Upload the number's public key for Flows with live data (RSA-2048, PEM). */
  setFlowPublicKey(ctx: AdapterContext, publicKeyPem: string): Promise<void>;

  // payments (Payments API — India): GET /{phone}/payments/{configuration}/{reference}
  // (checked 2 Jan 2027: payments/payments-in/pg)
  /**
   * Look an order_details payment up by its payment configuration and reference. Null when the
   * provider cannot look payments up (the sandbox simulates them in the database instead).
   */
  getPayment(
    ctx: AdapterContext,
    configurationName: string,
    referenceId: string,
  ): Promise<PaymentLookup | null>;

  // calling (WhatsApp Business Calling) — optional: providers without calling leave these out.
  /** POST /{phone-number-id}/settings with the full calling object (toMetaCallingSettings). */
  updateCallingSettings?(
    ctx: AdapterContext,
    body: { calling: Record<string, unknown> },
  ): Promise<void>;
  /** Meta's current calling object, or null when the provider does not keep one. */
  getCallingSettings?(ctx: AdapterContext): Promise<Record<string, unknown> | null>;
  /** userWaId: the customer's phone (E.164 or digits); a business-scoped user id also works. */
  getCallPermission?(ctx: AdapterContext, userWaId: string): Promise<CallPermissionState>;
  /** Answer (pre_accept/accept need our SDP answer), decline or hang up a call. */
  callAction?(
    ctx: AdapterContext,
    input: { callId: string; action: CallAction; sdp?: string; recording?: CallRecordingRequest },
  ): Promise<void>;
  /** Call a customer (needs their permission) with our SDP offer; Meta's answer comes by webhook. */
  startCall?(
    ctx: AdapterContext,
    input: { to: string; sdp: string; opaque?: string; recording?: CallRecordingRequest },
  ): Promise<{ callId: string }>;

  // webhooks
  verifyWebhook(rawBody: Uint8Array, headers: Headers, appSecret: string): boolean;
  routeKeys(
    payload: unknown,
  ): Array<{ externalAccountId: string; dedupeKey: string; topic: string; slice: unknown }>;
  parseWebhook(slice: unknown): NormalizedEvent[];
}

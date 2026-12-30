import { randomUUID } from 'node:crypto';
import type { CatalogProduct } from '@nudgely/core';
import {
  ProviderError,
  type AdapterContext,
  type AiResponder,
  type AiCopilot,
  type MarketingPlanner,
  type InstagramProvider,
  type RcsProvider,
  type SmsProvider,
  type WhatsAppProvider,
} from '@nudgely/core/ports';
import { AnthropicResponder } from './anthropic-ai';
import { DemoResponder } from './demo-ai';
import { AnthropicPlanner } from './anthropic-planner';
import { DemoPlanner } from './demo-planner';
import { AnthropicCopilot } from './anthropic-copilot';
import { DemoCopilot } from './demo-copilot';
import { MetaCloudWhatsAppProvider } from './meta-whatsapp';
import { SandboxWhatsAppProvider } from './sandbox-whatsapp';
import { MetaInstagramProvider, SandboxInstagramProvider } from './meta-instagram';
import { Msg91SmsProvider, SandboxSmsProvider } from './msg91-sms';
import { GoogleRbmProvider, SandboxRcsProvider } from './google-rbm';

export { SandboxWhatsAppProvider } from './sandbox-whatsapp';
export {
  MetaInstagramProvider,
  SandboxInstagramProvider,
  type MetaInstagramOptions,
} from './meta-instagram';
export { MetaCloudWhatsAppProvider, type MetaOptions } from './meta-whatsapp';
export {
  Msg91SmsProvider,
  SandboxSmsProvider,
  msg91State,
  sandboxDeliveryState,
  type Msg91Options,
} from './msg91-sms';

const smsSandbox = new SandboxSmsProvider();
let msg91: Msg91SmsProvider | undefined;

/** SMS provider for a channel account's `provider`: `sms_sandbox` or `sms_msg91`. */
export function smsProviderFor(provider: string): SmsProvider {
  if (provider === 'sms_sandbox') return smsSandbox;
  if (provider === 'sms_msg91')
    return (msg91 ??= new Msg91SmsProvider({ baseUrl: process.env.MSG91_BASE_URL || undefined }));
  throw new ProviderError('provider_unavailable', false, `adapter_missing:${provider}`);
}

export {
  GoogleRbmProvider,
  SandboxRcsProvider,
  parseRbmSecret,
  sandboxRcsBehaviour,
  verifyRbmSignature,
  type GoogleRbmOptions,
  type RbmSecret,
} from './google-rbm';

const rcsSandbox = new SandboxRcsProvider();
let rbm: GoogleRbmProvider | undefined;

/** RCS provider for a channel account's `provider`: `rcs_sandbox` or `rcs_google`. */
export function rcsProviderFor(provider: string): RcsProvider {
  if (provider === 'rcs_sandbox') return rcsSandbox;
  if (provider === 'rcs_google')
    return (rbm ??= new GoogleRbmProvider({ baseUrl: process.env.RBM_BASE_URL || undefined }));
  throw new ProviderError('provider_unavailable', false, `adapter_missing:${provider}`);
}

export function isSmsProvider(provider: string): boolean {
  return provider === 'sms_sandbox' || provider === 'sms_msg91';
}

const sandbox = new SandboxWhatsAppProvider();
const igSandbox = new SandboxInstagramProvider();
let igMeta: MetaInstagramProvider | undefined;

/** Instagram provider for a channel account's `provider`: `instagram_sandbox` or `meta_instagram`. */
export function instagramProviderFor(provider: string): InstagramProvider {
  if (provider === 'instagram_sandbox') return igSandbox;
  if (provider === 'meta_instagram')
    return (igMeta ??= new MetaInstagramProvider({
      graphVersion: process.env.META_GRAPH_VERSION || undefined,
      baseUrl: process.env.META_IG_GRAPH_BASE_URL || undefined,
    }));
  throw new ProviderError('provider_unavailable', false, `adapter_missing:${provider}`);
}

export function isInstagramProvider(provider: string): boolean {
  return provider === 'instagram_sandbox' || provider === 'meta_instagram';
}
let meta: MetaCloudWhatsAppProvider | undefined;

/** The Meta adapter, configured from META_GRAPH_VERSION, META_APP_ID and META_APP_SECRET. */
export function metaProvider(): MetaCloudWhatsAppProvider {
  meta ??= new MetaCloudWhatsAppProvider({
    graphVersion: process.env.META_GRAPH_VERSION || undefined,
    // Tests and staging can point at a stand-in Graph API.
    baseUrl: process.env.META_GRAPH_BASE_URL || undefined,
    appId: process.env.META_APP_ID || undefined,
    appSecret: process.env.META_APP_SECRET || undefined,
  });
  return meta;
}

/** Provider for a channel account's `provider` column: `sandbox` or `meta_cloud`. */
export function whatsAppProviderFor(
  provider: string,
): WhatsAppProvider & { throughputMps: number } {
  if (provider === 'sandbox') return sandbox;
  if (provider === 'meta_cloud') return metaProvider();
  throw new ProviderError('provider_unavailable', false, `adapter_missing:${provider}`);
}

/**
 * Every approved product of a catalog, page by page (100 a page, up to `maxPages`).
 * `complete` is false when it stopped early, so the caller keeps products it did not see.
 */
export async function fetchCatalogProducts(
  provider: WhatsAppProvider,
  ctx: AdapterContext,
  catalogId: string,
  maxPages = 50,
): Promise<{ items: CatalogProduct[]; complete: boolean }> {
  const items: CatalogProduct[] = [];
  let after: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const r = await provider.listCatalogProducts(ctx, catalogId, after);
    items.push(...r.items);
    if (!r.next) return { items, complete: true };
    after = r.next;
  }
  return { items, complete: false };
}

export function isSandbox(provider: string): boolean {
  return provider === 'sandbox';
}

/** Adapter context for a channel account whose token was read from the vault. */
export function contextForAccount(
  workspaceId: string,
  a: {
    id: string;
    wabaId: string | null;
    phoneNumberId: string | null;
    token: string | null;
    marketingRoute?: 'mm_api' | 'cloud_api';
  },
): AdapterContext {
  return {
    workspaceId,
    channelAccountId: a.id,
    requestId: randomUUID(),
    account: {
      wabaId: a.wabaId,
      phoneNumberId: a.phoneNumberId,
      ...(a.marketingRoute ? { marketingRoute: a.marketingRoute } : {}),
    },
    credentials: a.token
      ? { use: (fn) => fn(Buffer.from(a.token!, 'utf8')) }
      : { use: () => Promise.reject(new ProviderError('auth_expired', false, 'token_missing')) },
  };
}
export {
  SandboxDiscountProvider,
  ShopifyAdminClient,
  shopifyClient,
  type ShopInfo,
  type ShopifyOptions,
} from './shopify';
export { AnthropicResponder, DEFAULT_AI_MODEL } from './anthropic-ai';
export { DemoResponder } from './demo-ai';

/** The AI responder for this process: Claude when ANTHROPIC_API_KEY is set, else the demo one. */
export function aiResponder(): AiResponder {
  if (process.env.ANTHROPIC_API_KEY)
    return new AnthropicResponder({
      model: process.env.AI_MODEL || undefined,
      effort:
        (['low', 'medium', 'high'] as const).find((e) => e === process.env.AI_EFFORT) ?? 'low',
    });
  return new DemoResponder();
}
export { AnthropicPlanner, plannerHistoryToMessages } from './anthropic-planner';
export { DemoPlanner } from './demo-planner';

/**
 * The marketing planner (C9) for this process: Claude when ANTHROPIC_API_KEY is set (model from
 * AI_PLANNER_MODEL, else the default), else the deterministic demo planner.
 */
export function aiPlanner(): MarketingPlanner {
  if (process.env.ANTHROPIC_API_KEY)
    return new AnthropicPlanner({ model: process.env.AI_PLANNER_MODEL || undefined });
  return new DemoPlanner();
}
export { AnthropicCopilot } from './anthropic-copilot';
export { DemoCopilot, demoTranslate } from './demo-copilot';

/**
 * The AI copilot (inbox drafts, translations, conversation labels, template checks) for this
 * process: Claude when ANTHROPIC_API_KEY is set (model from AI_COPILOT_MODEL, else AI_MODEL, else
 * the default), else the deterministic demo copilot.
 */
export function aiCopilot(): AiCopilot {
  if (process.env.ANTHROPIC_API_KEY)
    return new AnthropicCopilot({
      model: process.env.AI_COPILOT_MODEL || process.env.AI_MODEL || undefined,
    });
  return new DemoCopilot();
}
export { RazorpayProvider, razorpayProvider, toPaise, type RazorpayOptions } from './razorpay';
export { platformBillingFromEnv, type PlatformBilling } from './platform-billing';

import type { EmailProvider } from '@nudgely/core/ports';
import { ResendEmailProvider } from './resend-email';
import { SandboxEmailProvider } from './sandbox-email';
export {
  ResendEmailProvider,
  parseResendEvent,
  resendRoute,
  signSvix,
  verifySvix,
  type ResendOptions,
} from './resend-email';
export { SandboxEmailProvider } from './sandbox-email';

const sandboxEmail = new SandboxEmailProvider();
let resend: ResendEmailProvider | undefined;

/** Whether real email can be sent from this server (RESEND_API_KEY set). */
export function resendConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY);
}

/** Email provider for a sender's `provider` column: `sandbox` or `resend`. */
export function emailProviderFor(provider: string): EmailProvider {
  if (provider === 'sandbox') return sandboxEmail;
  if (provider === 'resend' && process.env.RESEND_API_KEY) {
    resend ??= new ResendEmailProvider({
      apiKey: process.env.RESEND_API_KEY,
      webhookSecret: process.env.RESEND_WEBHOOK_SECRET || undefined,
      baseUrl: process.env.RESEND_BASE_URL || undefined,
    });
    return resend;
  }
  throw new ProviderError('provider_unavailable', false, `adapter_missing:${provider}`);
}

/** Context for email calls: the platform key is held by the adapter, so no per-brand secret. */
export function emailContext(workspaceId: string, channelAccountId: string): AdapterContext {
  return {
    workspaceId,
    channelAccountId,
    requestId: randomUUID(),
    credentials: { use: () => Promise.reject(new Error('email uses the platform key')) },
  };
}
export * from './web-push';
export * from './expo-push';
export {
  FreshdeskClient,
  GorgiasClient,
  SandboxHelpdeskClient,
  helpdeskClientFor,
  type HelpdeskClientOptions,
  type SandboxHelpdeskCall,
} from './helpdesk';
export { CashfreeProvider, cashfreeProvider, cashfreeTime, type CashfreeOptions } from './cashfree';
export { PayuProvider, payuProvider, payuHash, payuTxnId, type PayuOptions } from './payu';
export { paymentGatewayFor, paymentGateways } from './payment-gateways';
export {
  RazorpaySubscriptions,
  razorpaySubscriptions,
  type RazorpaySubscriptionsOptions,
} from './razorpay-subscriptions';
export {
  CashfreeSubscriptions,
  cashfreeSubscriptions,
  type CashfreeSubscriptionsOptions,
} from './cashfree-subscriptions';
export { SandboxSubscriptions, SandboxJudgeMe } from './sandbox-subscriptions';
export { JudgeMeClient, reviewsPublisher, type JudgeMeOptions } from './judgeme';
export { subscriptionGateways } from './subscription-gateways';

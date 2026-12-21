import { randomUUID } from 'node:crypto';
import { ProviderError, type AdapterContext, type WhatsAppProvider } from '@nudgely/core/ports';
import { MetaCloudWhatsAppProvider } from './meta-whatsapp';
import { SandboxWhatsAppProvider } from './sandbox-whatsapp';

export { SandboxWhatsAppProvider } from './sandbox-whatsapp';
export { MetaCloudWhatsAppProvider, type MetaOptions } from './meta-whatsapp';

const sandbox = new SandboxWhatsAppProvider();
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

export function isSandbox(provider: string): boolean {
  return provider === 'sandbox';
}

/** Adapter context for a channel account whose token was read from the vault. */
export function contextForAccount(
  workspaceId: string,
  a: { id: string; wabaId: string | null; phoneNumberId: string | null; token: string | null },
): AdapterContext {
  return {
    workspaceId,
    channelAccountId: a.id,
    requestId: randomUUID(),
    account: { wabaId: a.wabaId, phoneNumberId: a.phoneNumberId },
    credentials: a.token
      ? { use: (fn) => fn(Buffer.from(a.token!, 'utf8')) }
      : { use: () => Promise.reject(new ProviderError('auth_expired', false, 'token_missing')) },
  };
}
export { ShopifyAdminClient, shopifyClient, type ShopInfo, type ShopifyOptions } from './shopify';

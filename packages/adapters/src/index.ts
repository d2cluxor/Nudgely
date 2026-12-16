import { ProviderError, type WhatsAppProvider } from '@nudgely/core/ports';
import { SandboxWhatsAppProvider } from './sandbox-whatsapp';

export { SandboxWhatsAppProvider } from './sandbox-whatsapp';

const sandbox = new SandboxWhatsAppProvider();

/**
 * Provider for a channel account's `provider` column. Only the sandbox exists today; the Meta
 * Cloud API adapter arrives with Embedded Signup (doc 07, needs a Meta app).
 */
export function whatsAppProviderFor(
  provider: string,
): WhatsAppProvider & { throughputMps: number } {
  if (provider === 'sandbox') return sandbox;
  throw new ProviderError('provider_unavailable', false, `adapter_missing:${provider}`);
}

export function isSandbox(provider: string): boolean {
  return provider === 'sandbox';
}

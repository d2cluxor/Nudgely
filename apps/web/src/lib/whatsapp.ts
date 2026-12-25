import 'server-only';
import { randomUUID } from 'node:crypto';
import { contextForAccount } from '@nudgely/adapters';
import { flowKeysSecret } from '@nudgely/crypto';
import { META_GRAPH_VERSION_DEFAULT } from '@nudgely/core';
import type { AdapterContext } from '@nudgely/core/ports';
import { sendAccount } from '@nudgely/db';
import { appPool } from './db';
import { credentialVault } from './keys';

/** Adapter context for one channel account: the sandbox needs nothing, Meta needs its token. */
export async function accountContext(
  workspaceId: string,
  account: { id: string; provider: string },
): Promise<AdapterContext> {
  if (account.provider === 'sandbox')
    return {
      workspaceId,
      channelAccountId: account.id,
      requestId: randomUUID(),
      credentials: { use: () => Promise.reject(new Error('no credentials configured')) },
    };
  const a = await sendAccount(appPool(), credentialVault(), workspaceId, account.id);
  if (!a) throw new Error('That WhatsApp number is not connected.');
  return contextForAccount(workspaceId, a);
}

/** Where Meta should send webhooks for this server, and the token it must echo. */
export function metaWebhookSetup(): {
  url: string | null;
  verifyToken: string | null;
  ready: boolean;
} {
  const base = (process.env.INGRESS_PUBLIC_URL || process.env.LINK_BASE_URL || '').replace(
    /\/+$/,
    '',
  );
  const verifyToken = process.env.META_WEBHOOK_VERIFY_TOKEN || null;
  return {
    url: base ? `${base}/webhooks/whatsapp` : null,
    verifyToken,
    ready: Boolean(base && verifyToken && process.env.META_APP_SECRET_SET !== '0'),
  };
}

/**
 * Embedded Signup (Meta's "Connect with Facebook" popup). Needs a Meta app that is a Tech
 * Provider, with META_APP_ID, META_APP_SECRET and the Embedded Signup configuration id.
 */
export function embeddedSignupConfig(): {
  appId: string;
  configId: string;
  version: 'v4' | 'v5';
  graphVersion: string;
  sdkUrl: string;
} | null {
  const appId = process.env.META_APP_ID;
  const configId = process.env.META_ES_CONFIG_ID;
  if (!appId || !configId || !process.env.META_APP_SECRET) return null;
  return {
    appId,
    configId,
    version: process.env.META_ES_VERSION === 'v4' ? 'v4' : 'v5',
    graphVersion: process.env.META_GRAPH_VERSION || META_GRAPH_VERSION_DEFAULT,
    // Overridable for tests only; production always loads Meta's SDK.
    sdkUrl: process.env.META_SDK_URL || 'https://connect.facebook.net/en_US/sdk.js',
  };
}

/** Live forms: our data endpoint for a number, and the key-sealing secret. Null when not set up. */
export function flowEndpointSetup(): {
  endpointUrl: (accountId: string) => string;
  secret: Buffer;
} | null {
  const base = (process.env.INGRESS_PUBLIC_URL || '').replace(/\/+$/, '');
  let secret: Buffer | null;
  try {
    secret = flowKeysSecret();
  } catch {
    secret = null;
  }
  if (!base.startsWith('https://') || !secret) return null;
  const key = secret;
  return { endpointUrl: (accountId) => `${base}/flows/${accountId}`, secret: key };
}

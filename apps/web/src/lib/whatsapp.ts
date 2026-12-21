import 'server-only';
import { randomUUID } from 'node:crypto';
import { contextForAccount } from '@nudgely/adapters';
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

import 'server-only';
import {
  OptInError,
  OrderMessageError,
  hitRateLimitSoft,
  recordShopifyOptIn,
  runFlowAction,
  shopifyOptInNotices,
  shopifyOrderMessage,
  shopifyOrderMessageContext,
  shopifyShopLink,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { identityHasher } from '@/lib/keys';
import type { ShopifyExtDeps } from '@/lib/shopify-extensions';

const LIMITS: Record<string, { limit: number; windowSeconds: number }> = {
  shopify_flow: { limit: 600, windowSeconds: 60 },
  shopify_optin: { limit: 10, windowSeconds: 60 },
  shopify_admin_send: { limit: 30, windowSeconds: 60 },
};

/** The real data behind the Shopify extension endpoints. */
export function shopifyExtDeps(): ShopifyExtDeps {
  return {
    apiKey: process.env.SHOPIFY_API_KEY ?? '',
    secrets: [
      process.env.SHOPIFY_API_SECRET ?? '',
      process.env.SHOPIFY_API_SECRET_PREVIOUS ?? '',
    ].filter(Boolean),
    async link(shop) {
      const l = await shopifyShopLink(appPool(), shop);
      return l ? { workspaceId: l.workspaceId, storeId: l.storeId } : null;
    },
    runFlowAction: (link, req) => runFlowAction(appPool(), identityHasher(), link, req),
    notices: (link) => shopifyOptInNotices(appPool(), link),
    recordOptIn: (link, req, meta) =>
      recordShopifyOptIn(appPool(), identityHasher(), link, req, meta),
    orderContext: (link, orderId) => shopifyOrderMessageContext(appPool(), link, orderId),
    orderMessage: (link, req, opts) =>
      shopifyOrderMessage(appPool(), identityHasher(), link, req, opts),
    async rateLimit(scope, key) {
      const rule = LIMITS[scope] ?? { limit: 60, windowSeconds: 60 };
      const r = await hitRateLimitSoft(appPool(), scope, key, rule, (err) =>
        console.error('rate limit', scope, err),
      );
      return r.allowed;
    },
    userMessage: (err) =>
      err instanceof OptInError || err instanceof OrderMessageError ? err.message : null,
  };
}

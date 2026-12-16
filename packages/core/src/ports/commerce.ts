import type { AdapterContext } from './common';

export type CommerceRecord =
  | { type: 'order'; externalId: string; updatedAt: Date; data: unknown }
  | { type: 'checkout'; externalId: string; updatedAt: Date; data: unknown }
  | {
      type: 'customer';
      externalId: string;
      updatedAt: Date;
      data: unknown;
      marketingConsent?: { email?: string; sms?: string };
    }
  | { type: 'product'; externalId: string; updatedAt: Date; data: unknown }
  | {
      type: 'fulfillment';
      externalId: string;
      orderExternalId: string;
      updatedAt: Date;
      data: unknown;
    }
  | {
      type: 'privacy_request';
      kind: 'customers_data_request' | 'customers_redact' | 'shop_redact';
      data: unknown;
    }
  | { type: 'app_uninstalled' };

export interface CommerceProvider {
  readonly platform: 'shopify' | 'woocommerce';
  beginInstall(shopDomain: string, state: string): { redirectUrl: string };
  completeInstall(params: Record<string, string>): Promise<{
    externalShopId: string;
    shopDomain: string;
    scopes: string[];
    credentialSecret: string;
    currency: string;
    timezone: string;
    name: string;
  }>;
  registerWebhooks(ctx: AdapterContext, callbackBase: string, topics: string[]): Promise<void>;
  backfill(
    ctx: AdapterContext,
    resource: 'products' | 'customers' | 'orders' | 'checkouts',
    since?: Date,
  ): AsyncIterable<CommerceRecord[]>;
  getOrder(ctx: AdapterContext, externalId: string): Promise<CommerceRecord | null>;
  tagOrder(ctx: AdapterContext, externalId: string, tags: string[]): Promise<void>;
  /** Merchant opt-in only. */
  cancelOrder?(ctx: AdapterContext, externalId: string, reason: string): Promise<void>;
  /** COD → prepaid; may route via the Razorpay adapter instead. */
  createPaymentLink?(
    ctx: AdapterContext,
    order: { externalId: string; amount: number; currency: string },
  ): Promise<{ url: string; expiresAt?: Date }>;
  verifyWebhook(rawBody: Uint8Array, headers: Headers, secret: string): boolean;
  parseWebhook(topic: string, payload: unknown): CommerceRecord[];
}

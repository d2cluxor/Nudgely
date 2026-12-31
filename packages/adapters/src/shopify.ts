import {
  ACTIVE_SUBSCRIPTIONS_QUERY,
  FLOW_TRIGGER_RECEIVE_MUTATION,
  APP_SUBSCRIPTION_CANCEL_MUTATION,
  APP_SUBSCRIPTION_CREATE_MUTATION,
  APP_SUBSCRIPTION_CREATE_WITH_USAGE_MUTATION,
  APP_USAGE_RECORD_CREATE_MUTATION,
  APP_SUBSCRIPTION_NODE_QUERY,
  readSubscriptionNode,
  type ShopifySubscriptionNode,
  readUsageLineItemId,
  ORDER_MARK_PAID_MUTATION,
  shopifyApiVersion,
  SHOPIFY_WEBHOOK_TOPICS,
  SHOP_QUERY,
  SYNC_PAGE_SIZE,
  SYNC_QUERY,
  SYNC_TO_REST,
  TAGS_ADD_MUTATION,
  WEBHOOK_CREATE_MUTATION,
  WEB_PIXEL_CREATE_MUTATION,
  DISCOUNT_BULK_CREATION_QUERY,
  DISCOUNT_CODE_BASIC_CREATE_MUTATION,
  DISCOUNT_CODE_DEACTIVATE_MUTATION,
  DISCOUNT_REDEEM_CODE_BULK_ADD_MUTATION,
  readBulkJob,
  type BulkJobStatus,
  type DiscountCodeProvider,
  isShopDomain,
  orderGid,
  readActiveSubscriptions,
  updatedSince,
  type ShopifyAppSubscription,
  type SyncResource,
} from '@nudgely/core';
import { ProviderError } from '@nudgely/core/ports';

/**
 * Shopify Admin API client (OAuth code exchange + GraphQL). One offline access token per shop,
 * kept in the credential vault and passed in per call. GraphQL throttling (THROTTLED, HTTP 429)
 * and outages are retried a few times with back-off; a revoked token is `auth_expired`.
 */
export interface ShopifyOptions {
  clientId?: string;
  clientSecret?: string;
  apiVersion?: string;
  /** Tests point this at a stand-in server: requests go to `${baseUrl}/${shop}/admin/...`. */
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

type Json = Record<string, unknown>;
const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface ShopInfo {
  externalShopId: string;
  name: string;
  currency: string;
  timezone: string | null;
  domain: string;
}

export class ShopifyAdminClient {
  readonly #o: Required<Pick<ShopifyOptions, 'apiVersion' | 'timeoutMs'>> & ShopifyOptions;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(opts: ShopifyOptions = {}) {
    this.#o = { timeoutMs: 20_000, ...opts, apiVersion: shopifyApiVersion(opts.apiVersion) };
    this.#fetch = opts.fetch ?? fetch;
    this.#sleep = opts.sleep ?? sleepMs;
  }

  get configured(): boolean {
    return Boolean(this.#o.clientId && this.#o.clientSecret);
  }

  #url(shop: string, path: string): string {
    if (!isShopDomain(shop)) throw new ProviderError('bad_request', false, 'invalid_shop');
    const base = this.#o.baseUrl
      ? `${this.#o.baseUrl.replace(/\/+$/, '')}/${shop}`
      : `https://${shop}`;
    return `${base}${path}`;
  }

  async #post(
    url: string,
    body: Json,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; data: Json; headers: Headers }> {
    let res: Response;
    try {
      res = await this.#fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.#o.timeoutMs),
      });
    } catch {
      throw new ProviderError('provider_unavailable', true, 'network');
    }
    const data = ((await res.json().catch(() => ({}))) ?? {}) as Json;
    return { status: res.status, data, headers: res.headers };
  }

  /** OAuth: swap the authorization code for an offline access token. */
  async exchangeCode(shop: string, code: string): Promise<{ accessToken: string; scope: string }> {
    if (!this.configured)
      throw new ProviderError('bad_request', false, 'shopify_app_not_configured');
    const r = await this.#post(this.#url(shop, '/admin/oauth/access_token'), {
      client_id: this.#o.clientId,
      client_secret: this.#o.clientSecret,
      code,
    });
    const token = typeof r.data.access_token === 'string' ? r.data.access_token : '';
    if (r.status !== 200 || !token)
      throw new ProviderError(
        r.status >= 500 ? 'provider_unavailable' : 'auth_expired',
        r.status >= 500,
        `oauth_${r.status}`,
      );
    return { accessToken: token, scope: typeof r.data.scope === 'string' ? r.data.scope : '' };
  }

  /** One GraphQL call, retried on throttling and outages. */
  async graphql<T = Json>(
    shop: string,
    token: string,
    query: string,
    variables: Json = {},
  ): Promise<T> {
    const url = this.#url(shop, `/admin/api/${this.#o.apiVersion}/graphql.json`);
    for (let attempt = 0; ; attempt++) {
      const r = await this.#post(url, { query, variables }, { 'x-shopify-access-token': token });
      const errors = Array.isArray(r.data.errors) ? (r.data.errors as Json[]) : [];
      const throttled =
        r.status === 429 ||
        errors.some((e) => (e.extensions as Json | undefined)?.code === 'THROTTLED');
      if ((throttled || r.status >= 500) && attempt < 4) {
        const retryAfter = Number(r.headers.get('retry-after'));
        await this.#sleep(
          Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt,
        );
        continue;
      }
      if (r.status === 401 || r.status === 403)
        throw new ProviderError('auth_expired', false, `http_${r.status}`);
      if (r.status === 402) throw new ProviderError('auth_expired', false, 'shop_frozen');
      if (r.status === 404) throw new ProviderError('bad_request', false, 'shop_not_found');
      if (throttled) throw new ProviderError('rate_limited', true, 'throttled', 2000);
      if (r.status >= 500)
        throw new ProviderError('provider_unavailable', true, `http_${r.status}`);
      if (errors.length || !r.data.data) {
        const msg = String(errors[0]?.message ?? `http_${r.status}`).slice(0, 120);
        throw new ProviderError('bad_request', false, msg);
      }
      return r.data.data as T;
    }
  }

  async shopInfo(shop: string, token: string): Promise<ShopInfo> {
    const d = await this.graphql<{ shop: Json }>(shop, token, SHOP_QUERY);
    const s = d.shop ?? {};
    return {
      externalShopId: String(s.id ?? ''),
      name: String(s.name ?? shop),
      currency: typeof s.currencyCode === 'string' ? s.currencyCode : 'INR',
      timezone: typeof s.ianaTimezone === 'string' ? s.ianaTimezone : null,
      domain: typeof s.myshopifyDomain === 'string' ? s.myshopifyDomain : shop,
    };
  }

  /** Subscribe to every topic we use. An existing subscription for the same address counts as done. */
  async registerWebhooks(
    shop: string,
    token: string,
    callbackUrl: string,
  ): Promise<{ created: number; failed: string[] }> {
    let created = 0;
    const failed: string[] = [];
    for (const topic of SHOPIFY_WEBHOOK_TOPICS) {
      const d = await this.graphql<{ webhookSubscriptionCreate: { userErrors: Json[] } }>(
        shop,
        token,
        WEBHOOK_CREATE_MUTATION,
        { topic, url: callbackUrl },
      );
      const errs = d.webhookSubscriptionCreate?.userErrors ?? [];
      if (!errs.length) created++;
      else if (!errs.some((e) => /already been taken|already exists/i.test(String(e.message))))
        failed.push(`${topic}: ${String(errs[0]?.message ?? 'error')}`);
    }
    return { created, failed };
  }

  /** One page of a resource, already in REST webhook shape. */
  async page(
    shop: string,
    token: string,
    resource: SyncResource,
    opts: { after?: string | null; since?: Date | null } = {},
  ): Promise<{ records: Json[]; next: string | null }> {
    const d = await this.graphql<
      Record<
        string,
        { nodes: unknown[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }
      >
    >(shop, token, SYNC_QUERY[resource], {
      first: SYNC_PAGE_SIZE[resource],
      after: opts.after ?? null,
      query: opts.since ? updatedSince(opts.since) : null,
    });
    const conn = d[resource];
    const records = (conn?.nodes ?? []).map((n) => SYNC_TO_REST[resource](n));
    return {
      records,
      next: conn?.pageInfo?.hasNextPage ? (conn.pageInfo.endCursor ?? null) : null,
    };
  }

  async tagOrder(
    shop: string,
    token: string,
    orderExternalId: string,
    tags: string[],
  ): Promise<void> {
    const d = await this.graphql<{ tagsAdd: { userErrors: Json[] } }>(
      shop,
      token,
      TAGS_ADD_MUTATION,
      { id: orderGid(orderExternalId), tags },
    );
    const e = d.tagsAdd?.userErrors?.[0];
    if (e) throw new ProviderError('bad_request', false, String(e.message).slice(0, 120));
  }

  /** Records the online payment on the order (COD converted to prepaid). Already paid is fine. */
  async markOrderPaid(shop: string, token: string, orderExternalId: string): Promise<void> {
    const d = await this.graphql<{ orderMarkAsPaid: { userErrors: Json[] } }>(
      shop,
      token,
      ORDER_MARK_PAID_MUTATION,
      { id: orderGid(orderExternalId) },
    );
    const e = d.orderMarkAsPaid?.userErrors?.[0];
    if (e && !/already paid|cannot be marked as paid/i.test(String(e.message)))
      throw new ProviderError('bad_request', false, String(e.message).slice(0, 120));
  }

  /** Turn on our web pixel for the shop (settings are defined in the pixel extension's toml). */
  async createWebPixel(
    shop: string,
    token: string,
    settings: Record<string, string>,
  ): Promise<'created' | 'exists'> {
    const d = await this.graphql<{ webPixelCreate: { userErrors: Json[] } }>(
      shop,
      token,
      WEB_PIXEL_CREATE_MUTATION,
      { settings: JSON.stringify(settings) },
    );
    const e = d.webPixelCreate?.userErrors?.[0];
    if (!e) return 'created';
    if (e.code === 'TAKEN' || /already/i.test(String(e.message))) return 'exists';
    throw new ProviderError('bad_request', false, String(e.message).slice(0, 120));
  }

  // -------------------------------------------------------------------------
  // Discount code pools (G2)
  // -------------------------------------------------------------------------

  /** discountCodeBasicCreate: one amount-off discount, created with its first code. */
  async createCodeDiscount(
    shop: string,
    token: string,
    basicCodeDiscount: Record<string, unknown>,
  ): Promise<{ discountId: string }> {
    const d = await this.graphql<{
      discountCodeBasicCreate: { codeDiscountNode: { id: string } | null; userErrors: Json[] };
    }>(shop, token, DISCOUNT_CODE_BASIC_CREATE_MUTATION, { basicCodeDiscount });
    const e = d.discountCodeBasicCreate?.userErrors?.[0];
    if (e) throw new ProviderError('bad_request', false, String(e.message).slice(0, 120));
    const id = d.discountCodeBasicCreate?.codeDiscountNode?.id;
    if (!id) throw new ProviderError('provider_unavailable', true, 'no_discount_id');
    return { discountId: id };
  }

  /** discountRedeemCodeBulkAdd: queues up to 250 codes; Shopify adds them asynchronously. */
  async bulkAddCodes(
    shop: string,
    token: string,
    discountId: string,
    codes: string[],
  ): Promise<{ jobId: string }> {
    if (!codes.length || codes.length > 250)
      throw new ProviderError('bad_request', false, 'codes_1_to_250');
    const d = await this.graphql<{
      discountRedeemCodeBulkAdd: { bulkCreation: { id: string } | null; userErrors: Json[] };
    }>(shop, token, DISCOUNT_REDEEM_CODE_BULK_ADD_MUTATION, {
      discountId,
      codes: codes.map((code) => ({ code })),
    });
    const e = d.discountRedeemCodeBulkAdd?.userErrors?.[0];
    if (e) throw new ProviderError('bad_request', false, String(e.message).slice(0, 120));
    const id = d.discountRedeemCodeBulkAdd?.bulkCreation?.id;
    if (!id) throw new ProviderError('provider_unavailable', true, 'no_bulk_job');
    return { jobId: id };
  }

  /** discountRedeemCodeBulkCreation: is the bulk add done, and which codes failed? */
  async bulkCodesStatus(shop: string, token: string, jobId: string): Promise<BulkJobStatus> {
    const d = await this.graphql<{ discountRedeemCodeBulkCreation: unknown }>(
      shop,
      token,
      DISCOUNT_BULK_CREATION_QUERY,
      { id: jobId },
    );
    if (!d.discountRedeemCodeBulkCreation)
      throw new ProviderError('bad_request', false, 'bulk_job_not_found');
    return readBulkJob(d.discountRedeemCodeBulkCreation);
  }

  async deactivateCodeDiscount(shop: string, token: string, discountId: string): Promise<void> {
    const d = await this.graphql<{ discountCodeDeactivate: { userErrors: Json[] } }>(
      shop,
      token,
      DISCOUNT_CODE_DEACTIVATE_MUTATION,
      { id: discountId },
    );
    const e = d.discountCodeDeactivate?.userErrors?.[0];
    if (e && !/already|not active|expired/i.test(String(e.message)))
      throw new ProviderError('bad_request', false, String(e.message).slice(0, 120));
  }

  /** The pool provider for one shop. */
  discountProvider(shop: string, token: string): DiscountCodeProvider {
    return {
      sandbox: false,
      createDiscount: (input) => this.createCodeDiscount(shop, token, input),
      addCodes: (discountId, codes) => this.bulkAddCodes(shop, token, discountId, codes),
      jobStatus: (jobId) => this.bulkCodesStatus(shop, token, jobId),
      deactivate: (discountId) => this.deactivateCodeDiscount(shop, token, discountId),
    };
  }

  // -------------------------------------------------------------------------
  // Shopify Billing
  // -------------------------------------------------------------------------

  /**
   * Ask the merchant to approve a recurring charge (every 30 days). They approve on Shopify's
   * confirmation page, then come back to `returnUrl` with ?charge_id=. STANDARD replacement lets
   * Shopify swap an existing plan charge (upgrades now, downgrades at the end of the cycle).
   */
  async createAppSubscription(
    shop: string,
    token: string,
    input: { name: string; amount: string; currency: string; returnUrl: string; test: boolean },
  ): Promise<{ id: string; status: string; confirmationUrl: string }> {
    const d = await this.graphql<{
      appSubscriptionCreate: {
        appSubscription: { id: string; status: string } | null;
        confirmationUrl: string | null;
        userErrors: Json[];
      };
    }>(shop, token, APP_SUBSCRIPTION_CREATE_MUTATION, {
      name: input.name,
      returnUrl: input.returnUrl,
      test: input.test,
      amount: input.amount,
      currency: input.currency,
      replacement: 'STANDARD',
    });
    const r = d.appSubscriptionCreate;
    const e = r?.userErrors?.[0];
    if (e) throw new ProviderError('bad_request', false, String(e.message).slice(0, 120));
    const url = r?.confirmationUrl ?? '';
    if (!r?.appSubscription?.id || !/^https:\/\//.test(url))
      throw new ProviderError('provider_unavailable', true, 'no_confirmation_url');
    return { id: r.appSubscription.id, status: r.appSubscription.status, confirmationUrl: url };
  }

  /** Stop a plan charge now. Already cancelled counts as done. */
  async cancelAppSubscription(
    shop: string,
    token: string,
    id: string,
    prorate = false,
  ): Promise<{ id: string; status: string }> {
    const d = await this.graphql<{
      appSubscriptionCancel: {
        appSubscription: { id: string; status: string } | null;
        userErrors: Json[];
      };
    }>(shop, token, APP_SUBSCRIPTION_CANCEL_MUTATION, { id, prorate });
    const e = d.appSubscriptionCancel?.userErrors?.[0];
    if (e) {
      if (/already|cancelled|canceled/i.test(String(e.message))) return { id, status: 'CANCELLED' };
      throw new ProviderError('bad_request', false, String(e.message).slice(0, 120));
    }
    return d.appSubscriptionCancel?.appSubscription ?? { id, status: 'CANCELLED' };
  }

  /**
   * H5 outcome pricing: a 30-day recurring fixed fee plus a usage line capped at `cap` (both in
   * `currency`). Returns the usage line item the monthly outcome fee is charged against.
   */
  async createOutcomeSubscription(
    shop: string,
    token: string,
    input: {
      name: string;
      amount: string;
      cap: string;
      terms: string;
      currency: string;
      returnUrl: string;
      test: boolean;
    },
  ): Promise<{ id: string; status: string; confirmationUrl: string; usageLineItemId: string }> {
    const d = await this.graphql<{
      appSubscriptionCreate: {
        appSubscription: { id: string; status: string; lineItems?: unknown } | null;
        confirmationUrl: string | null;
        userErrors: Json[];
      };
    }>(shop, token, APP_SUBSCRIPTION_CREATE_WITH_USAGE_MUTATION, {
      ...input,
      replacement: 'STANDARD',
    });
    const r = d.appSubscriptionCreate;
    const e = r?.userErrors?.[0];
    if (e) throw new ProviderError('bad_request', false, String(e.message).slice(0, 120));
    const url = r?.confirmationUrl ?? '';
    const usageLineItemId = readUsageLineItemId(r?.appSubscription);
    if (!r?.appSubscription?.id || !/^https:\/\//.test(url) || !usageLineItemId)
      throw new ProviderError('provider_unavailable', true, 'no_confirmation_url');
    return {
      id: r.appSubscription.id,
      status: r.appSubscription.status,
      confirmationUrl: url,
      usageLineItemId,
    };
  }

  /** H5: one usage charge (the month's outcome fee). `key` makes a retry safe. */
  async createUsageRecord(
    shop: string,
    token: string,
    input: {
      lineItemId: string;
      amount: string;
      currency: string;
      description: string;
      key: string;
    },
  ): Promise<{ id: string }> {
    const d = await this.graphql<{
      appUsageRecordCreate: { appUsageRecord: { id: string } | null; userErrors: Json[] };
    }>(shop, token, APP_USAGE_RECORD_CREATE_MUTATION, {
      lineItemId: input.lineItemId,
      amount: input.amount,
      currency: input.currency,
      description: input.description.slice(0, 255),
      key: input.key,
    });
    const e = d.appUsageRecordCreate?.userErrors?.[0];
    if (e) throw new ProviderError('bad_request', false, String(e.message).slice(0, 120));
    const id = d.appUsageRecordCreate?.appUsageRecord?.id;
    if (!id) throw new ProviderError('provider_unavailable', true, 'no_usage_record');
    return { id };
  }

  /**
   * One app subscription by id, any status (ACTIVE, PENDING, DECLINED, EXPIRED, CANCELLED...),
   * with its usage line's balance this cycle. Null when Shopify does not know it.
   */
  async appSubscription(
    shop: string,
    token: string,
    id: string,
  ): Promise<ShopifySubscriptionNode | null> {
    return readSubscriptionNode(
      await this.graphql(shop, token, APP_SUBSCRIPTION_NODE_QUERY, { id }),
    );
  }

  /** The app's live charges on this shop (Shopify allows one plan charge at a time). */
  async activeAppSubscriptions(shop: string, token: string): Promise<ShopifyAppSubscription[]> {
    return readActiveSubscriptions(await this.graphql(shop, token, ACTIVE_SUBSCRIPTIONS_QUERY));
  }

  /**
   * Starts the Shopify Flow workflows that use one of our trigger extensions (A5). The handle and
   * payload keys must match the trigger's shopify.extension.toml; a user error is not retried.
   */
  async flowTriggerReceive(
    shop: string,
    token: string,
    handle: string,
    payload: Record<string, string | number>,
  ): Promise<void> {
    const d = await this.graphql<{ flowTriggerReceive: { userErrors: Json[] } }>(
      shop,
      token,
      FLOW_TRIGGER_RECEIVE_MUTATION,
      { handle, payload },
    );
    const e = d.flowTriggerReceive?.userErrors?.[0];
    if (e) throw new ProviderError('bad_request', false, String(e.message).slice(0, 160));
  }
}

/**
 * Code pools without Shopify (the test store, local runs without keys): every code is accepted
 * at once. Codes a test marks as refused (`refuse`) come back as failed, like a Shopify
 * duplicate.
 */
export class SandboxDiscountProvider implements DiscountCodeProvider {
  readonly sandbox = true;
  readonly calls: Array<{ op: string; n?: number }> = [];
  readonly #jobs = new Map<string, string[]>();
  #seq = 0;
  constructor(private readonly refuse: ReadonlySet<string> = new Set()) {}

  async createDiscount(): Promise<{ discountId: string }> {
    this.calls.push({ op: 'create' });
    return { discountId: `gid://shopify/DiscountCodeNode/sandbox-${++this.#seq}` };
  }
  async addCodes(_discountId: string, codes: string[]): Promise<{ jobId: string }> {
    this.calls.push({ op: 'add', n: codes.length });
    const id = `gid://shopify/DiscountRedeemCodeBulkCreation/sandbox-${++this.#seq}`;
    this.#jobs.set(id, codes);
    return { jobId: id };
  }
  async jobStatus(jobId: string): Promise<BulkJobStatus> {
    this.calls.push({ op: 'status' });
    // A job this instance never saw (a new worker): treat it as done with nothing refused.
    const codes = this.#jobs.get(jobId) ?? [];
    const failedCodes = codes.filter((c) => this.refuse.has(c));
    return {
      done: true,
      imported: codes.length - failedCodes.length,
      failed: failedCodes.length,
      failedCodes,
    };
  }
  async deactivate(): Promise<void> {
    this.calls.push({ op: 'deactivate' });
  }
}

let shared: ShopifyAdminClient | undefined;
/** Client configured from SHOPIFY_API_KEY, SHOPIFY_API_SECRET, SHOPIFY_API_VERSION (and SHOPIFY_API_BASE_URL in tests). */
export function shopifyClient(): ShopifyAdminClient {
  shared ??= new ShopifyAdminClient({
    clientId: process.env.SHOPIFY_API_KEY || undefined,
    clientSecret: process.env.SHOPIFY_API_SECRET || undefined,
    apiVersion: process.env.SHOPIFY_API_VERSION || undefined,
    baseUrl: process.env.SHOPIFY_API_BASE_URL || undefined,
  });
  return shared;
}

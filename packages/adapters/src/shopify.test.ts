import { describe, expect, it } from 'vitest';
import { ProviderError } from '@nudgely/core/ports';
import { ShopifyAdminClient } from './shopify';

type Call = {
  url: string;
  headers: Record<string, string>;
  body: { query?: string; variables?: Record<string, unknown> } & Record<string, unknown>;
};

function fakeFetch(
  responses: Array<{ status?: number; body: unknown; headers?: Record<string, string> }>,
) {
  const calls: Call[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(String(init.body)),
    });
    const r = responses.shift() ?? { body: {} };
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: r.headers });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const client = (f: typeof fetch) =>
  new ShopifyAdminClient({
    clientId: 'key',
    clientSecret: 'secret',
    fetch: f,
    sleep: async () => {},
  });
const shop = 'brand.myshopify.com';

describe('ShopifyAdminClient', () => {
  it('exchanges the OAuth code for an offline token', async () => {
    const { fn, calls } = fakeFetch([
      { body: { access_token: 'shpat_x', scope: 'read_orders,write_orders' } },
    ]);
    expect(await client(fn).exchangeCode(shop, 'code-1')).toEqual({
      accessToken: 'shpat_x',
      scope: 'read_orders,write_orders',
    });
    expect(calls[0]!.url).toBe('https://brand.myshopify.com/admin/oauth/access_token');
    expect(calls[0]!.body).toEqual({ client_id: 'key', client_secret: 'secret', code: 'code-1' });
  });

  it('refuses a shop address that is not *.myshopify.com', async () => {
    const { fn } = fakeFetch([]);
    await expect(client(fn).exchangeCode('evil.com', 'c')).rejects.toBeInstanceOf(ProviderError);
  });

  it('retries throttled GraphQL calls, then returns data', async () => {
    const { fn, calls } = fakeFetch([
      { body: { errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] } },
      { status: 503, body: {} },
      {
        body: {
          data: {
            shop: {
              id: 'gid://shopify/Shop/1',
              name: 'Brand',
              currencyCode: 'INR',
              ianaTimezone: 'Asia/Kolkata',
              myshopifyDomain: shop,
            },
          },
        },
      },
    ]);
    expect(await client(fn).shopInfo(shop, 'tok')).toEqual({
      externalShopId: 'gid://shopify/Shop/1',
      name: 'Brand',
      currency: 'INR',
      timezone: 'Asia/Kolkata',
      domain: shop,
    });
    expect(calls).toHaveLength(3);
    expect(calls[0]!.headers['x-shopify-access-token']).toBe('tok');
    expect(calls[0]!.url).toMatch(/\/admin\/api\/\d{4}-\d{2}\/graphql\.json$/);
  });

  it('turns 401 into auth_expired', async () => {
    const { fn } = fakeFetch([{ status: 401, body: {} }]);
    await expect(client(fn).shopInfo(shop, 'tok')).rejects.toMatchObject({ kind: 'auth_expired' });
  });

  it('pages orders into REST webhook shape', async () => {
    const { fn, calls } = fakeFetch([
      {
        body: {
          data: {
            orders: {
              pageInfo: { hasNextPage: true, endCursor: 'c1' },
              nodes: [
                {
                  id: 'gid://shopify/Order/9',
                  name: '#1009',
                  updatedAt: '2026-01-01T00:00:00Z',
                  paymentGatewayNames: ['Cash on Delivery (COD)'],
                  totalPriceSet: { shopMoney: { amount: '10.00' } },
                  lineItems: { nodes: [] },
                },
              ],
            },
          },
        },
      },
    ]);
    const page = await client(fn).page(shop, 'tok', 'orders', {
      since: new Date('2025-01-01T00:00:00Z'),
    });
    expect(page.next).toBe('c1');
    expect(page.records[0]).toMatchObject({
      admin_graphql_api_id: 'gid://shopify/Order/9',
      name: '#1009',
      total_price: '10.00',
      payment_gateway_names: ['Cash on Delivery (COD)'],
    });
    expect(calls[0]!.body.variables).toMatchObject({
      first: 20,
      after: null,
      query: "updated_at:>='2025-01-01T00:00:00.000Z'",
    });
  });

  it('counts existing webhook subscriptions as done and reports real failures', async () => {
    const ok = { body: { data: { webhookSubscriptionCreate: { userErrors: [] } } } };
    const taken = {
      body: {
        data: {
          webhookSubscriptionCreate: {
            userErrors: [{ message: 'Address for this topic has already been taken' }],
          },
        },
      },
    };
    const bad = {
      body: { data: { webhookSubscriptionCreate: { userErrors: [{ message: 'Invalid topic' }] } } },
    };
    const { fn } = fakeFetch([ok, taken, bad, ...Array.from({ length: 20 }, () => ok)]);
    const r = await client(fn).registerWebhooks(
      shop,
      'tok',
      'https://go.example.com/webhooks/shopify',
    );
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]).toMatch(/Invalid topic/);
  });

  it('tags an order by its numeric id', async () => {
    const { fn, calls } = fakeFetch([{ body: { data: { tagsAdd: { userErrors: [] } } } }]);
    await client(fn).tagOrder(shop, 'tok', '5000002', ['nudgely-cod-confirmed']);
    expect(calls[0]!.body.variables).toEqual({
      id: 'gid://shopify/Order/5000002',
      tags: ['nudgely-cod-confirmed'],
    });
  });

  it('treats "already exists" for the web pixel as done', async () => {
    const { fn } = fakeFetch([
      {
        body: {
          data: {
            webPixelCreate: { userErrors: [{ code: 'TAKEN', message: 'Web pixel is taken' }] },
          },
        },
      },
    ]);
    expect(await client(fn).createWebPixel(shop, 'tok', { accountID: 'x' })).toBe('exists');
  });
});

describe('ShopifyAdminClient billing', () => {
  it('creates a 30-day recurring charge in the plan currency and returns the confirmation URL', async () => {
    const { fn, calls } = fakeFetch([
      {
        body: {
          data: {
            appSubscriptionCreate: {
              appSubscription: { id: 'gid://shopify/AppSubscription/77', status: 'PENDING' },
              confirmationUrl: 'https://brand.myshopify.com/admin/charges/77/confirm',
              userErrors: [],
            },
          },
        },
      },
    ]);
    const r = await client(fn).createAppSubscription(shop, 'tok', {
      name: 'Nudgely Growth plan',
      amount: '5999.00',
      currency: 'INR',
      returnUrl: 'https://app.example.com/back',
      test: true,
    });
    expect(r).toEqual({
      id: 'gid://shopify/AppSubscription/77',
      status: 'PENDING',
      confirmationUrl: 'https://brand.myshopify.com/admin/charges/77/confirm',
    });
    expect(calls[0]!.url).toContain('/admin/api/2026-10/graphql.json');
    expect(calls[0]!.headers['x-shopify-access-token']).toBe('tok');
    expect(calls[0]!.body.query).toContain('appSubscriptionCreate');
    expect(calls[0]!.body.query).toContain('EVERY_30_DAYS');
    expect(calls[0]!.body.variables).toEqual({
      name: 'Nudgely Growth plan',
      returnUrl: 'https://app.example.com/back',
      test: true,
      amount: '5999.00',
      currency: 'INR',
      replacement: 'STANDARD',
    });
  });

  it('turns Shopify user errors into a bad request', async () => {
    const { fn } = fakeFetch([
      {
        body: {
          data: {
            appSubscriptionCreate: {
              appSubscription: null,
              confirmationUrl: null,
              userErrors: [{ field: ['price'], message: 'Currency not supported' }],
            },
          },
        },
      },
    ]);
    await expect(
      client(fn).createAppSubscription(shop, 'tok', {
        name: 'x',
        amount: '1.00',
        currency: 'INR',
        returnUrl: 'https://app.example.com/back',
        test: true,
      }),
    ).rejects.toMatchObject({
      kind: 'bad_request',
      providerCode: expect.stringMatching(/Currency/),
    });
  });

  it('cancels a charge, treating already cancelled as done', async () => {
    const { fn, calls } = fakeFetch([
      {
        body: {
          data: {
            appSubscriptionCancel: {
              appSubscription: { id: 'gid://shopify/AppSubscription/77', status: 'CANCELLED' },
              userErrors: [],
            },
          },
        },
      },
      {
        body: {
          data: {
            appSubscriptionCancel: {
              appSubscription: null,
              userErrors: [{ message: 'Subscription is already cancelled' }],
            },
          },
        },
      },
    ]);
    const c = client(fn);
    expect(
      (await c.cancelAppSubscription(shop, 'tok', 'gid://shopify/AppSubscription/77')).status,
    ).toBe('CANCELLED');
    expect(calls[0]!.body.variables).toEqual({
      id: 'gid://shopify/AppSubscription/77',
      prorate: false,
    });
    expect(
      (await c.cancelAppSubscription(shop, 'tok', 'gid://shopify/AppSubscription/77')).status,
    ).toBe('CANCELLED');
  });

  it('reads the active subscriptions of the installation', async () => {
    const { fn, calls } = fakeFetch([
      {
        body: {
          data: {
            currentAppInstallation: {
              activeSubscriptions: [
                {
                  id: 'gid://shopify/AppSubscription/77',
                  name: 'Nudgely Growth plan',
                  status: 'ACTIVE',
                  test: true,
                  createdAt: '2026-12-01T00:00:00Z',
                  currentPeriodEnd: '2026-12-31T00:00:00Z',
                },
                { id: 'not-a-gid', status: 'ACTIVE' },
              ],
            },
          },
        },
      },
    ]);
    const subs = await client(fn).activeAppSubscriptions(shop, 'tok');
    expect(calls[0]!.body.query).toContain('currentAppInstallation');
    expect(subs).toEqual([
      {
        id: 'gid://shopify/AppSubscription/77',
        name: 'Nudgely Growth plan',
        status: 'ACTIVE',
        test: true,
        createdAt: '2026-12-01T00:00:00Z',
        currentPeriodEnd: '2026-12-31T00:00:00Z',
      },
    ]);
  });
  it('reads one app subscription by id with its usage balance (outcome pricing, 111)', async () => {
    const { fn, calls } = fakeFetch([
      {
        body: {
          data: {
            node: {
              id: 'gid://shopify/AppSubscription/77',
              status: 'DECLINED',
              test: false,
              currentPeriodEnd: null,
              lineItems: [
                {
                  id: 'gid://shopify/AppSubscriptionLineItem/77?v=1&index=1',
                  plan: {
                    pricingDetails: {
                      __typename: 'AppUsagePricing',
                      balanceUsed: { amount: '0.0', currencyCode: 'INR' },
                      cappedAmount: { amount: '5000.0', currencyCode: 'INR' },
                    },
                  },
                },
              ],
            },
          },
        },
      },
      { body: { data: { node: null } } },
    ]);
    const c = client(fn);
    const n = await c.appSubscription(shop, 'tok', 'gid://shopify/AppSubscription/77');
    expect(n).toMatchObject({
      status: 'DECLINED',
      usage: { cappedMinor: 500_000, balanceUsedMinor: 0 },
    });
    expect(calls[0]!.body.query).toContain('... on AppSubscription');
    expect(calls[0]!.body.variables).toEqual({ id: 'gid://shopify/AppSubscription/77' });
    expect(await c.appSubscription(shop, 'tok', 'gid://shopify/AppSubscription/78')).toBeNull();
  });
});

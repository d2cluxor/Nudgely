import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signShopifySessionToken } from '@nudgely/crypto';
import type { OptInRequest, OrderMessageRequest } from '@nudgely/core';
import {
  handleFlowAction,
  handleOptIn,
  handleOrderMessage,
  type ShopifyExtDeps,
} from './shopify-extensions';

const SECRET = 'shpss_test_secret';
const OLD = 'shpss_old_secret';
const KEY = 'client-id-1';
const SHOP = 'glow.myshopify.com';
const LINK = {
  workspaceId: '0190a000-0000-7000-8000-0000000000bb',
  storeId: '0190a000-0000-7000-8000-0000000000cc',
};
const TPL = '0190a000-0000-7000-8000-000000000002';
const now = () => Math.floor(Date.now() / 1000);

class UserErr extends Error {}

function deps(over: Partial<ShopifyExtDeps> = {}) {
  const calls: Array<[string, ...unknown[]]> = [];
  const d: ShopifyExtDeps = {
    apiKey: KEY,
    secrets: [SECRET, OLD],
    link: async (shop) => (shop === SHOP ? LINK : null),
    runFlowAction: async (link, req) => {
      calls.push(['runFlowAction', link, req]);
      return { status: 200, body: { outcome: 'done', message: 'WhatsApp message queued.' } };
    },
    notices: async () => ({
      brand: 'Glow',
      transactional: { version: '3', text: 'Order updates on WhatsApp…' },
      marketing: { version: '2', text: 'Offers on WhatsApp…' },
    }),
    recordOptIn: async (link, req: OptInRequest, meta) => {
      calls.push(['recordOptIn', link, req, meta]);
      return {
        contactId: 'c1',
        granted: req.marketing ? ['transactional', 'marketing'] : ['transactional'],
        already: [],
      };
    },
    orderContext: async (link, orderId) => {
      calls.push(['orderContext', link, orderId]);
      return { order: null, contact: null, templates: [] };
    },
    orderMessage: async (link, req: OrderMessageRequest, opts) => {
      calls.push(['orderMessage', link, req, opts]);
      if (req.templateId === '0190a000-0000-7000-8000-00000000dead')
        throw new UserErr('Pick an approved WhatsApp template.');
      return opts.preview
        ? { preview: 'Hi Asha', missing: [] }
        : {
            preview: 'Hi Asha',
            missing: [],
            sent: { status: 'skipped', skipReason: 'no_consent', messageId: 'm1' },
          };
    },
    rateLimit: async () => true,
    userMessage: (err) => (err instanceof UserErr ? err.message : null),
    ...over,
  };
  return { d, calls };
}

const flowBody = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    shop_id: 1,
    shopify_domain: SHOP,
    action_run_id: 'run-123',
    handle: 'nudgely-send-whatsapp-template',
    properties: {
      customer_id: 'gid://shopify/Customer/777',
      template_name: 'order_update',
      template_language: 'en',
      variables: 'body.1=Asha\nORD-1',
    },
    ...over,
  });
const flowReq = (body: string, secret = SECRET, sig?: string) =>
  new Request('https://app.example.com/api/shopify/flow/action', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-shopify-hmac-sha256': sig ?? createHmac('sha256', secret).update(body).digest('base64'),
    },
    body,
  });

describe('Flow action endpoint', () => {
  it('verifies the HMAC (current or previous secret) and passes a parsed request on', async () => {
    const { d, calls } = deps();
    const res = await handleFlowAction(flowReq(flowBody()), d);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: 'done', message: 'WhatsApp message queued.' });
    expect(calls[0]).toEqual([
      'runFlowAction',
      LINK,
      {
        handle: 'nudgely-send-whatsapp-template',
        shopDomain: SHOP,
        shopId: 1,
        actionRunId: 'run-123',
        customerId: '777',
        properties: {
          template_name: 'order_update',
          template_language: 'en',
          variables: 'body.1=Asha\nORD-1',
        },
      },
    ]);
    expect((await handleFlowAction(flowReq(flowBody(), OLD), d)).status).toBe(200);
  });

  it('refuses a bad or missing signature, and a tampered body', async () => {
    const { d, calls } = deps();
    expect((await handleFlowAction(flowReq(flowBody(), 'wrong'), d)).status).toBe(401);
    const signed = createHmac('sha256', SECRET).update(flowBody()).digest('base64');
    expect(
      (await handleFlowAction(flowReq(flowBody({ action_run_id: 'run-999' }), SECRET, signed), d))
        .status,
    ).toBe(401);
    expect((await handleFlowAction(flowReq(flowBody(), SECRET, ''), d)).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it('answers 500 when no client secret is configured (never verifies with an empty secret)', async () => {
    const { d } = deps({ secrets: [''] });
    expect((await handleFlowAction(flowReq(flowBody(), ''), d)).status).toBe(500);
  });

  it('applies Shopify’s body and handle rules', async () => {
    const { d } = deps();
    expect((await handleFlowAction(flowReq(' ' + flowBody()), d)).status).toBe(401);
    expect((await handleFlowAction(flowReq('[1]'), d)).status).toBe(401);
    expect((await handleFlowAction(flowReq(flowBody({ handle: 'someone-else' })), d)).status).toBe(
      404,
    );
    const noCustomer = await handleFlowAction(
      flowReq(flowBody({ properties: { template_name: 'x' } })),
      d,
    );
    expect(noCustomer.status).toBe(400);
    expect((await noCustomer.json()).message).toMatch(/customer/);
  });

  it('tells the merchant when the shop is not linked, and slows Flow down with 429', async () => {
    const other = await handleFlowAction(
      flowReq(flowBody({ shopify_domain: 'other.myshopify.com' })),
      deps().d,
    );
    expect(other.status).toBe(400);
    const limited = await handleFlowAction(
      flowReq(flowBody()),
      deps({ rateLimit: async () => false }).d,
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('30');
  });
});

const checkoutToken = (claims: Record<string, unknown> = {}, secret = SECRET) =>
  signShopifySessionToken(
    {
      dest: SHOP,
      aud: KEY,
      exp: now() + 300,
      nbf: now() - 5,
      iat: now(),
      jti: 'jti-1',
      sub: 'gid://shopify/Customer/777',
      ...claims,
    },
    secret,
  );
const adminToken = (claims: Record<string, unknown> = {}) =>
  signShopifySessionToken(
    {
      iss: `https://${SHOP}/admin`,
      dest: `https://${SHOP}`,
      aud: KEY,
      sub: '42',
      exp: now() + 60,
      nbf: now() - 5,
      ...claims,
    },
    SECRET,
  );

const optInBody = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    order_id: 'gid://shopify/Order/5551',
    phone: '98765 43210',
    order_updates: true,
    marketing: false,
    transactional_notice: '3',
    target: 'purchase.thank-you.block.render',
    ...over,
  });
const optInReq = (method: string, token: string | null, body?: string) =>
  new Request('https://app.example.com/api/shopify/extensions/opt-in', {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body } : {}),
  });

describe('thank-you opt-in endpoint', () => {
  it('returns the brand’s notices for a valid checkout token, with CORS', async () => {
    const res = await handleOptIn(optInReq('GET', checkoutToken()), deps().d);
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(await res.json()).toMatchObject({
      enabled: true,
      brand: 'Glow',
      transactional: { version: '3' },
    });
  });

  it('refuses missing, forged, expired, other-app and admin tokens', async () => {
    const { d, calls } = deps();
    for (const t of [
      null,
      checkoutToken({}, 'forged'),
      checkoutToken({ exp: now() - 120 }),
      checkoutToken({ aud: 'another-app' }),
      checkoutToken({ iss: `https://${SHOP}/admin` }),
    ])
      expect((await handleOptIn(optInReq('POST', t, optInBody()), d)).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it('records order updates only, or marketing too when ticked separately', async () => {
    const { d, calls } = deps();
    const a = await handleOptIn(optInReq('POST', checkoutToken(), optInBody()), d);
    expect(await a.json()).toEqual({ ok: true, granted: ['transactional'], already: [] });
    expect(calls[0]![2]).toMatchObject({
      orderId: '5551',
      marketing: false,
      marketingNotice: null,
      transactionalNotice: '3',
    });
    expect(calls[0]![3]).toMatchObject({
      shop: SHOP,
      customerGid: 'gid://shopify/Customer/777',
      tokenId: 'jti-1',
    });
    const b = await handleOptIn(
      optInReq('POST', checkoutToken(), optInBody({ marketing: true, marketing_notice: '2' })),
      d,
    );
    expect((await b.json()).granted).toEqual(['transactional', 'marketing']);
  });

  it('needs the order-updates box ticked and a phone; marketing needs its own notice', async () => {
    const { d, calls } = deps();
    expect(
      (await handleOptIn(optInReq('POST', checkoutToken(), optInBody({ order_updates: false })), d))
        .status,
    ).toBe(400);
    expect(
      (await handleOptIn(optInReq('POST', checkoutToken(), optInBody({ phone: 'abc' })), d)).status,
    ).toBe(400);
    expect(
      (await handleOptIn(optInReq('POST', checkoutToken(), optInBody({ marketing: true })), d))
        .status,
    ).toBe(400);
    expect(calls).toEqual([]);
  });

  it('a shop that is not connected gets 404 (the block hides itself)', async () => {
    const res = await handleOptIn(
      optInReq('GET', checkoutToken({ dest: 'other.myshopify.com' })),
      deps().d,
    );
    expect(res.status).toBe(404);
    expect((await res.json()).enabled).toBe(false);
  });
});

const orderReq = (method: string, token: string | null, body?: unknown, qs = '') =>
  new Request(`https://app.example.com/api/shopify/extensions/order-message${qs}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

describe('admin order action endpoint', () => {
  it('needs an admin session token (a checkout token is refused)', async () => {
    const { d, calls } = deps();
    expect(
      (await handleOrderMessage(orderReq('GET', null, undefined, '?order_id=1'), d)).status,
    ).toBe(401);
    expect(
      (await handleOrderMessage(orderReq('GET', checkoutToken(), undefined, '?order_id=1'), d))
        .status,
    ).toBe(401);
    expect(calls).toEqual([]);
  });

  it('loads the order context for the token’s shop', async () => {
    const { d, calls } = deps();
    const res = await handleOrderMessage(
      orderReq('GET', adminToken(), undefined, '?order_id=gid://shopify/Order/5551'),
      d,
    );
    expect(res.status).toBe(200);
    expect(calls[0]).toEqual(['orderContext', LINK, '5551']);
  });

  it('previews, then sends through the gate with the staff id; a skip is reported, not hidden', async () => {
    const { d, calls } = deps();
    const p = await handleOrderMessage(
      orderReq('POST', adminToken(), {
        order_id: 'gid://shopify/Order/5551',
        template_id: TPL,
        variables: { 'body.1': 'Asha' },
        preview: true,
      }),
      d,
    );
    expect(await p.json()).toEqual({ preview: 'Hi Asha', missing: [] });
    const s = await handleOrderMessage(
      orderReq('POST', adminToken(), {
        order_id: 'gid://shopify/Order/5551',
        template_id: TPL,
        variables: {},
      }),
      d,
    );
    expect((await s.json()).sent).toEqual({
      status: 'skipped',
      skipReason: 'no_consent',
      messageId: 'm1',
    });
    expect(calls[1]![3]).toMatchObject({ preview: false, staffUserId: '42' });
  });

  it('rejects bad input and shows user errors as 400', async () => {
    const { d } = deps();
    expect(
      (
        await handleOrderMessage(
          orderReq('POST', adminToken(), { order_id: 'x', template_id: TPL }),
          d,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await handleOrderMessage(
          orderReq('POST', adminToken(), { order_id: '5551', template_id: 'nope' }),
          d,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await handleOrderMessage(
          orderReq('POST', adminToken(), {
            order_id: '5551',
            template_id: TPL,
            variables: { evil: 'x' },
          }),
          d,
        )
      ).status,
    ).toBe(400);
    const u = await handleOrderMessage(
      orderReq('POST', adminToken(), {
        order_id: '5551',
        template_id: '0190a000-0000-7000-8000-00000000dead',
      }),
      d,
    );
    expect(u.status).toBe(400);
    expect((await u.json()).message).toBe('Pick an approved WhatsApp template.');
  });
});

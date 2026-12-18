import { describe, expect, it } from 'vitest';
import {
  isCodOrder,
  marketingFrom,
  money,
  parseCheckout,
  parseCustomer,
  parseFulfillment,
  parseOrder,
  parsePrivacy,
  parseProduct,
  sampleCheckoutPayload,
  sampleOrderPayload,
  shopifyId,
  shopifyTopicKind,
  utmFromLandingSite,
} from './shopify';

describe('shopify readers', () => {
  it('reads ids, money and topics', () => {
    expect(shopifyId(450789469)).toBe('450789469');
    expect(shopifyId('gid://shopify/Order/450789469')).toBe('450789469');
    expect(shopifyId('abc')).toBeNull();
    expect(shopifyId(-1)).toBeNull();
    expect(money('1499.005')).toBe(1499.01);
    expect(money('1,499')).toBeNull();
    expect(money(12)).toBe(12);
    expect(shopifyTopicKind('orders/paid')).toBe('order');
    expect(shopifyTopicKind('orders/edited')).toBeNull();
    expect(shopifyTopicKind('shop/redact')).toBe('shop_redact');
    expect(shopifyTopicKind('carts/update')).toBeNull();
  });

  it('keeps every digit of large ids by preferring the GraphQL id', () => {
    const base = { total_price: '1.00', created_at: '2026-12-01T10:00:00Z' };
    // 820982911946154508 is not representable as a JS number; JSON.parse rounds it.
    const parsed = JSON.parse(
      '{"id": 820982911946154508, "admin_graphql_api_id": "gid://shopify/Order/820982911946154508"}',
    );
    expect(parseOrder({ ...base, ...parsed })!.externalId).toBe('820982911946154508');
    expect(parseOrder({ ...base, id: JSON.parse('820982911946154508') })).toBeNull();
    expect(parseOrder({ ...base, id: 5512345678901 })!.externalId).toBe('5512345678901');
  });

  it('maps marketing consent states', () => {
    expect(
      marketingFrom({ state: 'subscribed', consent_updated_at: '2026-12-01T10:00:00Z' }).state,
    ).toBe('granted');
    expect(marketingFrom({ state: 'unsubscribed' }).state).toBe('withdrawn');
    expect(marketingFrom({ state: 'not_subscribed' }).state).toBeNull();
    expect(marketingFrom(null).state).toBeNull();
  });

  it('parses an order with customer, COD gateway and UTMs', () => {
    const p = sampleOrderPayload({
      id: 5001,
      phone: '+919876543210',
      email: 'Asha@Example.com',
      total: 1499,
      cod: true,
      customerId: 77,
      emailMarketing: true,
      landingSite: '/collections/diwali?utm_source=whatsapp&utm_campaign=diwali&ndg_ct=AbCdEfGh12',
      product: { id: 9, variantId: 91, title: 'Masala chai' },
    });
    const o = parseOrder(p)!;
    expect(o.externalId).toBe('5001');
    expect(o.orderNumber).toBe('#6001');
    expect(o.total).toBe(1499);
    expect(o.customer?.externalId).toBe('77');
    expect(o.customer?.emailMarketing.state).toBe('granted');
    expect(o.lineItems).toEqual([
      expect.objectContaining({
        productExternalId: '9',
        variantExternalId: '91',
        quantity: 1,
        unitPrice: 1499,
      }),
    ]);
    expect(isCodOrder(o.gateways, ['COD'])).toBe(true);
    expect(utmFromLandingSite(o.landingSite)).toEqual({ source: 'whatsapp', campaign: 'diwali' });
  });

  it('keeps the order status page only when it is https, and cancellation as a fresh update', () => {
    const base = { id: 9, total: 100, statusUrl: 'https://shop.myshopify.com/1/orders/abc' };
    expect(parseOrder(sampleOrderPayload(base))!.statusUrl).toBe(
      'https://shop.myshopify.com/1/orders/abc',
    );
    expect(
      parseOrder(sampleOrderPayload({ ...base, statusUrl: 'http://x.test/o' }))!.statusUrl,
    ).toBeNull();
    const created = new Date('2026-12-01T10:00:00Z');
    const c = parseOrder(
      sampleOrderPayload({
        ...base,
        createdAt: created,
        cancelled: true,
        cancelledAt: new Date('2026-12-02T10:00:00Z'),
      }),
    )!;
    expect(c.cancelledAt?.toISOString()).toBe('2026-12-02T10:00:00.000Z');
    expect(c.updatedAt.getTime()).toBeGreaterThan(created.getTime());
  });

  it('rejects orders without the fields a row needs', () => {
    expect(parseOrder({ id: 1, created_at: '2026-12-01T10:00:00Z' })).toBeNull();
    expect(parseOrder({ total_price: '10.00', created_at: '2026-12-01T10:00:00Z' })).toBeNull();
    expect(parseOrder('nope')).toBeNull();
  });

  it('falls back to shipping phone and skips bad line items', () => {
    const o = parseOrder({
      id: 2,
      total_price: '10.00',
      created_at: '2026-12-01T10:00:00Z',
      shipping_address: { phone: '98765 43210', first_name: 'Ravi' },
      line_items: [
        { title: 'x', quantity: 0, price: '1.00' },
        { title: 'y', quantity: 2, price: 'abc' },
      ],
      payment_gateway_names: ['razorpay'],
    })!;
    expect(o.phone).toBe('98765 43210');
    expect(o.firstName).toBe('Ravi');
    expect(o.lineItems).toHaveLength(0);
    expect(isCodOrder(o.gateways, ['COD'])).toBe(false);
  });

  it('matches COD names loosely', () => {
    expect(isCodOrder(['cash_on_delivery'], [])).toBe(true);
    expect(isCodOrder(['Gokwik COD'], ['gokwik cod'])).toBe(true);
    expect(isCodOrder(['GoKwik'], ['COD'])).toBe(false);
  });

  it('parses checkouts, customers, products, fulfilments and privacy requests', () => {
    const c = parseCheckout(
      sampleCheckoutPayload({
        id: 31,
        token: 'tok31',
        phone: '+919876543210',
        total: 499,
        acceptsMarketing: true,
      }),
    )!;
    expect(c.externalId).toBe('31');
    expect(c.recoveryUrl).toMatch(/^https:\/\//);
    expect(c.buyerAcceptsMarketing).toBe(true);
    expect(
      parseCheckout({
        id: 1,
        abandoned_checkout_url: 'http://x',
        updated_at: '2026-12-01T10:00:00Z',
      })!.recoveryUrl,
    ).toBeNull();

    const cu = parseCustomer({
      id: 7,
      email: 'a@b.in',
      tags: 'vip, wholesale ,vip',
      sms_marketing_consent: { state: 'subscribed' },
    })!;
    expect(cu.tags).toEqual(['vip', 'wholesale']);
    expect(cu.smsMarketing.state).toBe('granted');
    expect(cu.emailMarketing.state).toBeNull();

    const pr = parseProduct({
      id: 9,
      title: 'Chai',
      status: 'ACTIVE',
      images: [{ id: 5, src: 'https://cdn.example/c.jpg' }],
      variants: [
        { id: 91, price: '299.00', image_id: 5, inventory_quantity: 4 },
        { id: 92, price: '499.00' },
      ],
    })!;
    expect(pr.status).toBe('active');
    expect(pr.priceMin).toBe(299);
    expect(pr.priceMax).toBe(499);
    expect(pr.imageUrl).toBe('https://cdn.example/c.jpg');
    expect(pr.variants[0]!.imageUrl).toBe('https://cdn.example/c.jpg');

    const f = parseFulfillment({
      id: 3,
      order_id: 5001,
      status: 'success',
      shipment_status: 'delivered',
      tracking_urls: ['https://track.example/1'],
    })!;
    expect(f.trackingUrl).toBe('https://track.example/1');
    expect(f.lineItems).toEqual([]);
    expect(parseFulfillment({ id: 3 })).toBeNull();
    // A parcel lists its own line items: bad quantities and ids are dropped.
    const part = parseFulfillment({
      id: 4,
      order_id: 5001,
      status: 'success',
      line_items: [{ id: 50011, quantity: 2 }, { id: 50012, quantity: 0 }, { quantity: 1 }, 'x'],
    })!;
    expect(part.lineItems).toEqual([{ lineId: '50011', quantity: 2 }]);
    const two = parseOrder(sampleOrderPayload({ id: 77, total: 999, twoItems: true }))!;
    expect(two.lineItems.map((l) => [l.title, l.unitPrice])).toEqual([
      ['Sample product', 499.5],
      ['Second sample product', 499.5],
    ]);

    const pv = parsePrivacy({
      shop_domain: 'x.myshopify.com',
      customer: { id: 77, email: 'a@b.in' },
      orders_to_redact: [5001, 'bad'],
    });
    expect(pv).toEqual({
      customerExternalId: '77',
      email: 'a@b.in',
      phone: null,
      requestId: null,
      orderExternalIds: ['5001'],
    });
  });
});

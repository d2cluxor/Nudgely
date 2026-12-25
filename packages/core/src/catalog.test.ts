import { describe, expect, it } from 'vitest';
import {
  cartTotal,
  interactivePreview,
  orderSummary,
  parseInteractive,
  parseMetaProduct,
  parseWhatsAppOrder,
  toMetaInteractive,
  validateInteractive,
  type InteractiveMessage,
} from './index';
import { parseMetaSlice, routeMetaWebhook } from './meta-whatsapp';

describe('catalog products', () => {
  it('reads a Meta product and drops ones without a retailer id or with unsafe links', () => {
    expect(
      parseMetaProduct({
        id: '1',
        retailer_id: 'chai-250',
        name: 'Masala chai',
        price: '₹349.00',
        currency: 'inr',
        image_url: 'https://cdn.example.com/chai.jpg',
        url: 'javascript:alert(1)',
        availability: 'in stock',
      }),
    ).toEqual({
      retailerId: 'chai-250',
      name: 'Masala chai',
      priceText: '₹349.00',
      currency: 'INR',
      imageUrl: 'https://cdn.example.com/chai.jpg',
      url: null,
      availability: 'in stock',
    });
    expect(parseMetaProduct({ name: 'No SKU' })).toBeNull();
  });
});

describe('carts (inbound order)', () => {
  const raw = {
    catalog_id: '100000000000001',
    text: 'Gift wrap please',
    product_items: [
      { product_retailer_id: 'chai-250', quantity: '2', item_price: 349, currency: 'INR' },
      { product_retailer_id: 'kahwa-100', quantity: 1, item_price: 449.5, currency: 'INR' },
      { product_retailer_id: '', quantity: 1 },
      { product_retailer_id: 'bad-qty', quantity: 0 },
    ],
  };
  it('parses items, skips bad ones and totals them', () => {
    const o = parseWhatsAppOrder(raw)!;
    expect(o.items.map((i) => [i.retailerId, i.quantity])).toEqual([
      ['chai-250', 2],
      ['kahwa-100', 1],
    ]);
    expect(cartTotal(o.items)).toEqual({ count: 3, total: 1147.5, currency: 'INR' });
    expect(orderSummary(o)).toBe('🛒 Cart: 3 items, ₹1,147.50 · “Gift wrap please”');
    expect(parseWhatsAppOrder({ product_items: [] })).toBeNull();
  });
  it('gives no total when a price is missing or currencies differ', () => {
    expect(
      cartTotal([
        { retailerId: 'a', quantity: 1, itemPrice: 10, currency: 'INR' },
        { retailerId: 'b', quantity: 1, itemPrice: 10, currency: 'USD' },
      ]).total,
    ).toBeNull();
  });
  it('comes through the Meta webhook as an order message', () => {
    const events = routeMetaWebhook({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: '777' },
                contacts: [{ wa_id: '919812345678', profile: { name: 'Asha' } }],
                messages: [
                  {
                    from: '919812345678',
                    id: 'wamid.ORDER1',
                    timestamp: '1766000000',
                    type: 'order',
                    order: raw,
                  },
                ],
              },
            },
          ],
        },
      ],
    }).flatMap((x) => parseMetaSlice(x.slice));
    const e = events.find((x) => x.kind === 'inbound_message') as Extract<
      (typeof events)[number],
      { kind: 'inbound_message' }
    >;
    expect(e.type).toBe('order');
    expect(e.text).toContain('🛒 Cart: 3 items');
    expect(e.order?.items).toHaveLength(2);
  });
});

describe('product messages', () => {
  const list: InteractiveMessage = {
    kind: 'product_list',
    header: 'Winter picks',
    body: 'Warm up 👇',
    catalogId: '100000000000001',
    sections: [{ title: 'Teas', retailerIds: ['chai-250', 'kahwa-100'] }],
  };
  it('builds Meta payloads for a product, a list and the catalog', () => {
    expect(
      toMetaInteractive({ kind: 'product', body: '', catalogId: '1', retailerId: 'chai-250' }),
    ).toMatchObject({
      type: 'product',
      action: { catalog_id: '1', product_retailer_id: 'chai-250' },
    });
    expect(toMetaInteractive(list)).toMatchObject({
      type: 'product_list',
      header: { type: 'text', text: 'Winter picks' },
      action: {
        catalog_id: '100000000000001',
        sections: [
          {
            title: 'Teas',
            product_items: [
              { product_retailer_id: 'chai-250' },
              { product_retailer_id: 'kahwa-100' },
            ],
          },
        ],
      },
    });
    expect(
      toMetaInteractive({ kind: 'catalog', body: 'Browse', thumbnailRetailerId: 'chai-250' }),
    ).toMatchObject({
      type: 'catalog_message',
      action: {
        name: 'catalog_message',
        parameters: { thumbnail_product_retailer_id: 'chai-250' },
      },
    });
  });
  it('enforces the 30-product limit, a heading and no duplicates', () => {
    expect(validateInteractive(list)).toEqual([]);
    const many = Array.from({ length: 31 }, (_, i) => `sku-${i}`);
    expect(
      validateInteractive({ ...list, sections: [{ title: 'All', retailerIds: many }] }).join(' '),
    ).toContain('at most 30');
    expect(validateInteractive({ ...list, header: '' }).join(' ')).toContain('heading');
    expect(
      validateInteractive({ ...list, sections: [{ title: 'x', retailerIds: ['a', 'a'] }] }).join(
        ' ',
      ),
    ).toContain('twice');
  });
  it('round-trips through storage and previews for the chat list', () => {
    expect(parseInteractive(JSON.parse(JSON.stringify(list)))).toEqual(list);
    expect(interactivePreview(list)).toBe('🛍️ Winter picks (2 products)\nWarm up 👇');
  });
});

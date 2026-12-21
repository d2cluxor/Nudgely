import { describe, expect, it } from 'vitest';
import {
  customerToRest,
  missingScopes,
  normalizeShopDomain,
  orderToRest,
  parseOrder,
  SHOPIFY_SCOPES,
  shopifyInstallUrl,
} from './index';

describe('shopify app helpers', () => {
  it('normalises what merchants type as their shop', () => {
    expect(normalizeShopDomain('my-brand')).toBe('my-brand.myshopify.com');
    expect(normalizeShopDomain(' https://My-Brand.myshopify.com/admin ')).toBe(
      'my-brand.myshopify.com',
    );
    expect(normalizeShopDomain('evil.com')).toBeNull();
    expect(normalizeShopDomain('a b')).toBeNull();
  });

  it('builds the install URL with every scope', () => {
    const u = new URL(
      shopifyInstallUrl({
        shop: 'b.myshopify.com',
        clientId: 'k',
        scopes: SHOPIFY_SCOPES,
        redirectUri: 'https://app/cb',
        state: 's1',
      }),
    );
    expect(u.origin).toBe('https://b.myshopify.com');
    expect(u.pathname).toBe('/admin/oauth/authorize');
    expect(u.searchParams.get('scope')).toBe(SHOPIFY_SCOPES.join(','));
    expect(u.searchParams.get('state')).toBe('s1');
    expect(u.searchParams.get('redirect_uri')).toBe('https://app/cb');
  });

  it('spots missing scopes (write implies read)', () => {
    expect(missingScopes(SHOPIFY_SCOPES.join(','))).toEqual([]);
    expect(missingScopes('write_orders,read_customers')).toContain('read_products');
    expect(missingScopes('write_orders,read_customers')).not.toContain('read_orders');
  });

  it('maps a GraphQL order so the webhook parser reads it unchanged', () => {
    const rest = orderToRest({
      id: 'gid://shopify/Order/820982911946154508',
      name: '#1001',
      phone: '+919876543210',
      createdAt: '2026-01-01T10:00:00Z',
      updatedAt: '2026-01-01T10:05:00Z',
      currencyCode: 'INR',
      displayFinancialStatus: 'PENDING',
      paymentGatewayNames: ['Cash on Delivery (COD)'],
      totalPriceSet: { shopMoney: { amount: '1499.00' } },
      customer: { id: 'gid://shopify/Customer/7', firstName: 'Asha', email: 'asha@example.test' },
      lineItems: {
        nodes: [
          {
            id: 'gid://shopify/LineItem/1',
            title: 'Kurta',
            quantity: 2,
            originalUnitPriceSet: { shopMoney: { amount: '749.50' } },
            product: { id: 'gid://shopify/Product/3' },
          },
        ],
      },
    });
    const o = parseOrder(rest);
    expect(o).toMatchObject({
      externalId: '820982911946154508',
      orderNumber: '#1001',
      currency: 'INR',
    });
    expect(customerToRest({ id: 'gid://shopify/Customer/7', tags: ['vip', 'cod'] }).tags).toBe(
      'vip, cod',
    );
  });
});

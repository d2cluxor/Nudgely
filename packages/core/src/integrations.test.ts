import { describe, expect, it } from 'vitest';
import {
  INTEGRATION_KEY_RE,
  formatDeliveryDate,
  parseCheckoutWebhook,
  parseJudgemeWebhook,
  parseShiprocketWebhook,
} from './integrations';

describe('Shiprocket tracking webhook', () => {
  it('reads an NDR update with reason and attempts', () => {
    const r = parseShiprocketWebhook({
      awb: 'SR123',
      courier_name: 'Delhivery',
      current_status: 'UNDELIVERED',
      current_status_id: 21,
      shipment_status: 'UNDELIVERED',
      shipment_status_id: 21,
      current_timestamp: '28 12 2026 18:05:00',
      order_id: '#1042',
      undelivered_reason: 'Customer not available',
      undelivered_reason_code: 'SRNDR02',
      delivery_attempt_count: 1,
      etd: '',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.update).toMatchObject({
      awb: 'SR123',
      kind: 'ndr',
      orderRef: '#1042',
      courier: 'Delhivery',
      reason: 'Customer not available',
      attempts: 1,
      etd: null,
      isTest: false,
    });
  });

  it('maps out for delivery, delivered, RTO; compares by number; flags the test webhook', () => {
    const k = (id: unknown) => {
      const r = parseShiprocketWebhook({ awb: 'A1', shipment_status_id: id });
      return r.ok ? r.update.kind : null;
    };
    expect([k(17), k('7'), k(9), k(40), k(999)]).toEqual([
      'out_for_delivery',
      'delivered',
      'rto',
      'other',
      'other',
    ]);
    const t = parseShiprocketWebhook({ awb: '123456', shipment_status_id: 7 });
    expect(t.ok && t.update.isTest).toBe(true);
    expect(parseShiprocketWebhook({ shipment_status_id: 7 })).toEqual({
      ok: false,
      reason: 'missing_awb',
    });
  });

  it('formats an expected delivery date', () => {
    expect(formatDeliveryDate('2026-12-30 18:00:00')).toBe('30 Dec');
    expect(formatDeliveryDate('')).toBeNull();
  });
});

describe('abandoned checkout webhooks', () => {
  it('reads the Shopflo checkout_abandoned payload', () => {
    const r = parseCheckoutWebhook({
      event_name: 'checkout_abandoned',
      checkout_id: '8d62-3c53f3eb287',
      abandoned_checkout_url: 'https://checkout.shopflo.co/?tokenId=abc',
      email: null,
      phone: '+919876500001',
      created_at: '2026-12-28T10:00:00Z',
      updated_at: '2026-12-28T10:05:00Z',
      line_items: [{ price: 499, id: 1, quantity: 2, title: 'Masala Chai' }],
      customer: {
        uid: 'u',
        email: 'a@example.com',
        first_name: 'Asha',
        last_name: 'K',
        phone: '+919876500001',
        marketing_consent: true,
      },
      currency: 'INR',
      total_price: 998,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.checkout).toMatchObject({
      checkoutId: '8d62-3c53f3eb287',
      phone: '+919876500001',
      email: 'a@example.com',
      firstName: 'Asha',
      total: 998,
      currency: 'INR',
      recoveryUrl: 'https://checkout.shopflo.co/?tokenId=abc',
      abandonedAt: '2026-12-28T10:05:00.000Z',
      lineItems: [{ title: 'Masala Chai', quantity: 2, price: 499 }],
    });
  });

  it('reads the ShopPass variant (link in note_attributes, ms timestamp) and wrapped GoKwik-style carts', () => {
    const a = parseCheckoutWebhook({
      event_name: 'checkout_abandoned',
      checkout_id: 'x1',
      phone: '9876500002',
      timestamp: 1798452000000,
      note_attributes: [
        { name: 'shopflo_checkout_url', value: 'https://checkout.shopflo.co/?tokenId=t' },
      ],
      line_items: [],
    });
    expect(a.ok && a.checkout.recoveryUrl).toBe('https://checkout.shopflo.co/?tokenId=t');
    const b = parseCheckoutWebhook({
      event: 'abandoned_cart',
      data: {
        cart_id: 'gk1',
        mobile: '9876500003',
        checkout_url: 'https://pay.example/c/1',
        cart_value: '1,299',
        items: [{ name: 'Tea', qty: 1 }],
      },
    });
    expect(b.ok && b.checkout).toMatchObject({
      checkoutId: 'gk1',
      phone: '9876500003',
      total: 1299,
      lineItems: [{ title: 'Tea', quantity: 1, price: null }],
    });
  });

  it('reads a time without a zone as India time', () => {
    const r = parseCheckoutWebhook({
      checkout_id: 'c',
      phone: '9876500005',
      updated_at: '2026-12-26 18:00:00',
    });
    expect(r.ok && r.checkout.abandonedAt).toBe('2026-12-26T12:30:00.000Z');
  });

  it('ignores order events, carts without contact details, and http links', () => {
    expect(
      parseCheckoutWebhook({ event_name: 'order_completed', checkout_id: 'c', phone: '1' }),
    ).toMatchObject({ ok: false, reason: 'not_an_abandoned_cart' });
    expect(parseCheckoutWebhook({ checkout_id: 'c' })).toMatchObject({
      ok: false,
      reason: 'no_phone_or_email',
    });
    const r = parseCheckoutWebhook({
      checkout_id: 'c',
      phone: '9876500004',
      checkout_url: 'http://x.example',
    });
    expect(r.ok && r.checkout.recoveryUrl).toBeNull();
  });
});

describe('Judge.me review webhook', () => {
  it('reads a review/created payload', () => {
    const r = parseJudgemeWebhook({
      review: {
        id: 991,
        rating: 5,
        title: 'Lovely',
        body: 'Great tea',
        reviewer: { name: 'Meera', email: 'm@example.com' },
        product_title: 'Masala Chai',
        product_handle: 'masala-chai',
      },
    });
    expect(r).toEqual({
      ok: true,
      review: {
        reviewId: '991',
        rating: 5,
        title: 'Lovely',
        body: 'Great tea',
        reviewerName: 'Meera',
        reviewerEmail: 'm@example.com',
        reviewerPhone: null,
        productTitle: 'Masala Chai',
        productHandle: 'masala-chai',
        productExternalId: null,
      },
    });
    expect(parseJudgemeWebhook({ review: { id: 1, rating: 9 } })).toEqual({
      ok: false,
      reason: 'missing_rating',
    });
  });
});

it('webhook keys are hex only (no "sr"/"kr" for Shiprocket)', () => {
  expect(INTEGRATION_KEY_RE.test('a'.repeat(40))).toBe(true);
  expect(INTEGRATION_KEY_RE.test('sr' + 'a'.repeat(38))).toBe(false);
});

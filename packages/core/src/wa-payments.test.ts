/* eslint-disable @typescript-eslint/no-explicit-any -- assertions walk loose Meta payloads */
import { describe, expect, it } from 'vitest';
import { buildSendComponents } from './campaigns';
import { parseInteractive, toMetaInteractive, interactivePreview } from './interactive';
import { parseMetaSlice, routeMetaWebhook } from './meta-whatsapp';
import { emptyDraft, lintTemplate, toMetaComponents, fromMetaComponents } from './templates';
import {
  canMoveOrder,
  friendlyPaymentError,
  orderDetailsParameters,
  orderStatusInteractive,
  parsePaymentLookup,
  payReferenceId,
  payTotals,
  paymentVerdict,
  rupeesToPaise,
  validatePayRequest,
  type PayRequestDraft,
} from './wa-payments';

const draft: PayRequestDraft = {
  items: [
    { name: 'Kurta', amountPaise: 129900, quantity: 2 },
    { name: 'Dupatta', amountPaise: 49900, quantity: 1, retailerId: 'dup-1' },
  ],
  shippingPaise: 9900,
  discountPaise: 20000,
  taxPaise: 0,
};

describe('payment request model', () => {
  it('reads rupees and adds up in paise', () => {
    expect(rupeesToPaise('1,249.5')).toBe(124950);
    expect(rupeesToPaise('₹ 99')).toBe(9900);
    expect(rupeesToPaise('12.345')).toBeNull();
    expect(rupeesToPaise('-5')).toBeNull();
    expect(payTotals(draft)).toEqual({
      subtotalPaise: 309700,
      taxPaise: 0,
      shippingPaise: 9900,
      discountPaise: 20000,
      totalPaise: 299600,
    });
  });

  it('explains what to fix', () => {
    expect(validatePayRequest(draft)).toEqual([]);
    expect(validatePayRequest({ ...draft, items: [] })).toEqual(['Add at least one item.']);
    expect(validatePayRequest({ ...draft, discountPaise: 400000 })).toContain(
      'The total must be more than ₹0. Lower the discount.',
    );
    expect(
      validatePayRequest({ ...draft, items: [{ name: '', amountPaise: 0, quantity: 0 }] }),
    ).toEqual([
      'Item 1 needs a name.',
      'Item 1 needs a price above ₹0.',
      'Item 1: quantity must be 1 to 999.',
      'The total must be more than ₹0. Lower the discount.',
    ]);
  });

  it('makes short, safe references', () => {
    const r = payReferenceId('Chai & Co!', 'a/b+c_d-123456789012345');
    expect(r).toBe('CHAICO-abcd123456789012');
    expect(r.length).toBeLessThanOrEqual(35);
  });
});

describe('Meta payloads', () => {
  it('builds order_details for a gateway, with web-only above the UPI limit', () => {
    const p = orderDetailsParameters(
      { provider: 'razorpay', configurationName: 'cfg', goodsType: 'physical-goods' },
      draft,
      {
        referenceId: 'REF-1',
        expiresAt: new Date(1_800_000_000_000),
        receipt: 'REF-1',
      },
    ) as Record<string, any>;
    expect(p).toMatchObject({
      reference_id: 'REF-1',
      type: 'physical-goods',
      currency: 'INR',
      total_amount: { value: 299600, offset: 100 },
    });
    expect(p.payment_settings[0].payment_gateway).toEqual({
      type: 'razorpay',
      configuration_name: 'cfg',
      razorpay: { receipt: 'REF-1', notes: { reference_id: 'REF-1' } },
    });
    expect(p.order.expiration.timestamp).toBe('1800000000');
    // Not every item is from the catalog: no catalog id, and the import fields are filled.
    expect(p.order.catalog_id).toBeUndefined();
    expect(p.order.items[0]).toMatchObject({
      name: 'Kurta',
      amount: { value: 129900, offset: 100 },
      quantity: 2,
      country_of_origin: 'India',
    });
    const big = orderDetailsParameters(
      { provider: 'payu', configurationName: 'cfg', goodsType: 'digital-goods' },
      {
        ...draft,
        items: [{ name: 'Gold', amountPaise: 60_000_000, quantity: 1 }],
        discountPaise: 0,
      },
      { referenceId: 'R' },
    ) as Record<string, any>;
    expect(big.payment_settings[0].payment_gateway.enabled_payment_options).toEqual(['web']);
    const upi = orderDetailsParameters(
      { provider: 'upi', configurationName: 'vpa', goodsType: 'digital-goods' },
      draft,
      { referenceId: 'R' },
    );
    expect(upi).toMatchObject({ payment_type: 'upi', payment_configuration: 'vpa' });
    expect(upi).not.toHaveProperty('payment_settings');
  });

  it('round-trips order card messages through storage', () => {
    const params = orderDetailsParameters(
      { provider: 'razorpay', configurationName: 'c', goodsType: 'physical-goods' },
      draft,
      { referenceId: 'REF-2' },
    );
    const m = {
      kind: 'order_details' as const,
      body: 'Your order',
      referenceId: 'REF-2',
      totalPaise: 299600,
      itemCount: 2,
      parameters: params,
    };
    expect(parseInteractive(JSON.parse(JSON.stringify(m)))).toEqual(m);
    expect(toMetaInteractive(m)).toEqual({
      type: 'order_details',
      body: { text: 'Your order' },
      action: { name: 'review_and_pay', parameters: params },
    });
    expect(interactivePreview(m)).toBe(
      '🧾 Payment request ₹2,996 (2 items)\nYour order\n[Review and pay]',
    );
    const s = {
      kind: 'order_status' as const,
      body: 'On its way',
      referenceId: 'REF-2',
      status: 'shipped' as const,
      description: 'AWB 1',
    };
    expect(parseInteractive(s)).toEqual(s);
    expect(toMetaInteractive(s)).toEqual(
      orderStatusInteractive('REF-2', 'shipped', 'On its way', 'AWB 1'),
    );
    expect(parseInteractive({ ...s, status: 'pending' })).toBeNull();
  });

  it('follows the order-status rules', () => {
    expect(canMoveOrder('pending', 'processing', true)).toBeNull();
    expect(canMoveOrder('pending', 'shipped', false)).toBe('Wait for the payment first.');
    expect(canMoveOrder('pending', 'canceled', false)).toBeNull();
    expect(canMoveOrder('processing', 'canceled', true)).toMatch(/Refund/);
    expect(canMoveOrder('shipped', 'partially_shipped', true)).toBeNull();
    expect(canMoveOrder('completed', 'shipped', true)).toBe('This order is closed.');
  });
});

describe('payment status', () => {
  const lookupBody = {
    payments: [
      {
        reference_id: 'REF-3',
        status: 'captured',
        currency: 'INR',
        amount: { value: 299600, offset: 100 },
        transactions: [
          {
            id: 't1',
            type: 'razorpay',
            status: 'failed',
            created_timestamp: 1,
            updated_timestamp: 2,
            error: { code: 'BAD_REQUEST_ERROR', reason: 'incorrect_pin' },
          },
          {
            id: 't2',
            pg_transaction_id: 'pay_X',
            type: 'razorpay',
            status: 'success',
            created_timestamp: 3,
            updated_timestamp: 4,
            method: { type: 'upi' },
          },
        ],
      },
    ],
  };

  it('pays only on a captured lookup with the exact amount', () => {
    const l = parsePaymentLookup(lookupBody)!;
    expect(l.transactions.map((t) => t.status)).toEqual(['failed', 'success']);
    expect(paymentVerdict(l, { referenceId: 'REF-3', totalPaise: 299600 })).toMatchObject({
      kind: 'paid',
      transaction: { id: 't2', pgTransactionId: 'pay_X', method: 'upi' },
    });
    expect(paymentVerdict(l, { referenceId: 'REF-3', totalPaise: 1 })).toEqual({
      kind: 'mismatch',
      reason: 'amount',
    });
    const pending = { ...l, status: 'pending' as const, transactions: [l.transactions[0]!] };
    expect(paymentVerdict(pending, { referenceId: 'REF-3', totalPaise: 299600 })).toMatchObject({
      kind: 'failed',
    });
    expect(friendlyPaymentError(l.transactions[0]!)).toBe('Wrong UPI PIN');
    expect(
      parsePaymentLookup({
        payments: [{ reference_id: 'x', status: 'weird', amount: { value: 1, offset: 100 } }],
      }),
    ).toBeNull();
  });

  it('reads the payment webhook', () => {
    const body = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'w',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: '123' },
                statuses: [
                  {
                    id: 'wh1',
                    type: 'payment',
                    status: 'captured',
                    timestamp: '1700000000',
                    payment: {
                      reference_id: 'REF-3',
                      amount: { value: 299600, offset: 100 },
                      currency: 'INR',
                      transaction: {
                        id: 't2',
                        type: 'razorpay',
                        status: 'success',
                        created_timestamp: 1,
                        updated_timestamp: 1,
                      },
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const routed = routeMetaWebhook(body);
    expect(routed).toHaveLength(1);
    expect(parseMetaSlice(routed[0]!.slice)).toEqual([
      {
        kind: 'payment_status',
        referenceId: 'REF-3',
        status: 'captured',
        amountPaise: 299600,
        currency: 'INR',
        transaction: { id: 't2', status: 'success', updatedAt: new Date(1000) },
        occurredAt: new Date(1_700_000_000_000),
      },
    ]);
  });
});

describe('Review and Pay template button', () => {
  it('is a utility template with that one button, filled in only for a payment request', () => {
    const d = {
      ...emptyDraft('pay_request', 'utility', 'en'),
      body: 'Your order is ready to pay.',
      buttons: [{ type: 'order_details' as const }],
    };
    expect(lintTemplate(d).filter((i) => i.severity === 'error')).toEqual([]);
    expect(lintTemplate({ ...d, category: 'marketing' }).map((i) => i.code)).toContain(
      'order_button_utility',
    );
    expect(
      lintTemplate({ ...d, buttons: [...d.buttons, { type: 'quick_reply', text: 'Later' }] }).map(
        (i) => i.code,
      ),
    ).toContain('order_button_alone');
    const comps = toMetaComponents(d);
    expect(comps.at(-1)).toEqual({
      type: 'BUTTONS',
      buttons: [{ type: 'ORDER_DETAILS', text: 'Review and Pay' }],
    });
    expect(
      fromMetaComponents(comps, {}, { name: 'pay_request', category: 'utility', language: 'en' })
        .buttons,
    ).toEqual([{ type: 'order_details' }]);
    expect(buildSendComponents(d, {}).missing).toEqual(['button.0.order']);
    const filled = buildSendComponents(d, { orderDetails: { reference_id: 'R' } });
    expect(filled.missing).toEqual([]);
    expect(filled.components).toEqual([
      {
        type: 'button',
        sub_type: 'order_details',
        index: '0',
        parameters: [{ type: 'action', action: { order_details: { reference_id: 'R' } } }],
      },
    ]);
  });
});

import { describe, expect, it } from 'vitest';
import {
  PAY_PROVIDERS,
  WA_PAY_GATEWAYS,
  chatRefundBlock,
  payConfigFor,
  reconcileResult,
  validatePayConfig,
  waPayGateway,
  type PaymentLookup,
} from './wa-payments';

describe('gateway support matrix (Meta Payments API India)', () => {
  it('lists Razorpay, PayU, BillDesk and Zaakpay as in-chat gateways and Cashfree as a payment link', () => {
    const inChat = WA_PAY_GATEWAYS.filter((g) => g.mode === 'in_chat').map((g) => g.value);
    expect(inChat).toEqual(['razorpay', 'payu', 'billdesk', 'zaakpay']);
    expect(waPayGateway('cashfree')?.mode).toBe('payment_link');
    expect(waPayGateway('upi')?.mode).toBe('upi');
    // Every provider the order card can use is in the matrix and is not a payment-link one.
    for (const p of PAY_PROVIDERS) expect(waPayGateway(p.value)?.mode).not.toBe('payment_link');
    expect(PAY_PROVIDERS.map((p) => p.value)).not.toContain('cashfree');
  });
});

describe('payment configuration validation', () => {
  it('accepts a configuration name copied from WhatsApp Manager', () => {
    expect(validatePayConfig({ provider: 'razorpay', configurationName: 'Main store-1' })).toEqual(
      [],
    );
  });
  it('refuses Cashfree for in-chat payments, an empty or long name, and odd characters', () => {
    expect(validatePayConfig({ provider: 'cashfree', configurationName: 'x' })[0]).toMatch(
      /not on Meta’s list/,
    );
    expect(validatePayConfig({ provider: 'nope', configurationName: 'x' })[0]).toMatch(
      /Choose how/,
    );
    expect(validatePayConfig({ provider: 'payu', configurationName: '  ' })[0]).toMatch(
      /configuration name/,
    );
    expect(validatePayConfig({ provider: 'payu', configurationName: 'x'.repeat(61) })[0]).toMatch(
      /60 characters/,
    );
    expect(validatePayConfig({ provider: 'payu', configurationName: 'a/b' })[0]).toMatch(/exactly/);
  });
  it('uses the number’s own configuration, else the brand default', () => {
    const brand = { provider: 'razorpay' as const, configurationName: 'brand-cfg' };
    expect(payConfigFor(brand, null)).toEqual({ ...brand, source: 'brand' });
    expect(payConfigFor(brand, { provider: 'payu', configurationName: 'waba-2' })).toEqual({
      provider: 'payu',
      configurationName: 'waba-2',
      source: 'number',
    });
    expect(payConfigFor(brand, { provider: 'cashfree', configurationName: 'x' }).source).toBe(
      'brand',
    );
  });
});

describe('refunds of in-chat payments', () => {
  const paid = {
    provider: 'razorpay',
    status: 'paid',
    pgTransactionId: 'pay_ABC123',
    connectedGateway: 'razorpay',
    sandbox: false,
  };
  it('go through the connected gateway when it took the payment', () => {
    expect(chatRefundBlock(paid)).toBeNull();
  });
  it('explain why not otherwise', () => {
    expect(chatRefundBlock({ ...paid, status: 'pending' })).toMatch(/Only paid/);
    expect(chatRefundBlock({ ...paid, connectedGateway: 'cashfree' })).toMatch(/Connect Razorpay/);
    expect(chatRefundBlock({ ...paid, provider: 'billdesk', connectedGateway: null })).toMatch(
      /BillDesk dashboard/,
    );
    expect(chatRefundBlock({ ...paid, pgTransactionId: null })).toMatch(/payment id/);
    expect(chatRefundBlock({ ...paid, sandbox: true })).toMatch(/test payment/);
  });
});

describe('reconciliation', () => {
  const look = (
    status: 'pending' | 'captured',
    amountPaise: number,
    tx: 'success' | 'failed' | null,
  ): PaymentLookup => ({
    referenceId: 'REF-1',
    status,
    amountPaise,
    currency: 'INR',
    transactions: tx ? [{ id: 't1', status: tx }] : [],
  });
  it('confirms paid requests and finds late payments on expired ones', () => {
    expect(
      reconcileResult(
        { status: 'paid', referenceId: 'REF-1', totalPaise: 1000 },
        look('captured', 1000, 'success'),
      ),
    ).toBe('ok');
    expect(
      reconcileResult(
        { status: 'expired', referenceId: 'REF-1', totalPaise: 1000 },
        look('captured', 1000, 'success'),
      ),
    ).toBe('paid_late');
    expect(
      reconcileResult(
        { status: 'expired', referenceId: 'REF-1', totalPaise: 1000 },
        look('pending', 1000, 'failed'),
      ),
    ).toBe('not_paid');
  });
  it('flags a paid request Meta no longer reports, or a different amount', () => {
    expect(
      reconcileResult(
        { status: 'paid', referenceId: 'REF-1', totalPaise: 1000 },
        look('captured', 900, 'success'),
      ),
    ).toBe('mismatch');
    expect(reconcileResult({ status: 'paid', referenceId: 'REF-1', totalPaise: 1000 }, null)).toBe(
      'mismatch',
    );
    expect(
      reconcileResult(
        { status: 'paid', referenceId: 'REF-1', totalPaise: 1000 },
        look('pending', 1000, null),
      ),
    ).toBe('mismatch');
  });
});

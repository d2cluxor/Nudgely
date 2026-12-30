import { describe, expect, it } from 'vitest';
import {
  addSubscriptionInterval,
  applyPause,
  applySkip,
  canResume,
  cashfreeRaisePlan,
  cashfreeStatus,
  chargeAmount,
  parseSubActionPayload,
  parseSubscribeText,
  pauseSourceFor,
  planProblems,
  preDebitPlan,
  razorpayStatus,
  subActionFromText,
  subActionPayload,
  subscribeLink,
  subscriptionOrderInput,
  subscriptionRevenue,
  swapCheck,
  upcomingCharges,
  type SubState,
} from './subscriptions';

const H = 3_600_000;

describe('schedule math', () => {
  it('adds days and weeks', () => {
    const t = new Date('2027-01-10T04:30:00Z');
    expect(addSubscriptionInterval(t, 'day', 10).toISOString()).toBe('2027-01-20T04:30:00.000Z');
    expect(addSubscriptionInterval(t, 'week', 2).toISOString()).toBe('2027-01-24T04:30:00.000Z');
  });

  it('keeps the day of the month, clamped to short months', () => {
    const jan31 = new Date('2027-01-31T04:30:00Z'); // 10:00 IST
    const feb = addSubscriptionInterval(jan31, 'month', 1, 31);
    expect(feb.toISOString()).toBe('2027-02-28T04:30:00.000Z');
    expect(addSubscriptionInterval(feb, 'month', 1, 31).toISOString()).toBe(
      '2027-03-31T04:30:00.000Z',
    );
    // 00:30 IST on the 1st (19:00 UTC the day before) stays on the 1st in IST.
    const first = new Date('2027-03-31T19:00:00Z');
    expect(addSubscriptionInterval(first, 'month', 1).toISOString()).toBe(
      '2027-04-30T19:00:00.000Z',
    );
  });

  it('lists upcoming charges', () => {
    const u = upcomingCharges(
      new Date('2027-01-31T04:30:00Z'),
      { unit: 'month', count: 1, anchorDay: 31 },
      3,
    );
    expect(u.map((d) => d.toISOString().slice(0, 10))).toEqual([
      '2027-01-31',
      '2027-02-28',
      '2027-03-31',
    ]);
  });

  it('computes the discounted charge', () => {
    expect(chargeAmount(499, 10, 1)).toBe(449.1);
    expect(chargeAmount(250, 0, 2)).toBe(500);
  });
});

describe('pre-debit reminder timing', () => {
  const chargeAt = new Date('2027-02-10T04:30:00Z');
  it('is due 48h ahead and late after 24h ahead', () => {
    const p1 = preDebitPlan(chargeAt, new Date(chargeAt.getTime() - 49 * H));
    expect(p1).toMatchObject({ due: false, late: false, changesOpen: true });
    const p2 = preDebitPlan(chargeAt, new Date(chargeAt.getTime() - 47 * H));
    expect(p2).toMatchObject({ due: true, late: false, changesOpen: true });
    const p3 = preDebitPlan(chargeAt, new Date(chargeAt.getTime() - 23 * H));
    expect(p3).toMatchObject({ due: true, late: true, changesOpen: false });
  });

  it('moves a Cashfree charge so the notice is at least 24h ahead', () => {
    const now = new Date(chargeAt.getTime() - 10 * H);
    const late = cashfreeRaisePlan(chargeAt, now, now);
    expect(late.chargeAt.getTime()).toBe(now.getTime() + 25 * H);
    const ok = cashfreeRaisePlan(chargeAt, new Date(chargeAt.getTime() - 48 * H), now);
    expect(ok.chargeAt).toEqual(chargeAt);
    expect(ok.raiseAt.getTime()).toBe(chargeAt.getTime() - 26 * H);
  });
});

describe('skip, pause, swap', () => {
  const base: SubState = {
    status: 'active',
    nextChargeAt: new Date('2027-02-10T04:30:00Z'),
    schedule: { unit: 'week', count: 2 },
  };
  it('skip moves the next charge one interval', () => {
    const r = applySkip(base, new Date('2027-02-07T00:00:00Z'));
    expect(r).toMatchObject({ ok: true, appliesFrom: 'this' });
    if (r.ok) expect(r.nextChargeAt.toISOString()).toBe('2027-02-24T04:30:00.000Z');
  });

  it('skip inside the cutoff keeps this charge and skips the one after', () => {
    const r = applySkip(base, new Date('2027-02-09T12:00:00Z'));
    expect(r).toMatchObject({ ok: true, appliesFrom: 'next' });
    if (r.ok) expect(r.nextChargeAt).toEqual(base.nextChargeAt);
  });

  it('pause N cycles resumes before the first charge after', () => {
    const r = applyPause(base, 2, new Date('2027-02-07T00:00:00Z'));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.status).toBe('paused');
    expect(r.nextChargeAt.toISOString()).toBe('2027-03-10T04:30:00.000Z');
    expect(r.resumeAt!.getTime()).toBe(r.nextChargeAt.getTime() - 49 * H);
    expect(applyPause(base, 4, new Date()).ok).toBe(false);
    expect(applyPause({ ...base, status: 'cancelled' }, 1, new Date()).ok).toBe(false);
  });

  it('a customer pause cannot be resumed by us', () => {
    expect(canResume({ ...base, status: 'paused', pauseSource: 'customer' })).toMatch(/UPI app/);
    expect(canResume({ ...base, status: 'paused', pauseSource: 'merchant' })).toBeNull();
    expect(pauseSourceFor(new Date('2027-01-01T00:00:00Z'), new Date('2027-01-01T00:05:00Z'))).toBe(
      'merchant',
    );
    expect(pauseSourceFor(null, new Date())).toBe('customer');
  });

  it('swap needs a new mandate above the maximum (or any price change on Razorpay)', () => {
    expect(
      swapCheck({ gateway: 'cashfree', currentAmount: 400, newAmount: 550, mandateMaxAmount: 600 }),
    ).toBe('same_mandate');
    expect(
      swapCheck({ gateway: 'cashfree', currentAmount: 400, newAmount: 650, mandateMaxAmount: 600 }),
    ).toBe('new_mandate');
    expect(
      swapCheck({ gateway: 'razorpay', currentAmount: 400, newAmount: 400, mandateMaxAmount: 600 }),
    ).toBe('same_mandate');
    expect(
      swapCheck({ gateway: 'razorpay', currentAmount: 400, newAmount: 450, mandateMaxAmount: 600 }),
    ).toBe('new_mandate');
  });
});

describe('states, payloads and texts', () => {
  it('maps gateway states', () => {
    expect(razorpayStatus('authenticated')).toBe('active');
    expect(razorpayStatus('halted')).toBe('halted');
    expect(razorpayStatus('paused')).toBe('paused');
    expect(cashfreeStatus('CUSTOMER_CANCELLED')).toBe('cancelled');
    expect(cashfreeStatus('BANK_APPROVAL_PENDING')).toBe('pending_mandate');
    expect(cashfreeStatus('odd')).toBeNull();
  });

  it('round-trips action payloads', () => {
    const p = subActionPayload('0123456789', 'pause2', 'a1b2c3');
    expect(parseSubActionPayload(p)).toEqual({
      shortId: '0123456789',
      action: 'pause2',
      mac: 'a1b2c3',
    });
    expect(parseSubActionPayload('sb1.0123456789.rm.a1b2c3')).toBeNull();
    expect(subActionFromText('Skip next')).toBe('skip');
    expect(subActionFromText('Cancel')).toBe('cancel');
    expect(subActionFromText('cancel my order now')).toBeNull();
  });

  it('subscribe links and words', () => {
    expect(subscribeLink('+919812345678', 'COFFEE30')).toBe(
      'https://wa.me/919812345678?text=SUBSCRIBE%20COFFEE30',
    );
    expect(parseSubscribeText(' subscribe coffee30 ')).toBe('COFFEE30');
    expect(parseSubscribeText('subscribe')).toBeNull();
  });

  it('validates plans', () => {
    const ok = {
      name: 'Coffee',
      code: 'COFFEE30',
      intervalUnit: 'month' as const,
      intervalCount: 1,
      price: 500,
      discountPercent: 10,
      mandateMaxAmount: 900,
    };
    expect(planProblems(ok)).toEqual([]);
    expect(planProblems({ ...ok, intervalUnit: 'day', intervalCount: 3 })).toHaveLength(1);
    expect(planProblems({ ...ok, mandateMaxAmount: 100 })).toHaveLength(1);
    expect(planProblems({ ...ok, mandateMaxAmount: 20_000 })).toHaveLength(1);
  });

  it('builds a paid, tagged Shopify order', () => {
    const o = subscriptionOrderInput({
      variantExternalId: '4455',
      title: 'Coffee 250g',
      quantity: 1,
      unitPrice: 500,
      amount: 450,
      currency: 'INR',
      email: null,
      phone: '+919812345678',
      firstName: 'Asha',
      lastName: null,
      shortId: '0123456789',
      cycle: 3,
      gateway: 'razorpay',
      paymentRef: 'pay_1',
    });
    expect(o.tags).toEqual(['nudgely-subscription', 'subscription-0123456789']);
    expect(o.financialStatus).toBe('PAID');
    expect((o.lineItems as Array<Record<string, unknown>>)[0]!.variantId).toBe(
      'gid://shopify/ProductVariant/4455',
    );
    expect(JSON.stringify(o.transactions)).toContain('"amount":"450.00"');
    expect(JSON.stringify(o.discountCode)).toContain('"amount":"50.00"');
  });

  it('sums revenue', () => {
    const now = new Date('2027-03-01T00:00:00Z');
    expect(
      subscriptionRevenue(
        [
          { status: 'paid', amount: 450, paidAt: new Date('2027-02-20T00:00:00Z') },
          { status: 'paid', amount: 450, paidAt: new Date('2026-12-20T00:00:00Z') },
          { status: 'failed', amount: 450, paidAt: null },
        ],
        now,
      ),
    ).toEqual({ last30: 450, allTime: 900, paidCount: 2, failedCount: 1 });
  });
});

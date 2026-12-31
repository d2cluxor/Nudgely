import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OUTCOME_RULES,
  activeDays,
  amountDue,
  cleanOutcomeTerms,
  describeOutcomeRules,
  disputeCredit,
  incrementalShare,
  istMonth,
  lineBasisMinor,
  monthLabel,
  outcomeBasis,
  outcomeComparison,
  outcomeFee,
  outcomeFinalAt,
  outcomeGst,
  outcomeInvoiceLines,
  outcomeOrderLine,
  outcomePaidThrough,
  previousIstMonth,
  readUsageLineItemId,
  shopifyUsageTerms,
  unusedPrepaidMinor,
  usageRecordKey,
  type OutcomeOrderFacts,
} from './index';

const terms = { fixedFeeMinor: 1_999_00, rateBp: 300, capMinor: 25_000_00, minimumMinor: 2_999_00 };
const ist = (s: string) => new Date(`${s}+05:30`);

describe('outcome fee', () => {
  it('adds the percentage to the fixed fee', () => {
    const f = outcomeFee({ terms, basisMinor: 2_00_000_00, activeDays: 31, monthDays: 31 });
    expect(f).toMatchObject({
      fixedMinor: 1_999_00,
      variableMinor: 6_000_00,
      feeMinor: 7_999_00,
      capped: false,
      minimumApplied: false,
      adjustmentMinor: 0,
    });
  });

  it('never goes above the cap', () => {
    const f = outcomeFee({ terms, basisMinor: 20_00_000_00, activeDays: 31, monthDays: 31 });
    expect(f.feeMinor).toBe(25_000_00);
    expect(f.capped).toBe(true);
    expect(f.adjustmentMinor).toBe(25_000_00 - (1_999_00 + 60_000_00));
  });

  it('never goes below the minimum', () => {
    const f = outcomeFee({ terms, basisMinor: 10_000_00, activeDays: 30, monthDays: 30 });
    expect(f.variableMinor).toBe(300_00);
    expect(f.feeMinor).toBe(2_999_00);
    expect(f.minimumApplied).toBe(true);
    expect(f.adjustmentMinor).toBe(2_999_00 - 2_299_00);
  });

  it('prorates fixed fee, cap and minimum by days on the plan', () => {
    const f = outcomeFee({ terms, basisMinor: 0, activeDays: 15, monthDays: 30 });
    expect(f).toMatchObject({
      fixedMinor: 999_50,
      minimumMinor: 1_499_50,
      capMinor: 12_500_00,
      feeMinor: 1_499_50,
    });
    const capped = outcomeFee({ terms, basisMinor: 10_00_000_00, activeDays: 15, monthDays: 30 });
    expect(capped.feeMinor).toBe(12_500_00);
    expect(
      outcomeFee({ terms, basisMinor: 5_00_000_00, activeDays: 0, monthDays: 30 }).feeMinor,
    ).toBe(0);
  });

  it('a switch mid-month splits the days so nothing is paid twice', () => {
    const m = istMonth(ist('2026-12-10T00:00:00'));
    expect(m.days).toBe(31);
    const switchAt = ist('2026-12-16T10:00:00');
    const before = activeDays(m, ist('2026-11-20T00:00:00'), switchAt);
    const after = activeDays(m, switchAt, null);
    expect(before).toBe(15);
    expect(after).toBe(16);
    expect(before + after).toBe(31);
    expect(activeDays(m, ist('2027-01-02T00:00:00'), null)).toBe(0);
  });

  it('credits unused prepaid plan days at opt-in', () => {
    const start = ist('2026-12-01T00:00:00');
    const end = ist('2026-12-31T00:00:00');
    expect(unusedPrepaidMinor(4_999_00, start, end, ist('2026-12-16T00:00:00'))).toBe(
      Math.round((4_999_00 * 15) / 30),
    );
    expect(unusedPrepaidMinor(4_999_00, start, end, ist('2027-01-02T00:00:00'))).toBe(0);
  });
});

describe('which orders count', () => {
  const base: OutcomeOrderFacts = {
    measureMinor: 1_000_00,
    totalMinor: 1_180_00,
    refundedMinor: 0,
    cancelled: false,
    returned: false,
    cod: false,
    paid: true,
    delivered: false,
    channel: 'whatsapp',
    clickHoursBefore: 2,
  };
  const r = DEFAULT_OUTCOME_RULES;

  it('counts a paid prepaid order inside the window', () => {
    expect(outcomeOrderLine(base, r)).toEqual({
      status: 'counted',
      countedMinor: 1_000_00,
      deductedMinor: 0,
    });
  });
  it('takes refunds off proportionally and drops fully refunded orders', () => {
    expect(outcomeOrderLine({ ...base, refundedMinor: 590_00 }, r)).toMatchObject({
      status: 'counted',
      countedMinor: 500_00,
      deductedMinor: 500_00,
    });
    expect(outcomeOrderLine({ ...base, refundedMinor: 1_180_00 }, r)).toMatchObject({
      status: 'excluded_refunded',
      countedMinor: 0,
    });
  });
  it('leaves out cancelled, RTO, other channels and late clicks', () => {
    expect(outcomeOrderLine({ ...base, cancelled: true }, r).status).toBe('excluded_cancelled');
    expect(outcomeOrderLine({ ...base, returned: true }, r).status).toBe('excluded_rto');
    expect(outcomeOrderLine({ ...base, channel: 'instagram' }, r).status).toBe('excluded_channel');
    expect(outcomeOrderLine({ ...base, clickHoursBefore: 30 }, r).status).toBe('excluded_window');
  });
  it('counts COD only once delivered or paid', () => {
    expect(outcomeOrderLine({ ...base, cod: true, paid: false }, r).status).toBe(
      'excluded_cod_pending',
    );
    expect(outcomeOrderLine({ ...base, cod: true, paid: false, delivered: true }, r).status).toBe(
      'counted',
    );
    expect(outcomeOrderLine({ ...base, cod: true, paid: true }, r).status).toBe('counted');
  });
  it('explains the rules in plain words', () => {
    const lines = describeOutcomeRules(r, 'lift');
    expect(lines.join(' ')).toMatch(/24 hours/);
    expect(lines.join(' ')).toMatch(/Cash on delivery/);
    expect(lines.at(-1)).toMatch(/lift/);
  });
});

describe('pay only for lift', () => {
  const ready = { state: 'ready' as const, meanTreatment: 200, meanHoldout: 150 };
  it('uses the holdout share when it has enough data', () => {
    expect(incrementalShare(ready)).toBe(0.25);
    expect(
      outcomeBasis({ mode: 'lift', countedMinor: 1_00_000_00, lift: ready, fallbackAgreed: false }),
    ).toMatchObject({ basis: 'lift', basisMinor: 25_000_00, share: 0.25 });
    expect(incrementalShare({ ...ready, meanHoldout: 250 })).toBe(0);
    expect(incrementalShare({ ...ready, srmMismatch: true })).toBeNull();
  });
  it('falls back to attributed revenue only with the brand’s agreement', () => {
    const thin = { state: 'not_enough_data' as const, meanTreatment: 0, meanHoldout: 0 };
    expect(
      outcomeBasis({ mode: 'lift', countedMinor: 50_000_00, lift: thin, fallbackAgreed: true }),
    ).toMatchObject({ basis: 'lift_fallback', basisMinor: 50_000_00 });
    expect(
      outcomeBasis({ mode: 'lift', countedMinor: 50_000_00, lift: thin, fallbackAgreed: false }),
    ).toMatchObject({ basis: 'lift_waiting', basisMinor: 0 });
    expect(
      outcomeBasis({
        mode: 'attributed',
        countedMinor: 50_000_00,
        lift: null,
        fallbackAgreed: false,
      }),
    ).toMatchObject({ basis: 'attributed', basisMinor: 50_000_00 });
  });
  it('line basis follows the month basis', () => {
    expect(lineBasisMinor(1000_00, 0.25, 'lift')).toBe(250_00);
    expect(lineBasisMinor(1000_00, null, 'lift_waiting')).toBe(0);
    expect(lineBasisMinor(1000_00, null, 'attributed')).toBe(1000_00);
  });
});

describe('disputes, invoices and GST', () => {
  it('credits the fee difference, respecting the cap', () => {
    const i = { terms, basisMinor: 2_00_000_00, activeDays: 31, monthDays: 31 };
    expect(disputeCredit(i, 10_000_00)).toBe(300_00);
    // Capped month: removing one order does not change the bill.
    expect(disputeCredit({ ...i, basisMinor: 20_00_000_00 }, 10_000_00)).toBe(0);
    // Minimum month: removing an order cannot go below the minimum.
    expect(disputeCredit({ ...i, basisMinor: 20_000_00 }, 10_000_00)).toBe(0);
  });

  it('invoice lines add up to the fee', () => {
    const fee = outcomeFee({ terms, basisMinor: 20_00_000_00, activeDays: 16, monthDays: 31 });
    const lines = outcomeInvoiceLines({
      planName: 'Growth',
      monthLabel: 'December 2026',
      fee,
      rateBp: 300,
      basisMinor: 20_00_000_00,
      basis: 'attributed',
      orders: 12,
      activeDays: 16,
      monthDays: 31,
    });
    expect(lines.reduce((a, l) => a + l.taxableMinor, 0)).toBe(fee.feeMinor);
    expect(lines[0]!.description).toMatch(/16 of 31 days/);
    expect(lines.some((l) => /cap/.test(l.description))).toBe(true);
    const low = outcomeFee({ terms, basisMinor: 0, activeDays: 31, monthDays: 31 });
    const l2 = outcomeInvoiceLines({
      planName: 'Growth',
      monthLabel: 'December 2026',
      fee: low,
      rateBp: 300,
      basisMinor: 0,
      basis: 'attributed',
      orders: 0,
      activeDays: 31,
      monthDays: 31,
    });
    expect(l2.reduce((a, l) => a + l.taxableMinor, 0)).toBe(2_999_00);
    expect(l2.some((l) => /minimum/.test(l.description))).toBe(true);
  });

  it('splits GST into CGST+SGST in the same state and IGST across states', () => {
    expect(outcomeGst(7_999_00, '29', '29')).toMatchObject({
      cgstMinor: 719_91,
      sgstMinor: 719_91,
      igstMinor: 0,
      totalMinor: 9_438_82,
    });
    expect(outcomeGst(7_999_00, '29', '27')).toMatchObject({
      cgstMinor: 0,
      sgstMinor: 0,
      igstMinor: 1_439_82,
      totalMinor: 9_438_82,
    });
  });

  it('nets unused credit off the amount to pay', () => {
    expect(amountDue(9_438_82, 2_000_00)).toEqual({ appliedMinor: 2_000_00, dueMinor: 7_438_82 });
    expect(amountDue(1_000_00, 2_000_00)).toEqual({ appliedMinor: 1_000_00, dueMinor: 0 });
  });
});

describe('months, comparison and terms', () => {
  it('works in India time', () => {
    const m = istMonth(new Date('2026-12-31T19:00:00Z')); // 1 Jan 00:30 IST
    expect(m.key).toBe('2027-01');
    expect(previousIstMonth(new Date('2026-12-31T19:00:00Z')).key).toBe('2026-12');
    expect(monthLabel(previousIstMonth(new Date('2026-12-31T19:00:00Z')))).toBe('December 2026');
    expect(outcomeFinalAt(istMonth(ist('2026-12-05T00:00:00')))).toEqual(
      ist('2027-01-16T00:00:00'),
    );
    expect(outcomePaidThrough(ist('2026-12-16T10:00:00'))).toEqual(ist('2027-02-01T00:00:00'));
  });

  it('says what the brand would have paid last month', () => {
    const c = outcomeComparison({
      terms,
      countedMinor: 1_00_000_00,
      orders: 40,
      flatPlanMinor: 4_999_00,
    });
    expect(c.wouldPayMinor).toBe(4_999_00);
    expect(c.sentence).toMatch(/You’d have paid ₹4,999/);
    expect(c.sentence).toMatch(/same as your flat plan/);
    expect(
      outcomeComparison({ terms, countedMinor: 0, orders: 0, flatPlanMinor: 4_999_00 }).sentence,
    ).toMatch(/less than/);
  });

  it('validates console terms', () => {
    const ok = cleanOutcomeTerms({
      enabled: 'on',
      fixedFeeMinor: 199_900,
      rateBp: '300',
      capMinor: 2_500_000,
      minimumMinor: 299_900,
      rules: { windowHours: '24', channels: ['email', 'whatsapp', 'bogus'] },
    });
    expect(ok).toMatchObject({
      ok: true,
      terms: {
        enabled: true,
        rateBp: 300,
        rules: { channels: ['whatsapp', 'email'], revenueMeasure: 'subtotal' },
      },
    });
    expect(
      cleanOutcomeTerms({
        fixedFeeMinor: 0,
        rateBp: 300,
        capMinor: 100,
        minimumMinor: 200,
        rules: { windowHours: 24, channels: ['whatsapp'] },
      }),
    ).toMatchObject({ ok: false });
    expect(
      cleanOutcomeTerms({
        fixedFeeMinor: 0,
        rateBp: 5000,
        capMinor: 100,
        minimumMinor: 0,
        rules: { windowHours: 24, channels: ['whatsapp'] },
      }),
    ).toMatchObject({ ok: false });
    expect(
      cleanOutcomeTerms({
        fixedFeeMinor: 0,
        rateBp: 300,
        capMinor: 100,
        minimumMinor: 0,
        rules: { windowHours: 24, channels: [] },
      }),
    ).toMatchObject({ ok: false });
    expect(
      cleanOutcomeTerms({
        fixedFeeMinor: 0,
        rateBp: 300,
        capMinor: 100,
        minimumMinor: 0,
        rules: { windowHours: 500, channels: ['sms'] },
      }),
    ).toMatchObject({ ok: false });
  });
});

describe('Shopify usage charges', () => {
  it('finds the usage line item and builds terms and keys', () => {
    const sub = {
      lineItems: [
        {
          id: 'gid://shopify/AppSubscriptionLineItem/1?v=1&index=0',
          plan: { pricingDetails: { __typename: 'AppRecurringPricing' } },
        },
        {
          id: 'gid://shopify/AppSubscriptionLineItem/1?v=1&index=1',
          plan: { pricingDetails: { __typename: 'AppUsagePricing' } },
        },
      ],
    };
    expect(readUsageLineItemId(sub)).toBe('gid://shopify/AppSubscriptionLineItem/1?v=1&index=1');
    expect(readUsageLineItemId({ lineItems: [] })).toBeNull();
    expect(shopifyUsageTerms({ rateBp: 250, capMinor: 25_000_00 })).toBe(
      '2.5% of revenue from Nudgely messages each month, at most ₹25,000',
    );
    expect(usageRecordKey('abc')).toBe('nudgely-outcome-abc');
  });
});

describe('Shopify-billed outcome charges (111)', () => {
  it('charges the fee minus the fixed fee Shopify already bills, less credit', async () => {
    const { shopifyOutcomeCharge } = await import('./index');
    const c = shopifyOutcomeCharge({
      feeMinor: 500_000,
      fixedMinor: 199_900,
      creditMinor: 10_000,
      cappedMinor: 1_000_000,
    });
    expect(c).toMatchObject({
      usageMinor: 300_100,
      creditAppliedMinor: 10_000,
      chargeMinor: 290_100,
      cappedOffMinor: 0,
    });
    expect(c.note).toMatch(/fixed fee/);
    expect(c.note).toMatch(/credit/);
  });

  it('never charges above the cap and says so', async () => {
    const { shopifyOutcomeCharge } = await import('./index');
    const c = shopifyOutcomeCharge({
      feeMinor: 900_000,
      fixedMinor: 0,
      creditMinor: 0,
      cappedMinor: 600_000,
    });
    expect(c).toMatchObject({ chargeMinor: 600_000, cappedOffMinor: 300_000 });
    expect(c.note).toMatch(/cap of ₹6,000 was reached, so ₹3,000 was not charged/);
  });

  it('keeps credit larger than the charge for later and never goes negative', async () => {
    const { shopifyOutcomeCharge } = await import('./index');
    const c = shopifyOutcomeCharge({
      feeMinor: 250_000,
      fixedMinor: 199_900,
      creditMinor: 90_000,
      cappedMinor: 600_000,
    });
    expect(c).toMatchObject({ usageMinor: 50_100, creditAppliedMinor: 50_100, chargeMinor: 0 });
    expect(
      shopifyOutcomeCharge({ feeMinor: 100, fixedMinor: 500, creditMinor: 0, cappedMinor: 1 })
        .chargeMinor,
    ).toBe(0);
  });

  it('says plainly that managed pricing cannot do outcome pricing', async () => {
    const {
      SHOPIFY_MANAGED_OUTCOME_NOTE,
      SHOPIFY_OUTCOME_REFUND_NOTE,
      OUTCOME_WALLET_INTERACTION,
      shopifyOutcomeChargeName,
    } = await import('./index');
    expect(SHOPIFY_MANAGED_OUTCOME_NOTE).toMatch(/not available/);
    expect(SHOPIFY_OUTCOME_REFUND_NOTE).toMatch(/cannot refund/);
    expect(OUTCOME_WALLET_INTERACTION).toMatch(/AI voice agent minutes/);
    expect(shopifyOutcomeChargeName('Growth')).toBe('Nudgely Growth outcome plan');
  });
});

describe('readSubscriptionNode', () => {
  it('reads status and the usage balance in paise', async () => {
    const { readSubscriptionNode } = await import('./index');
    const n = readSubscriptionNode({
      node: {
        id: 'gid://shopify/AppSubscription/42',
        status: 'ACTIVE',
        test: true,
        currentPeriodEnd: '2027-01-30T00:00:00Z',
        lineItems: [
          {
            id: 'gid://shopify/AppSubscriptionLineItem/1?v=1&index=0',
            plan: { pricingDetails: { __typename: 'AppRecurringPricing' } },
          },
          {
            id: 'gid://shopify/AppSubscriptionLineItem/1?v=1&index=1',
            plan: {
              pricingDetails: {
                __typename: 'AppUsagePricing',
                balanceUsed: { amount: '120.5', currencyCode: 'INR' },
                cappedAmount: { amount: '6000.0', currencyCode: 'INR' },
              },
            },
          },
        ],
      },
    });
    expect(n).toMatchObject({
      status: 'ACTIVE',
      test: true,
      usage: { balanceUsedMinor: 12_050, cappedMinor: 600_000, currency: 'INR' },
    });
    expect(readSubscriptionNode({ node: null })).toBeNull();
    expect(readSubscriptionNode({ node: { id: 'gid://shopify/Order/1' } })).toBeNull();
  });
});

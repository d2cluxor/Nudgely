import { describe, expect, it } from 'vitest';
import { billingNoticeText } from './fair-billing';
import { REORDER_SLOT_SKIP, isReorderSlotSkip, journeyRate } from './journeys';
import { describeNotification } from './notifications';
import {
  SHOPIFY_OUTCOME_CYCLE_NOTE,
  SHOPIFY_OUTCOME_OPT_OUT_NOTE,
  outcomeFallbackInvoiceLines,
  outcomeFallbackNote,
  shopifyOutcomeCharge,
  shopifyOverlapFees,
} from './outcome-pricing';

const ist = (s: string) => new Date(`${s}+05:30`);

describe('Shopify outcome overlap credit (115)', () => {
  it('counts each 30-day renewal after switching back and before the charge stopped', () => {
    const base = {
      activatedAt: ist('2026-12-01T10:00:00'),
      endedAt: ist('2026-12-20T10:00:00'),
      fixedFeeMinor: 299_900,
    };
    expect(shopifyOverlapFees({ ...base, stoppedAt: ist('2026-12-30T10:00:00') })).toEqual({
      renewals: [],
      minor: 0,
    });
    const one = shopifyOverlapFees({ ...base, stoppedAt: ist('2027-01-16T01:00:00') });
    expect(one.renewals).toEqual([ist('2026-12-31T10:00:00')]);
    expect(one.minor).toBe(299_900);
    expect(shopifyOverlapFees({ ...base, stoppedAt: ist('2027-02-01T00:00:00') }).minor).toBe(
      599_800,
    );
    // Ended by uninstall: the charge stopped the moment the enrolment ended.
    expect(shopifyOverlapFees({ ...base, stoppedAt: base.endedAt }).minor).toBe(0);
    expect(
      shopifyOverlapFees({ ...base, fixedFeeMinor: 0, stoppedAt: ist('2027-01-16T00:00:00') })
        .minor,
    ).toBe(0);
  });

  it("counts renewals from Shopify's reported renewal date when the charge joined the store's cycle part-way (116)", () => {
    const base = {
      activatedAt: ist('2026-12-01T10:00:00'),
      endedAt: ist('2026-12-20T10:00:00'),
      fixedFeeMinor: 299_900,
      periodEnd: ist('2026-12-10T10:00:00'),
    };
    // From the approval day the renewal would be 31 Dec; the store's cycle renews on 9 Jan.
    expect(shopifyOverlapFees({ ...base, stoppedAt: ist('2027-01-05T00:00:00') }).minor).toBe(0);
    const one = shopifyOverlapFees({ ...base, stoppedAt: ist('2027-01-16T00:00:00') });
    expect(one.renewals).toEqual([ist('2027-01-09T10:00:00')]);
    // A later reported date on the same cycle gives the same renewals.
    expect(
      shopifyOverlapFees({
        ...base,
        periodEnd: ist('2027-02-08T10:00:00'),
        stoppedAt: ist('2027-01-16T00:00:00'),
      }).renewals,
    ).toEqual(one.renewals);
    // Without a reported date, the approval day is used (115 behaviour).
    expect(
      shopifyOverlapFees({ ...base, periodEnd: null, stoppedAt: ist('2027-01-05T00:00:00') }).minor,
    ).toBe(299_900);
  });

  it('takes the overlap off the usage charge after dispute credit, never below zero', () => {
    const c = shopifyOutcomeCharge({
      feeMinor: 500_000,
      fixedMinor: 200_000,
      creditMinor: 50_000,
      cappedMinor: 5_000_000,
      overlapMinor: 299_900,
    });
    expect(c).toMatchObject({
      usageMinor: 300_000,
      creditAppliedMinor: 50_000,
      overlapAppliedMinor: 250_000,
      overlapLeftMinor: 49_900,
      chargeMinor: 0,
    });
    expect(c.note).toMatch(/after you switched back/);
    expect(c.note).toMatch(/refund/);
    // Without an overlap nothing changes (111 behaviour).
    const plain = shopifyOutcomeCharge({
      feeMinor: 500_000,
      fixedMinor: 200_000,
      creditMinor: 0,
      cappedMinor: 5_000_000,
    });
    expect(plain).toMatchObject({
      chargeMinor: 300_000,
      overlapAppliedMinor: 0,
      overlapLeftMinor: 0,
    });
  });
});

describe('invoice fallback (115)', () => {
  it('invoice lines add up to what Shopify would have charged', () => {
    const charge = shopifyOutcomeCharge({
      feeMinor: 900_000,
      fixedMinor: 299_900,
      creditMinor: 100_000,
      cappedMinor: 5_000_000,
      overlapMinor: 299_900,
    });
    const lines = outcomeFallbackInvoiceLines({
      planName: 'Scale',
      monthLabel: 'January 2027',
      reason: 'cancelled',
      charge,
    });
    expect(lines.reduce((a, l) => a + l.taxableMinor, 0)).toBe(charge.chargeMinor);
    expect(lines[0]!.description).toMatch(/charge was cancelled on Shopify/);
    expect(lines.map((l) => l.taxableMinor)).toEqual([600_100, -100_000, -299_900]);
  });

  it('explains the fallback plainly for each state', () => {
    expect(outcomeFallbackNote('uninstalled', 'awaiting_billing_details')).toMatch(
      /Add your billing details/,
    );
    expect(outcomeFallbackNote('cancelled', 'invoiced')).toMatch(/UPI, card or net banking/);
    expect(outcomeFallbackNote('uninstalled', 'nothing_due')).toMatch(/nothing left to pay/);
  });

  it('notifies and emails the owner, asking for billing details when they are missing', () => {
    const awaiting = describeNotification('billing_outcome_fallback', {
      state: 'awaiting_billing_details',
      month: 'October 2026',
    });
    expect(awaiting).toMatchObject({ href: '/settings/billing#details-title', tone: 'warning' });
    expect(awaiting.title).toMatch(/billing details/);
    const sid = '0190a0b0-0000-7000-8000-000000000001';
    expect(
      describeNotification('billing_outcome_fallback', {
        state: 'invoiced',
        statement_id: sid,
        total_minor: 708_000,
      }),
    ).toMatchObject({
      href: `/settings/billing/outcome/${sid}`,
      body: expect.stringContaining('₹7,080'),
    });
    const mail = billingNoticeText('billing_outcome_fallback', {
      state: 'invoiced',
      month: 'October 2026',
      reason: 'uninstalled',
      total_minor: 708_000,
      invoice: 'TST/2627/0001',
    });
    expect(mail.subject).toMatch(/outcome invoice for October 2026/);
    expect(mail.lines.join(' ')).toMatch(
      /uninstalled.*fixed fee Shopify already billed is not charged again/,
    );
    expect(
      billingNoticeText('billing_outcome_fallback', {
        state: 'awaiting_billing_details',
      }).lines.join(' '),
    ).toMatch(/add your billing details/);
    expect(
      billingNoticeText('billing_outcome_statement', {
        shopify: true,
        shopify_ended: true,
        fee_minor: 1,
      }).lines.join(' '),
    ).toMatch(/separate Nudgely GST invoice/);
  });

  it('discloses the 30-day cycle and the extra fixed fee after opting out', () => {
    expect(SHOPIFY_OUTCOME_CYCLE_NOTE).toMatch(/every 30 days/);
    expect(SHOPIFY_OUTCOME_CYCLE_NOTE).toMatch(/calendar month/);
    expect(SHOPIFY_OUTCOME_CYCLE_NOTE).toMatch(/differ slightly/);
    expect(SHOPIFY_OUTCOME_OPT_OUT_NOTE).toMatch(/one more 30-day fixed fee/);
    expect(SHOPIFY_OUTCOME_OPT_OUT_NOTE).toMatch(/final month’s charge/);
  });
});

describe('journey reporting and the shared reorder slot', () => {
  it('skipped enrollments are not starts and never in a rate', () => {
    expect(isReorderSlotSkip(REORDER_SLOT_SKIP)).toBe(true);
    expect(isReorderSlotSkip('goal:order_placed')).toBe(false);
    expect(isReorderSlotSkip(null)).toBe(false);
    expect(journeyRate(3, 10)).toBe(0.3);
    expect(journeyRate(1, 0)).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import {
  brandMessageCostInr,
  cleanMarkupTerms,
  formatRateInr,
  hasMarkup,
  markedUpPlanMinor,
  markedUpRateInr,
  markupFeeMinor,
  markupMinor,
  markupPreview,
  messageMarkupMinor,
  messagesCostMinor,
  NO_MARKUP,
} from './agency-markup';

describe('agency markup', () => {
  it('enforces the caps and reads form values', () => {
    expect(
      cleanMarkupTerms({ planPercent: '20', messagePercent: '', monthlyFeeInr: '₹1,500' }),
    ).toEqual({
      ok: true,
      terms: { planPercent: 20, messagePercent: 0, monthlyFeeInr: 1500 },
    });
    expect(
      cleanMarkupTerms({ planPercent: '300', messagePercent: '0', monthlyFeeInr: '50000' }).ok,
    ).toBe(true);
    expect(
      cleanMarkupTerms({ planPercent: '300.01', messagePercent: '0', monthlyFeeInr: '0' }).ok,
    ).toBe(false);
    expect(
      cleanMarkupTerms({ planPercent: '-1', messagePercent: '0', monthlyFeeInr: '0' }).ok,
    ).toBe(false);
    expect(
      cleanMarkupTerms({ planPercent: '10', messagePercent: 'abc', monthlyFeeInr: '0' }).ok,
    ).toBe(false);
    expect(
      cleanMarkupTerms({ planPercent: '10', messagePercent: '5', monthlyFeeInr: '50001' }).ok,
    ).toBe(false);
    // More than two decimals round to two.
    expect(
      cleanMarkupTerms({ planPercent: '12.345', messagePercent: 0, monthlyFeeInr: 99.999 }),
    ).toEqual({
      ok: true,
      terms: { planPercent: 12.35, messagePercent: 0, monthlyFeeInr: 100 },
    });
    expect(hasMarkup(NO_MARKUP)).toBe(false);
    expect(hasMarkup({ ...NO_MARKUP, monthlyFeeInr: 1 })).toBe(true);
  });

  it('rounds markups to the paisa, half away from zero', () => {
    expect(markupMinor(249_900, 20)).toBe(49_980);
    expect(markupMinor(249_900, 12.5)).toBe(31_238); // 31,237.5 → up
    expect(markupMinor(333, 50)).toBe(167); // 166.5 → up
    expect(markupMinor(-333, 50)).toBe(-167); // credits mirror charges
    expect(markupMinor(100_000, 0)).toBe(0);
    expect(markupMinor(100_000, 300)).toBe(300_000);
  });

  it('marks up plan prices and adds the fee once a month or twelve times a year', () => {
    const t = { planPercent: 20, messagePercent: 0, monthlyFeeInr: 500 };
    expect(markupFeeMinor('month', t)).toBe(50_000);
    expect(markupFeeMinor('year', t)).toBe(600_000);
    expect(markedUpPlanMinor(249_900, 'month', t)).toBe(249_900 + 49_980 + 50_000);
    expect(markedUpPlanMinor(2_499_000, 'year', t)).toBe(2_499_000 + 499_800 + 600_000);
    expect(markedUpPlanMinor(null, 'month', t)).toBeNull();
    expect(markedUpPlanMinor(249_900, 'month', NO_MARKUP)).toBe(249_900);
  });

  it('marks up per-message rates to four decimals and totals to the paisa', () => {
    expect(markedUpRateInr(0.8631, 20)).toBe(1.0357);
    expect(markedUpRateInr(0.145, 0)).toBe(0.145);
    expect(messagesCostMinor(0.8631, 1000, 0)).toBe(86_310);
    expect(messagesCostMinor(0.8631, 1000, 20)).toBe(103_572);
    expect(
      brandMessageCostInr('marketing', 1000, {
        planPercent: 0,
        messagePercent: 20,
        monthlyFeeInr: 0,
      }),
    ).toBe(1035.72);
    expect(brandMessageCostInr('service', 10, NO_MARKUP)).toBeNull();
    expect(messageMarkupMinor({ marketing: 1000, utility: 100 }, 20)).toBe(17_262 + 230);
    expect(formatRateInr(1.0357)).toBe('₹1.0357');
    expect(formatRateInr(0.8)).toBe('₹0.80');
  });

  it('builds the preview the agency sees', () => {
    const p = markupPreview(
      [
        { code: 'growth', name: 'Growth', monthlyMinor: 499_900, annualMinor: 5_999_000 },
        { code: 'custom', name: 'Custom', monthlyMinor: null, annualMinor: null },
      ],
      { planPercent: 25, messagePercent: 10, monthlyFeeInr: 1000 },
    );
    expect(p.plans[0]!.month).toEqual({
      baseMinor: 499_900,
      markupMinor: 124_975,
      feeMinor: 100_000,
      totalMinor: 724_875,
    });
    expect(p.plans[0]!.year).toEqual({
      baseMinor: 5_999_000,
      markupMinor: 1_499_750,
      feeMinor: 1_200_000,
      totalMinor: 8_698_750,
    });
    expect(p.plans[1]!.month).toBeNull();
    expect(p.messages.marketing).toEqual({ baseRateInr: 0.8631, rateInr: 0.9494 });
  });
});

import { describe, expect, it } from 'vitest';
import {
  addInterval,
  amountInWords,
  billingHold,
  financialYear,
  formatPaise,
  formatInvoiceNumber,
  gstinCheckDigit,
  gstSplit,
  parseGstin,
  prorate,
  usageLevel,
} from './billing';

describe('billing helpers', () => {
  it('validates GSTINs, including the check digit', () => {
    const base = '27AAPFU0939F1Z';
    const valid = base + gstinCheckDigit(base);
    expect(parseGstin(valid.toLowerCase())).toEqual({ ok: true, gstin: valid, stateCode: '27' });
    // The example GSTIN used in GST portal documentation.
    expect(parseGstin('27AAPFU0939F1ZV')).toMatchObject({ ok: true, stateCode: '27' });
    expect(parseGstin('29ABCDE1234F1Z')).toMatchObject({ ok: false });
    expect(parseGstin('99ABCDE1234F1Z5')).toMatchObject({
      ok: false,
      reason: expect.stringContaining('state'),
    });
    const typo = valid.slice(0, 14) + (valid[14] === 'A' ? 'B' : 'A');
    expect(parseGstin(typo)).toMatchObject({ ok: false, reason: expect.stringContaining('typo') });
  });

  it('splits GST into CGST + SGST in the same state, IGST across states', () => {
    expect(gstSplit(249_900, '29', '29')).toMatchObject({
      cgstMinor: 22_491,
      sgstMinor: 22_491,
      igstMinor: 0,
      totalMinor: 294_882,
      intraState: true,
    });
    expect(gstSplit(249_900, '29', '27')).toMatchObject({
      cgstMinor: 0,
      igstMinor: 44_982,
      totalMinor: 294_882,
      intraState: false,
    });
    expect(gstSplit(100_000, '29', null).intraState).toBe(true);
  });

  it('prorates an upgrade as in doc 13 §9.2', () => {
    const start = new Date('2027-01-01T00:00:00Z');
    const end = new Date('2027-01-31T00:00:00Z'); // 30 days
    const p = prorate(249_900, 599_900, start, end, new Date('2027-01-11T00:00:00Z'));
    expect(p).toMatchObject({
      daysInPeriod: 30,
      daysRemaining: 20,
      creditMinor: 166_600,
      chargeMinor: 399_933,
      dueMinor: 233_333,
    });
    expect(prorate(599_900, 249_900, start, end, new Date('2027-01-11T00:00:00Z')).dueMinor).toBe(
      0,
    );
  });

  it('adds months with month-end clamping, and years', () => {
    expect(addInterval(new Date('2027-01-31T10:00:00Z'), 'month').toISOString()).toBe(
      '2027-02-28T10:00:00.000Z',
    );
    expect(addInterval(new Date('2027-03-15T10:00:00Z'), 'year').toISOString()).toBe(
      '2028-03-15T10:00:00.000Z',
    );
  });

  it('numbers invoices per Indian financial year', () => {
    expect(financialYear(new Date('2027-03-31T18:00:00Z'))).toBe('2627'); // 31 Mar 23:30 IST
    expect(financialYear(new Date('2027-03-31T19:00:00Z'))).toBe('2728'); // 1 Apr 00:30 IST
    expect(formatInvoiceNumber('NDG', '2627', 123)).toBe('NDG/2627/000123');
    expect(() => formatInvoiceNumber('NUDGELY', '2627', 1)).toThrow();
  });

  it('writes amounts in Indian words and figures', () => {
    expect(amountInWords(294_882)).toBe(
      'Rupees Two Thousand Nine Hundred Forty Eight and Eighty Two Paise Only',
    );
    expect(amountInWords(1_76_99_00)).toBe(
      'Rupees Seventeen Thousand Six Hundred Ninety Nine Only',
    );
    expect(amountInWords(12_34_56_789_00)).toBe(
      'Rupees Twelve Crore Thirty Four Lakh Fifty Six Thousand Seven Hundred Eighty Nine Only',
    );
    expect(formatPaise(249_900)).toBe('₹2,499');
    expect(formatPaise(12_345_678)).toBe('₹1,23,456.78');
  });

  it('holds sending after the trial and after an unpaid period', () => {
    const end = new Date('2027-01-15T00:00:00Z');
    const at = (d: number) => new Date(end.getTime() + d * 86_400_000 + 3600_000);
    expect(billingHold('trial', end, at(-1)).hold).toBe('none');
    expect(billingHold('trial', end, at(0)).hold).toBe('marketing');
    expect(billingHold('trial', end, at(3)).hold).toBe('marketing');
    expect(billingHold('trial', end, at(90)).hold).toBe('marketing');
    expect(billingHold('paid', end, at(6)).hold).toBe('none');
    expect(billingHold('paid', end, at(7)).hold).toBe('marketing');
    expect(billingHold('paid', end, at(14))).toEqual({ hold: 'all', daysOver: 14 });
  });

  it('flags usage at 80% and 100%', () => {
    expect(usageLevel(10, 100)).toBe('ok');
    expect(usageLevel(80, 100)).toBe('warn');
    expect(usageLevel(100, 100)).toBe('over');
    expect(usageLevel(5, null)).toBe('ok');
  });
});

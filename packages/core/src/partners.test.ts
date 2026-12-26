import { describe, expect, it } from 'vitest';
import {
  cleanBrandColor,
  cleanPartnerCode,
  commissionMinor,
  commissionRate,
  inCommissionWindow,
  nextTier,
  suggestPartnerCode,
  tierFor,
} from './partners';

describe('partner tiers and commission', () => {
  it('moves up a tier at 5 and 15 paying brands', () => {
    expect(tierFor(0)).toBe('registered');
    expect(tierFor(4)).toBe('registered');
    expect(tierFor(5)).toBe('silver');
    expect(tierFor(15)).toBe('gold');
    expect(nextTier(3)).toEqual({ tier: 'silver', needed: 2 });
    expect(nextTier(20)).toBeNull();
  });

  it('uses a custom share over the tier share', () => {
    expect(commissionRate('silver')).toBe(20);
    expect(commissionRate('silver', 30)).toBe(30);
    expect(commissionRate('gold', 0)).toBe(0);
  });

  it('rounds commission down to the paisa', () => {
    expect(commissionMinor(249_900, 15)).toBe(37_485);
    expect(commissionMinor(599_900, 12.5)).toBe(74_987);
    expect(commissionMinor(0, 20)).toBe(0);
    expect(commissionMinor(-5, 20)).toBe(0);
  });

  it('counts only invoices in the first 12 months after the link', () => {
    const linked = new Date('2026-01-31T10:00:00Z');
    expect(inCommissionWindow(linked, new Date('2026-01-30T10:00:00Z'))).toBe(false);
    expect(inCommissionWindow(linked, new Date('2026-06-01T00:00:00Z'))).toBe(true);
    expect(inCommissionWindow(linked, new Date('2027-01-31T09:59:59Z'))).toBe(true);
    expect(inCommissionWindow(linked, new Date('2027-01-31T10:00:00Z'))).toBe(false);
  });
});

describe('partner codes', () => {
  it('cleans codes and suggests one from the name', () => {
    expect(cleanPartnerCode(' rose-thorn ')).toBe('ROSE-THORN');
    expect(cleanPartnerCode('ab')).toBeNull();
    expect(cleanPartnerCode('bad code!')).toBeNull();
    expect(suggestPartnerCode('Rose & Thorn Digital')).toBe('ROSETHORN');
    expect(suggestPartnerCode('A1 Media')).toBe('A1PARTNE');
    expect(cleanPartnerCode(suggestPartnerCode('The Agency'))).not.toBeNull();
  });

  it('accepts only 6-digit colours', () => {
    expect(cleanBrandColor('#AA33FF')).toBe('#aa33ff');
    expect(cleanBrandColor('red')).toBeNull();
    expect(cleanBrandColor('#abc')).toBeNull();
  });
});

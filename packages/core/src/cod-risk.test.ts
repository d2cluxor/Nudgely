import { describe, expect, it } from 'vitest';
import {
  ADDRESS_ISSUES,
  ADDRESS_ISSUE_INFO,
  COD_RISK_BAND_INFO,
  DEFAULT_COD_RISK_SETTINGS,
  DEFAULT_RTO_TAGS,
  addressAskText,
  checkAddress,
  codRiskBand,
  hasRtoTag,
  pincodeStates,
  scoreCodRisk,
  validateCodRiskSettings,
  type CodRiskSignals,
  type ShippingAddress,
} from './cod-risk';

function addr(over: Partial<ShippingAddress> = {}): ShippingAddress {
  return {
    name: 'Priya Sharma',
    address1: 'Flat 302, Sai Residency, 5th Cross',
    address2: 'Indiranagar 2nd Stage',
    city: 'bengaluru',
    province: 'Karnataka',
    provinceCode: 'KA',
    zip: '560038',
    countryCode: 'IN',
    phone: '+919812345678',
    ...over,
  };
}

function signals(over: Partial<CodRiskSignals> = {}): CodRiskSignals {
  return {
    address: checkAddress(addr()),
    priorOrders: 0,
    priorCodOrders: 0,
    priorRto: 0,
    priorCancelledCod: 0,
    priorDelivered: 0,
    priorPrepaid: 0,
    samePhoneOrders24h: 0,
    orderValue: 800,
    storeMedianCodValue: 900,
    pincodeOutcomes: 0,
    pincodeRto: 0,
    storeRtoRate: 0.15,
    placedHourIst: 14,
    hasPhone: true,
    hasEmail: true,
    ...over,
  };
}

describe('checkAddress', () => {
  it('passes a normal Bengaluru address', () => {
    const c = checkAddress(addr());
    expect(c).toEqual({
      quality: 'good',
      issues: [],
      pincode: '560038',
      city: 'Bengaluru',
      state: 'Karnataka',
    });
  });

  it('passes other common real-world shapes', () => {
    const shapes: Partial<ShippingAddress>[] = [
      {
        address1: 'H.No. 1-2-34/A, Gandhi Nagar',
        address2: null,
        city: 'Hyderabad',
        provinceCode: 'TS',
        province: 'Telangana',
        zip: '500 080',
      },
      {
        address1: 'B-14, Sector 62',
        address2: 'Near Fortis Hospital',
        city: 'Noida',
        provinceCode: 'UP',
        province: 'Uttar Pradesh',
        zip: '201301',
      },
      {
        address1: 'MG Road, near Station Road, opposite Ring Road bus stop',
        address2: 'Plot 7',
        city: 'Nagpur',
        provinceCode: 'MH',
        province: 'Maharashtra',
        zip: '440001',
      },
      {
        address1: 'Sharma Niwas, Civil Lines',
        address2: null,
        city: 'Jaipur',
        provinceCode: null,
        province: 'rajasthan',
        zip: '302006',
      },
    ];
    for (const s of shapes) expect(checkAddress(addr(s)).issues).toEqual([]);
  });

  it('accepts a rural address without a house number', () => {
    const c = checkAddress(
      addr({
        address1: 'Village Rampur, Post Sitapur',
        address2: 'Tehsil Biswan',
        city: 'Sitapur',
        provinceCode: 'UP',
        province: 'Uttar Pradesh',
        zip: '261201',
      }),
    );
    expect(c.issues).not.toContain('no_house_number');
    expect(c.quality).toBe('good');
  });

  it('flags missing house number when there is no number or house word', () => {
    const c = checkAddress(
      addr({ address1: 'Near Hanuman Mandir, MG Road', address2: 'Indiranagar' }),
    );
    expect(c.issues).toEqual(['no_house_number']);
    expect(c.quality).toBe('check');
  });

  it('flags placeholder text as poor', () => {
    const c = checkAddress(addr({ address1: 'test test', address2: null }));
    expect(c.issues).toContain('placeholder_text');
    expect(c.quality).toBe('poor');
    expect(checkAddress(addr({ address1: '.', address2: '-' })).issues).toContain(
      'placeholder_text',
    );
    expect(checkAddress(addr({ address1: 'asdfgh', address2: null })).issues).toContain(
      'placeholder_text',
    );
    expect(checkAddress(addr({ address1: 'N/A', address2: null })).issues).toContain(
      'placeholder_text',
    );
  });

  it('does not flag a real line next to a junk second line', () => {
    const c = checkAddress(addr({ address2: 'home' }));
    expect(c.issues).not.toContain('placeholder_text');
  });

  it('flags repeated text', () => {
    expect(
      checkAddress(addr({ address1: 'Flat 2 aaaaa street', address2: null })).issues,
    ).toContain('repeated_text');
    expect(
      checkAddress(
        addr({ address1: 'House 4 Kormangala Kormangala Kormangala Kormangala', address2: null }),
      ).issues,
    ).toContain('repeated_text');
    // Real names repeat: not junk.
    expect(
      checkAddress(
        addr({ address1: '12 Ambedkar Nagar, near Ambedkar Chowk, Ambedkar Road', address2: null }),
      ).issues,
    ).not.toContain('repeated_text');
    expect(checkAddress(addr({ address1: 'Bengaluru', address2: null })).issues).toContain(
      'repeated_text',
    );
  });

  it('accepts Gurgaon and Noida addresses marked as Delhi', () => {
    for (const zip of ['122001', '201309']) {
      const r = checkAddress(
        addr({
          address1: 'Flat 12, Tower B, Sector 62',
          provinceCode: 'DL',
          province: 'Delhi',
          zip,
        }),
      );
      expect(r.issues).not.toContain('pincode_state_mismatch');
    }
  });

  it('flags a very short address', () => {
    expect(checkAddress(addr({ address1: 'Room 4', address2: null })).issues).toContain(
      'too_short',
    );
  });

  it('flags missing address and missing city', () => {
    const c = checkAddress(addr({ address1: ' ', address2: null, city: null }));
    expect(c.issues).toEqual(['missing_address', 'missing_city']);
    expect(c.quality).toBe('poor');
    expect(c.city).toBeNull();
  });

  it('flags pincode not matching the state', () => {
    const c = checkAddress(addr({ zip: '400001', provinceCode: 'KA' }));
    expect(c.issues).toEqual(['pincode_state_mismatch']);
    expect(c.quality).toBe('poor');
    expect(c.state).toBe('Karnataka');
  });

  it('is permissive where pincode circles overlap', () => {
    expect(
      checkAddress(addr({ zip: '403001', provinceCode: 'GA', province: 'Goa' })).issues,
    ).toEqual([]);
    expect(
      checkAddress(addr({ zip: '248001', provinceCode: 'UK', province: 'Uttarakhand' })).issues,
    ).toEqual([]);
    expect(
      checkAddress(addr({ zip: '500001', provinceCode: null, province: 'Andhra Pradesh' })).issues,
    ).toEqual([]);
  });

  it('flags missing and invalid pincodes', () => {
    expect(checkAddress(addr({ zip: '' })).issues).toEqual(['missing_pincode']);
    const five = checkAddress(addr({ zip: '56003' }));
    expect(five.issues).toEqual(['invalid_pincode']);
    expect(five.pincode).toBeNull();
    expect(five.quality).toBe('poor');
    expect(checkAddress(addr({ zip: '056003' })).issues).toEqual(['invalid_pincode']);
    expect(checkAddress(addr({ zip: '290001' })).issues).toEqual(['invalid_pincode']);
  });

  it('flags a non-India address and skips pincode checks', () => {
    const c = checkAddress(
      addr({
        address1: '1600 Amphitheatre Parkway',
        address2: null,
        city: 'Mountain View',
        province: 'California',
        provinceCode: 'CA',
        zip: '94043',
        countryCode: 'US',
      }),
    );
    expect(c.issues).toEqual(['not_india']);
    expect(c.quality).toBe('poor');
    expect(c.pincode).toBeNull();
    expect(c.state).toBeNull();
  });

  it('derives state from pincode when unambiguous, and canonicalises names', () => {
    expect(checkAddress(addr({ province: null, provinceCode: null })).state).toBe('Karnataka');
    expect(
      checkAddress(addr({ province: null, provinceCode: null, zip: '831001' })).state,
    ).toBeNull();
    expect(
      checkAddress(addr({ provinceCode: null, province: 'Orissa', zip: '751001' })).state,
    ).toBe('Odisha');
    expect(checkAddress(addr({ provinceCode: 'IN-TG', zip: '500001' })).state).toBe('Telangana');
    expect(
      checkAddress(addr({ provinceCode: null, province: 'Jammu & Kashmir', zip: '190001' })).state,
    ).toBe('Jammu and Kashmir');
  });

  it('flags a missing phone as minor', () => {
    const c = checkAddress(addr({ phone: null }));
    expect(c.issues).toEqual(['missing_phone']);
    expect(c.quality).toBe('check');
  });

  it('handles null', () => {
    const c = checkAddress(null);
    expect(c.quality).toBe('poor');
    expect(c.issues).toEqual([
      'missing_address',
      'missing_pincode',
      'missing_city',
      'missing_phone',
    ]);
  });

  it('has info for every issue', () => {
    for (const i of ADDRESS_ISSUES) expect(ADDRESS_ISSUE_INFO[i].label).toBeTruthy();
  });
});

describe('pincodeStates', () => {
  it('maps prefixes to states', () => {
    expect(pincodeStates('110001')).toEqual(['Delhi']);
    expect(pincodeStates('560001')).toEqual(['Karnataka']);
    expect(pincodeStates('400001')).toContain('Maharashtra');
    expect(pincodeStates('403001')).toContain('Goa');
    expect(pincodeStates('605001')).toEqual(['Tamil Nadu', 'Puducherry']);
    expect(pincodeStates('737101')).toContain('Sikkim');
    expect(pincodeStates('795001')).toContain('Manipur');
    expect(pincodeStates('834001')).toContain('Jharkhand');
    expect(pincodeStates('194101')).toContain('Ladakh');
    expect(pincodeStates('160017')).toContain('Chandigarh');
    expect(pincodeStates('396230')).toContain('Dadra and Nagar Haveli and Daman and Diu');
  });

  it('returns null for invalid prefixes', () => {
    expect(pincodeStates('290001')).toBeNull();
    expect(pincodeStates('999999')).toBeNull();
    expect(pincodeStates('012345')).toBeNull();
    expect(pincodeStates('')).toBeNull();
  });
});

describe('addressAskText', () => {
  it('builds a friendly list', () => {
    expect(addressAskText(['no_house_number', 'missing_pincode'])).toBe(
      'your house or flat number and pincode',
    );
    expect(addressAskText(['no_house_number'])).toBe('your house or flat number');
    expect(addressAskText(['missing_city', 'no_house_number', 'invalid_pincode'])).toBe(
      'your house or flat number, city and correct 6-digit pincode',
    );
    expect(addressAskText(['placeholder_text', 'missing_address', 'too_short'])).toBe(
      'your full address',
    );
    expect(addressAskText([])).toBe('');
  });
});

describe('scoreCodRisk', () => {
  it('puts a normal first-time COD order in low', () => {
    const r = scoreCodRisk(signals({ hasEmail: false }));
    expect(r.score).toBeGreaterThanOrEqual(20);
    expect(r.score).toBeLessThan(30);
    expect(r.band).toBe('low');
    expect(r.reasons.map((x) => x.code)).toEqual(['first_order', 'no_email']);
  });

  it('gives a clean returning customer a low score with negative reasons', () => {
    const r = scoreCodRisk(
      signals({
        priorOrders: 4,
        priorCodOrders: 2,
        priorDelivered: 4,
        priorPrepaid: 2,
        pincodeOutcomes: 12,
        pincodeRto: 0,
      }),
    );
    expect(r.band).toBe('low');
    expect(r.score).toBe(0);
    expect(r.reasons).toEqual([
      { code: 'prior_delivered', label: 'Received 4 earlier orders', points: -15 },
      { code: 'prior_prepaid', label: 'Paid online for 2 earlier orders', points: -10 },
      { code: 'safe_pincode', label: 'All 12 COD orders to 560038 were delivered', points: -5 },
    ]);
  });

  it('puts a first-time order with poor address, high value and same-phone orders in high', () => {
    const r = scoreCodRisk(
      signals({
        address: checkAddress(addr({ address1: 'test', address2: null, zip: '5600' })),
        samePhoneOrders24h: 2,
        orderValue: 4500,
        storeMedianCodValue: 900,
        placedHourIst: 2,
      }),
    );
    expect(r.band).toBe('high');
    expect(r.score).toBeGreaterThanOrEqual(60);
    expect(r.reasons[0]).toEqual({
      code: 'address_poor',
      label: 'Address problem: address looks like dummy text, pincode is not valid',
      points: 30,
    });
    const labels = r.reasons.map((x) => x.label);
    expect(labels).toContain('Order value ₹4,500 is 5.0 times your usual COD order (₹900)');
    expect(labels).toContain('2 more orders from the same phone in the last 24 hours');
    expect(labels).toContain('Placed late at night (2 AM)');
  });

  it('sorts reasons by size and omits zero points', () => {
    const r = scoreCodRisk(
      signals({
        priorOrders: 3,
        priorCodOrders: 3,
        priorRto: 2,
        priorCancelledCod: 1,
        priorDelivered: 1,
        hasEmail: false,
      }),
    );
    expect(r.reasons.map((x) => [x.code, x.points])).toEqual([
      ['prior_rto', 40],
      ['prior_delivered', -15],
      ['prior_cancelled_cod', 10],
      ['no_email', 3],
    ]);
    expect(r.reasons[0]?.label).toBe('Returned 2 earlier COD orders');
    expect(r.score).toBe(12 + 40 + 10 - 15 + 3);
    expect(r.band).toBe('medium');
    for (let i = 1; i < r.reasons.length; i++) {
      expect(Math.abs(r.reasons[i - 1]!.points)).toBeGreaterThanOrEqual(
        Math.abs(r.reasons[i]!.points),
      );
    }
  });

  it('caps cancellations and uses one RTO step for one return', () => {
    const r = scoreCodRisk(signals({ priorOrders: 5, priorRto: 1, priorCancelledCod: 5 }));
    const byCode = Object.fromEntries(r.reasons.map((x) => [x.code, x]));
    expect(byCode.prior_rto?.points).toBe(25);
    expect(byCode.prior_rto?.label).toBe('Returned 1 earlier COD order');
    expect(byCode.prior_cancelled_cod?.points).toBe(20);
  });

  it('scores a risky pincode against the store rate, or 20% when unknown', () => {
    const risky = scoreCodRisk(signals({ pincodeOutcomes: 10, pincodeRto: 4, storeRtoRate: 0.15 }));
    expect(risky.reasons.find((x) => x.code === 'risky_pincode')?.label).toBe(
      'Orders to 560038 often come back (40% of 10)',
    );
    const notRiskyVsStore = scoreCodRisk(
      signals({ pincodeOutcomes: 10, pincodeRto: 4, storeRtoRate: 0.3 }),
    );
    expect(notRiskyVsStore.reasons.some((x) => x.code === 'risky_pincode')).toBe(false);
    const defaultRate = scoreCodRisk(
      signals({ pincodeOutcomes: 10, pincodeRto: 4, storeRtoRate: null }),
    );
    expect(defaultRate.reasons.some((x) => x.code === 'risky_pincode')).toBe(true);
    const tooFew = scoreCodRisk(signals({ pincodeOutcomes: 7, pincodeRto: 5 }));
    expect(tooFew.reasons.some((x) => x.code.includes('pincode'))).toBe(false);
  });

  it('does not count a missing phone twice', () => {
    const r = scoreCodRisk(
      signals({ address: checkAddress(addr({ phone: null })), hasPhone: false }),
    );
    expect(r.reasons.map((x) => x.code)).toEqual(['no_phone', 'first_order']);
  });

  it('respects custom settings and clamps to 0–100', () => {
    const r = scoreCodRisk(signals(), { mediumAt: 10, highAt: 20 });
    expect(r.band).toBe('high');
    const max = scoreCodRisk(
      signals({
        address: checkAddress(null),
        priorOrders: 5,
        priorRto: 5,
        priorCancelledCod: 5,
        samePhoneOrders24h: 3,
        orderValue: 10000,
        hasPhone: false,
        hasEmail: false,
      }),
    );
    expect(max.score).toBe(100);
  });
});

describe('bands and settings', () => {
  it('maps scores to bands', () => {
    expect(codRiskBand(29)).toBe('low');
    expect(codRiskBand(30)).toBe('medium');
    expect(codRiskBand(60)).toBe('high');
    expect(DEFAULT_COD_RISK_SETTINGS).toEqual({ mediumAt: 30, highAt: 60 });
    expect(COD_RISK_BAND_INFO.high.action).toBeTruthy();
  });

  it('validates settings', () => {
    expect(validateCodRiskSettings({ mediumAt: 25, highAt: 70 })).toEqual({
      mediumAt: 25,
      highAt: 70,
    });
    expect(() => validateCodRiskSettings(null)).toThrow(/missing/);
    expect(() => validateCodRiskSettings({ mediumAt: 2.5, highAt: 70 })).toThrow(/whole number/);
    expect(() => validateCodRiskSettings({ mediumAt: '30', highAt: 70 })).toThrow(/whole number/);
    expect(() => validateCodRiskSettings({ mediumAt: 0, highAt: 70 })).toThrow(/between 1 and 100/);
    expect(() => validateCodRiskSettings({ mediumAt: 30, highAt: 101 })).toThrow(
      /between 1 and 100/,
    );
    expect(() => validateCodRiskSettings({ mediumAt: 60, highAt: 60 })).toThrow(/lower/);
  });
});

describe('hasRtoTag', () => {
  it('matches case-insensitively and trimmed', () => {
    expect(hasRtoTag(['vip', ' rto '], DEFAULT_RTO_TAGS)).toBe(true);
    expect(hasRtoTag(['Returned'], ['RTO', 'returned'])).toBe(true);
    expect(hasRtoTag(['rto-pending'], ['RTO'])).toBe(false);
    expect(hasRtoTag(['RTO'], [])).toBe(false);
    expect(hasRtoTag([], ['RTO'])).toBe(false);
  });
});

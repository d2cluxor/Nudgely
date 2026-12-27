import { describe, expect, it } from 'vitest';
import { parseCsv } from './csv';
import {
  checkMoveInPlan,
  combinePhone,
  detectProvider,
  importedMarketingConsent,
  parseOptIn,
  presetPlan,
  toImportMapping,
} from './move-in';
import { EXPORT_COLUMNS } from './segment-export';

describe('provider presets', () => {
  it('maps a WATI contacts export', () => {
    const { headers } = parseCsv(
      'Name,Phone,Allow Broadcast,Allow SMS,Created Date,Last Updated,Pin Code,City\nAsha,919876543210,TRUE,FALSE,2024-01-02,2024-02-01,411001,Pune',
    );
    expect(detectProvider(headers)).toBe('wati');
    const plan = presetPlan('wati', headers);
    expect(plan.mapping).toEqual({ full_name: 0, phone: 1, opted_in: 2, created_at: 4 });
    // Bookkeeping columns (Allow SMS, Last Updated) are dropped; the rest are kept as details.
    expect(plan.attributes).toEqual([
      { column: 6, key: 'pin_code' },
      { column: 7, key: 'city' },
    ]);
  });

  it('maps an Interakt export with a separate country code', () => {
    const headers = [
      'Name',
      'Country Code',
      'Phone Number',
      'Email',
      'Tags',
      'WhatsApp Opted In',
      'Created At',
      'Total Order Count',
    ];
    expect(detectProvider(headers)).toBe('interakt');
    const plan = presetPlan('interakt', headers);
    expect(plan.mapping).toEqual({
      full_name: 0,
      country_code: 1,
      phone: 2,
      email: 3,
      tags: 4,
      opted_in: 5,
      created_at: 6,
    });
    expect(plan.attributes).toEqual([{ column: 7, key: 'total_order_count' }]);
    expect(toImportMapping(plan.mapping)).toEqual({ full_name: 0, phone: 2, email: 3, tags: 4 });
  });

  it('maps AiSensy and Gallabox exports', () => {
    const ai = ['Name', 'Mobile', 'Opt-in Status', 'Tags', 'Created At', 'Source'];
    expect(detectProvider(ai)).toBe('aisensy');
    expect(presetPlan('aisensy', ai).mapping).toMatchObject({
      full_name: 0,
      phone: 1,
      opted_in: 2,
      tags: 3,
      created_at: 4,
    });
    const gb = [
      'First Name',
      'Last Name',
      'Phone',
      'Email',
      'WhatsApp Opt-in',
      'Created On',
      'Tags',
    ];
    expect(detectProvider(gb)).toBe('gallabox');
    expect(presetPlan('gallabox', gb).mapping).toEqual({
      first_name: 0,
      last_name: 1,
      phone: 2,
      email: 3,
      opted_in: 4,
      created_at: 5,
      tags: 6,
    });
  });

  it('checks an edited plan against the file', () => {
    expect(checkMoveInPlan({ mapping: { phone: 0 }, attributes: [] }, 2)).toBeNull();
    expect(checkMoveInPlan({ mapping: { phone: 5 }, attributes: [] }, 2)).toMatch(/do not match/);
    expect(checkMoveInPlan({ mapping: { tags: 0 }, attributes: [] }, 2)).toMatch(
      /mobile numbers or emails/,
    );
    expect(
      checkMoveInPlan({ mapping: { phone: 0 }, attributes: [{ column: 1, key: 'birthday' }] }, 2),
    ).toMatch(/cannot be used/);
    expect(
      checkMoveInPlan({ mapping: { phone: 0 }, attributes: [{ column: 1, key: 'Bad Key' }] }, 2),
    ).toMatch(/cannot be used/);
  });

  it('joins a country code onto a national number', () => {
    expect(combinePhone('91', '98765 43210')).toBe('+919876543210');
    expect(combinePhone('+91', '919876543210')).toBe('+919876543210');
    expect(combinePhone('91', '+919876543210')).toBe('+919876543210');
    expect(combinePhone('', '9876543210')).toBe('9876543210');
    expect(combinePhone('971', '0501234567')).toBe('+971501234567');
  });
});

describe('opt-in and the consent rule', () => {
  it('reads only clear answers', () => {
    for (const v of ['Yes', 'TRUE', '1', 'Opted In', 'opted_in', 'subscribed'])
      expect(parseOptIn(v)).toBe(true);
    for (const v of ['No', 'false', '0', 'Opted Out', 'unsubscribed', 'blocked'])
      expect(parseOptIn(v)).toBe(false);
    for (const v of ['', 'pending', 'unknown', 'maybe']) expect(parseOptIn(v)).toBeNull();
  });

  it('never grants consent the brand did not confirm', () => {
    expect(
      importedMarketingConsent({ brandConfirmed: false, hasOptInColumn: true, rowOptIn: true }),
    ).toBe('none');
    expect(
      importedMarketingConsent({ brandConfirmed: false, hasOptInColumn: false, rowOptIn: null }),
    ).toBe('none');
  });

  it('with confirmation, grants only rows that say yes', () => {
    expect(
      importedMarketingConsent({ brandConfirmed: true, hasOptInColumn: true, rowOptIn: true }),
    ).toBe('grant');
    expect(
      importedMarketingConsent({ brandConfirmed: true, hasOptInColumn: true, rowOptIn: null }),
    ).toBe('none');
    expect(
      importedMarketingConsent({ brandConfirmed: true, hasOptInColumn: false, rowOptIn: null }),
    ).toBe('grant');
  });

  it('keeps an explicit no as an opt-out, confirmed or not', () => {
    expect(
      importedMarketingConsent({ brandConfirmed: true, hasOptInColumn: true, rowOptIn: false }),
    ).toBe('withdraw');
    expect(
      importedMarketingConsent({ brandConfirmed: false, hasOptInColumn: true, rowOptIn: false }),
    ).toBe('withdraw');
  });

  it('export columns stay unique', () => {
    expect(new Set(EXPORT_COLUMNS).size).toBe(EXPORT_COLUMNS.length);
  });
});

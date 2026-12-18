import { describe, expect, it } from 'vitest';
import { failureInfo, skipInfo } from './delivery';

describe('delivery reasons', () => {
  it('explains skips and failures in plain English with a fix', () => {
    expect(skipInfo('frequency_cap')).toMatchObject({ label: 'Message limit reached' });
    expect(skipInfo('no_consent').fix).toMatch(/consent/);
    expect(failureInfo('131026').label).toBe('Not on WhatsApp');
    expect(failureInfo('invalid_recipient').label).toBe('Not on WhatsApp');
    expect(failureInfo('outcome_unknown').fix).toMatch(/not retried/);
  });

  it('falls back to a readable label for codes it does not know', () => {
    expect(skipInfo('some_new_reason')).toEqual({ label: 'Some new reason', fix: '' });
    expect(failureInfo('999999').label).toBe('WhatsApp error 999999');
    expect(failureInfo(null).label).toBe('Unknown error');
    expect(failureInfo('weird_thing')).toEqual({ label: 'Weird thing', fix: '' });
  });
});

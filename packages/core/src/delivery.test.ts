import { describe, expect, it } from 'vitest';
import { quietMinutes, sendingRuleProblems } from './campaigns';
import { failureInfo, skipInfo } from './delivery';

describe('delivery reasons', () => {
  it('explains skips and failures in plain English with a fix', () => {
    expect(skipInfo('frequency_cap')).toMatchObject({ label: 'Message limit reached' });
    expect(skipInfo('no_consent+sms').label).toBe('No consent · SMS sent instead');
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

describe('sending rules', () => {
  const ok = { quiet: { start: '21:00', end: '09:00' }, dailyCap: 2, weeklyCap: 5 };
  it('accepts the defaults and narrower quiet hours', () => {
    expect(sendingRuleProblems(ok)).toEqual([]);
    expect(sendingRuleProblems({ ...ok, quiet: { start: '22:00', end: '06:00' } })).toEqual([]);
    expect(quietMinutes({ start: '22:00', end: '06:00' })).toBe(480);
  });
  it('keeps quiet hours between 8 and 16 hours and limits sensible', () => {
    expect(sendingRuleProblems({ ...ok, quiet: { start: '23:00', end: '06:00' } })).toEqual([
      'Quiet hours must last at least 8 hours.',
    ]);
    expect(sendingRuleProblems({ ...ok, quiet: { start: '00:00', end: '00:00' } })).toHaveLength(1);
    expect(sendingRuleProblems({ ...ok, quiet: { start: '18:00', end: '11:00' } })[0]).toMatch(
      /at most 16/,
    );
    expect(sendingRuleProblems({ ...ok, quiet: { start: '9pm', end: '09:00' } })[0]).toMatch(
      /Choose/,
    );
    expect(sendingRuleProblems({ ...ok, dailyCap: 0 })[0]).toMatch(/daily limit/);
    expect(sendingRuleProblems({ ...ok, dailyCap: 3, weeklyCap: 2 })).toEqual([
      'The weekly limit cannot be lower than the daily limit.',
    ]);
    expect(sendingRuleProblems({ ...ok, weeklyCap: 2.5 })[0]).toMatch(/weekly limit must/);
  });
});

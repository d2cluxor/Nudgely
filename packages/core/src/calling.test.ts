import { describe, expect, it } from 'vitest';
import {
  CALL_STATUS_LABELS,
  DEFAULT_CALLING_SETTINGS,
  callCostInr,
  callErrorText,
  formatCallDuration,
  normaliseSdp,
  parseCallingSettings,
  toMetaCallingSettings,
  validateCallingSettings,
  validateSdp,
  type CallingSettings,
} from './calling';

const now = new Date('2026-12-26T06:00:00Z');
const withHours = (h: Partial<CallingSettings['hours']>): CallingSettings => ({
  ...DEFAULT_CALLING_SETTINGS,
  hours: { ...DEFAULT_CALLING_SETTINGS.hours, ...h },
});

describe('calling settings', () => {
  it('has sensible defaults that pass validation', () => {
    expect(DEFAULT_CALLING_SETTINGS.enabled).toBe(false);
    expect(DEFAULT_CALLING_SETTINGS.callButtonCountries).toEqual(['IN']);
    expect(DEFAULT_CALLING_SETTINGS.hours.weekly).toHaveLength(6);
    expect(validateCallingSettings(DEFAULT_CALLING_SETTINGS, now)).toEqual(
      DEFAULT_CALLING_SETTINGS,
    );
    expect(CALL_STATUS_LABELS.answered).toBe('In call');
    expect(CALL_STATUS_LABELS.rejected).toBe('Declined');
  });

  it('normalises times, days, countries and holidays', () => {
    const s = validateCallingSettings(
      {
        ...withHours({
          enabled: true,
          weekly: [
            { day: 'tuesday' as 'TUESDAY', open: '9:30', close: '13:00' },
            { day: 'MONDAY', open: '1000', close: '1900' },
            { day: 'MONDAY', open: '10:00', close: '19:00' },
            { day: 'TUESDAY', open: '1400', close: '1800' },
          ],
          holidays: [
            { date: '2027-01-26', start: '0000', end: '2359' },
            { date: '2027-01-26', start: '00:00', end: '23:59' },
            { date: '2026-12-01', start: '0000', end: '2359' },
          ],
        }),
        callButtonCountries: ['in', 'IN', ' ae '],
      },
      now,
    );
    expect(s.hours.weekly).toEqual([
      { day: 'MONDAY', open: '1000', close: '1900' },
      { day: 'TUESDAY', open: '0930', close: '1300' },
      { day: 'TUESDAY', open: '1400', close: '1800' },
    ]);
    // The past holiday is dropped, the duplicate merged.
    expect(s.hours.holidays).toEqual([{ date: '2027-01-26', start: '0000', end: '2359' }]);
    expect(s.callButtonCountries).toEqual(['IN', 'AE']);
  });

  it('rejects settings Meta would refuse, in plain words', () => {
    const bad = (s: CallingSettings) => () => validateCallingSettings(s, now);
    expect(bad(withHours({ weekly: [{ day: 'MONDAY', open: '1900', close: '1000' }] }))).toThrow(
      'On Monday the closing time must be after the opening time.',
    );
    expect(bad(withHours({ weekly: [{ day: 'MONDAY', open: '25:00', close: '2600' }] }))).toThrow(
      /like 10:00/,
    );
    expect(
      bad(
        withHours({
          weekly: [
            { day: 'MONDAY', open: '1000', close: '1400' },
            { day: 'MONDAY', open: '1300', close: '1800' },
          ],
        }),
      ),
    ).toThrow('The opening times on Monday overlap.');
    expect(
      bad(
        withHours({
          weekly: ['0800', '1000', '1200'].map((o) => ({
            day: 'FRIDAY' as const,
            open: o,
            close: `${Number(o.slice(0, 2)) + 1}00`.padStart(4, '0'),
          })),
        }),
      ),
    ).toThrow('Friday can have at most 2 opening times.');
    expect(bad(withHours({ enabled: true, weekly: [] }))).toThrow(/at least one day/);
    expect(bad(withHours({ timezone: 'Mars/Olympus' }))).toThrow(/time zone/);
    expect(
      bad(withHours({ holidays: [{ date: '2027-02-30', start: '0000', end: '2359' }] })),
    ).toThrow(/holiday date/);
    expect(
      bad(
        withHours({
          holidays: Array.from({ length: 21 }, (_, i) => ({
            date: `2027-03-${String(i + 1).padStart(2, '0')}`,
            start: '0000',
            end: '2359',
          })),
        }),
      ),
    ).toThrow('You can add at most 20 holidays.');
    expect(bad({ ...DEFAULT_CALLING_SETTINGS, callButtonCountries: ['India'] })).toThrow(
      /two letters/,
    );
  });

  it('builds the full Meta settings body', () => {
    const s = validateCallingSettings(
      {
        ...withHours({
          enabled: true,
          weekly: [{ day: 'MONDAY', open: '1000', close: '1900' }],
          holidays: [{ date: '2027-01-26', start: '0000', end: '2359' }],
        }),
        enabled: true,
        callButtonVisible: false,
        callButtonCountries: [],
      },
      now,
    );
    expect(toMetaCallingSettings(s)).toEqual({
      calling: {
        status: 'ENABLED',
        call_icon_visibility: 'DISABLE_ALL',
        call_icons: { restrict_to_user_countries: [] },
        call_hours: {
          status: 'ENABLED',
          timezone_id: 'Asia/Kolkata',
          weekly_operating_hours: [
            { day_of_week: 'MONDAY', open_time: '1000', close_time: '1900' },
          ],
          holiday_schedule: [{ date: '2027-01-26', start_time: '0000', end_time: '2359' }],
        },
        callback_permission_status: 'ENABLED',
        sip: { status: 'DISABLED' },
      },
    });
    const off = toMetaCallingSettings(withHours({ weekly: [] }));
    expect(off.calling.status).toBe('DISABLED');
    // Meta needs weekly hours even when hours are off.
    expect(
      (off.calling.call_hours as { weekly_operating_hours: unknown[] }).weekly_operating_hours,
    ).toHaveLength(6);
  });

  it('reads stored settings back without throwing', () => {
    expect(parseCallingSettings(null)).toEqual(DEFAULT_CALLING_SETTINGS);
    expect(parseCallingSettings({ enabled: true }).enabled).toBe(true);
    expect(parseCallingSettings({ hours: { timezone: 'Nope/Nope' } })).toEqual(
      DEFAULT_CALLING_SETTINGS,
    );
    // Past holidays are kept when reading.
    expect(
      parseCallingSettings({
        hours: { holidays: [{ date: '2020-01-01', start: '0000', end: '2359' }] },
      }).hours.holidays,
    ).toHaveLength(1);
  });
});

describe('call pricing and duration', () => {
  it('bills 6-second pulses at the India rate', () => {
    expect(callCostInr(0)).toBe(0);
    expect(callCostInr(-5)).toBe(0);
    expect(callCostInr(56)).toBe(Math.round(1 * 0.3885 * 10_000) / 10_000); // 10 pulses = 1 min
    expect(callCostInr(60)).toBe(0.3885);
    expect(callCostInr(61)).toBe(Math.round(1.1 * 0.3885 * 10_000) / 10_000);
    expect(callCostInr(600)).toBe(3.885);
  });

  it('prices a call crossing into a cheaper tier wholly at the cheaper rate', () => {
    expect(callCostInr(600, 49_995)).toBe(Math.round(10 * 0.2785 * 10_000) / 10_000);
    expect(callCostInr(60, 6_000_000)).toBe(0.0586);
  });

  it('formats durations', () => {
    expect(formatCallDuration(42)).toBe('0:42');
    expect(formatCallDuration(725)).toBe('12:05');
    expect(formatCallDuration(3723)).toBe('1:02:03');
    expect(formatCallDuration(Number.NaN)).toBe('0:00');
  });
});

describe('SDP', () => {
  const sdp = [
    'v=0',
    'o=- 1 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=fingerprint:sha-256 AB:CD',
    'a=setup:actpass',
  ].join('\n');

  it('normalises line endings', () => {
    const n = normaliseSdp(`${sdp}\n\n`);
    expect(n.endsWith('a=setup:actpass\r\n')).toBe(true);
    expect(n.includes('\r\n\r\n')).toBe(false);
    expect(n.split('\r\n')).toHaveLength(8);
    expect(normaliseSdp('')).toBe('');
  });

  it('reports what is missing', () => {
    expect(validateSdp(sdp, 'offer')).toEqual([]);
    expect(validateSdp('', 'answer')).toEqual(['The call answer is empty.']);
    expect(validateSdp('o=x\r\nm=video 9', 'answer')).toEqual([
      'The call answer does not start with v=0.',
      'The call answer has no audio (m=audio).',
      'The call answer has no security fingerprint (a=fingerprint).',
    ]);
    expect(validateSdp(`${sdp}\n${'a=x\n'.repeat(5000)}`, 'offer')).toContain(
      'The call offer is too long.',
    );
  });
});

describe('call errors', () => {
  it('maps Meta codes to plain English', () => {
    expect(callErrorText(138006)).toMatch(/not allowed calls/);
    expect(callErrorText('138015')).toMatch(/2,000/);
    expect(callErrorText(138018)).toMatch(/webhook/);
    expect(callErrorText(999)).toBe('The call could not be completed. Please try again.');
    expect(callErrorText(null, 'Oops')).toBe('Oops');
  });
});

import { describe, expect, it } from 'vitest';
import {
  describeRecurrence,
  nextOccurrence,
  pickAbWinner,
  recurrenceToRule,
  ruleToRecurrence,
  validateDripSteps,
  validateRecurrence,
  zonedInstant,
  type Recurrence,
} from './campaign-plans';

const base: Recurrence = { freq: 'daily', time: '10:00', days: [], monthDay: 1, until: null };
const T = '00000000-0000-4000-8000-000000000001';

describe('recurrence', () => {
  it('round-trips through an RRULE', () => {
    const w = validateRecurrence({
      ...base,
      freq: 'weekly',
      days: [4, 1, 1],
      time: '18:30',
      until: '2027-01-31',
    });
    expect(w.days).toEqual([1, 4]);
    const rule = recurrenceToRule(w);
    expect(rule).toBe('FREQ=WEEKLY;BYDAY=MO,TH;BYHOUR=18;BYMINUTE=30;UNTIL=20270131');
    expect(ruleToRecurrence(rule)).toEqual(w);
    expect(ruleToRecurrence('FREQ=YEARLY;BYHOUR=1;BYMINUTE=0')).toBeNull();
    expect(ruleToRecurrence(null)).toBeNull();
  });
  it('refuses incomplete schedules', () => {
    expect(() => validateRecurrence({ ...base, freq: 'weekly' })).toThrow('day of the week');
    expect(() => validateRecurrence({ ...base, freq: 'monthly', monthDay: 31 })).toThrow('1 to 28');
    expect(() => validateRecurrence({ ...base, time: '25:00' })).toThrow('time of day');
    expect(() => validateRecurrence({ ...base, until: '2026-02-30' })).toThrow('real date');
    expect(() => validateRecurrence({ ...base, until: '2026-01-01' }, '2026-12-25')).toThrow(
      'past',
    );
  });
  it('finds the next send in the workspace time zone', () => {
    // 10:00 India is 04:30 UTC.
    expect(
      nextOccurrence(base, new Date('2026-12-25T04:00:00Z'), 'Asia/Kolkata')!.toISOString(),
    ).toBe('2026-12-25T04:30:00.000Z');
    expect(
      nextOccurrence(base, new Date('2026-12-25T04:30:00Z'), 'Asia/Kolkata')!.toISOString(),
    ).toBe('2026-12-26T04:30:00.000Z');
    // Friday 25 Dec 2026 → next Monday or Thursday is Monday 28th.
    const weekly = { ...base, freq: 'weekly' as const, days: [1, 4] };
    expect(
      nextOccurrence(weekly, new Date('2026-12-25T12:00:00Z'), 'Asia/Kolkata')!.toISOString(),
    ).toBe('2026-12-28T04:30:00.000Z');
    const monthly = { ...base, freq: 'monthly' as const, monthDay: 1 };
    expect(
      nextOccurrence(monthly, new Date('2026-12-25T12:00:00Z'), 'Asia/Kolkata')!.toISOString(),
    ).toBe('2027-01-01T04:30:00.000Z');
    expect(
      nextOccurrence(
        { ...base, until: '2026-12-25' },
        new Date('2026-12-25T05:00:00Z'),
        'Asia/Kolkata',
      ),
    ).toBeNull();
    // Daylight saving: 10:00 in New York is 15:00 UTC in winter, 14:00 in summer.
    expect(zonedInstant(2027, 1, 10, 10, 0, 'America/New_York').toISOString()).toBe(
      '2027-01-10T15:00:00.000Z',
    );
    expect(zonedInstant(2027, 7, 10, 10, 0, 'America/New_York').toISOString()).toBe(
      '2027-07-10T14:00:00.000Z',
    );
    expect(zonedInstant(2027, 7, 10, 10, 0, 'Bad/Zone').toISOString()).toBe(
      '2027-07-10T04:30:00.000Z',
    );
  });
  it('describes the schedule in plain words', () => {
    expect(describeRecurrence(base)).toBe('Every day at 10:00');
    expect(describeRecurrence({ ...base, freq: 'weekly', days: [1, 3, 5] })).toBe(
      'Every Monday, Wednesday and Friday at 10:00',
    );
    expect(describeRecurrence({ ...base, freq: 'monthly', monthDay: 5, until: '2027-03-31' })).toBe(
      'On day 5 of every month at 10:00, until 31 Mar 2027',
    );
  });
});

describe('A/B winner', () => {
  const s = (sent: number, read: number, clicked = 0, ordered = 0) => ({
    sent,
    read,
    clicked,
    ordered,
  });
  it('compares rates, not counts', () => {
    expect(pickAbWinner(s(100, 50), s(50, 30), 'read')).toBe('b');
    expect(pickAbWinner(s(100, 50, 10), s(100, 40, 12), 'clicked')).toBe('b');
  });
  it('breaks ties on read rate, then keeps A', () => {
    expect(pickAbWinner(s(100, 40, 5), s(100, 60, 5), 'clicked')).toBe('b');
    expect(pickAbWinner(s(100, 40), s(100, 40), 'read')).toBe('a');
    expect(pickAbWinner(s(10, 1), s(0, 0), 'read')).toBe('a');
    expect(pickAbWinner(s(0, 0), s(10, 1), 'read')).toBe('b');
  });
});

describe('drip steps', () => {
  it('needs increasing delays, a template and a rule', () => {
    expect(
      validateDripSteps([
        { delayDays: 2, templateId: T, rule: 'not_read' },
        { delayDays: 5, templateId: T, rule: 'all' },
      ]),
    ).toHaveLength(2);
    expect(() =>
      validateDripSteps([
        { delayDays: 3, templateId: T, rule: 'all' },
        { delayDays: 3, templateId: T, rule: 'all' },
      ]),
    ).toThrow('later');
    expect(() => validateDripSteps([{ delayDays: 0, templateId: T, rule: 'all' }])).toThrow(
      '1 to 30',
    );
    expect(() => validateDripSteps([{ delayDays: 1, templateId: 'x', rule: 'all' }])).toThrow(
      'template',
    );
    expect(() =>
      validateDripSteps(
        Array.from({ length: 4 }, (_, i) => ({
          delayDays: i + 1,
          templateId: T,
          rule: 'all' as const,
        })),
      ),
    ).toThrow('up to 3');
  });
});

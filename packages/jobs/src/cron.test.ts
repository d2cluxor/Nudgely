import { describe, expect, it } from 'vitest';
import { IST_OFFSET_MINUTES, nextSlot, parseCron, previousSlot } from './cron';

describe('cron', () => {
  it('parses fields', () => {
    const c = parseCron('*/15 9-17 * * 1-5');
    expect([...c.minutes]).toEqual([0, 15, 30, 45]);
    expect([...c.hours]).toHaveLength(9);
    expect([...c.weekdays]).toEqual([1, 2, 3, 4, 5]);
    expect([...parseCron('0 0 * * 7').weekdays]).toEqual([0]);
    expect(() => parseCron('60 * * * *')).toThrow(/out of range/);
    expect(() => parseCron('* * *')).toThrow(/5 fields/);
    expect(() => parseCron('a * * * *')).toThrow(/bad minute/);
  });

  it('finds slots in IST', () => {
    const nightly = parseCron('30 2 * * *'); // 02:30 IST = 21:00 UTC the day before
    const now = new Date('2026-12-16T10:00:00Z'); // 15:30 IST
    expect(previousSlot(nightly, now, IST_OFFSET_MINUTES)?.toISOString()).toBe(
      '2026-12-15T21:00:00.000Z',
    );
    expect(nextSlot(nightly, now, IST_OFFSET_MINUTES)?.toISOString()).toBe(
      '2026-12-16T21:00:00.000Z',
    );
    const every5 = parseCron('*/5 * * * *');
    expect(previousSlot(every5, new Date('2026-12-16T10:07:59Z'))?.toISOString()).toBe(
      '2026-12-16T10:05:00.000Z',
    );
    expect(previousSlot(every5, new Date('2026-12-16T10:05:00Z'))?.toISOString()).toBe(
      '2026-12-16T10:05:00.000Z',
    );
  });

  it('ORs day-of-month and day-of-week when both are set', () => {
    const c = parseCron('0 0 1 * 1'); // 1st of month or any Monday
    expect(nextSlot(c, new Date('2026-12-16T00:00:00Z'))?.toISOString()).toBe(
      '2026-12-21T00:00:00.000Z',
    ); // Monday
    expect(nextSlot(c, new Date('2026-12-28T00:00:00Z'))?.toISOString()).toBe(
      '2027-01-01T00:00:00.000Z',
    );
  });
});

import { describe, expect, it } from 'vitest';
import {
  formatClock,
  formatDayLabel,
  formatInr,
  formatListTime,
  groupIndian,
  initials,
  sameDay,
  statusTicks,
  windowLeft,
} from './format';

const now = new Date(2026, 11, 27, 18, 0); // Sun 27 Dec 2026, 6 pm local

describe('formatClock', () => {
  it('uses a 12-hour clock with am/pm', () => {
    expect(formatClock(new Date(2026, 0, 1, 14, 15))).toBe('2:15 pm');
    expect(formatClock(new Date(2026, 0, 1, 0, 5))).toBe('12:05 am');
    expect(formatClock(new Date(2026, 0, 1, 12, 0))).toBe('12:00 pm');
    expect(formatClock(new Date(2026, 0, 1, 9, 30))).toBe('9:30 am');
  });
});

describe('formatListTime', () => {
  it('shows the time today', () => {
    expect(formatListTime(new Date(2026, 11, 27, 14, 15), now)).toBe('2:15 pm');
  });
  it('shows Yesterday', () => {
    expect(formatListTime(new Date(2026, 11, 26, 23, 59), now)).toBe('Yesterday');
  });
  it('shows the weekday within a week', () => {
    expect(formatListTime(new Date(2026, 11, 22, 10, 0), now)).toBe('Tue');
  });
  it('shows a date when older', () => {
    expect(formatListTime(new Date(2026, 2, 12), now)).toBe('12 Mar');
    expect(formatListTime(new Date(2025, 2, 12), now)).toBe('12 Mar 2025');
  });
  it('accepts ISO strings and ignores bad input', () => {
    expect(formatListTime(new Date(2026, 11, 27, 9, 0).toISOString(), now)).toBe('9:00 am');
    expect(formatListTime('nope', now)).toBe('');
  });
});

describe('formatDayLabel / sameDay', () => {
  it('labels days', () => {
    expect(formatDayLabel(new Date(2026, 11, 27, 1), now)).toBe('Today');
    expect(formatDayLabel(new Date(2026, 11, 26, 1), now)).toBe('Yesterday');
    expect(formatDayLabel(new Date(2026, 11, 21, 1), now)).toBe('Mon, 21 Dec');
    expect(formatDayLabel(new Date(2026, 10, 2), now)).toBe('2 Nov');
  });
  it('compares days', () => {
    expect(sameDay(new Date(2026, 1, 1, 0, 1), new Date(2026, 1, 1, 23, 59))).toBe(true);
    expect(sameDay(new Date(2026, 1, 1), new Date(2026, 1, 2))).toBe(false);
  });
});

describe('money', () => {
  it('groups digits the Indian way', () => {
    expect(groupIndian(0)).toBe('0');
    expect(groupIndian(999)).toBe('999');
    expect(groupIndian(1000)).toBe('1,000');
    expect(groupIndian(123456)).toBe('1,23,456');
    expect(groupIndian(12345678)).toBe('1,23,45,678');
    expect(formatInr(4999.6)).toBe('₹5,000');
  });
});

describe('windowLeft', () => {
  it('shows hours or minutes left', () => {
    expect(windowLeft(new Date(now.getTime() + 5 * 3600_000 + 60_000).toISOString(), now)).toBe(
      '5 h left',
    );
    expect(windowLeft(new Date(now.getTime() + 40 * 60_000).toISOString(), now)).toBe(
      '40 min left',
    );
    expect(windowLeft(new Date(now.getTime() - 1).toISOString(), now)).toBeNull();
    expect(windowLeft(null, now)).toBeNull();
  });
});

describe('initials and ticks', () => {
  it('makes initials', () => {
    expect(initials('Priya Sharma')).toBe('PS');
    expect(initials('anil')).toBe('A');
    expect(initials(null)).toBe('#');
    expect(initials('+91 98')).toBe('#');
  });
  it('maps statuses', () => {
    expect(statusTicks('read')).toEqual({ text: '✓✓', tone: 'blue' });
    expect(statusTicks('delivered').tone).toBe('grey');
    expect(statusTicks('sent').text).toBe('✓');
    expect(statusTicks('failed').tone).toBe('red');
  });
});

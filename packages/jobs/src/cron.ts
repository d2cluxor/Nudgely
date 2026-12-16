/**
 * Minimal 5-field cron (minute hour day-of-month month day-of-week) with a fixed UTC offset.
 * Fixed offsets are enough here: schedules run in IST (UTC+05:30), which has no daylight saving.
 * Supports `*`, numbers, `a-b`, lists and `/step`. Day-of-month and day-of-week combine with OR
 * when both are restricted, as in standard cron.
 */
export interface Cron {
  expr: string;
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  domAny: boolean;
  dowAny: boolean;
}

const RANGES: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
];

function field(src: string, [lo, hi]: [number, number], name: string): Set<number> {
  const out = new Set<number>();
  for (const part of src.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`cron: bad ${name} "${part}"`);
    const step = m[4] ? Number(m[4]) : 1;
    let a = lo;
    let b = hi;
    if (m[1] !== '*') {
      a = Number(m[2]);
      b = m[3] !== undefined ? Number(m[3]) : m[4] ? hi : a;
    }
    if (name === 'weekday' && b === 7) b = 6; // allow 7 for Sunday in ranges ending at 7
    if (a < lo || b > hi || a > b || step < 1)
      throw new Error(`cron: ${name} "${part}" out of range`);
    for (let v = a; v <= b; v += step) out.add(v);
    if (name === 'weekday' && m[2] === '7' && !m[3]) out.add(0);
  }
  return out;
}

export function parseCron(expr: string): Cron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron: expected 5 fields in "${expr}"`);
  const names = ['minute', 'hour', 'day', 'month', 'weekday'];
  const [minutes, hours, days, months, weekdays] = parts.map((p, i) =>
    field(p === '7' && i === 4 ? '0' : p, RANGES[i]!, names[i]!),
  ) as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  return {
    expr,
    minutes,
    hours,
    days,
    months,
    weekdays,
    domAny: parts[2] === '*',
    dowAny: parts[4] === '*',
  };
}

function matches(c: Cron, local: Date): boolean {
  if (
    !c.minutes.has(local.getUTCMinutes()) ||
    !c.hours.has(local.getUTCHours()) ||
    !c.months.has(local.getUTCMonth() + 1)
  )
    return false;
  const dom = c.days.has(local.getUTCDate());
  const dow = c.weekdays.has(local.getUTCDay());
  if (c.domAny && c.dowAny) return true;
  if (c.domAny) return dow;
  if (c.dowAny) return dom;
  return dom || dow;
}

const MIN = 60_000;
const LIMIT = 366 * 24 * 60;

/** The latest slot at or before `now`, or null if none within a year. */
export function previousSlot(c: Cron, now: Date, offsetMinutes = 0): Date | null {
  let t = Math.floor(now.getTime() / MIN) * MIN;
  for (let i = 0; i < LIMIT; i++, t -= MIN)
    if (matches(c, new Date(t + offsetMinutes * MIN))) return new Date(t);
  return null;
}

/** The first slot strictly after `now`, or null if none within a year. */
export function nextSlot(c: Cron, now: Date, offsetMinutes = 0): Date | null {
  let t = Math.floor(now.getTime() / MIN) * MIN + MIN;
  for (let i = 0; i < LIMIT; i++, t += MIN)
    if (matches(c, new Date(t + offsetMinutes * MIN))) return new Date(t);
  return null;
}

export const IST_OFFSET_MINUTES = 330;

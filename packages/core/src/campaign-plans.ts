/**
 * B7: campaign plans beyond a single send — recurring schedules, A/B tests and drip
 * follow-ups. Pure helpers; the database layer stores and runs them.
 */

// ---------------------------------------------------------------------------
// Recurring schedules (stored as a small subset of RFC 5545 RRULE)
// ---------------------------------------------------------------------------
export const RECURRENCE_FREQS = ['daily', 'weekly', 'monthly'] as const;
export type RecurrenceFreq = (typeof RECURRENCE_FREQS)[number];

export interface Recurrence {
  freq: RecurrenceFreq;
  /** Local time of day, HH:MM (24 h), in the workspace time zone. */
  time: string;
  /** Weekly: days of the week, 0 = Sunday … 6 = Saturday. */
  days: number[];
  /** Monthly: day of the month, 1–28 (every month has it). */
  monthDay: number;
  /** Last local date to send on (YYYY-MM-DD), or null to repeat until stopped. */
  until: string | null;
}

const BYDAY = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export class RecurrenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecurrenceError';
  }
}

/** Checks a recurrence from a form; returns it tidied (days sorted, unused fields reset). */
export function validateRecurrence(r: Recurrence, today?: string): Recurrence {
  if (!(RECURRENCE_FREQS as readonly string[]).includes(r.freq))
    throw new RecurrenceError('Choose how often it repeats.');
  if (!TIME_RE.test(r.time)) throw new RecurrenceError('Pick a time of day, like 10:00.');
  const days = [...new Set(r.days)]
    .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    .sort((a, b) => a - b);
  if (r.freq === 'weekly' && !days.length)
    throw new RecurrenceError('Pick at least one day of the week.');
  if (
    r.freq === 'monthly' &&
    !(Number.isInteger(r.monthDay) && r.monthDay >= 1 && r.monthDay <= 28)
  )
    throw new RecurrenceError('Pick a day of the month from 1 to 28.');
  let until: string | null = null;
  if (r.until) {
    const m = DATE_RE.exec(r.until);
    const d = m ? new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!)) : null;
    if (!d || d.toISOString().slice(0, 10) !== r.until)
      throw new RecurrenceError('The end date is not a real date.');
    if (today && r.until < today) throw new RecurrenceError('The end date is in the past.');
    until = r.until;
  }
  return {
    freq: r.freq,
    time: r.time,
    days: r.freq === 'weekly' ? days : [],
    monthDay: r.freq === 'monthly' ? r.monthDay : 1,
    until,
  };
}

export function recurrenceToRule(r: Recurrence): string {
  const [h, mi] = r.time.split(':').map(Number);
  const parts = [`FREQ=${r.freq.toUpperCase()}`];
  if (r.freq === 'weekly') parts.push(`BYDAY=${r.days.map((d) => BYDAY[d]).join(',')}`);
  if (r.freq === 'monthly') parts.push(`BYMONTHDAY=${r.monthDay}`);
  parts.push(`BYHOUR=${h}`, `BYMINUTE=${mi}`);
  if (r.until) parts.push(`UNTIL=${r.until.replace(/-/g, '')}`);
  return parts.join(';');
}

/** Reads a rule written by recurrenceToRule; null for anything else. */
export function ruleToRecurrence(rule: string | null | undefined): Recurrence | null {
  if (!rule) return null;
  const kv = new Map<string, string>();
  for (const p of rule.split(';')) {
    const [k, v] = p.split('=');
    if (k && v !== undefined) kv.set(k.toUpperCase(), v.toUpperCase());
  }
  const freq = kv.get('FREQ')?.toLowerCase();
  if (!freq || !(RECURRENCE_FREQS as readonly string[]).includes(freq)) return null;
  const h = Number(kv.get('BYHOUR'));
  const mi = Number(kv.get('BYMINUTE'));
  if (!(Number.isInteger(h) && h >= 0 && h < 24 && Number.isInteger(mi) && mi >= 0 && mi < 60))
    return null;
  const days = (kv.get('BYDAY') ?? '')
    .split(',')
    .map((d) => BYDAY.indexOf(d as (typeof BYDAY)[number]))
    .filter((d) => d >= 0);
  const u = kv.get('UNTIL');
  const until =
    u && /^\d{8}$/.test(u) ? `${u.slice(0, 4)}-${u.slice(4, 6)}-${u.slice(6, 8)}` : null;
  try {
    return validateRecurrence({
      freq: freq as RecurrenceFreq,
      time: `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`,
      days,
      monthDay: Number(kv.get('BYMONTHDAY') ?? 1),
      until,
    });
  } catch {
    return null;
  }
}

function zoneOffsetMs(at: number, timeZone: string): number {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!);
  return asUtc - Math.floor(at / 1000) * 1000;
}

function safeZone(timeZone: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return timeZone;
  } catch {
    return 'Asia/Kolkata';
  }
}

/** The instant a local wall-clock time happens in a time zone. */
export function zonedInstant(
  y: number,
  m: number,
  d: number,
  h: number,
  mi: number,
  timeZone: string,
): Date {
  const tz = safeZone(timeZone);
  const guess = Date.UTC(y, m - 1, d, h, mi);
  let t = guess - zoneOffsetMs(guess, tz);
  t = guess - zoneOffsetMs(t, tz); // second pass settles daylight-saving edges
  return new Date(t);
}

/** The first send strictly after `after`, or null when the schedule has ended. */
export function nextOccurrence(r: Recurrence, after: Date, timeZone: string): Date | null {
  const tz = safeZone(timeZone);
  const [h, mi] = r.time.split(':').map(Number) as [number, number];
  const local = new Date(after.getTime() + zoneOffsetMs(after.getTime(), tz));
  for (let i = 0; i <= 62; i++) {
    const day = new Date(
      Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + i),
    );
    const iso = day.toISOString().slice(0, 10);
    if (r.until && iso > r.until) return null;
    const ok =
      r.freq === 'daily' ||
      (r.freq === 'weekly' && r.days.includes(day.getUTCDay())) ||
      (r.freq === 'monthly' && day.getUTCDate() === r.monthDay);
    if (!ok) continue;
    const at = zonedInstant(
      day.getUTCFullYear(),
      day.getUTCMonth() + 1,
      day.getUTCDate(),
      h,
      mi,
      tz,
    );
    if (at.getTime() > after.getTime()) return at;
  }
  return null;
}

function listJoin(xs: string[]): string {
  return xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`;
}

/** "Every Monday and Thursday at 10:00, until 31 Jan 2027". */
export function describeRecurrence(r: Recurrence): string {
  const when =
    r.freq === 'daily'
      ? 'Every day'
      : r.freq === 'weekly'
        ? r.days.length === 7
          ? 'Every day'
          : `Every ${listJoin(r.days.map((d) => DAY_NAMES[d]!))}`
        : `On day ${r.monthDay} of every month`;
  let s = `${when} at ${r.time}`;
  if (r.until) {
    const [y, m, d] = r.until.split('-').map(Number) as [number, number, number];
    s += `, until ${new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, d)))}`;
  }
  return s;
}

// ---------------------------------------------------------------------------
// A/B tests
// ---------------------------------------------------------------------------
export const AB_METRICS = ['read', 'clicked', 'ordered'] as const;
export type AbMetric = (typeof AB_METRICS)[number];
export const AB_METRIC_LABELS: Record<AbMetric, string> = {
  read: 'More people read it',
  clicked: 'More people tapped the link',
  ordered: 'More people ordered',
};
/** Share of the audience in the test; 100 splits everyone evenly with no winner step. */
export const AB_TEST_PERCENTS = [10, 20, 30, 50, 100] as const;
export const AB_WAIT_HOURS = [1, 2, 4, 8, 12, 24, 48] as const;
export const AB_DEFAULTS = { percent: 20, metric: 'read' as AbMetric, waitHours: 4 };

export interface AbVariantStats {
  sent: number;
  read: number;
  clicked: number;
  ordered: number;
}

export const abRate = (s: AbVariantStats, metric: AbMetric): number =>
  s.sent ? s[metric] / s.sent : 0;

/**
 * The winner on the chosen metric. A tie goes to the higher read rate, then to A (the
 * original). A variant that reached nobody cannot win.
 */
export function pickAbWinner(a: AbVariantStats, b: AbVariantStats, metric: AbMetric): 'a' | 'b' {
  if (!b.sent) return 'a';
  if (!a.sent) return 'b';
  const d = abRate(b, metric) - abRate(a, metric);
  if (Math.abs(d) > 1e-9) return d > 0 ? 'b' : 'a';
  if (metric !== 'read') {
    const r = abRate(b, 'read') - abRate(a, 'read');
    if (Math.abs(r) > 1e-9) return r > 0 ? 'b' : 'a';
  }
  return 'a';
}

// ---------------------------------------------------------------------------
// Drip follow-ups: more messages to the same recipients, days later
// ---------------------------------------------------------------------------
export const DRIP_RULES = ['all', 'not_read', 'not_clicked', 'not_ordered'] as const;
export type DripRule = (typeof DRIP_RULES)[number];
export const DRIP_RULE_LABELS: Record<DripRule, string> = {
  all: 'Everyone who got the first message',
  not_read: 'Only those who did not read it',
  not_clicked: 'Only those who did not tap the link',
  not_ordered: 'Only those who have not ordered since',
};
export const MAX_DRIP_STEPS = 3;
export const DRIP_DELAY_RANGE = [1, 30] as const;

export interface DripStep {
  delayDays: number;
  templateId: string;
  rule: DripRule;
}

/** Checks the follow-up steps from a form: at most 3, delays 1–30 days and increasing. */
export function validateDripSteps(steps: DripStep[]): DripStep[] {
  if (steps.length > MAX_DRIP_STEPS)
    throw new RecurrenceError(`Add up to ${MAX_DRIP_STEPS} follow-up messages.`);
  let last = 0;
  return steps.map((s, i) => {
    if (
      !Number.isInteger(s.delayDays) ||
      s.delayDays < DRIP_DELAY_RANGE[0] ||
      s.delayDays > DRIP_DELAY_RANGE[1]
    )
      throw new RecurrenceError(
        `Follow-up ${i + 1}: send it 1 to 30 days after the first message.`,
      );
    if (s.delayDays <= last)
      throw new RecurrenceError(`Follow-up ${i + 1} must come later than the one before it.`);
    if (!/^[0-9a-f-]{36}$/i.test(s.templateId))
      throw new RecurrenceError(`Follow-up ${i + 1}: choose a template.`);
    if (!(DRIP_RULES as readonly string[]).includes(s.rule))
      throw new RecurrenceError(`Follow-up ${i + 1}: choose who gets it.`);
    last = s.delayDays;
    return { delayDays: s.delayDays, templateId: s.templateId, rule: s.rule };
  });
}

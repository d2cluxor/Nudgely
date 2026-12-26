/**
 * WhatsApp Business Calling (BUILD-PLAN C8): settings, pricing, SDP checks and error text.
 * Pure helpers only; the adapter (packages/adapters) talks to Meta and db stores the calls.
 *
 * Meta docs: https://developers.facebook.com/documentation/business-messaging/whatsapp/calling
 * (settings: /call-settings, pricing: /pricing, errors: /troubleshooting).
 */

export type CallDirection = 'inbound' | 'outbound';
export type CallStatus =
  'ringing' | 'answered' | 'completed' | 'missed' | 'rejected' | 'failed' | 'cancelled';

export const CALL_STATUS_LABELS: Record<CallStatus, string> = {
  ringing: 'Ringing',
  answered: 'In call',
  completed: 'Ended',
  missed: 'Missed',
  rejected: 'Declined',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

export type WeekDay =
  'MONDAY' | 'TUESDAY' | 'WEDNESDAY' | 'THURSDAY' | 'FRIDAY' | 'SATURDAY' | 'SUNDAY';

export const WEEK_DAYS: readonly WeekDay[] = [
  'MONDAY',
  'TUESDAY',
  'WEDNESDAY',
  'THURSDAY',
  'FRIDAY',
  'SATURDAY',
  'SUNDAY',
];

export interface CallingSettings {
  enabled: boolean;
  /** Meta's call_icon_visibility: DEFAULT (true) or DISABLE_ALL (false). */
  callButtonVisible: boolean;
  /** call_icons.restrict_to_user_countries: ISO-2 codes; [] means everywhere. */
  callButtonCountries: string[];
  hours: {
    enabled: boolean;
    timezone: string;
    /** Times are "HHMM" (24 hour). At most 2 entries per day, not overlapping. */
    weekly: { day: WeekDay; open: string; close: string }[];
    /** Dates are YYYY-MM-DD; at most 20. */
    holidays: { date: string; start: string; end: string }[];
  };
  /** callback_permission_status: a customer who calls gives 7 days' permission to call back. */
  callbackPermission: boolean;
}

export const DEFAULT_CALLING_SETTINGS: CallingSettings = {
  enabled: false,
  callButtonVisible: true,
  callButtonCountries: ['IN'],
  hours: {
    enabled: false,
    timezone: 'Asia/Kolkata',
    weekly: (['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'] as const).map(
      (day) => ({ day, open: '1000', close: '1900' }),
    ),
    holidays: [],
  },
  callbackPermission: true,
};

/** Meta allows at most this many holidays in call_hours.holiday_schedule. */
export const MAX_CALL_HOLIDAYS = 20;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** "9:30", "0930", "930" → "0930"; null when it is not a real time. */
function hhmm(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const m = /^(\d{1,2}):?(\d{2})$/.exec(v.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, '0')}${String(min).padStart(2, '0')}`;
}

const dayName = (d: WeekDay) => d.charAt(0) + d.slice(1).toLowerCase();

function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function validDate(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** Today's date (YYYY-MM-DD) in a timezone. */
function todayIn(tz: string, now: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/**
 * Checks and tidies calling settings before they are saved and sent to Meta. Throws an Error
 * with a plain message the merchant can act on. Holidays already in the past are dropped
 * (Meta rejects them).
 */
export function validateCallingSettings(
  s: CallingSettings,
  now: Date = new Date(),
): CallingSettings {
  const raw = obj(s) ?? {};
  const rawHours = obj(raw.hours) ?? {};

  const countries: string[] = [];
  for (const c of arr(raw.callButtonCountries)) {
    const code = typeof c === 'string' ? c.trim().toUpperCase() : '';
    if (!/^[A-Z]{2}$/.test(code))
      throw new Error(`“${String(c)}” is not a country code. Use two letters, like IN.`);
    if (!countries.includes(code)) countries.push(code);
  }

  const timezone =
    typeof rawHours.timezone === 'string' && rawHours.timezone.trim()
      ? rawHours.timezone.trim()
      : 'Asia/Kolkata';
  if (!validTimezone(timezone)) throw new Error(`“${timezone}” is not a time zone we know.`);

  const weekly: CallingSettings['hours']['weekly'] = [];
  for (const w of arr(rawHours.weekly)) {
    const e = obj(w) ?? {};
    const day = typeof e.day === 'string' ? (e.day.trim().toUpperCase() as WeekDay) : null;
    if (!day || !WEEK_DAYS.includes(day)) throw new Error('Choose a day for each opening time.');
    const open = hhmm(e.open);
    const close = hhmm(e.close);
    if (!open || !close)
      throw new Error(`Enter opening and closing times for ${dayName(day)} like 10:00.`);
    if (close <= open)
      throw new Error(`On ${dayName(day)} the closing time must be after the opening time.`);
    if (weekly.some((x) => x.day === day && x.open === open && x.close === close)) continue;
    weekly.push({ day, open, close });
  }
  weekly.sort(
    (a, b) => WEEK_DAYS.indexOf(a.day) - WEEK_DAYS.indexOf(b.day) || a.open.localeCompare(b.open),
  );
  for (const day of WEEK_DAYS) {
    const list = weekly.filter((x) => x.day === day);
    if (list.length > 2) throw new Error(`${dayName(day)} can have at most 2 opening times.`);
    if (list.length === 2 && list[1]!.open < list[0]!.close)
      throw new Error(`The opening times on ${dayName(day)} overlap.`);
  }

  const hoursEnabled = rawHours.enabled === true;
  if (hoursEnabled && !weekly.length) throw new Error('Add at least one day with opening times.');

  const today = todayIn(timezone, now);
  const holidays: CallingSettings['hours']['holidays'] = [];
  for (const h of arr(rawHours.holidays)) {
    const e = obj(h) ?? {};
    const date = typeof e.date === 'string' ? e.date.trim() : '';
    if (!validDate(date)) throw new Error('Enter each holiday date like 2027-01-26.');
    const start = hhmm(e.start ?? '0000');
    const end = hhmm(e.end ?? '2359');
    if (!start || !end) throw new Error(`Enter the holiday times for ${date} like 10:00.`);
    if (end <= start)
      throw new Error(`On ${date} the holiday end time must be after the start time.`);
    if (date < today) continue;
    if (holidays.some((x) => x.date === date && x.start === start)) continue;
    holidays.push({ date, start, end });
  }
  holidays.sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
  if (holidays.length > MAX_CALL_HOLIDAYS)
    throw new Error(`You can add at most ${MAX_CALL_HOLIDAYS} holidays.`);

  return {
    enabled: raw.enabled === true,
    callButtonVisible: raw.callButtonVisible !== false,
    callButtonCountries: countries,
    hours: { enabled: hoursEnabled, timezone, weekly, holidays },
    callbackPermission: raw.callbackPermission !== false,
  };
}

/**
 * Reads stored settings (jsonb) back, falling back to the defaults for anything missing or
 * broken. Never throws.
 */
export function parseCallingSettings(raw: unknown): CallingSettings {
  const o = obj(raw);
  if (!o) return structuredClone(DEFAULT_CALLING_SETTINGS);
  const d = DEFAULT_CALLING_SETTINGS;
  const h = obj(o.hours);
  const merged = {
    enabled: typeof o.enabled === 'boolean' ? o.enabled : d.enabled,
    callButtonVisible:
      typeof o.callButtonVisible === 'boolean' ? o.callButtonVisible : d.callButtonVisible,
    callButtonCountries: Array.isArray(o.callButtonCountries)
      ? o.callButtonCountries
      : d.callButtonCountries,
    hours: {
      enabled: typeof h?.enabled === 'boolean' ? h.enabled : d.hours.enabled,
      timezone: typeof h?.timezone === 'string' ? h.timezone : d.hours.timezone,
      weekly: Array.isArray(h?.weekly) ? h.weekly : d.hours.weekly,
      holidays: Array.isArray(h?.holidays) ? h.holidays : [],
    },
    callbackPermission:
      typeof o.callbackPermission === 'boolean' ? o.callbackPermission : d.callbackPermission,
  } as CallingSettings;
  try {
    // Keep past holidays when reading: only saving drops them.
    return validateCallingSettings(merged, new Date(0));
  } catch {
    return structuredClone(DEFAULT_CALLING_SETTINGS);
  }
}

/**
 * The body for POST /{phone-number-id}/settings. Always the full calling object: Meta replaces
 * call_hours (holidays included) on every request. SIP stays off so the Graph /calls API and the
 * calls webhook work.
 */
export function toMetaCallingSettings(s: CallingSettings): { calling: Record<string, unknown> } {
  const weekly = s.hours.weekly.length ? s.hours.weekly : DEFAULT_CALLING_SETTINGS.hours.weekly;
  return {
    calling: {
      status: s.enabled ? 'ENABLED' : 'DISABLED',
      call_icon_visibility: s.callButtonVisible ? 'DEFAULT' : 'DISABLE_ALL',
      call_icons: { restrict_to_user_countries: [...s.callButtonCountries] },
      call_hours: {
        status: s.hours.enabled ? 'ENABLED' : 'DISABLED',
        timezone_id: s.hours.timezone,
        weekly_operating_hours: weekly.map((w) => ({
          day_of_week: w.day,
          open_time: w.open,
          close_time: w.close,
        })),
        holiday_schedule: s.hours.holidays.map((h) => ({
          date: h.date,
          start_time: h.start,
          end_time: h.end,
        })),
      },
      callback_permission_status: s.callbackPermission ? 'ENABLED' : 'DISABLED',
      sip: { status: 'DISABLED' },
    },
  };
}

// -- pricing ----------------------------------------------------------------------------------

/**
 * Business-initiated call rates to Indian (+91) numbers, per minute, by minutes called this
 * calendar month (Meta rate card effective 1 Oct 2026; GST extra). Calls customers make are free.
 */
export const CALL_RATE_TIERS_INR: { upToMinutes: number | null; perMinute: number }[] = [
  { upToMinutes: 50_000, perMinute: 0.3885 },
  { upToMinutes: 250_000, perMinute: 0.2785 },
  { upToMinutes: 1_000_000, perMinute: 0.1759 },
  { upToMinutes: 2_500_000, perMinute: 0.1319 },
  { upToMinutes: 5_000_000, perMinute: 0.088 },
  { upToMinutes: null, perMinute: 0.0586 },
];

/**
 * What Meta charges for one call we placed, in rupees (4 decimals). Billed in 6-second pulses
 * (a part pulse counts as a whole one). A call that crosses into a cheaper tier is priced
 * wholly at the cheaper rate. Pass only outbound calls: inbound ones are free.
 */
export function callCostInr(durationSeconds: number, monthMinutesBefore = 0): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return 0;
  const pulses = Math.ceil(durationSeconds / 6);
  const minutes = pulses / 10;
  const total = Math.max(0, Number.isFinite(monthMinutesBefore) ? monthMinutesBefore : 0) + minutes;
  const tier =
    CALL_RATE_TIERS_INR.find((t) => t.upToMinutes === null || total <= t.upToMinutes) ??
    CALL_RATE_TIERS_INR[CALL_RATE_TIERS_INR.length - 1]!;
  return Math.round(minutes * tier.perMinute * 10_000) / 10_000;
}

/** 42 → "0:42", 725 → "12:05", 3723 → "1:02:03". */
export function formatCallDuration(seconds: number): string {
  const t = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

// -- SDP ----------------------------------------------------------------------------------------

/** Longest SDP we accept from a browser or relay. */
export const MAX_SDP_LENGTH = 16_000;

/** Meta wants RFC 8866 SDP with \r\n line endings (and a final \r\n). */
export function normaliseSdp(sdp: string): string {
  const lines = String(sdp ?? '')
    .split(/\r\n|\r|\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  return lines.length ? `${lines.join('\r\n')}\r\n` : '';
}

/** Problems with an SDP offer or answer, in plain words; empty when it looks usable. */
export function validateSdp(sdp: string, kind: 'offer' | 'answer'): string[] {
  const what = kind === 'offer' ? 'call offer' : 'call answer';
  const s = typeof sdp === 'string' ? sdp : '';
  if (!s.trim()) return [`The ${what} is empty.`];
  const problems: string[] = [];
  if (s.length > MAX_SDP_LENGTH) problems.push(`The ${what} is too long.`);
  const lines = s.split(/\r\n|\r|\n/).map((l) => l.trim());
  if (lines[0] !== 'v=0') problems.push(`The ${what} does not start with v=0.`);
  if (!lines.some((l) => l.startsWith('m=audio')))
    problems.push(`The ${what} has no audio (m=audio).`);
  if (!lines.some((l) => l.startsWith('a=fingerprint:')))
    problems.push(`The ${what} has no security fingerprint (a=fingerprint).`);
  return problems;
}

// -- errors -------------------------------------------------------------------------------------

/** Meta calling error codes → what to tell the merchant or agent. */
export const CALL_ERROR_TEXT: Record<number, string> = {
  100: 'Meta did not accept the call details. Please try again.',
  613: 'Too many checks in a short time. Please wait a minute and try again.',
  131009: 'Calling is not available for this number or country.',
  131026: 'The customer needs to update WhatsApp before they can get this.',
  131030: 'This customer is not on the test number’s allowed list.',
  131044: 'Add a payment method to your WhatsApp account in Meta Business Suite to use calling.',
  131055: 'Calling is set up for SIP on this number. Turn SIP off in Meta to call from here.',
  138000: 'Calling is not turned on for this WhatsApp number. Turn it on in Settings → Channels.',
  138001: 'This customer cannot be called on WhatsApp right now.',
  138002: 'Too many calls are going on at the same time. Please try again in a moment.',
  138003: 'There is already a call going on with this customer.',
  138004: 'The call could not connect. Please try again.',
  138005: 'Too many calls in a short time. Please wait a little and try again.',
  138006: 'The customer has not allowed calls yet. Ask them for permission first.',
  138007: 'The call took too long to connect. Please try again.',
  138009:
    'You can ask a customer for call permission only once a day and twice a week. Try again later.',
  138012: 'You have reached today’s limit of calls to this customer. Try again tomorrow.',
  138013: 'WhatsApp does not allow businesses in your country to call customers yet.',
  138014: 'Meta has paused calling for a while because of low call quality.',
  138015:
    'Calling needs a messaging limit of at least 2,000 customers a day. Grow your limit, then try again.',
  138017: 'This customer has already allowed calls at any time. You can call them now.',
  138018:
    'Calling is not fully set up: the calls webhook is not subscribed for this number. Reconnect WhatsApp and try again.',
  138019: 'The call could not be set up.',
  138020: 'The call lost its connection.',
  138021: 'No sound reached the customer, so the call ended. Check your internet connection.',
  138022: 'No sound came from your side, so the call ended. Check your microphone.',
  138023: 'The call was answered but no sound came through.',
  138037: 'You have reached today’s calling limit. Try again tomorrow.',
  138039: 'This number cannot use this call permission setting.',
};

/** Plain-English text for a Meta calling error code (numbers or numeric strings). */
export function callErrorText(
  code: number | string | null | undefined,
  fallback = 'The call could not be completed. Please try again.',
): string {
  const n = typeof code === 'string' ? Number(code) : code;
  return (
    (typeof n === 'number' && Number.isInteger(n) ? CALL_ERROR_TEXT[n] : undefined) ?? fallback
  );
}

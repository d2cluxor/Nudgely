/**
 * AI voice agent on WhatsApp calls (H2, migration 105): the pure rules.
 *
 * The agent answers customer calls when nobody on the team picks up, outside team hours, or always
 * (the brand chooses), and calls customers for a few set purposes only: COD confirmation, address
 * check, delivery-failed follow-up, and abandoned cart (only for customers who allowed calls and
 * gave marketing consent). It speaks English, Hindi and Hinglish; other Indian languages can be
 * switched on and are spoken by the model and the speech vendor, with the fixed lines in English.
 *
 * Everything here is framework-free and deterministic: settings, when to pick up, whether an
 * outbound call may be placed, the guardrails (no payment details by voice, actions only with a
 * clear "yes", time limits), the fixed lines that must be said word for word (the AI and recording
 * disclosure first), the prompt for the reasoning model, the summary for the timeline and the
 * per-minute charge. db runs the I/O; adapters hold the speech vendor and the model.
 */
import type { QuietHours } from './campaigns';
import { inQuietHours } from './campaigns';
import type { WeekDay } from './calling';
import { WEEK_DAYS } from './calling';
import { wantsHuman } from './ai';

// ---------------------------------------------------------------------------------------------
// Purposes, languages, voices
// ---------------------------------------------------------------------------------------------

export const VOICE_PURPOSES = [
  'cod_confirmation',
  'address_check',
  'delivery_failed',
  'abandoned_cart',
] as const;
export type VoicePurpose = (typeof VOICE_PURPOSES)[number];
export type VoiceSessionPurpose = VoicePurpose | 'inbound';

export const VOICE_PURPOSE_INFO: Record<
  VoiceSessionPurpose,
  { label: string; description: string; marketing: boolean; needsOrder: boolean }
> = {
  inbound: {
    label: 'Customer called',
    description: 'Answers questions from your knowledge base and the customer’s orders.',
    marketing: false,
    needsOrder: false,
  },
  cod_confirmation: {
    label: 'COD confirmation',
    description: 'Calls cash-on-delivery customers who have not replied on WhatsApp to confirm.',
    marketing: false,
    needsOrder: true,
  },
  address_check: {
    label: 'Address check',
    description:
      'Calls when the address on a COD order looks incomplete and asks for the full one.',
    marketing: false,
    needsOrder: true,
  },
  delivery_failed: {
    label: 'Delivery failed',
    description:
      'Calls after the courier could not deliver, to arrange another try or a new address.',
    marketing: false,
    needsOrder: true,
  },
  abandoned_cart: {
    label: 'Abandoned cart',
    description:
      'Calls about a cart left behind, only for customers who allowed calls and agreed to offers.',
    marketing: true,
    needsOrder: false,
  },
};

export const VOICE_LANGUAGES = [
  'en',
  'hi',
  'hinglish',
  'bn',
  'ta',
  'te',
  'mr',
  'gu',
  'kn',
  'ml',
  'pa',
  'od',
] as const;
export type VoiceLanguage = (typeof VOICE_LANGUAGES)[number];
/** Languages with every fixed line written out; the others use English fixed lines. */
export type CoreVoiceLanguage = 'en' | 'hi' | 'hinglish';

export const VOICE_LANGUAGE_INFO: Record<
  VoiceLanguage,
  {
    label: string;
    /** BCP-47 code for speech-to-text and text-to-speech (Sarvam's codes; checked 2 Jan 2027: docs.sarvam.ai/api-reference-docs/text-to-speech/convert). */
    speech: string;
    /**
     * Meta's call recording announcement language. Meta speaks only en/en_*, hi, kn, te (and some
     * non-Indian languages), and the purpose text must be in that language. Our purpose text is
     * English for every non-core language (Telugu and Kannada included), so those use en_US (checked 2 Jan 2027:
     * developers.facebook.com/documentation/business-messaging/whatsapp/calling/call-recording).
     */
    recordingLocale: string;
    core: boolean;
  }
> = {
  en: { label: 'English', speech: 'en-IN', recordingLocale: 'en_US', core: true },
  hi: { label: 'Hindi', speech: 'hi-IN', recordingLocale: 'hi', core: true },
  hinglish: { label: 'Hinglish', speech: 'hi-IN', recordingLocale: 'hi', core: true },
  bn: { label: 'Bengali', speech: 'bn-IN', recordingLocale: 'en_US', core: false },
  ta: { label: 'Tamil', speech: 'ta-IN', recordingLocale: 'en_US', core: false },
  te: { label: 'Telugu', speech: 'te-IN', recordingLocale: 'en_US', core: false },
  mr: { label: 'Marathi', speech: 'mr-IN', recordingLocale: 'en_US', core: false },
  gu: { label: 'Gujarati', speech: 'gu-IN', recordingLocale: 'en_US', core: false },
  kn: { label: 'Kannada', speech: 'kn-IN', recordingLocale: 'en_US', core: false },
  ml: { label: 'Malayalam', speech: 'ml-IN', recordingLocale: 'en_US', core: false },
  pa: { label: 'Punjabi', speech: 'pa-IN', recordingLocale: 'en_US', core: false },
  od: { label: 'Odia', speech: 'od-IN', recordingLocale: 'en_US', core: false },
};

const coreLang = (l: VoiceLanguage): CoreVoiceLanguage =>
  l === 'hi' || l === 'hinglish' ? l : 'en';

/** Voices of Sarvam's bulbul:v3 model (checked 2 Jan 2027: docs.sarvam.ai/api-reference-docs/text-to-speech/convert). */
export const VOICE_OPTIONS: { id: string; label: string }[] = [
  { id: 'priya', label: 'Priya (female)' },
  { id: 'neha', label: 'Neha (female)' },
  { id: 'kavya', label: 'Kavya (female)' },
  { id: 'simran', label: 'Simran (female)' },
  { id: 'shubh', label: 'Shubh (male)' },
  { id: 'aditya', label: 'Aditya (male)' },
  { id: 'rahul', label: 'Rahul (male)' },
  { id: 'amit', label: 'Amit (male)' },
];

// ---------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------

export type InboundMode = 'off' | 'no_answer' | 'outside_hours' | 'always';

export interface VoiceAgentSettings {
  enabled: boolean;
  inbound: {
    /** no_answer: after ringSeconds when nobody picks up (and at once outside team hours). */
    mode: InboundMode;
    ringSeconds: number;
  };
  timezone: string;
  /** When the team takes calls; used by the outside-hours rule. */
  teamHours: { day: WeekDay; open: string; close: string }[];
  /** When the agent may place calls ("HH:MM", local time), never outside 09:00–21:00. */
  outbound: { days: WeekDay[]; start: string; end: string };
  purposes: Record<VoicePurpose, { enabled: boolean; waitHours: number }>;
  maxCallSeconds: number;
  /**
   * Most calls the agent PLACES in a local day. Customer calls it answers never count and are
   * never blocked by this (only by on/off, team hours and maxCallSeconds). The stored key stays
   * `dailyCap` so saved settings keep working.
   */
  dailyCap: number;
  /** Attempts per purpose and order; Meta revokes call permission after 4 unanswered calls. */
  maxAttempts: number;
  language: { default: VoiceLanguage; allowed: VoiceLanguage[]; autoSwitch: boolean };
  voice: string;
  persona: { name: string; instructions: string };
  actions: { confirmCod: boolean; cancelCod: boolean; updateAddress: boolean };
  recording: boolean;
}

export const VOICE_LIMITS = {
  ringSeconds: [5, 45] as const,
  maxCallSeconds: [60, 600] as const,
  dailyCap: [1, 5000] as const,
  maxAttempts: [1, 2] as const,
  waitHours: [0, 72] as const,
  nameChars: 40,
  instructionsChars: 3000,
  /** Hard stop for any session, whatever the settings. */
  maxTurns: 40,
  sayChars: 450,
  transcriptLines: 200,
  /** Outbound calls only between these local times (TRAI-style calling hours guardrail). */
  earliest: '09:00',
  latest: '21:00',
} as const;

const WEEKDAYS_MON_SAT: WeekDay[] = [
  'MONDAY',
  'TUESDAY',
  'WEDNESDAY',
  'THURSDAY',
  'FRIDAY',
  'SATURDAY',
];

export const DEFAULT_VOICE_AGENT_SETTINGS: VoiceAgentSettings = {
  enabled: false,
  inbound: { mode: 'no_answer', ringSeconds: 20 },
  timezone: 'Asia/Kolkata',
  teamHours: WEEKDAYS_MON_SAT.map((day) => ({ day, open: '10:00', close: '19:00' })),
  outbound: { days: WEEKDAYS_MON_SAT, start: '10:00', end: '19:00' },
  purposes: {
    cod_confirmation: { enabled: false, waitHours: 4 },
    address_check: { enabled: false, waitHours: 1 },
    delivery_failed: { enabled: false, waitHours: 1 },
    abandoned_cart: { enabled: false, waitHours: 2 },
  },
  maxCallSeconds: 240,
  dailyCap: 100,
  maxAttempts: 2,
  language: { default: 'hinglish', allowed: ['en', 'hi', 'hinglish'], autoSwitch: true },
  voice: 'priya',
  persona: { name: 'Riya', instructions: '' },
  actions: { confirmCod: true, cancelCod: true, updateAddress: true },
  recording: false,
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** "9:30" / "0930" → "09:30"; null when not a time. */
export function toHhMm(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const m = /^(\d{1,2}):?(\d{2})$/.exec(v.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function intIn(v: unknown, [lo, hi]: readonly [number, number], what: string): number {
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < lo || n > hi)
    throw new Error(`${what} must be a whole number from ${lo} to ${hi}.`);
  return n;
}

const dayName = (d: WeekDay) => d.charAt(0) + d.slice(1).toLowerCase();

/**
 * Check and tidy settings before saving. Throws an Error with a plain message the merchant can
 * act on.
 */
export function validateVoiceAgentSettings(input: unknown): VoiceAgentSettings {
  const raw = obj(input);
  const d = DEFAULT_VOICE_AGENT_SETTINGS;
  const inbound = obj(raw.inbound);
  const mode = (['off', 'no_answer', 'outside_hours', 'always'] as const).find(
    (m) => m === inbound.mode,
  );
  if (!mode) throw new Error('Choose when the agent answers calls.');
  const ringSeconds = intIn(
    inbound.ringSeconds ?? d.inbound.ringSeconds,
    VOICE_LIMITS.ringSeconds,
    'Ring time before the agent answers',
  );

  const timezone =
    typeof raw.timezone === 'string' && raw.timezone.trim() ? raw.timezone.trim() : d.timezone;
  if (!validTimezone(timezone)) throw new Error(`“${timezone}” is not a time zone we know.`);

  const teamHours: VoiceAgentSettings['teamHours'] = [];
  for (const w of arr(raw.teamHours)) {
    const e = obj(w);
    const day = typeof e.day === 'string' ? (e.day.toUpperCase() as WeekDay) : null;
    if (!day || !WEEK_DAYS.includes(day)) throw new Error('Choose a day for each team hour.');
    const open = toHhMm(e.open);
    const close = toHhMm(e.close);
    if (!open || !close) throw new Error(`Enter team hours for ${dayName(day)} like 10:00.`);
    if (close <= open)
      throw new Error(`On ${dayName(day)} the closing time must be after the opening time.`);
    if (!teamHours.some((x) => x.day === day && x.open === open))
      teamHours.push({ day, open, close });
  }
  teamHours.sort(
    (a, b) => WEEK_DAYS.indexOf(a.day) - WEEK_DAYS.indexOf(b.day) || a.open.localeCompare(b.open),
  );
  if (mode === 'outside_hours' && !teamHours.length)
    throw new Error('Add your team hours, so the agent knows when you are closed.');

  const ob = obj(raw.outbound);
  const days = arr(ob.days)
    .map((x) => (typeof x === 'string' ? (x.toUpperCase() as WeekDay) : null))
    .filter((x): x is WeekDay => !!x && WEEK_DAYS.includes(x));
  const start = toHhMm(ob.start ?? d.outbound.start);
  const end = toHhMm(ob.end ?? d.outbound.end);
  if (!start || !end) throw new Error('Enter the calling hours like 10:00.');
  if (end <= start) throw new Error('Calling hours must end after they start.');
  if (start < VOICE_LIMITS.earliest || end > VOICE_LIMITS.latest)
    throw new Error('The agent can only call customers between 9:00 and 21:00.');

  const rp = obj(raw.purposes);
  const purposes = {} as VoiceAgentSettings['purposes'];
  for (const p of VOICE_PURPOSES) {
    const e = obj(rp[p]);
    purposes[p] = {
      enabled: e.enabled === true,
      waitHours: intIn(
        e.waitHours ?? d.purposes[p].waitHours,
        VOICE_LIMITS.waitHours,
        `Wait time for ${VOICE_PURPOSE_INFO[p].label.toLowerCase()}`,
      ),
    };
  }
  const anyOutbound = VOICE_PURPOSES.some((p) => purposes[p].enabled);
  if (anyOutbound && !days.length) throw new Error('Choose the days the agent may call.');

  const lang = obj(raw.language);
  const allowed = [
    ...new Set(
      arr(lang.allowed).filter((x): x is VoiceLanguage =>
        VOICE_LANGUAGES.includes(x as VoiceLanguage),
      ),
    ),
  ];
  if (!allowed.length) throw new Error('Choose at least one language.');
  const def = VOICE_LANGUAGES.find((l) => l === lang.default);
  if (!def || !allowed.includes(def)) throw new Error('The main language must be one you allow.');

  const voice = typeof raw.voice === 'string' ? raw.voice.trim() : '';
  if (!VOICE_OPTIONS.some((v) => v.id === voice)) throw new Error('Choose a voice.');

  const persona = obj(raw.persona);
  const name = typeof persona.name === 'string' ? persona.name.trim() : '';
  if (!name || [...name].length > VOICE_LIMITS.nameChars)
    throw new Error(`Give the agent a name of up to ${VOICE_LIMITS.nameChars} characters.`);
  const instructions = typeof persona.instructions === 'string' ? persona.instructions.trim() : '';
  if ([...instructions].length > VOICE_LIMITS.instructionsChars)
    throw new Error(`The script can be up to ${VOICE_LIMITS.instructionsChars} characters.`);
  if (asksForPaymentDetails(instructions))
    throw new Error(
      'The script must not ask for card numbers, UPI PINs, OTPs or bank details. The agent never takes payment by voice.',
    );

  const act = obj(raw.actions);
  return {
    enabled: raw.enabled === true,
    inbound: { mode, ringSeconds },
    timezone,
    teamHours,
    outbound: {
      days: WEEK_DAYS.filter((x) => days.includes(x)),
      start,
      end,
    },
    purposes,
    maxCallSeconds: intIn(
      raw.maxCallSeconds ?? d.maxCallSeconds,
      VOICE_LIMITS.maxCallSeconds,
      'Longest call (seconds)',
    ),
    dailyCap: intIn(
      raw.dailyCap ?? d.dailyCap,
      VOICE_LIMITS.dailyCap,
      'Calls the agent places per day',
    ),
    maxAttempts: intIn(
      raw.maxAttempts ?? d.maxAttempts,
      VOICE_LIMITS.maxAttempts,
      'Tries per order',
    ),
    language: { default: def, allowed, autoSwitch: lang.autoSwitch !== false },
    voice,
    persona: { name, instructions },
    actions: {
      confirmCod: act.confirmCod !== false,
      cancelCod: act.cancelCod !== false,
      updateAddress: act.updateAddress !== false,
    },
    recording: raw.recording === true,
  };
}

/** Stored settings back, with defaults for anything missing or broken. Never throws. */
export function parseVoiceAgentSettings(raw: unknown): VoiceAgentSettings {
  const d = DEFAULT_VOICE_AGENT_SETTINGS;
  const o = obj(raw);
  if (!Object.keys(o).length) return structuredClone(d);
  const merged = {
    ...d,
    ...o,
    inbound: { ...d.inbound, ...obj(o.inbound) },
    outbound: { ...d.outbound, ...obj(o.outbound) },
    purposes: Object.fromEntries(
      VOICE_PURPOSES.map((p) => [p, { ...d.purposes[p], ...obj(obj(o.purposes)[p]) }]),
    ),
    language: { ...d.language, ...obj(o.language) },
    persona: { ...d.persona, ...obj(o.persona) },
    actions: { ...d.actions, ...obj(o.actions) },
  };
  try {
    return validateVoiceAgentSettings(merged);
  } catch {
    return structuredClone(d);
  }
}

// ---------------------------------------------------------------------------------------------
// Time helpers
// ---------------------------------------------------------------------------------------------

/** Weekday and "HH:MM" of `at` in a time zone. */
export function localDayTime(at: Date, timezone: string): { day: WeekDay; time: string } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'long',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return {
    day: get('weekday').toUpperCase() as WeekDay,
    time: `${get('hour').padStart(2, '0')}:${get('minute').padStart(2, '0')}`,
  };
}

export function teamOpen(s: VoiceAgentSettings, at: Date): boolean {
  const { day, time } = localDayTime(at, s.timezone);
  return s.teamHours.some((h) => h.day === day && time >= h.open && time < h.close);
}

export function inCallingWindow(s: VoiceAgentSettings, at: Date): boolean {
  const { day, time } = localDayTime(at, s.timezone);
  return (
    s.outbound.days.includes(day) &&
    time >= s.outbound.start &&
    time < s.outbound.end &&
    time >= VOICE_LIMITS.earliest &&
    time < VOICE_LIMITS.latest
  );
}

// ---------------------------------------------------------------------------------------------
// Inbound: when the agent picks up
// ---------------------------------------------------------------------------------------------

export type PickupDecision = 'now' | 'wait' | 'never';

/**
 * Whether the agent answers a ringing customer call now. Humans always get the first chance in
 * 'no_answer' mode during team hours; Meta rings for 30–60 seconds, so ringSeconds stays below 45.
 */
export function inboundPickup(
  s: VoiceAgentSettings,
  input: { now: Date; ringingSeconds: number },
): PickupDecision {
  if (!s.enabled || s.inbound.mode === 'off') return 'never';
  if (s.inbound.mode === 'always') return 'now';
  const open = s.teamHours.length ? teamOpen(s, input.now) : true;
  if (!open) return 'now';
  if (s.inbound.mode === 'outside_hours') return 'never';
  return input.ringingSeconds >= s.inbound.ringSeconds ? 'now' : 'wait';
}

// ---------------------------------------------------------------------------------------------
// Outbound: may we place this call now?
// ---------------------------------------------------------------------------------------------

export type OutboundBlock =
  | 'agent_off'
  | 'purpose_off'
  | 'calling_off'
  | 'billing_paused'
  | 'marketing_paused'
  | 'wallet_empty'
  | 'outside_hours'
  | 'quiet_hours'
  | 'daily_cap'
  | 'attempts_used'
  | 'no_phone'
  | 'contact_gone'
  | 'opted_out'
  | 'no_permission'
  | 'no_call_optin'
  | 'no_marketing_consent'
  | 'held_out'
  | 'call_in_progress'
  | 'nothing_to_do';

export const OUTBOUND_BLOCK_TEXT: Record<OutboundBlock, string> = {
  agent_off: 'The voice agent is off.',
  purpose_off: 'Calls for this purpose are off.',
  calling_off: 'WhatsApp calling is off for your number.',
  billing_paused: 'Sending is paused on your account (billing).',
  marketing_paused: 'Marketing is paused on your account (billing), so cart calls wait.',
  wallet_empty: 'Your wallet balance is too low for AI calls.',
  outside_hours: 'Outside your calling hours.',
  quiet_hours: 'Inside your marketing quiet hours.',
  daily_cap: 'Today’s limit for calls the agent places is reached.',
  attempts_used: 'Already tried the most times allowed for this order.',
  no_phone: 'The customer has no phone number.',
  contact_gone: 'The contact was deleted.',
  opted_out: 'The customer opted out of WhatsApp messages.',
  no_permission: 'The customer has not allowed calls on WhatsApp.',
  no_call_optin: 'Cart calls need the customer to have tapped “Allow calls” themselves.',
  no_marketing_consent: 'Cart calls need marketing consent.',
  held_out: 'The customer is in your marketing hold-out group.',
  call_in_progress: 'A call with this customer is already going on.',
  nothing_to_do: 'The order no longer needs this call.',
};

export interface OutboundCheck {
  settings: VoiceAgentSettings;
  purpose: VoicePurpose;
  now: Date;
  callingOn: boolean;
  standing: 'ok' | 'marketing_paused' | 'paused';
  walletOk: boolean;
  quietHours: QuietHours;
  /** Calls the agent has PLACED today (outbound only; answered customer calls are not counted). */
  todayCount: number;
  attemptsSoFar: number;
  phone: string | null;
  contactLive: boolean;
  transactionalOptedOut: boolean;
  /** Meta call permission and where it came from ('call' = customer called in, the callback grant). */
  permission: { status: 'no_permission' | 'temporary' | 'permanent'; source: string | null };
  marketingConsent: 'granted' | 'withdrawn' | 'unknown' | string;
  heldOut: boolean;
  liveCall: boolean;
  stillRelevant: boolean;
}

/** The first reason this call may not be placed now, or null when it may. */
export function outboundBlock(c: OutboundCheck): OutboundBlock | null {
  const s = c.settings;
  const marketing = VOICE_PURPOSE_INFO[c.purpose].marketing;
  if (!s.enabled) return 'agent_off';
  if (!s.purposes[c.purpose].enabled) return 'purpose_off';
  if (!c.callingOn) return 'calling_off';
  if (c.standing === 'paused') return 'billing_paused';
  if (marketing && c.standing === 'marketing_paused') return 'marketing_paused';
  if (!c.walletOk) return 'wallet_empty';
  if (!c.stillRelevant) return 'nothing_to_do';
  if (!c.contactLive) return 'contact_gone';
  if (!c.phone) return 'no_phone';
  if (c.transactionalOptedOut) return 'opted_out';
  if (c.permission.status === 'no_permission') return 'no_permission';
  if (marketing) {
    // A callback grant (they called us) is not an opt-in to sales calls.
    if (c.permission.status !== 'permanent' && c.permission.source === 'call')
      return 'no_call_optin';
    if (c.marketingConsent !== 'granted') return 'no_marketing_consent';
    if (c.heldOut) return 'held_out';
  }
  if (c.liveCall) return 'call_in_progress';
  if (c.attemptsSoFar >= s.maxAttempts) return 'attempts_used';
  if (c.todayCount >= s.dailyCap) return 'daily_cap';
  if (!inCallingWindow(s, c.now)) return 'outside_hours';
  if (marketing && inQuietHours(c.now, c.quietHours)) return 'quiet_hours';
  return null;
}

/** Blocks that clear with time (try again later); the rest end the attempt. */
export function outboundBlockIsTemporary(b: OutboundBlock): boolean {
  return ['outside_hours', 'quiet_hours', 'daily_cap', 'call_in_progress', 'wallet_empty'].includes(
    b,
  );
}

// ---------------------------------------------------------------------------------------------
// Language
// ---------------------------------------------------------------------------------------------

const SCRIPT_RANGES: [VoiceLanguage, RegExp][] = [
  ['hi', /[\u0900-\u097F]/g],
  ['bn', /[\u0980-\u09FF]/g],
  ['pa', /[\u0A00-\u0A7F]/g],
  ['gu', /[\u0A80-\u0AFF]/g],
  ['od', /[\u0B00-\u0B7F]/g],
  ['ta', /[\u0B80-\u0BFF]/g],
  ['te', /[\u0C00-\u0C7F]/g],
  ['kn', /[\u0C80-\u0CFF]/g],
  ['ml', /[\u0D00-\u0D7F]/g],
];
const HINGLISH_WORDS =
  /\b(hai|hain|nahi|nahin|haan|haa|kya|kyun|mera|meri|mujhe|aap|aapka|kar|karo|karna|kijiye|ji|theek|thik|bhai|chahiye|kab|kaise|abhi|wala|wali|hoga|bata|batao|kuch|bilkul|accha|acha|samajh|dijiye|order\s+kab)\b/gi;

/**
 * The language of what the customer said: Indian scripts by their letters, Hinglish by common
 * Hindi words in Latin letters, else English. Marathi in Devanagari reads as Hindi (same script).
 */
export function detectLanguage(text: string): VoiceLanguage {
  const letters = (text.match(/\p{L}/gu) ?? []).length;
  if (!letters) return 'en';
  for (const [lang, re] of SCRIPT_RANGES) {
    const n = (text.match(re) ?? []).length;
    if (n / letters >= 0.3) return lang;
  }
  const words = (text.match(/\p{L}+/gu) ?? []).length;
  const hits = (text.match(HINGLISH_WORDS) ?? []).length;
  if (hits >= 2 || (hits === 1 && words <= 4)) return 'hinglish';
  return 'en';
}

/** The language to speak next: switch to the customer's when allowed. */
export function nextLanguage(
  s: VoiceAgentSettings,
  current: VoiceLanguage,
  customerText: string,
): VoiceLanguage {
  if (!s.language.autoSwitch || customerText.trim().length < 2) return current;
  const heard = detectLanguage(customerText);
  // A bare "ok" / "yes" says nothing about Hindi vs Hinglish: keep the current one.
  if (heard === 'en' && current !== 'en' && customerText.trim().split(/\s+/).length <= 2)
    return current;
  return s.language.allowed.includes(heard) ? heard : current;
}

// ---------------------------------------------------------------------------------------------
// Guardrails
// ---------------------------------------------------------------------------------------------

function luhn(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (dbl) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

const PAYMENT_WORDS =
  /\b(cvv|cvc|otp|upi\s*pin|atm\s*pin|card\s*(number|no|details)|debit\s*card|credit\s*card|expiry|net\s*banking\s*password|bank\s*password|ifsc|account\s*number)\b|ओटीपी|कार्ड\s*नंबर|पिन\s*नंबर|यूपीआई\s*पिन|सीवीवी/i;

/** The customer is reading out payment details (card number, CVV, OTP, PIN, bank details). */
export function containsPaymentDetails(text: string): boolean {
  if (PAYMENT_WORDS.test(text)) return true;
  for (const m of text.matchAll(/\d[\d\s-]{11,24}\d/g)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return true;
  }
  return false;
}

const ASKS_PAYMENT =
  /\b(tell|share|give|read|say|provide|bata\w*|de\s*do|dijiye)\b[^.?!]{0,40}\b(card|cvv|otp|pin|upi\s*pin|bank|account\s*number)\b|\b(card|cvv|otp|pin|bank\s*details)\b[^.?!]{0,30}\b(bata\w*|share|de\s*do|dijiye|tell me|give me)\b|ओटीपी\s*बता|कार्ड\s*नंबर\s*बता|पिन\s*बता/i;

/** Text that asks the customer for payment details (the agent must never say it). */
export function asksForPaymentDetails(text: string): boolean {
  return ASKS_PAYMENT.test(text);
}

/**
 * What is stored of what the customer said: runs of 9+ digits (phone, card, account numbers) are
 * removed; pincodes and order numbers stay.
 */
export function redactTranscript(text: string): string {
  return text
    .replace(/\d[\d\s-]{7,}\d/g, (m) => (m.replace(/\D/g, '').length >= 9 ? '[number removed]' : m))
    .slice(0, 1000);
}

export type CustomerIntent =
  'human' | 'payment_details' | 'cancel' | 'no' | 'yes' | 'repeat' | 'busy' | 'other';

const NEGATION = /\b(mat|don'?t|do not|not|nahi|nahin|na)\b|मत|नहीं|ना(?=\s|$)/i;
const CANCEL = /\b(cancel|cancell?ed|radd)\b|रद्द|कैंसल|कैन्सल/i;
const NO =
  /^(no|nope|nahi|nahin|na|nai|mat karo|not now|no thanks)\b|\b(nahi chahiye|mat karo|no thanks|don'?t want)\b|^नहीं|नहीं चाहिए|मत करो/i;
const YES =
  /^(yes|yeah|yep|yup|haan|haa|ha|han|hanji|haanji|ji|ji haan|ok|okay|sure|confirm|confirmed|correct|right|bilkul|theek|thik|sahi)\b|\b(confirm kar|kar do|kar dijiye|theek hai|thik hai|sahi hai|go ahead|please do|that'?s right|yes please)\b|^हाँ|^हां|^जी|ठीक है|बिल्कुल|सही है|कर दो|कर दीजिए/i;
const REPEAT =
  /\b(repeat|again|dobara|phir se|samajh nahi|didn'?t (get|understand)|pardon)\b|दोबारा|फिर से|समझ नहीं/i;
const BUSY = /\b(busy|later|baad mein|abhi nahi|call back later|drive kar)\b|बाद में|व्यस्त/i;

/** Rule-based reading of short answers (works for English, Hindi and Hinglish). */
export function customerIntent(text: string): CustomerIntent {
  const t = text
    .trim()
    .toLowerCase()
    .replace(/[.!?,]+/g, ' ')
    .replace(/\s+/g, ' ');
  if (!t) return 'other';
  if (containsPaymentDetails(text)) return 'payment_details';
  if (wantsHuman(t) || /\b(agent|executive|manager|insaan|human)\b|इंसान/.test(t)) return 'human';
  if (CANCEL.test(t))
    return NEGATION.test(t.replace(CANCEL, '')) && !/\bkar do\b/.test(t) ? 'no' : 'cancel';
  if (REPEAT.test(t)) return 'repeat';
  if (NO.test(t)) return 'no';
  if (YES.test(t)) return 'yes';
  if (BUSY.test(t)) return 'busy';
  return 'other';
}

// ---------------------------------------------------------------------------------------------
// Fixed lines (said word for word)
// ---------------------------------------------------------------------------------------------

export interface LineFacts {
  brand: string;
  agentName: string;
  firstName: string | null;
  orderNumber: string | null;
  orderTotal: string | null;
  issue: string | null;
  recording: boolean;
}

const LINES: Record<
  CoreVoiceLanguage,
  {
    disclosure: (rec: boolean) => string;
    hello: (f: LineFacts) => string;
    open: Record<VoiceSessionPurpose, (f: LineFacts) => string>;
    paymentRefusal: string;
    confirmAsk: (n: string) => string;
    cancelAsk: (n: string) => string;
    addressAsk: (addr: string) => string;
    confirmed: (n: string) => string;
    cancelled: (n: string) => string;
    addressSaved: string;
    reattempt: string;
    actionFailed: string;
    handover: string;
    noProblem: string;
    busy: string;
    wrapUp: string;
    goodbye: string;
    trouble: string;
    unclear: string;
    noPayment: string;
  }
> = {
  en: {
    disclosure: (rec) =>
      `This call is handled by an AI assistant${rec ? ' and may be recorded' : ''}.`,
    hello: (f) =>
      `Hello${f.firstName ? ` ${f.firstName}` : ''}, this is ${f.agentName} from ${f.brand}.`,
    open: {
      inbound: () => 'How can I help you today?',
      cod_confirmation: (f) =>
        `I’m calling about your cash on delivery order ${f.orderNumber ?? ''}${f.orderTotal ? ` of ${f.orderTotal}` : ''}. Shall we confirm it for delivery?`,
      address_check: (f) =>
        `I’m calling about order ${f.orderNumber ?? ''}. The delivery address looks incomplete${f.issue ? `: ${f.issue}` : ''}. Could you tell me the full address with the pincode?`,
      delivery_failed: (f) =>
        `The courier could not deliver order ${f.orderNumber ?? ''}${f.issue ? ` (${f.issue})` : ''}. Would you like another delivery try, or should we update the address?`,
      abandoned_cart: () =>
        'You left a few items in your cart on our store. Do you have any questions I can help with?',
    },
    paymentRefusal:
      'Please don’t share card numbers, OTPs, PINs or bank details on this call. We never ask for them.',
    confirmAsk: (n) => `Just to be sure, shall I confirm order ${n}?`,
    cancelAsk: (n) => `Just to be sure, do you want me to cancel order ${n}?`,
    addressAsk: (a) => `Let me read that back: ${a}. Is that correct?`,
    confirmed: (n) => `Done, order ${n} is confirmed. It will reach you soon.`,
    cancelled: (n) => `Okay, I’ve asked the team to cancel order ${n}.`,
    addressSaved: 'Thank you, I’ve passed the new address to our team for this delivery.',
    reattempt: 'Thank you, I’ve asked the team to arrange another delivery try.',
    actionFailed:
      'Sorry, I couldn’t update that just now. A team member will take care of it and get back to you.',
    handover: 'I’ll pass this to our team. Someone will call or message you on WhatsApp soon.',
    noProblem: 'No problem, I won’t change anything.',
    busy: 'No problem, we’ll message you on WhatsApp instead.',
    wrapUp: 'We are almost out of time.',
    goodbye: 'Thank you for your time. Have a nice day!',
    trouble: 'Sorry, I’m having trouble on my side. A team member will get back to you soon.',
    unclear: 'Sorry, I didn’t catch that. Could you say it again?',
    noPayment:
      'I can’t take payments on a call. You can pay cash on delivery, or use the link in our WhatsApp message.',
  },
  hi: {
    disclosure: (rec) =>
      `यह कॉल एक AI सहायक संभाल रहा है${rec ? ' और इसे रिकॉर्ड किया जा सकता है' : ''}।`,
    hello: (f) =>
      `नमस्ते${f.firstName ? ` ${f.firstName} जी` : ''}, मैं ${f.brand} से ${f.agentName} बोल रही हूँ।`,
    open: {
      inbound: () => 'बताइए, मैं आपकी क्या मदद कर सकती हूँ?',
      cod_confirmation: (f) =>
        `आपका कैश ऑन डिलीवरी ऑर्डर ${f.orderNumber ?? ''}${f.orderTotal ? `, ${f.orderTotal} का,` : ''} कन्फ़र्म करना है। क्या हम इसे डिलीवरी के लिए कन्फ़र्म कर दें?`,
      address_check: (f) =>
        `ऑर्डर ${f.orderNumber ?? ''} का पता अधूरा लग रहा है${f.issue ? `: ${f.issue}` : ''}। क्या आप पिनकोड के साथ पूरा पता बता सकते हैं?`,
      delivery_failed: (f) =>
        `कूरियर ऑर्डर ${f.orderNumber ?? ''} डिलीवर नहीं कर पाया${f.issue ? ` (${f.issue})` : ''}। क्या हम फिर से डिलीवरी करवाएँ, या पता बदलना है?`,
      abandoned_cart: () => 'आपने हमारे स्टोर पर कार्ट में कुछ चीज़ें छोड़ी थीं। क्या कोई सवाल है जिसमें मैं मदद करूँ?',
    },
    paymentRefusal: 'कृपया इस कॉल पर कार्ड नंबर, OTP, PIN या बैंक की जानकारी न बताएँ। हम ये कभी नहीं माँगते।',
    confirmAsk: (n) => `पक्का कर लूँ, क्या मैं ऑर्डर ${n} कन्फ़र्म कर दूँ?`,
    cancelAsk: (n) => `पक्का कर लूँ, क्या आप ऑर्डर ${n} कैंसल करना चाहते हैं?`,
    addressAsk: (a) => `मैं दोहराती हूँ: ${a}। क्या यह सही है?`,
    confirmed: (n) => `हो गया, ऑर्डर ${n} कन्फ़र्म है। जल्द ही आप तक पहुँचेगा।`,
    cancelled: (n) => `ठीक है, मैंने टीम को ऑर्डर ${n} कैंसल करने के लिए कह दिया है।`,
    addressSaved: 'धन्यवाद, नया पता हमारी टीम को इस डिलीवरी के लिए भेज दिया है।',
    reattempt: 'धन्यवाद, मैंने टीम से फिर से डिलीवरी करवाने को कह दिया है।',
    actionFailed: 'माफ़ कीजिए, अभी यह अपडेट नहीं हो पाया। हमारी टीम इसे देखकर आपसे संपर्क करेगी।',
    handover: 'मैं यह हमारी टीम को दे रही हूँ। कोई जल्द ही आपको कॉल या WhatsApp करेगा।',
    noProblem: 'कोई बात नहीं, मैं कुछ नहीं बदल रही।',
    busy: 'कोई बात नहीं, हम आपको WhatsApp पर मैसेज कर देंगे।',
    wrapUp: 'हमारा समय लगभग पूरा हो गया है।',
    goodbye: 'आपके समय के लिए धन्यवाद। आपका दिन शुभ हो!',
    trouble: 'माफ़ कीजिए, मेरी तरफ़ से दिक्कत आ रही है। हमारी टीम जल्द आपसे संपर्क करेगी।',
    unclear: 'माफ़ कीजिए, मैं समझ नहीं पाई। क्या आप फिर से बता सकते हैं?',
    noPayment:
      'मैं कॉल पर पेमेंट नहीं ले सकती। आप डिलीवरी पर कैश दे सकते हैं, या WhatsApp मैसेज के लिंक से पे कर सकते हैं।',
  },
  hinglish: {
    disclosure: (rec) =>
      `Yeh call ek AI assistant handle kar raha hai${rec ? ' aur record ho sakti hai' : ''}.`,
    hello: (f) =>
      `Namaste${f.firstName ? ` ${f.firstName} ji` : ''}, main ${f.brand} se ${f.agentName} bol rahi hoon.`,
    open: {
      inbound: () => 'Bataiye, main aapki kya madad kar sakti hoon?',
      cod_confirmation: (f) =>
        `Aapka cash on delivery order ${f.orderNumber ?? ''}${f.orderTotal ? `, ${f.orderTotal} ka,` : ''} confirm karna hai. Kya hum ise delivery ke liye confirm kar dein?`,
      address_check: (f) =>
        `Order ${f.orderNumber ?? ''} ka address adhoora lag raha hai${f.issue ? `: ${f.issue}` : ''}. Kya aap pincode ke saath poora address bata sakte hain?`,
      delivery_failed: (f) =>
        `Courier order ${f.orderNumber ?? ''} deliver nahi kar paaya${f.issue ? ` (${f.issue})` : ''}. Kya hum dobara delivery karwayein, ya address badalna hai?`,
      abandoned_cart: () =>
        'Aapne humare store par cart mein kuch items chhode the. Koi sawaal hai jismein main madad karoon?',
    },
    paymentRefusal:
      'Please is call par card number, OTP, PIN ya bank details mat bataiye. Hum yeh kabhi nahi maangte.',
    confirmAsk: (n) => `Pakka kar loon, kya main order ${n} confirm kar doon?`,
    cancelAsk: (n) => `Pakka kar loon, kya aap order ${n} cancel karna chahte hain?`,
    addressAsk: (a) => `Main repeat karti hoon: ${a}. Kya yeh sahi hai?`,
    confirmed: (n) => `Ho gaya, order ${n} confirm hai. Jaldi aap tak pahunch jayega.`,
    cancelled: (n) => `Theek hai, maine team ko order ${n} cancel karne ke liye bol diya hai.`,
    addressSaved: 'Dhanyavaad, naya address humari team ko is delivery ke liye bhej diya hai.',
    reattempt: 'Dhanyavaad, maine team ko dobara delivery karwane ke liye bol diya hai.',
    actionFailed:
      'Sorry, abhi yeh update nahi ho paaya. Humari team ise dekh kar aapse contact karegi.',
    handover: 'Main yeh humari team ko de rahi hoon. Koi jaldi aapko call ya WhatsApp karega.',
    noProblem: 'Koi baat nahi, main kuch nahi badal rahi.',
    busy: 'Koi baat nahi, hum aapko WhatsApp par message kar denge.',
    wrapUp: 'Humara time lagbhag khatam ho gaya hai.',
    goodbye: 'Aapke time ke liye dhanyavaad. Aapka din achha ho!',
    trouble: 'Sorry, meri taraf se problem aa rahi hai. Humari team jaldi aapse contact karegi.',
    unclear: 'Sorry, main samajh nahi paayi. Kya aap phir se bata sakte hain?',
    noPayment:
      'Main call par payment nahi le sakti. Aap delivery par cash de sakte hain, ya WhatsApp message ke link se pay kar sakte hain.',
  },
};

export type FixedLine = Exclude<
  keyof (typeof LINES)['en'],
  | 'disclosure'
  | 'hello'
  | 'open'
  | 'confirmAsk'
  | 'cancelAsk'
  | 'addressAsk'
  | 'confirmed'
  | 'cancelled'
>;

export function fixedLine(lang: VoiceLanguage, key: FixedLine): string {
  return LINES[coreLang(lang)][key];
}

/**
 * The first thing said on every AI call: the disclosure (always first, in the call's language),
 * then hello and the purpose. Meta plays its own recording announcement too when recording is on.
 */
export function openingLine(
  lang: VoiceLanguage,
  purpose: VoiceSessionPurpose,
  facts: LineFacts,
): string {
  const L = LINES[coreLang(lang)];
  return [L.disclosure(facts.recording), L.hello(facts), L.open[purpose](facts)]
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------------------------
// The reasoning model: prompt, output and its checks
// ---------------------------------------------------------------------------------------------

export const VOICE_ACTIONS = [
  'none',
  'confirm_cod',
  'cancel_cod',
  'update_address',
  'request_reattempt',
  'handover',
] as const;
export type VoiceAction = (typeof VOICE_ACTIONS)[number];

export const VOICE_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    say: {
      type: 'string',
      description:
        'What to say next, as spoken words: 1–2 short sentences, no lists, links or emoji.',
    },
    language: { type: 'string', enum: [...VOICE_LANGUAGES] },
    action: { type: 'string', enum: [...VOICE_ACTIONS] },
    address: {
      type: 'string',
      description: 'For update_address: the full new address as the customer said it; else empty.',
    },
    reason: { type: 'string', description: 'For handover: why, in a few words; else empty.' },
    end_call: { type: 'boolean', description: 'True when the conversation is finished.' },
  },
  required: ['say', 'language', 'action', 'address', 'reason', 'end_call'],
  additionalProperties: false,
} as const;

export interface VoiceOutput {
  say: string;
  language: VoiceLanguage | null;
  action: VoiceAction;
  address: string;
  reason: string;
  endCall: boolean;
}

/** Validate the model's answer; null when unusable. */
export function parseVoiceOutput(raw: unknown): VoiceOutput | null {
  const o = obj(raw);
  if (typeof o.say !== 'string' || typeof o.end_call !== 'boolean') return null;
  const action = VOICE_ACTIONS.find((a) => a === o.action) ?? 'none';
  const say = cleanSpoken(o.say);
  if (!say && action === 'none' && !o.end_call) return null;
  return {
    say,
    language: VOICE_LANGUAGES.find((l) => l === o.language) ?? null,
    action,
    address:
      typeof o.address === 'string' ? o.address.trim().replace(/\s+/g, ' ').slice(0, 400) : '',
    reason: typeof o.reason === 'string' ? o.reason.trim().slice(0, 200) : '',
    endCall: o.end_call,
  };
}

/** Text fit to be spoken: no markdown, links or emoji; short. */
export function cleanSpoken(text: string): string {
  return [
    ...text
      .replace(/https?:\/\/\S+/g, '')
      .replace(/[*_#`>|[\]]/g, '')
      .replace(/\p{Extended_Pictographic}/gu, '')
      .replace(/\s+/g, ' ')
      .trim(),
  ]
    .slice(0, VOICE_LIMITS.sayChars)
    .join('');
}

/** A spoken address is usable: long enough, with a 6-digit Indian pincode. */
export function addressUsable(address: string): boolean {
  const a = address.trim();
  return a.length >= 15 && /\b[1-9]\d{2}\s?\d{3}\b/.test(a);
}

export interface VoiceKnowledge {
  title: string;
  content: string;
}

/** The stable system prompt (cached): persona, rules, purpose list and knowledge. */
export function buildVoiceSystemPrompt(input: {
  brand: string;
  settings: VoiceAgentSettings;
  knowledge: VoiceKnowledge[];
}): string {
  const s = input.settings;
  const langs = s.language.allowed.map((l) => VOICE_LANGUAGE_INFO[l].label).join(', ');
  const lines = [
    `You are ${s.persona.name}, the AI voice assistant of ${input.brand}, an Indian online store, speaking on a WhatsApp phone call. Your words are turned into speech, and the customer's speech into text, so the text you get may have small mistakes.`,
    '',
    '# How to speak',
    '- One or two short sentences per turn, like a polite call-centre agent. No lists, links, emoji or symbols.',
    `- Speak the customer's language: ${langs}. Hinglish means Hindi in Latin letters mixed with English words. Put the language you used in "language".`,
    '- Say amounts like "999 rupees" and order numbers digit by digit.',
    '- Use only the store information and the customer context given to you. Never invent prices, offers, dates, stock or policies. If you do not know, say the team will get back, and hand over.',
    '',
    '# Never',
    '- Never ask for, accept, repeat or write down card numbers, CVV, expiry, UPI PIN, OTP, passwords or bank details. You cannot take payments by voice. If the customer wants to pay online, say they can pay on delivery or use the link in the store’s WhatsApp message.',
    '- Never promise refunds, replacements, discounts or compensation.',
    '- Never pretend to be a human. If asked, say you are an AI assistant.',
    '- Never discuss anything unrelated to the store.',
    '',
    '# Actions (put one in "action"; the system asks the customer to confirm before acting)',
    '- confirm_cod: the customer clearly wants their cash-on-delivery order delivered.',
    '- cancel_cod: the customer clearly wants to cancel their cash-on-delivery order.',
    '- update_address: the customer gave a new or complete delivery address; put it in "address" with the pincode.',
    '- request_reattempt: the customer wants the courier to try delivering again.',
    '- handover: the customer wants a person, is upset, has a complaint, a payment problem, a refund or return request, or you cannot help. Put why in "reason".',
    '- none: just talking.',
    'Set end_call to true only after saying goodbye, when nothing is left.',
  ];
  const disabled = [
    !s.actions.confirmCod && 'confirm_cod',
    !s.actions.cancelCod && 'cancel_cod',
    !s.actions.updateAddress && 'update_address',
  ].filter(Boolean);
  if (disabled.length)
    lines.push(
      `The store has turned off: ${disabled.join(', ')}. For those, use handover instead.`,
    );
  if (s.persona.instructions)
    lines.push('', "# The store's own script and instructions", s.persona.instructions);
  lines.push('', '# Store information');
  if (!input.knowledge.length) lines.push('No store information has been added yet.');
  let used = 0;
  for (const k of input.knowledge) {
    const block = `## ${k.title}\n${k.content}`;
    if (used + block.length > 30_000) break;
    used += block.length;
    lines.push(block);
  }
  return lines.join('\n');
}

export interface VoiceOrderFacts {
  id: string;
  number: string;
  total: string;
  payment: 'cod' | 'prepaid' | string;
  status: string;
  /** COD order still waiting for a decision (confirm or cancel possible). */
  codOpen: boolean;
  shipped: boolean;
}

/** Per-turn context (not cached): purpose, customer, orders, time left. */
export function buildVoiceContext(input: {
  purpose: VoiceSessionPurpose;
  firstName: string | null;
  language: VoiceLanguage;
  order: VoiceOrderFacts | null;
  otherOrders: VoiceOrderFacts[];
  memories: string[];
  issue: string | null;
  secondsLeft: number;
  pending: PendingAction | null;
  moreKnowledge: VoiceKnowledge[];
}): string {
  const out = [
    `Call purpose: ${VOICE_PURPOSE_INFO[input.purpose].label}.`,
    `Customer first name: ${input.firstName?.trim() || 'not known'}.`,
    `Speak now in: ${VOICE_LANGUAGE_INFO[input.language].label}.`,
    `Seconds left on this call: ${Math.max(0, Math.round(input.secondsLeft))}.`,
  ];
  if (input.issue) out.push(`Reason for this call: ${input.issue}.`);
  const o = (x: VoiceOrderFacts) =>
    `${x.number}, ${x.total}, ${x.payment === 'cod' ? 'cash on delivery' : 'paid online'}, status: ${x.status}${x.codOpen ? ', waiting for COD confirmation' : ''}`;
  if (input.order) out.push(`This call is about order ${o(input.order)}.`);
  if (input.otherOrders.length) {
    out.push('Recent orders:');
    for (const x of input.otherOrders) out.push(`- ${o(x)}`);
  }
  if (input.memories.length) {
    out.push('What we know about the customer:');
    for (const m of input.memories.slice(-15)) out.push(`- ${m}`);
  }
  if (input.pending)
    out.push(
      `Waiting for the customer to say yes or no to: ${input.pending.type.replace(/_/g, ' ')}.`,
    );
  if (input.secondsLeft < 40) out.push('Time is nearly up: wrap up politely now.');
  if (input.moreKnowledge.length) {
    out.push('More store information:');
    for (const k of input.moreKnowledge) out.push(`## ${k.title}\n${k.content}`);
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------------------------
// The turn: rules first, then the model, then the guard
// ---------------------------------------------------------------------------------------------

export interface PendingAction {
  type: 'confirm_cod' | 'cancel_cod' | 'update_address';
  address?: string;
}

export interface VoiceState {
  pending: PendingAction | null;
  unclear: number;
  paymentWarnings: number;
  done: VoiceAction[];
}

export const EMPTY_VOICE_STATE: VoiceState = {
  pending: null,
  unclear: 0,
  paymentWarnings: 0,
  done: [],
};

export function parseVoiceState(raw: unknown): VoiceState {
  const o = obj(raw);
  const p = obj(o.pending);
  const type = (['confirm_cod', 'cancel_cod', 'update_address'] as const).find((t) => t === p.type);
  return {
    pending: type
      ? { type, ...(typeof p.address === 'string' ? { address: p.address.slice(0, 400) } : {}) }
      : null,
    unclear: Number.isInteger(o.unclear) ? (o.unclear as number) : 0,
    paymentWarnings: Number.isInteger(o.paymentWarnings) ? (o.paymentWarnings as number) : 0,
    done: arr(o.done).filter((a): a is VoiceAction => VOICE_ACTIONS.includes(a as VoiceAction)),
  };
}

export interface TurnContext {
  purpose: VoiceSessionPurpose;
  settings: VoiceAgentSettings;
  language: VoiceLanguage;
  order: VoiceOrderFacts | null;
  elapsedSeconds: number;
  /** Customer turns before this one. */
  turns: number;
  state: VoiceState;
}

/** An action the db layer carries out, with what to say if it worked or not. */
export interface ExecAction {
  type: 'confirm_cod' | 'cancel_cod' | 'update_address' | 'request_reattempt';
  orderId: string | null;
  address?: string;
  sayOnSuccess: string;
  sayOnFailure: string;
}

export interface TurnDecision {
  say: string;
  language: VoiceLanguage;
  execute: ExecAction | null;
  handover: { reason: string } | null;
  end: boolean;
  state: VoiceState;
  /** What is stored of the customer's words. */
  heard: string;
  /** How the turn was decided, for the transcript: rule, model or guard. */
  by: 'rule' | 'model' | 'guard';
  note?: string;
}

/** The action the purpose and settings allow, or null. */
export function actionAllowed(
  action: VoiceAction,
  ctx: Pick<TurnContext, 'purpose' | 'settings' | 'order' | 'state'>,
): boolean {
  const o = ctx.order;
  const s = ctx.settings;
  if (ctx.state.done.includes(action) && action !== 'handover') return false;
  switch (action) {
    case 'confirm_cod':
      return s.actions.confirmCod && !!o && o.payment === 'cod' && o.codOpen;
    case 'cancel_cod':
      return s.actions.cancelCod && !!o && o.payment === 'cod' && o.codOpen && !o.shipped;
    case 'update_address':
      return (
        s.actions.updateAddress &&
        !!o &&
        ['cod_confirmation', 'address_check', 'delivery_failed', 'inbound'].includes(ctx.purpose) &&
        (ctx.purpose === 'delivery_failed' || !o.shipped)
      );
    case 'request_reattempt':
      return !!o && (ctx.purpose === 'delivery_failed' || (ctx.purpose === 'inbound' && o.shipped));
    case 'handover':
    case 'none':
      return true;
  }
}

/**
 * Rules before the model: payment details, asking for a person, yes/no to a pending action, and
 * the time limit. Returns a decision when the rules settle the turn, else null (ask the model).
 */
export function decideByRules(ctx: TurnContext, customerText: string): TurnDecision | null {
  const lang = nextLanguage(ctx.settings, ctx.language, customerText);
  const L = LINES[coreLang(lang)];
  const intent = customerIntent(customerText);
  const heard =
    intent === 'payment_details' ? '[payment details removed]' : redactTranscript(customerText);
  const base = {
    language: lang,
    heard,
    execute: null,
    handover: null,
    end: false,
    by: 'rule' as const,
  };
  const n = ctx.order?.number ?? '';
  const st = { ...ctx.state, done: [...ctx.state.done] };

  if (
    ctx.turns + 1 >= VOICE_LIMITS.maxTurns ||
    ctx.elapsedSeconds >= ctx.settings.maxCallSeconds - 15
  ) {
    const open = ctx.state.pending;
    return {
      ...base,
      say: `${L.wrapUp} ${open ? L.handover : ''} ${L.goodbye}`.replace(/\s+/g, ' ').trim(),
      handover: open ? { reason: 'call time ran out before the customer decided' } : null,
      end: true,
      state: { ...st, pending: null },
      note: 'time limit',
    };
  }
  if (intent === 'payment_details') {
    st.paymentWarnings++;
    if (st.paymentWarnings >= 2)
      return {
        ...base,
        say: `${L.paymentRefusal} ${L.handover}`,
        handover: { reason: 'customer kept offering payment details' },
        end: true,
        state: st,
        note: 'payment details refused',
      };
    return {
      ...base,
      say: `${L.paymentRefusal} ${L.noPayment}`,
      state: st,
      note: 'payment details refused',
    };
  }
  if (intent === 'human')
    return {
      ...base,
      say: `${L.handover} ${L.goodbye}`,
      handover: { reason: 'customer asked for a person' },
      end: true,
      state: { ...st, pending: null },
    };
  if (intent === 'busy' && !ctx.state.pending && ctx.turns === 0 && ctx.purpose !== 'inbound')
    return { ...base, say: `${L.busy} ${L.goodbye}`, end: true, state: st, note: 'customer busy' };

  const p = ctx.state.pending;
  if (p && (intent === 'yes' || intent === 'no' || intent === 'cancel')) {
    // "Cancel" while we wait on a cancel question is a yes; while we wait on confirm it is a switch.
    const yes = intent === 'yes' || (intent === 'cancel' && p.type === 'cancel_cod');
    if (intent === 'cancel' && p.type !== 'cancel_cod') {
      if (!actionAllowed('cancel_cod', ctx))
        return {
          ...base,
          say: L.handover,
          handover: { reason: 'customer wants to cancel; the agent may not cancel this order' },
          state: { ...st, pending: null },
        };
      return { ...base, say: L.cancelAsk(n), state: { ...st, pending: { type: 'cancel_cod' } } };
    }
    if (!yes) {
      // No to "shall we confirm?" on a COD call: ask whether to cancel instead (once).
      if (p.type === 'confirm_cod' && actionAllowed('cancel_cod', ctx))
        return { ...base, say: L.cancelAsk(n), state: { ...st, pending: { type: 'cancel_cod' } } };
      if (p.type === 'confirm_cod')
        return {
          ...base,
          say: `${L.handover} ${L.goodbye}`,
          handover: { reason: 'customer did not confirm the COD order' },
          end: true,
          state: { ...st, pending: null },
        };
      return { ...base, say: L.noProblem, state: { ...st, pending: null } };
    }
    if (!actionAllowed(p.type, ctx))
      return {
        ...base,
        say: L.handover,
        handover: { reason: `${p.type.replace(/_/g, ' ')} not allowed now` },
        state: { ...st, pending: null },
      };
    st.done.push(p.type);
    const exec: ExecAction =
      p.type === 'confirm_cod'
        ? {
            type: p.type,
            orderId: ctx.order!.id,
            sayOnSuccess: L.confirmed(n),
            sayOnFailure: L.actionFailed,
          }
        : p.type === 'cancel_cod'
          ? {
              type: p.type,
              orderId: ctx.order!.id,
              sayOnSuccess: L.cancelled(n),
              sayOnFailure: L.actionFailed,
            }
          : {
              type: p.type,
              orderId: ctx.order?.id ?? null,
              address: p.address ?? '',
              sayOnSuccess: L.addressSaved,
              sayOnFailure: L.actionFailed,
            };
    // A COD call is done once the order is decided; an inbound call goes on.
    const end = ctx.purpose !== 'inbound';
    return {
      ...base,
      say: end ? L.goodbye : '',
      execute: exec,
      end,
      state: { ...st, pending: null },
      note: `customer said yes to ${p.type.replace(/_/g, ' ')}`,
    };
  }
  if (intent === 'repeat' && p) {
    const ask =
      p.type === 'confirm_cod'
        ? L.confirmAsk(n)
        : p.type === 'cancel_cod'
          ? L.cancelAsk(n)
          : L.addressAsk(p.address ?? '');
    return { ...base, say: ask, state: st };
  }
  return null;
}

/**
 * The model's answer checked and turned into a decision. Actions that change an order are never
 * carried out on the model's word: they become a yes/no question first (decideByRules acts on
 * the customer's yes). null output (the model failed) hands over politely.
 */
export function decideFromModel(
  ctx: TurnContext,
  customerText: string,
  out: VoiceOutput | null,
): TurnDecision {
  const ruleLang = nextLanguage(ctx.settings, ctx.language, customerText);
  const heard = redactTranscript(customerText);
  const st = { ...ctx.state, done: [...ctx.state.done] };
  if (!out) {
    const L = LINES[coreLang(ruleLang)];
    return {
      say: L.trouble,
      language: ruleLang,
      heard,
      execute: null,
      handover: { reason: 'the AI could not answer' },
      end: true,
      state: st,
      by: 'guard',
      note: 'model failed',
    };
  }
  const lang =
    out.language && ctx.settings.language.allowed.includes(out.language) ? out.language : ruleLang;
  const L = LINES[coreLang(lang)];
  const n = ctx.order?.number ?? '';
  let say = out.say;
  let by: TurnDecision['by'] = 'model';
  let note: string | undefined;
  if (asksForPaymentDetails(say)) {
    say = L.noPayment;
    by = 'guard';
    note = 'model reply asked for payment details; replaced';
  }
  const base = { language: lang, heard, execute: null, by, ...(note ? { note } : {}) };

  switch (out.action) {
    case 'confirm_cod':
    case 'cancel_cod':
      if (!actionAllowed(out.action, ctx))
        return {
          ...base,
          say: `${say} ${L.handover}`.trim(),
          handover: {
            reason: `customer wants ${out.action.replace(/_/g, ' ')}; not possible on this call`,
          },
          end: false,
          state: { ...st, pending: null },
        };
      return {
        ...base,
        say: out.action === 'confirm_cod' ? L.confirmAsk(n) : L.cancelAsk(n),
        handover: null,
        end: false,
        state: { ...st, pending: { type: out.action } },
      };
    case 'update_address':
      if (!actionAllowed('update_address', ctx))
        return {
          ...base,
          say: `${say} ${L.handover}`.trim(),
          handover: { reason: 'customer wants to change the address' },
          end: false,
          state: { ...st, pending: null },
        };
      if (!addressUsable(out.address))
        return { ...base, say: say || L.unclear, handover: null, end: false, state: st };
      return {
        ...base,
        say: L.addressAsk(out.address),
        handover: null,
        end: false,
        state: { ...st, pending: { type: 'update_address', address: out.address } },
      };
    case 'request_reattempt':
      if (!actionAllowed('request_reattempt', ctx))
        return {
          ...base,
          say: `${say} ${L.handover}`.trim(),
          handover: { reason: 'customer wants another delivery try' },
          end: false,
          state: st,
        };
      st.done.push('request_reattempt');
      return {
        ...base,
        say: ctx.purpose === 'inbound' ? '' : L.goodbye,
        execute: {
          type: 'request_reattempt',
          orderId: ctx.order!.id,
          sayOnSuccess: L.reattempt,
          sayOnFailure: L.actionFailed,
        },
        handover: null,
        end: ctx.purpose !== 'inbound',
        state: st,
      };
    case 'handover':
      return {
        ...base,
        say: say || L.handover,
        handover: { reason: out.reason || 'needs a person' },
        end: true,
        state: { ...st, pending: null },
      };
    default: {
      if (!say) {
        st.unclear++;
        if (st.unclear >= 3)
          return {
            ...base,
            say: `${L.handover} ${L.goodbye}`,
            handover: { reason: 'could not understand the customer' },
            end: true,
            state: st,
          };
        return { ...base, say: L.unclear, handover: null, end: false, state: st };
      }
      return { ...base, say, handover: null, end: out.endCall, state: { ...st, unclear: 0 } };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// After the call: outcome, summary, charge
// ---------------------------------------------------------------------------------------------

export type VoiceOutcome =
  | 'confirmed'
  | 'cancelled'
  | 'address_updated'
  | 'reattempt_requested'
  | 'handover'
  | 'resolved'
  | 'no_answer'
  | 'declined'
  | 'failed'
  | 'ended_early';

export const VOICE_OUTCOME_LABELS: Record<VoiceOutcome, string> = {
  confirmed: 'Order confirmed',
  cancelled: 'Cancellation requested',
  address_updated: 'New address given',
  reattempt_requested: 'Another delivery try asked',
  handover: 'Handed to the team',
  resolved: 'Answered',
  no_answer: 'No answer',
  declined: 'Declined',
  failed: 'Failed',
  ended_early: 'Ended early',
};

/** The call's outcome from what happened (the strongest result wins). */
export function voiceOutcome(input: {
  done: VoiceAction[];
  handover: boolean;
  answered: boolean;
  customerTurns: number;
  failed?: boolean;
  declined?: boolean;
}): VoiceOutcome {
  if (input.failed) return 'failed';
  if (input.declined) return 'declined';
  if (!input.answered) return 'no_answer';
  if (input.done.includes('confirm_cod')) return 'confirmed';
  if (input.done.includes('cancel_cod')) return 'cancelled';
  if (input.done.includes('update_address')) return 'address_updated';
  if (input.done.includes('request_reattempt')) return 'reattempt_requested';
  if (input.handover) return 'handover';
  return input.customerTurns > 0 ? 'resolved' : 'ended_early';
}

export interface TranscriptLine {
  from: 'agent' | 'customer' | 'system';
  text: string;
  at: string;
  language?: VoiceLanguage;
}

const mmss = (s: number) =>
  `${Math.floor(Math.max(0, s) / 60)}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, '0')}`;

/** One plain line for the contact timeline and the calls log. */
export function summarizeVoiceCall(input: {
  purpose: VoiceSessionPurpose;
  outcome: VoiceOutcome;
  language: VoiceLanguage;
  durationSeconds: number;
  orderNumber: string | null;
  handoverReason: string | null;
  address?: string | null;
  customerTurns: number;
}): string {
  const head = `AI voice call (${VOICE_PURPOSE_INFO[input.purpose].label}, ${VOICE_LANGUAGE_INFO[input.language].label}, ${mmss(input.durationSeconds)})`;
  const ord = input.orderNumber ? ` order ${input.orderNumber}` : ' the order';
  const what: Record<VoiceOutcome, string> = {
    confirmed: `the customer confirmed${ord}.`,
    cancelled: `the customer asked to cancel${ord}. Cancel it in Shopify.`,
    address_updated: `the customer gave a new address${input.address ? `: ${input.address}` : ''}. Update it before shipping.`,
    reattempt_requested: `the customer asked for another delivery try of${ord}.`,
    handover: `handed to the team${input.handoverReason ? ` (${input.handoverReason})` : ''}.`,
    resolved: `answered the customer’s questions (${input.customerTurns} ${input.customerTurns === 1 ? 'reply' : 'replies'}).`,
    no_answer: 'the customer did not pick up.',
    declined: 'the customer declined the call.',
    failed: 'the call could not be completed.',
    ended_early: 'the customer hung up before saying anything.',
  };
  return `${head}: ${what[input.outcome]}`.slice(0, 1000);
}

/** Default price of AI voice minutes to the brand [HYPOTHESIS; set VOICE_AGENT_INR_PER_MINUTE]. */
export const DEFAULT_VOICE_INR_PER_MINUTE = 6;

/** Billed time: 6-second pulses, a part pulse counts whole (like Meta's calling pulses). */
export function voiceBillableSeconds(durationSeconds: number): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return 0;
  return Math.ceil(durationSeconds / 6) * 6;
}

export function voiceChargeInr(
  durationSeconds: number,
  perMinute = DEFAULT_VOICE_INR_PER_MINUTE,
): number {
  const billed = voiceBillableSeconds(durationSeconds);
  const rate =
    Number.isFinite(perMinute) && perMinute >= 0 ? perMinute : DEFAULT_VOICE_INR_PER_MINUTE;
  return Math.round((billed / 60) * rate * 10_000) / 10_000;
}

// ---------------------------------------------------------------------------------------------
// Sample scripts for the sandbox (Settings → Voice agent → Try a call)
// ---------------------------------------------------------------------------------------------

export interface VoiceSampleScript {
  id: string;
  label: string;
  purpose: VoiceSessionPurpose;
  language: VoiceLanguage;
  lines: string[];
}

export const VOICE_SAMPLE_SCRIPTS: VoiceSampleScript[] = [
  {
    id: 'cod_yes_hinglish',
    label: 'COD confirmation, customer says yes (Hinglish)',
    purpose: 'cod_confirmation',
    language: 'hinglish',
    lines: ['Haan ji, confirm kar do'],
  },
  {
    id: 'cod_cancel_en',
    label: 'COD confirmation, customer cancels (English)',
    purpose: 'cod_confirmation',
    language: 'en',
    lines: ['No, I don’t want it anymore', 'Yes, cancel it'],
  },
  {
    id: 'address_hi',
    label: 'Address check, new address (Hindi)',
    purpose: 'address_check',
    language: 'hi',
    lines: ['फ्लैट 12, शांति अपार्टमेंट, एमजी रोड, पुणे 411001', 'हाँ, सही है'],
  },
  {
    id: 'payment_guard',
    label: 'Customer tries to read out a card number',
    purpose: 'inbound',
    language: 'en',
    lines: ['Can I pay now? My card number is 4111 1111 1111 1111', 'Okay, thanks, bye'],
  },
  {
    id: 'human',
    label: 'Customer asks for a person',
    purpose: 'inbound',
    language: 'hinglish',
    lines: ['Mujhe kisi insaan se baat karni hai'],
  },
];

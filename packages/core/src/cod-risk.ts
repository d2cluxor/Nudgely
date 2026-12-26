/**
 * COD address check and RTO risk score (BUILD-PLAN C7).
 *
 * RTO ("return to origin") is a cash-on-delivery parcel that was not accepted and came back.
 * This module gives every COD order:
 *   1. an address check (plain rules about Indian addresses and pincodes), and
 *   2. a rule-based RTO risk score built ONLY from the brand's own store history.
 *
 * Product rule (docs/plan/01): the score is explainable and additive. Every point comes with a
 * plain-English reason that carries the real numbers. Never call it AI, ML or a network prediction.
 *
 * Pure and deterministic: no clock, no I/O. Callers pass the IST hour and the store aggregates.
 * Every threshold and point value marked HYPOTHESIS is a starting point to tune on real stores.
 */

// ---- address types ---------------------------------------------------------------------------

export interface ShippingAddress {
  name: string | null;
  address1: string | null;
  address2: string | null;
  city: string | null;
  province: string | null;
  provinceCode: string | null;
  zip: string | null;
  countryCode: string | null;
  phone: string | null;
}

export type AddressIssue =
  | 'missing_address'
  | 'too_short'
  | 'no_house_number'
  | 'placeholder_text'
  | 'repeated_text'
  | 'missing_city'
  | 'missing_pincode'
  | 'invalid_pincode'
  | 'pincode_state_mismatch'
  | 'not_india'
  | 'missing_phone';

export const ADDRESS_ISSUES: readonly AddressIssue[] = [
  'missing_address',
  'placeholder_text',
  'not_india',
  'missing_pincode',
  'invalid_pincode',
  'pincode_state_mismatch',
  'too_short',
  'no_house_number',
  'repeated_text',
  'missing_city',
  'missing_phone',
];

/**
 * label: shown to the merchant. ask: a short phrase for a WhatsApp message to the customer.
 * severity HYPOTHESIS: 'major' when the courier very likely cannot deliver (or COD is impossible),
 * 'minor' when a delivery person can usually still find the place or call.
 */
export const ADDRESS_ISSUE_INFO: Record<
  AddressIssue,
  { label: string; ask: string; severity: 'minor' | 'major' }
> = {
  missing_address: { label: 'No street address', ask: 'your full address', severity: 'major' },
  placeholder_text: {
    label: 'Address looks like dummy text',
    ask: 'your full address',
    severity: 'major',
  },
  not_india: {
    label: 'Address is outside India',
    ask: 'your delivery address in India',
    severity: 'major',
  },
  missing_pincode: { label: 'No pincode', ask: 'your pincode', severity: 'major' },
  invalid_pincode: {
    label: 'Pincode is not valid',
    ask: 'your correct 6-digit pincode',
    severity: 'major',
  },
  pincode_state_mismatch: {
    label: 'Pincode does not match the state',
    ask: 'your correct pincode and state',
    severity: 'major',
  },
  too_short: {
    label: 'Address is very short',
    ask: 'your full address with street and area',
    severity: 'minor',
  },
  no_house_number: {
    label: 'No house or flat number',
    ask: 'your house or flat number',
    severity: 'minor',
  },
  repeated_text: {
    label: 'Address has repeated text',
    ask: 'your full address',
    severity: 'minor',
  },
  missing_city: { label: 'No city', ask: 'your city', severity: 'minor' },
  missing_phone: {
    label: 'No phone number on the address',
    ask: 'a phone number for the delivery person',
    severity: 'minor',
  },
};

export type AddressQuality = 'good' | 'check' | 'poor';

export interface AddressCheck {
  quality: AddressQuality;
  issues: AddressIssue[];
  /** Normalised 6 digits if valid. */
  pincode: string | null;
  /** Trimmed, title-cased, max 80 chars. */
  city: string | null;
  /** Canonical Indian state/UT name from provinceCode/province, else from pincode when unambiguous. */
  state: string | null;
}

// ---- states, province codes, pincode circles ------------------------------------------------

const AP = 'Andhra Pradesh';
const AR = 'Arunachal Pradesh';
const AS = 'Assam';
const BR = 'Bihar';
const CG = 'Chhattisgarh';
const GA = 'Goa';
const GJ = 'Gujarat';
const HR = 'Haryana';
const HP = 'Himachal Pradesh';
const JH = 'Jharkhand';
const KA = 'Karnataka';
const KL = 'Kerala';
const MP = 'Madhya Pradesh';
const MH = 'Maharashtra';
const MN = 'Manipur';
const ML = 'Meghalaya';
const MZ = 'Mizoram';
const NL = 'Nagaland';
const OD = 'Odisha';
const PB = 'Punjab';
const RJ = 'Rajasthan';
const SK = 'Sikkim';
const TN = 'Tamil Nadu';
const TS = 'Telangana';
const TR = 'Tripura';
const UP = 'Uttar Pradesh';
const UK = 'Uttarakhand';
const WB = 'West Bengal';
const AN = 'Andaman and Nicobar Islands';
const CH = 'Chandigarh';
const DNHDD = 'Dadra and Nagar Haveli and Daman and Diu';
const DL = 'Delhi';
const JK = 'Jammu and Kashmir';
const LA = 'Ladakh';
const LD = 'Lakshadweep';
const PY = 'Puducherry';

/** Shopify / ISO 3166-2:IN province codes (old and new spellings) → canonical name. */
const PROVINCE_CODES: Record<string, string> = {
  AN,
  AP,
  AR,
  AS,
  BR,
  CH,
  CG,
  CT: CG,
  DN: DNHDD,
  DD: DNHDD,
  DH: DNHDD,
  DL,
  GA,
  GJ,
  HR,
  HP,
  JK,
  JH,
  KA,
  KL,
  LA,
  LD,
  MP,
  MH,
  MN,
  ML,
  MZ,
  NL,
  OR: OD,
  OD,
  PY,
  PB,
  RJ,
  SK,
  TN,
  TS,
  TG: TS,
  TR,
  UP,
  UK,
  UT: UK,
  WB,
};

const ALL_STATES = [
  AP,
  AR,
  AS,
  BR,
  CG,
  GA,
  GJ,
  HR,
  HP,
  JH,
  KA,
  KL,
  MP,
  MH,
  MN,
  ML,
  MZ,
  NL,
  OD,
  PB,
  RJ,
  SK,
  TN,
  TS,
  TR,
  UP,
  UK,
  WB,
  AN,
  CH,
  DNHDD,
  DL,
  JK,
  LA,
  LD,
  PY,
];

function nameKey(s: string): string {
  return s
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z]/g, '');
}

/** Normalised province name (letters only, '&' → 'and') → canonical name. */
const PROVINCE_NAMES: Record<string, string> = (() => {
  const m: Record<string, string> = {};
  for (const s of ALL_STATES) m[nameKey(s)] = s;
  const variants: Record<string, string> = {
    orissa: OD,
    pondicherry: PY,
    uttaranchal: UK,
    chattisgarh: CG,
    chhatisgarh: CG,
    chhattisgarh: CG,
    telengana: TS,
    newdelhi: DL,
    nctofdelhi: DL,
    delhinct: DL,
    nationalcapitalterritoryofdelhi: DL,
    jammukashmir: JK,
    andamanandnicobar: AN,
    andamannicobar: AN,
    andamannicobarislands: AN,
    dadraandnagarhaveli: DNHDD,
    dadranagarhaveli: DNHDD,
    damananddiu: DNHDD,
    damandiu: DNHDD,
    dadranagarhavelidamandiu: DNHDD,
    tamilnad: TN,
  };
  return { ...m, ...variants };
})();

/**
 * India Post: first two digits of a pincode → states/UTs it can belong to. Deliberately
 * permissive where circles overlap or straddle borders, so a mismatch only fires when clearly wrong.
 */
const PINCODE_PREFIX_STATES: Record<string, string[]> = (() => {
  const m: Record<string, string[]> = {};
  const set = (from: number, to: number, states: string[]): void => {
    for (let p = from; p <= to; p++) m[String(p)] = states;
  };
  set(11, 11, [DL]);
  set(12, 13, [HR]);
  set(14, 15, [PB]);
  set(16, 16, [PB, CH, HR]);
  set(17, 17, [HP]);
  set(18, 18, [JK]);
  set(19, 19, [JK, LA]);
  set(20, 28, [UP]);
  set(24, 26, [UP, UK]);
  set(30, 34, [RJ]);
  set(36, 39, [GJ]);
  set(36, 36, [GJ, DNHDD]); // Diu 362xxx
  set(39, 39, [GJ, DNHDD]); // Silvassa / Daman 396xxx
  set(40, 44, [MH]);
  set(40, 40, [MH, GA]); // Goa 403xxx
  set(45, 48, [MP]);
  set(49, 49, [CG]);
  set(50, 50, [TS, AP]);
  set(51, 53, [AP]);
  set(53, 53, [AP, PY]); // Yanam 533xxx
  set(56, 59, [KA]);
  set(60, 64, [TN]);
  set(60, 60, [TN, PY]); // Puducherry 605xxx, Karaikal 609xxx
  set(67, 69, [KL]);
  set(67, 67, [KL, PY]); // Mahe 673xxx
  set(68, 68, [KL, LD]); // Lakshadweep 682xxx
  set(70, 74, [WB]);
  set(73, 73, [WB, SK]); // Sikkim 737xxx
  set(74, 74, [WB, AN]); // Andaman and Nicobar 744xxx
  set(75, 77, [OD]);
  set(78, 78, [AS]);
  set(79, 79, [AS, AR, MN, ML, MZ, NL, TR]);
  set(80, 80, [BR]);
  set(81, 83, [BR, JH]);
  set(84, 85, [BR]);
  return m;
})();

/** States/UTs a pincode's first two digits can belong to (India Post circles), or null if the prefix is not valid. */
export function pincodeStates(pincode: string): string[] | null {
  const digits = pincode.replace(/\s+/g, '');
  if (!/^[1-9][0-9]/.test(digits)) return null;
  const states = PINCODE_PREFIX_STATES[digits.slice(0, 2)];
  return states ? [...states] : null;
}

function canonicalState(code: string | null, name: string | null): string | null {
  const c = (code ?? '').trim().toUpperCase().replace(/^IN-/, '');
  if (c && PROVINCE_CODES[c]) return PROVINCE_CODES[c];
  const n = (name ?? '').trim();
  if (!n) return null;
  const byName = PROVINCE_NAMES[nameKey(n)];
  if (byName) return byName;
  const asCode = n.toUpperCase().replace(/^IN-/, '');
  return PROVINCE_CODES[asCode] ?? null;
}

// ---- address text rules ----------------------------------------------------------------------

/** Whole-line junk (after lower-casing and stripping punctuation at the ends). */
const PLACEHOLDER_WORDS = new Set([
  'test',
  'testing',
  'tester',
  'asdf',
  'qwerty',
  'xyz',
  'abc',
  'abcd',
  'na',
  'n/a',
  'none',
  'null',
  'nil',
  'same',
  'home',
  'address',
  'dummy',
  'sample',
  'xxx',
  'xx',
  'x',
  'aaa',
  'undefined',
  'nothing',
  'no',
  'nope',
]);

const KEYBOARD_ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm', '1234567890'];

/** Words that stand in for a house number. 'near' / 'opp' deliberately do NOT count. */
const HOUSE_WORDS = new Set([
  'flat',
  'house',
  'hno',
  'plot',
  'door',
  'room',
  'block',
  'tower',
  'wing',
  'villa',
  'bungalow',
  'apartment',
  'apartments',
  'apt',
  'floor',
  'building',
  'bldg',
  'chawl',
  'quarter',
  'quarters',
  'qtr',
  'shop',
  'office',
  'bhawan',
  'bhavan',
  'niwas',
  'nivas',
  'kothi',
  'haveli',
  // Rural addresses often have no number; these identify the place well enough.
  'village',
  'vill',
  'vpo',
  'gram',
  'gaon',
  'post',
  'po',
  'tehsil',
  'teh',
  'ward',
  'taluka',
  'taluk',
  'tq',
  'mandal',
  'panchayat',
  'dhani',
  'basti',
  'mohalla',
  'mohallah',
  'dist',
  'district',
]);

function letterTokens(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
}

function isKeyboardMash(token: string): boolean {
  if (token.length < 5) return false;
  for (const row of KEYBOARD_ROWS) {
    const rev = [...row].reverse().join('');
    if (row.includes(token) || rev.includes(token)) return true;
  }
  // 7+ letters with no vowel at all ('sdfjklhg') — real abbreviations are shorter.
  return /^[a-z]{7,}$/.test(token) && !/[aeiouy]/.test(token);
}

function isPlaceholderLine(line: string): boolean {
  const lower = line.toLowerCase().trim();
  if (!/[a-z0-9]/.test(lower)) return true; // '.', '-', '...'
  if (PLACEHOLDER_WORDS.has(lower)) return true; // keeps 'n/a'
  const tokens = lower.split(/[^a-z0-9/]+/).filter(Boolean);
  if (tokens.length === 0) return true;
  if (tokens.every((t) => PLACEHOLDER_WORDS.has(t))) return true;
  return tokens.every((t) => isKeyboardMash(t));
}

/** Words that legitimately repeat in Indian addresses ('MG Road, near Station Road, Ring Road'). */
const COMMON_ADDRESS_WORDS = new Set([
  'road',
  'rd',
  'street',
  'st',
  'marg',
  'lane',
  'nagar',
  'colony',
  'sector',
  'main',
  'cross',
  'layout',
  'near',
  'opp',
  'the',
  'and',
  'of',
  'no',
  'block',
  'phase',
  'stage',
]);

function hasRepeatedText(combined: string, city: string | null, lines: string[]): boolean {
  if (/([a-z])\1{3,}/i.test(combined)) return true;
  const counts = new Map<string, number>();
  for (const t of letterTokens(combined)) {
    if (t.length < 2 || COMMON_ADDRESS_WORDS.has(t)) continue;
    const n = (counts.get(t) ?? 0) + 1;
    // Real addresses repeat names ("Ambedkar Nagar, near Ambedkar Chowk"), so only 4+ is junk.
    if (n >= 4) return true;
    counts.set(t, n);
  }
  if (city && lines.length === 1 && clean(lines[0]).toLowerCase() === clean(city).toLowerCase())
    return true;
  return false;
}

function hasHouseMarker(combined: string): boolean {
  if (/\d/.test(combined)) return true;
  const tokens = letterTokens(combined);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] ?? '';
    if (HOUSE_WORDS.has(t)) return true;
    // 'h no', 'h. no.' tokenise to 'h' + 'no'
    if (t === 'h' && tokens[i + 1] === 'no') return true;
    // 'p.o.' / 'p o'
    if (t === 'p' && tokens[i + 1] === 'o') return true;
  }
  return false;
}

/** Address text left after removing city, state and pincode words, collapsed to single spaces. */
function meaningfulText(combined: string, city: string | null, state: string | null): string {
  let s = ` ${combined.toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;
  for (const word of [city, state]) {
    if (!word) continue;
    const w = word
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
    if (w) s = s.split(` ${w} `).join(' ');
  }
  s = s.replace(/\b[1-9]\d{2}\s?\d{3}\b/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

/** HYPOTHESIS: fewer than this many meaningful characters (spaces count once) is too short. */
const MIN_ADDRESS_CHARS = 12;

function titleCase(s: string): string {
  return s
    .toLowerCase()
    .replace(/(^|[\s\-./(])([a-z])/g, (_m, pre: string, ch: string) => pre + ch.toUpperCase());
}

function clean(s: string | null | undefined): string {
  return (s ?? '').replace(/\s+/g, ' ').trim();
}

function qualityOf(issues: AddressIssue[]): AddressQuality {
  if (issues.some((i) => ADDRESS_ISSUE_INFO[i].severity === 'major')) return 'poor';
  return issues.length > 0 ? 'check' : 'good';
}

export function checkAddress(a: ShippingAddress | null): AddressCheck {
  const found = new Set<AddressIssue>();
  const lines = [clean(a?.address1), clean(a?.address2)].filter(Boolean);
  const combined = lines.join(' ');
  const cityRaw = clean(a?.city);
  const city = cityRaw ? titleCase(cityRaw).slice(0, 80).trim() : null;
  const country = clean(a?.countryCode).toUpperCase();
  const india = !country || country === 'IN';

  if (!india) found.add('not_india');

  let state = india ? canonicalState(a?.provinceCode ?? null, a?.province ?? null) : null;

  // Address lines
  if (!combined) {
    found.add('missing_address');
  } else if (lines.every(isPlaceholderLine)) {
    found.add('placeholder_text');
  } else {
    if (meaningfulText(combined, city, state).length < MIN_ADDRESS_CHARS) found.add('too_short');
    if (!hasHouseMarker(combined)) found.add('no_house_number');
    if (hasRepeatedText(combined, city, lines)) found.add('repeated_text');
  }

  if (!city) found.add('missing_city');

  // Pincode
  let pincode: string | null = null;
  if (india) {
    const zip = clean(a?.zip).replace(/[\s-]/g, '');
    if (!zip) {
      found.add('missing_pincode');
    } else if (!/^[1-9][0-9]{5}$/.test(zip)) {
      found.add('invalid_pincode');
    } else {
      const states = pincodeStates(zip);
      if (!states) {
        // e.g. 29xxxx or Army Post Office 9xxxxx — not a civilian delivery pincode.
        found.add('invalid_pincode');
      } else {
        pincode = zip;
        // Shoppers in Gurgaon, Faridabad (12x), Noida and Ghaziabad (20x) often pick "Delhi";
        // couriers route by pincode, so those parcels arrive.
        const ncr = state === DL && /^(12[0-2]|201)/.test(zip);
        if (state && !states.includes(state) && !ncr) found.add('pincode_state_mismatch');
        if (!state && states.length === 1) state = states[0] ?? null;
      }
    }
  }

  if (!clean(a?.phone).replace(/\D/g, '')) found.add('missing_phone');

  const issues = ADDRESS_ISSUES.filter((i) => found.has(i));
  return { quality: qualityOf(issues), issues, pincode, city, state };
}

/** Order in which asks read naturally in a message: street, house, city, pincode, phone. */
const ASK_ORDER: readonly AddressIssue[] = [
  'missing_address',
  'placeholder_text',
  'repeated_text',
  'too_short',
  'not_india',
  'no_house_number',
  'missing_city',
  'missing_pincode',
  'invalid_pincode',
  'pincode_state_mismatch',
  'missing_phone',
];

/** Customer-friendly list of what to send, e.g. "your house or flat number and pincode". */
export function addressAskText(issues: AddressIssue[]): string {
  const set = new Set(issues);
  const asks: string[] = [];
  for (const issue of ASK_ORDER) {
    if (!set.has(issue)) continue;
    const ask = ADDRESS_ISSUE_INFO[issue].ask;
    // One 'full address' ask covers the shorter address asks.
    if (issue === 'too_short' && asks.includes('your full address')) continue;
    if (!asks.includes(ask)) asks.push(ask);
  }
  if (asks.length === 0) return '';
  const first = asks[0] ?? '';
  const parts = asks.map((ask, i) =>
    i > 0 && first.startsWith('your ') && ask.startsWith('your ') ? ask.slice(5) : ask,
  );
  if (parts.length === 1) return first;
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

// ---- RTO risk score --------------------------------------------------------------------------

export type CodRiskBand = 'low' | 'medium' | 'high';

export interface CodRiskSignals {
  address: AddressCheck;
  /** This customer's earlier orders in this store (excluding this one). */
  priorOrders: number;
  priorCodOrders: number;
  priorRto: number;
  priorCancelledCod: number;
  priorDelivered: number;
  priorPrepaid: number;
  /** Other orders with the same phone in the last 24 hours (excluding this one). */
  samePhoneOrders24h: number;
  orderValue: number;
  /** Median value of this store's COD orders over the last 90 days, null if < 20 orders. */
  storeMedianCodValue: number | null;
  /** This store's COD orders to this pincode with a known outcome (delivered or RTO), and how many came back. */
  pincodeOutcomes: number;
  pincodeRto: number;
  /** This store's overall RTO rate among COD orders with a known outcome, null if < 30 outcomes. */
  storeRtoRate: number | null;
  /** 0-23 */
  placedHourIst: number;
  hasPhone: boolean;
  hasEmail: boolean;
}

export interface CodRiskReason {
  code: string;
  label: string;
  /** Positive raises risk, negative lowers it. */
  points: number;
}

export interface CodRiskSettings {
  mediumAt: number;
  highAt: number;
}

/** HYPOTHESIS: a first-time COD order with a good address scores ~20–23 (low). */
export const DEFAULT_COD_RISK_SETTINGS: CodRiskSettings = { mediumAt: 30, highAt: 60 };

export interface CodRiskResult {
  /** Integer 0–100. */
  score: number;
  band: CodRiskBand;
  /** Sorted by |points| desc; zero-point reasons omitted. */
  reasons: CodRiskReason[];
}

/** Every point value below is a HYPOTHESIS to tune against real store outcomes. */
export const COD_RISK_POINTS = {
  base: 12,
  addressPoor: 30,
  addressCheck: 12,
  firstRto: 25,
  moreRto: 15,
  cancelledEach: 10,
  cancelledMax: 20,
  delivered: -15,
  prepaid: -10,
  firstOrder: 8,
  samePhone: 12,
  highValue: 12,
  veryHighValue: 20,
  riskyPincode: 15,
  safePincode: -5,
  lateNight: 5,
  noEmail: 3,
  noPhone: 15,
} as const;

/** HYPOTHESIS: value ratios vs the store's median COD order. */
const HIGH_VALUE_RATIO = 2.5;
const VERY_HIGH_VALUE_RATIO = 4;
/** HYPOTHESIS: pincode needs this many known outcomes before it counts either way. */
const MIN_PINCODE_OUTCOMES = 8;
/** HYPOTHESIS: store RTO rate used when the store has too little history of its own. */
const DEFAULT_STORE_RTO_RATE = 0.2;
const RISKY_PINCODE_MIN_RATE = 0.25;
/** HYPOTHESIS: orders placed 00:00–04:59 IST. */
const LATE_NIGHT_END_HOUR = 5;

export const COD_RISK_BAND_INFO: Record<
  CodRiskBand,
  { label: string; hint: string; action: string }
> = {
  low: {
    label: 'Low risk',
    hint: 'Nothing unusual compared with your store history.',
    action: 'Ship as usual.',
  },
  medium: {
    label: 'Medium risk',
    hint: 'Some signs from your store history say this COD order may come back.',
    action: 'Confirm the order on WhatsApp before you ship.',
  },
  high: {
    label: 'High risk',
    hint: 'Several signs from your store history say this COD order may come back.',
    action:
      'Confirm on WhatsApp and get the correct address before you ship, or offer a small discount to pay online.',
  },
};

function count(n: number): number {
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Indian digit grouping (₹1,23,456) without relying on Intl data. */
function rupees(v: number): string {
  const s = String(Math.round(Math.abs(v)));
  const last3 = s.slice(-3);
  const rest = s.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `₹${rest ? `${rest},${last3}` : last3}`;
}

function hourLabel(h: number): string {
  if (h === 0) return '12 AM';
  return `${h} AM`;
}

export function codRiskBand(
  score: number,
  settings: CodRiskSettings = DEFAULT_COD_RISK_SETTINGS,
): CodRiskBand {
  if (score >= settings.highAt) return 'high';
  if (score >= settings.mediumAt) return 'medium';
  return 'low';
}

export function scoreCodRisk(
  s: CodRiskSignals,
  settings: CodRiskSettings = DEFAULT_COD_RISK_SETTINGS,
): CodRiskResult {
  const P = COD_RISK_POINTS;
  const reasons: CodRiskReason[] = [];
  const add = (code: string, label: string, points: number): void => {
    if (points !== 0) reasons.push({ code, label, points });
  };

  // Address. missing_phone is scored by hasPhone below, so it is left out here (no double count).
  const addrIssues = s.address.issues.filter((i) => i !== 'missing_phone');
  const addrQuality = qualityOf(addrIssues);
  const issueList = addrIssues.map((i) => ADDRESS_ISSUE_INFO[i].label.toLowerCase()).join(', ');
  if (addrQuality === 'poor') add('address_poor', `Address problem: ${issueList}`, P.addressPoor);
  else if (addrQuality === 'check')
    add('address_check', `Address needs a check: ${issueList}`, P.addressCheck);

  // Customer history in this store.
  const priorOrders = count(s.priorOrders);
  const rto = count(s.priorRto);
  if (rto > 0) {
    add(
      'prior_rto',
      `Returned ${plural(rto, 'earlier COD order', 'earlier COD orders')}`,
      rto >= 2 ? P.firstRto + P.moreRto : P.firstRto,
    );
  }
  const cancelled = count(s.priorCancelledCod);
  if (cancelled > 0) {
    add(
      'prior_cancelled_cod',
      `Cancelled ${plural(cancelled, 'earlier COD order', 'earlier COD orders')}`,
      Math.min(cancelled * P.cancelledEach, P.cancelledMax),
    );
  }
  const delivered = count(s.priorDelivered);
  if (delivered > 0)
    add(
      'prior_delivered',
      `Received ${plural(delivered, 'earlier order', 'earlier orders')}`,
      P.delivered,
    );
  const prepaid = count(s.priorPrepaid);
  if (prepaid > 0)
    add(
      'prior_prepaid',
      `Paid online for ${plural(prepaid, 'earlier order', 'earlier orders')}`,
      P.prepaid,
    );
  if (priorOrders === 0) add('first_order', 'First order in your store', P.firstOrder);

  const samePhone = count(s.samePhoneOrders24h);
  if (samePhone > 0) {
    add(
      'same_phone_24h',
      `${plural(samePhone, 'more order', 'more orders')} from the same phone in the last 24 hours`,
      P.samePhone,
    );
  }

  // Order value vs the store's usual COD order.
  const median = s.storeMedianCodValue;
  if (median !== null && Number.isFinite(median) && median > 0 && Number.isFinite(s.orderValue)) {
    const ratio = s.orderValue / median;
    if (ratio >= HIGH_VALUE_RATIO) {
      const label = `Order value ${rupees(s.orderValue)} is ${(Math.floor(ratio * 10) / 10).toFixed(1)} times your usual COD order (${rupees(median)})`;
      add('high_value', label, ratio >= VERY_HIGH_VALUE_RATIO ? P.veryHighValue : P.highValue);
    }
  }

  // This store's history with the pincode.
  const outcomes = count(s.pincodeOutcomes);
  const pinRto = Math.min(count(s.pincodeRto), outcomes);
  if (outcomes >= MIN_PINCODE_OUTCOMES) {
    const pin = s.address.pincode ?? 'this pincode';
    const rate = pinRto / outcomes;
    const storeRate =
      s.storeRtoRate !== null && Number.isFinite(s.storeRtoRate)
        ? s.storeRtoRate
        : DEFAULT_STORE_RTO_RATE;
    if (rate >= 2 * storeRate && rate >= RISKY_PINCODE_MIN_RATE) {
      add(
        'risky_pincode',
        `Orders to ${pin} often come back (${Math.round(rate * 100)}% of ${outcomes})`,
        P.riskyPincode,
      );
    } else if (pinRto === 0) {
      add('safe_pincode', `All ${outcomes} COD orders to ${pin} were delivered`, P.safePincode);
    }
  }

  const hour = Math.floor(s.placedHourIst);
  if (hour >= 0 && hour < LATE_NIGHT_END_HOUR)
    add('late_night', `Placed late at night (${hourLabel(hour)})`, P.lateNight);

  if (!s.hasPhone) add('no_phone', 'No phone number', P.noPhone);
  if (!s.hasEmail) add('no_email', 'No email address', P.noEmail);

  const total = P.base + reasons.reduce((sum, r) => sum + r.points, 0);
  const score = Math.max(0, Math.min(100, Math.round(total)));
  const ordered = reasons
    .map((r, i) => ({ r, i }))
    .sort(
      (a, b) => Math.abs(b.r.points) - Math.abs(a.r.points) || b.r.points - a.r.points || a.i - b.i,
    )
    .map((x) => x.r);
  return { score, band: codRiskBand(score, settings), reasons: ordered };
}

/** Throws an Error with a friendly message unless 1 ≤ mediumAt < highAt ≤ 100 (whole numbers). */
export function validateCodRiskSettings(v: unknown): CodRiskSettings {
  if (typeof v !== 'object' || v === null) throw new Error('Risk settings are missing.');
  const { mediumAt, highAt } = v as Record<string, unknown>;
  if (typeof mediumAt !== 'number' || !Number.isInteger(mediumAt))
    throw new Error('Medium risk score must be a whole number.');
  if (typeof highAt !== 'number' || !Number.isInteger(highAt))
    throw new Error('High risk score must be a whole number.');
  if (mediumAt < 1 || mediumAt > 100 || highAt < 1 || highAt > 100)
    throw new Error('Risk scores must be between 1 and 100.');
  if (mediumAt >= highAt)
    throw new Error('Medium risk score must be lower than the high risk score.');
  return { mediumAt, highAt };
}

/** Tags the brand uses to mark an order as returned (RTO). */
export const DEFAULT_RTO_TAGS: string[] = ['RTO'];

/** Case-insensitive, trimmed match of an order's tags against the brand's RTO tags. */
export function hasRtoTag(tags: string[], rtoTags: string[]): boolean {
  const wanted = new Set(rtoTags.map((t) => t.trim().toLowerCase()).filter(Boolean));
  if (wanted.size === 0) return false;
  return tags.some((t) => wanted.has(t.trim().toLowerCase()));
}

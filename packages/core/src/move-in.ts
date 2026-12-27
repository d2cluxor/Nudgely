import type { ImportMapping } from './csv';

/**
 * Moving in from another WhatsApp provider (E8). Framework-free: the browser uses it to preview a
 * file and suggest the column mapping; the server uses the same rules to import it.
 *
 * Presets know the usual column names in the contact exports of the main Indian providers. The
 * names are inferred from their exports and import templates, so every mapping stays editable:
 * the brand sees which column went where before anything is imported.
 */
export const MOVE_IN_PROVIDERS = [
  'wati',
  'interakt',
  'aisensy',
  'gallabox',
  'gupshup',
  'other',
] as const;
export type MoveInProvider = (typeof MOVE_IN_PROVIDERS)[number];

export const PROVIDER_LABEL: Record<MoveInProvider, string> = {
  wati: 'WATI',
  interakt: 'Interakt',
  aisensy: 'AiSensy',
  gallabox: 'Gallabox',
  gupshup: 'Gupshup',
  other: 'Another provider or a spreadsheet',
};

/** What a provider column can become. Columns not mapped can be kept as contact details. */
export const MOVE_IN_FIELDS = [
  'phone',
  'country_code',
  'full_name',
  'first_name',
  'last_name',
  'email',
  'tags',
  'opted_in',
  'created_at',
] as const;
export type MoveInField = (typeof MOVE_IN_FIELDS)[number];

export const MOVE_IN_FIELD_LABEL: Record<MoveInField, string> = {
  phone: 'Mobile',
  country_code: 'Country code',
  full_name: 'Name',
  first_name: 'First name',
  last_name: 'Last name',
  email: 'Email',
  tags: 'Tags',
  opted_in: 'Opted in (yes / no)',
  created_at: 'Added on (at the old provider)',
};

/** Column index per field; absent = not used. */
export type MoveInMapping = Partial<Record<MoveInField, number>>;

export interface MoveInPlan {
  mapping: MoveInMapping;
  /** Other columns kept as contact details: column index → attribute key. */
  attributes: Array<{ column: number; key: string }>;
}

// Header patterns, checked against the lower-cased, trimmed header. Provider-specific names come
// first; the shared ones after them match any provider.
type Pattern = [MoveInField, RegExp];
const SHARED: Pattern[] = [
  ['country_code', /^(country[\s_-]*code|countrycode|cc|dial[\s_-]*code)$/],
  [
    'phone',
    /^(phone|phone[\s_-]*(no|number)|mobile|mobile[\s_-]*(no|number)|whatsapp([\s_-]*(no|number|phone))?|wa[\s_-]*(id|number)|contact[\s_-]*(no|number)|number|msisdn|wa_id|user[\s_-]*phone)$/,
  ],
  ['email', /^(e-?mail|e-?mail[\s_-]*(address|id))$/],
  ['first_name', /^(first[\s_-]*name|firstname|given[\s_-]*name)$/],
  ['last_name', /^(last[\s_-]*name|lastname|surname)$/],
  [
    'full_name',
    /^(name|full[\s_-]*name|contact[\s_-]*name|customer[\s_-]*name|user[\s_-]*name|display[\s_-]*name|profile[\s_-]*name)$/,
  ],
  ['tags', /^(tags?|labels?|contact[\s_-]*tags?)$/],
  [
    'opted_in',
    /^(opt(ed)?[\s_-]*in|opt[\s_-]*in[\s_-]*status|optin([\s_-]*status)?|whatsapp[\s_-]*opt(ed)?[\s_-]*in|wa[\s_-]*opt(ed)?[\s_-]*in|allow[\s_-]*broadcast|broadcast[\s_-]*opt[\s_-]*in|subscribed|subscription[\s_-]*status|marketing[\s_-]*opt[\s_-]*in|is[\s_-]*opted[\s_-]*in)$/,
  ],
  [
    'created_at',
    /^(created([\s_-]*(at|on|date|time))?|date[\s_-]*(added|created)|added[\s_-]*on|contact[\s_-]*created([\s_-]*(at|on))?|first[\s_-]*seen|joined[\s_-]*on)$/,
  ],
];
const PROVIDER_PATTERNS: Record<MoveInProvider, Pattern[]> = {
  // WATI: "Name", "Phone", "Allow Broadcast", "Created Date", custom attributes as extra columns.
  wati: [['opted_in', /^(allow[\s_-]*broadcast|allowbroadcast|broadcast)$/]],
  // Interakt: "Name", "Country Code", "Phone Number", "Email", "Tags", "WhatsApp Opted In", "Created At".
  interakt: [['opted_in', /^(whatsapp[\s_-]*opted[\s_-]*in|opted[\s_-]*in)$/]],
  // AiSensy: "Name", "Mobile", "Opt-in Status" / "Opted In", "Tags", "Created At", "Source".
  aisensy: [['opted_in', /^(opt[\s_-]*in[\s_-]*status|opted[\s_-]*in|optin)$/]],
  // Gallabox: "Name", "Phone", "Email", "Tags", "WhatsApp Opt-in", "Created On".
  gallabox: [['opted_in', /^(whatsapp[\s_-]*opt[\s_-]*in|opt[\s_-]*in)$/]],
  // Gupshup: "Phone", "Name", "Opt-in Status", "Opt-in Date".
  gupshup: [['opted_in', /^(opt[\s_-]*in[\s_-]*status|opt[\s_-]*in)$/]],
  other: [],
};

/** Columns that describe the old provider's own bookkeeping: not worth keeping as details. */
const DROP =
  /^(id|contact[\s_-]*id|_id|last[\s_-]*(updated|modified|active|seen)|updated([\s_-]*(at|on))?|modified([\s_-]*(at|on))?|status|contact[\s_-]*status|blocked|is[\s_-]*blocked|team|assignee|assigned[\s_-]*to|opt[\s_-]*in[\s_-]*(date|time)|allow[\s_-]*sms|unread|s[\s_-]*no|sr[\s_-]*no|#)$/;

/** Attribute key from a header: "Pin Code" → "pin_code". Empty when nothing usable is left. */
export function attributeKey(header: string): string {
  return header
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
}

/** Suggested mapping for a provider's export. Unmapped columns become details unless they are bookkeeping. */
export function presetPlan(provider: MoveInProvider, headers: readonly string[]): MoveInPlan {
  const mapping: MoveInMapping = {};
  const patterns = [...PROVIDER_PATTERNS[provider], ...SHARED];
  headers.forEach((raw, idx) => {
    const h = raw.trim().toLowerCase();
    for (const [field, re] of patterns) {
      if (mapping[field] === undefined && re.test(h)) {
        mapping[field] = idx;
        break;
      }
    }
  });
  if (mapping.first_name !== undefined) delete mapping.full_name;
  const used = new Set(Object.values(mapping));
  const keys = new Set<string>();
  const attributes: MoveInPlan['attributes'] = [];
  headers.forEach((raw, idx) => {
    if (used.has(idx) || DROP.test(raw.trim().toLowerCase())) return;
    const key = attributeKey(raw);
    if (!key || keys.has(key) || RESERVED_ATTRIBUTES.has(key)) return;
    keys.add(key);
    attributes.push({ column: idx, key });
  });
  return { mapping, attributes: attributes.slice(0, MAX_ATTRIBUTES) };
}

const RESERVED_ATTRIBUTES = new Set([
  'phone_invalid',
  'birthday',
  'moved_from',
  'provider_created_at',
  'provider_opt_in',
]);
export const MAX_ATTRIBUTES = 20;

/** Guesses the provider from the headers (the brand can change it). */
export function detectProvider(headers: readonly string[]): MoveInProvider {
  const h = headers.map((x) => x.trim().toLowerCase());
  const has = (re: RegExp) => h.some((x) => re.test(x));
  if (has(/^allow[\s_-]*broadcast$/)) return 'wati';
  if (has(/^whatsapp[\s_-]*opted[\s_-]*in$/)) return 'interakt';
  if (has(/^whatsapp[\s_-]*opt[\s_-]*in$/)) return 'gallabox';
  if (has(/^opt[\s_-]*in[\s_-]*date$/)) return 'gupshup';
  if (has(/^opt[\s_-]*in[\s_-]*status$/)) return 'aisensy';
  return 'other';
}

/** Validates a mapping against the file's column count. Returns an error message or null. */
export function checkMoveInPlan(plan: MoveInPlan, columnCount: number): string | null {
  const ok = (i: unknown) =>
    Number.isInteger(i) && (i as number) >= 0 && (i as number) < columnCount;
  for (const [field, idx] of Object.entries(plan.mapping)) {
    if (!(MOVE_IN_FIELDS as readonly string[]).includes(field) || !ok(idx))
      return 'The column choices do not match this file. Choose them again.';
  }
  if (plan.mapping.phone === undefined && plan.mapping.email === undefined)
    return 'Choose the column with mobile numbers or emails.';
  if (plan.attributes.length > MAX_ATTRIBUTES)
    return `Keep at most ${MAX_ATTRIBUTES} extra columns as details.`;
  const seen = new Set<string>();
  for (const a of plan.attributes) {
    if (
      !ok(a.column) ||
      !/^[a-z0-9_]{1,40}$/.test(a.key) ||
      RESERVED_ATTRIBUTES.has(a.key) ||
      seen.has(a.key)
    )
      return 'An extra column has a name that cannot be used. Rename or untick it.';
    seen.add(a.key);
  }
  return null;
}

/**
 * Reads an "opted in" cell. True / false only for clear answers; anything else (blank, "pending",
 * "unknown") is null, which never becomes consent.
 */
export function parseOptIn(raw: string | null | undefined): boolean | null {
  const v = (raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ');
  if (!v) return null;
  if (/^(yes|y|true|1|opted in|optedin|opt in|subscribed|allowed|allow|active|granted|on)$/.test(v))
    return true;
  if (
    /^(no|n|false|0|opted out|optedout|opt out|unsubscribed|not allowed|blocked|inactive|withdrawn|off|not opted in)$/.test(
      v,
    )
  )
    return false;
  return null;
}

/**
 * The consent rule for imported contacts. Marketing consent is granted only when the brand
 * confirmed they collected it (and recorded how) AND, when the file has an opted-in column, that
 * row says yes. An explicit "no" is kept as an opt-out. Nothing else changes consent: blank or
 * unclear rows arrive without marketing consent.
 */
export function importedMarketingConsent(input: {
  brandConfirmed: boolean;
  /** Whether an opted-in column was mapped. */
  hasOptInColumn: boolean;
  /** parseOptIn of this row's cell (null when no column or unclear). */
  rowOptIn: boolean | null;
}): 'grant' | 'withdraw' | 'none' {
  if (input.hasOptInColumn && input.rowOptIn === false) return 'withdraw';
  if (!input.brandConfirmed) return 'none';
  if (input.hasOptInColumn) return input.rowOptIn === true ? 'grant' : 'none';
  return 'grant';
}

/** Joins a separate country code column onto a national number ("91", "9876543210" → "+919876543210"). */
export function combinePhone(
  countryCode: string | null | undefined,
  phone: string | null | undefined,
): string {
  const p = (phone ?? '').trim();
  const cc = (countryCode ?? '').replace(/\D/g, '');
  if (!p || !cc || p.startsWith('+') || p.startsWith('00')) return p;
  const digits = p.replace(/\D/g, '');
  if (digits.startsWith(cc) && digits.length > 10) return `+${digits}`;
  return `+${cc}${digits.replace(/^0+/, '')}`;
}

/** The standard import mapping (fields the contact import already knows). */
export function toImportMapping(m: MoveInMapping): ImportMapping {
  const out: ImportMapping = {};
  if (m.phone !== undefined) out.phone = m.phone;
  if (m.email !== undefined) out.email = m.email;
  if (m.full_name !== undefined) out.full_name = m.full_name;
  if (m.first_name !== undefined) out.first_name = m.first_name;
  if (m.last_name !== undefined) out.last_name = m.last_name;
  if (m.tags !== undefined) out.tags = m.tags;
  return out;
}

/** Largest move-in contacts file (rows); it runs as a background job. */
export const MOVE_IN_MAX_ROWS = 200_000;
/** Largest upload (bytes) for a contacts file or a chat export. */
export const MOVE_IN_MAX_BYTES = 16 * 1024 * 1024;

/** Plain-language checklist for moving a number between providers (guidance only). */
export const MIGRATION_STEPS: Array<{ title: string; body: string }> = [
  {
    title: 'Export your contacts from the old provider',
    body: 'Download your contact list as a CSV file from your old provider’s contacts page. Keep the opted-in column if it has one.',
  },
  {
    title: 'Import the contacts here',
    body: 'Upload the file below and check which column went where. Tick the consent box only if you collected marketing consent and can show how.',
  },
  {
    title: 'Bring over your approved templates',
    body: 'Templates belong to your WhatsApp Business Account, not to the old provider. Once your number is connected here, import them in one click so you do not need to submit them again.',
  },
  {
    title: 'Move the phone number',
    body: 'Ask your old provider to release the number, or start the move from Meta’s side. Meta lets a number move to a new provider while keeping its name, quality rating, messaging limit and approved templates; you confirm the move with a code sent to the number. Two-step verification on the number must be off during the move.',
  },
  {
    title: 'Connect the number here',
    body: 'Finish the move by connecting the number in Settings, then Channels. If you still use the WhatsApp Business app on the number, choose to keep using the app; up to 6 months of chats come over automatically.',
  },
  {
    title: 'Import old chats (optional)',
    body: 'For chats that did not come over, export them from the WhatsApp app (open the chat, More, Export chat) and upload the files here. They show as imported history and are never sent again.',
  },
  {
    title: 'Switch off the old provider',
    body: 'Turn off campaigns and automations at the old provider before you go live here, so customers do not get the same message twice. Then cancel the old plan.',
  },
];

/** Meta's guide to moving a number between providers (shown as a link; wording above is ours). */
export const META_MIGRATION_DOC_URL =
  'https://developers.facebook.com/docs/whatsapp/business-management-api/guides/migrate-phone-to-different-waba';

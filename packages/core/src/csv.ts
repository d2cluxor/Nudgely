/**
 * Small RFC 4180 CSV reader for contact imports (FR-CON-005). Handles quoted fields, escaped
 * quotes, CRLF/LF, a UTF-8 BOM and comma / semicolon / tab delimiters (Excel in some locales
 * writes semicolons). Framework-free so the browser preview and the server use the same rules.
 */
export interface ParsedCsv {
  headers: string[];
  rows: string[][];
  delimiter: string;
}

export class CsvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CsvError';
  }
}

function detectDelimiter(firstLine: string): string {
  let best = ',';
  let bestCount = -1;
  for (const d of [',', ';', '\t']) {
    // Count delimiters outside quotes.
    let n = 0;
    let quoted = false;
    for (const ch of firstLine) {
      if (ch === '"') quoted = !quoted;
      else if (ch === d && !quoted) n++;
    }
    if (n > bestCount) {
      best = d;
      bestCount = n;
    }
  }
  return best;
}

export function parseCsv(input: string, opts: { maxRows?: number } = {}): ParsedCsv {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const firstBreak = text.search(/\r?\n/);
  const delimiter = detectDelimiter(firstBreak === -1 ? text : text.slice(0, firstBreak));
  const maxRows = opts.maxRows ?? Infinity;

  const records: string[][] = [];
  let field = '';
  let record: string[] = [];
  let quoted = false;
  let i = 0;
  const pushRecord = () => {
    record.push(field);
    field = '';
    // Skip fully empty lines.
    if (record.length > 1 || record[0] !== '') {
      records.push(record);
      if (records.length > maxRows + 1)
        throw new CsvError(`The file has more than ${maxRows.toLocaleString('en-IN')} rows.`);
    }
    record = [];
  };

  while (i < text.length) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else {
        field += ch;
      }
      i++;
      continue;
    }
    if (ch === '"' && field === '') quoted = true;
    else if (ch === delimiter) {
      record.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      pushRecord();
      if (ch === '\r' && text[i + 1] === '\n') i++;
    } else field += ch;
    i++;
  }
  if (quoted)
    throw new CsvError('A quoted value is never closed. Check the file was saved as CSV.');
  if (field !== '' || record.length) pushRecord();

  const [headerRow, ...rows] = records;
  if (!headerRow) throw new CsvError('The file is empty.');
  const headers = headerRow.map((h) => h.trim());
  if (headers.every((h) => !h)) throw new CsvError('The first row must name the columns.');
  return { headers, rows, delimiter };
}

/** Fields a CSV column can map to. */
export const IMPORT_FIELDS = [
  'phone',
  'email',
  'first_name',
  'last_name',
  'full_name',
  'tags',
  'shopify_customer_id',
  'birthday',
] as const;
export type ImportField = (typeof IMPORT_FIELDS)[number];
/** Column index per field; absent = not imported. */
export type ImportMapping = Partial<Record<ImportField, number>>;

const GUESSES: Array<[ImportField, RegExp]> = [
  ['shopify_customer_id', /^(shopify[\s_-]*)?customer[\s_-]*id$/],
  [
    'phone',
    /^(phone|mobile|mobile[\s_-]*(no|number)|phone[\s_-]*(no|number)|whatsapp([\s_-]*(no|number))?|contact[\s_-]*(no|number)|cell|msisdn|default[\s_-]*address[\s_-]*phone)$/,
  ],
  ['email', /^(e-?mail|e-?mail[\s_-]*address)$/],
  ['first_name', /^(first[\s_-]*name|given[\s_-]*name|fname)$/],
  ['last_name', /^(last[\s_-]*name|surname|family[\s_-]*name|lname)$/],
  ['full_name', /^(name|full[\s_-]*name|customer[\s_-]*name)$/],
  ['tags', /^(tags?|labels?)$/],
  ['birthday', /^(birthday|birth[\s_-]*date|date[\s_-]*of[\s_-]*birth|dob)$/],
];

/** Best-guess mapping from header names (Shopify customer export headers included). */
export function guessMapping(headers: string[]): ImportMapping {
  const mapping: ImportMapping = {};
  headers.forEach((raw, idx) => {
    const h = raw.trim().toLowerCase();
    for (const [field, re] of GUESSES) {
      if (mapping[field] === undefined && re.test(h)) {
        mapping[field] = idx;
        break;
      }
    }
  });
  if (mapping.first_name !== undefined) delete mapping.full_name;
  return mapping;
}

/** Splits "Asha Rao" into first + last (last word is the surname). */
export function splitFullName(full: string): { firstName: string | null; lastName: string | null } {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: null, lastName: null };
  if (parts.length === 1) return { firstName: parts[0]!, lastName: null };
  return { firstName: parts.slice(0, -1).join(' '), lastName: parts.at(-1)! };
}

/** Escapes a value for a CSV we generate, including formula-injection guards for spreadsheets. */
export function csvCell(value: string | number | null | undefined): string {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** How an imported list's marketing consent was collected (doc 07 §8.5 declaration). */
export const CONSENT_METHODS = [
  'website_form',
  'checkout_checkbox',
  'in_store',
  'event',
  'whatsapp_chat',
  'other',
] as const;
export type ConsentMethod = (typeof CONSENT_METHODS)[number];

/** Largest file processed in the request in P1; bigger files need the async job path. */
export const IMPORT_MAX_ROWS = 25_000;

export type RowProblem =
  | 'no_identity'
  | 'invalid_phone'
  | 'invalid_email'
  | 'invalid_birthday'
  | 'conflict'
  | 'duplicate_in_file';
export const PROBLEM_TEXT: Record<RowProblem, string> = {
  no_identity: 'Skipped: no valid mobile or email',
  invalid_phone: 'Imported without the mobile: number not valid',
  invalid_email: 'Imported without the email: address not valid',
  invalid_birthday: 'Imported without the birthday: use YYYY-MM-DD or --MM-DD',
  conflict: 'Imported, but a detail belongs to another contact and was not moved',
  duplicate_in_file: 'Merged with an earlier row for the same person',
};

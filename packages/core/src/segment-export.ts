import { maskEmail, maskPhone } from './rbac';

/**
 * Segment export (E8): which columns a brand can pick, how one contact becomes one CSV row, and
 * the spreadsheet formula-injection guard. Framework-free so the column picker and the server
 * share the same list.
 *
 * Who may export: `contacts.export_pii` (owner, admin) gets real phone numbers and emails;
 * `analytics.export` without it (marketer, analyst, developer) gets the same file with phones
 * and emails masked like the screen shows them. Everyone else cannot export.
 */
export const EXPORT_COLUMNS = [
  'name',
  'first_name',
  'last_name',
  'phone',
  'email',
  'city',
  'country',
  'language',
  'tags',
  'source',
  'added_on',
  'whatsapp_marketing',
  'whatsapp_transactional',
  'email_marketing',
  'email_transactional',
  'sms_marketing',
  'sms_transactional',
  'total_orders',
  'total_spent',
  'first_order_date',
  'last_order_date',
  'rfm_segment',
  'churn_risk',
  'predicted_value',
  'birthday',
  'contact_id',
] as const;
export type ExportColumn = (typeof EXPORT_COLUMNS)[number];

export const EXPORT_COLUMN_LABEL: Record<ExportColumn, string> = {
  name: 'Name',
  first_name: 'First name',
  last_name: 'Last name',
  phone: 'Phone (E.164)',
  email: 'Email',
  city: 'City',
  country: 'Country',
  language: 'Language',
  tags: 'Tags',
  source: 'Added from',
  added_on: 'Added on',
  whatsapp_marketing: 'WhatsApp marketing consent',
  whatsapp_transactional: 'WhatsApp order updates consent',
  email_marketing: 'Email marketing consent',
  email_transactional: 'Email order updates consent',
  sms_marketing: 'SMS marketing consent',
  sms_transactional: 'SMS order updates consent',
  total_orders: 'Total orders',
  total_spent: 'Total spent (INR)',
  first_order_date: 'First order date',
  last_order_date: 'Last order date',
  rfm_segment: 'RFM group',
  churn_risk: 'Churn risk',
  predicted_value: 'Predicted value (INR)',
  birthday: 'Birthday',
  contact_id: 'Nudgely contact ID',
};

/** Ticked by default in the picker. */
export const DEFAULT_EXPORT_COLUMNS: ExportColumn[] = [
  'name',
  'phone',
  'email',
  'tags',
  'whatsapp_marketing',
  'email_marketing',
  'total_orders',
  'total_spent',
  'last_order_date',
];

/** Columns holding a phone or email: masked when the exporter lacks contacts.export_pii. */
export const PII_EXPORT_COLUMNS: ReadonlySet<ExportColumn> = new Set(['phone', 'email']);

/** Up to this many rows the file is built in the request and downloaded at once. */
export const DIRECT_EXPORT_MAX_ROWS = 5_000;
/** Background export files: the link works this long, the file is deleted after DELETE_DAYS. */
export const EXPORT_LINK_HOURS = 24;
export const EXPORT_DELETE_DAYS = 7;
/** Per person per hour, and per workspace per day. */
export const EXPORT_RATE = {
  perUserHour: 10,
  perWorkspaceDay: 50,
} as const;

/** Keeps known columns in the canonical order, no repeats. Empty input → the defaults. */
export function cleanExportColumns(input: readonly unknown[] | null | undefined): ExportColumn[] {
  const want = new Set(
    (input ?? []).filter((c): c is ExportColumn =>
      (EXPORT_COLUMNS as readonly unknown[]).includes(c),
    ),
  );
  const cols = EXPORT_COLUMNS.filter((c) => want.has(c));
  return cols.length ? cols : [...DEFAULT_EXPORT_COLUMNS];
}

export type ConsentCell = 'granted' | 'withdrawn' | 'unknown';

/** One contact as the export reads it from the database. */
export interface ExportContact {
  id: string;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  email: string | null;
  city: string | null;
  countryCode: string | null;
  locale: string | null;
  tags: string[];
  source: string | null;
  createdAt: Date;
  /** Keyed `channel:purpose`, e.g. `whatsapp:marketing`; missing = unknown. */
  consents: Record<string, string>;
  totalOrders: number;
  totalSpent: string;
  firstOrderAt: Date | null;
  lastOrderAt: Date | null;
  rfmSegment: string | null;
  churnRisk: string | null;
  predictedValue: string | null;
  birthday: string | null;
}

const istDate = (d: Date | null) => {
  if (!d) return '';
  // YYYY-MM-DD in India time (sv-SE formats dates that way).
  return d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Kolkata' });
};
const consent = (c: ExportContact, key: string): ConsentCell => {
  const v = c.consents[key];
  return v === 'granted' || v === 'withdrawn' ? v : 'unknown';
};

/** One CSV row's values, in column order. */
export function exportRow(
  c: ExportContact,
  columns: readonly ExportColumn[],
  opts: { masked: boolean },
): string[] {
  return columns.map((col) => {
    switch (col) {
      case 'name':
        return [c.firstName, c.lastName].filter(Boolean).join(' ');
      case 'first_name':
        return c.firstName ?? '';
      case 'last_name':
        return c.lastName ?? '';
      case 'phone':
        return c.phone ? (opts.masked ? maskPhone(c.phone) : c.phone) : '';
      case 'email':
        return c.email ? (opts.masked ? maskEmail(c.email) : c.email) : '';
      case 'city':
        return c.city ?? '';
      case 'country':
        return c.countryCode?.trim() ?? '';
      case 'language':
        return c.locale ?? '';
      case 'tags':
        return c.tags.join(', ');
      case 'source':
        return c.source ?? '';
      case 'added_on':
        return istDate(c.createdAt);
      case 'whatsapp_marketing':
        return consent(c, 'whatsapp:marketing');
      case 'whatsapp_transactional':
        return consent(c, 'whatsapp:transactional');
      case 'email_marketing':
        return consent(c, 'email:marketing');
      case 'email_transactional':
        return consent(c, 'email:transactional');
      case 'sms_marketing':
        return consent(c, 'sms:marketing');
      case 'sms_transactional':
        return consent(c, 'sms:transactional');
      case 'total_orders':
        return String(c.totalOrders);
      case 'total_spent':
        return c.totalSpent;
      case 'first_order_date':
        return istDate(c.firstOrderAt);
      case 'last_order_date':
        return istDate(c.lastOrderAt);
      case 'rfm_segment':
        return c.rfmSegment ?? '';
      case 'churn_risk':
        return c.churnRisk ?? '';
      case 'predicted_value':
        return c.predictedValue ?? '';
      case 'birthday':
        return c.birthday ?? '';
      case 'contact_id':
        return c.id;
    }
  });
}

/**
 * One CSV cell. A value a spreadsheet would run as a formula (starts with = + - @, a tab or a
 * carriage return) gets a leading apostrophe, except a plain E.164 phone number (+ and 7–15
 * digits), which stays as it is so the file can be imported elsewhere.
 */
export function exportCsvCell(value: string): string {
  let s = value;
  if (/^[=+\-@\t\r]/.test(s) && !/^\+\d{7,15}$/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function exportCsvHeader(columns: readonly ExportColumn[]): string {
  return columns.map((c) => exportCsvCell(EXPORT_COLUMN_LABEL[c])).join(',') + '\r\n';
}

export function exportCsvLine(
  c: ExportContact,
  columns: readonly ExportColumn[],
  opts: { masked: boolean },
): string {
  return exportRow(c, columns, opts).map(exportCsvCell).join(',') + '\r\n';
}

/** File name for a segment export, e.g. `vip-buyers-2026-12-27.csv`. */
export function exportFileName(segmentName: string, now = new Date()): string {
  const slug =
    segmentName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'segment';
  return `${slug}-${istDate(now)}.csv`;
}

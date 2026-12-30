/**
 * DPDP Act 2023 + DPDP Rules 2025 + TRAI TCCCPR (Third Amendment 2026) pack (F5): the pure parts.
 * The database layer (packages/db/src/dpdp.ts, migration 093) stores and enforces these.
 *
 * Timelines here are configurable defaults, not legal advice. Every legal number is marked with
 * where it comes from and whether it was confirmed against a primary text (to be reviewed by a
 * lawyer).
 */
import { csvCell } from './csv';
import { normalizeEmail, normalizePhone } from './contacts';
import { escapeHtmlText } from './release-notes';

export class DpdpError extends Error {
  constructor(
    public readonly code:
      'invalid' | 'forbidden' | 'not_found' | 'conflict' | 'rate_limited' | 'signature',
    message: string,
  ) {
    super(message);
    this.name = 'DpdpError';
  }
}

// ---------------------------------------------------------------------------------------------
// Timelines (configurable defaults)
// ---------------------------------------------------------------------------------------------

/** Days' notice before a new or changed sub-processor is used (our DPA promise). */
export const SUBPROCESSOR_NOTICE_DAYS = 30;
/** Days' notice before a new DPA version takes effect (our DPA promise). */
export const DPA_NOTICE_DAYS = 30;
/**
 * Hours within which Nudgely tells a brand about a personal data breach it becomes aware of.
 * Our own promise in the DPA, so the brand can meet the Board's 72 hours. The Rules set no
 * processor-to-fiduciary deadline (to be reviewed by a lawyer).
 */
export const BREACH_NOTICE_TO_BRAND_HOURS = 24;
/**
 * DPDP Rules 2025, Rule 7(2): the fiduciary's detailed report to the Data Protection Board
 * within 72 hours of becoming aware (or longer if the Board allows). Rule 7(1): tell affected
 * people without delay. Seen in secondary summaries and the PIB text; in force about 13 May 2027.
 */
export const BOARD_REPORT_HOURS = 72;
/**
 * Default days to answer a data principal's request. Rule 14(3) asks fiduciaries to publish a
 * period of at most 90 days (reported; to be checked against the Gazette). 30 is our default.
 */
export const DEFAULT_RIGHTS_DUE_DAYS = 30;
export const MAX_RIGHTS_DUE_DAYS = 90;
/** Longest expiry a brand can set for marketing consent, in days. */
export const MAX_CONSENT_EXPIRY_DAYS = 3650;

// ---------------------------------------------------------------------------------------------
// Consent register
// ---------------------------------------------------------------------------------------------

export const CONSENT_REGISTER_CHANNELS = ['whatsapp', 'sms', 'email', 'rcs', 'voice'] as const;
export type ConsentRegisterChannel = (typeof CONSENT_REGISTER_CHANNELS)[number];
export const isConsentRegisterChannel = (v: unknown): v is ConsentRegisterChannel =>
  typeof v === 'string' && (CONSENT_REGISTER_CHANNELS as readonly string[]).includes(v);

export const CONSENT_CHANNEL_LABELS: Record<ConsentRegisterChannel, string> = {
  whatsapp: 'WhatsApp',
  sms: 'SMS',
  email: 'Email',
  rcs: 'RCS',
  voice: 'Voice calls',
};

export const CONSENT_SOURCE_KINDS = [
  'form',
  'checkout',
  'import',
  'api',
  'keyword',
  'consent_manager',
  'order',
  'manual',
  'expiry',
  'other',
] as const;
export type ConsentSourceKind = (typeof CONSENT_SOURCE_KINDS)[number];

export const CONSENT_SOURCE_LABELS: Record<ConsentSourceKind, string> = {
  form: 'Form or widget',
  checkout: 'Checkout',
  import: 'Import',
  api: 'API',
  keyword: 'Keyword reply',
  consent_manager: 'Consent Manager',
  order: 'From an order',
  manual: 'Changed by the team',
  expiry: 'Consent expired',
  other: 'Other',
};

/**
 * The register's source kind for a stored `source` string. Sources are free text written by many
 * features (checkout_checkbox, optin_widget, keyword_reply, wa_form, import, api, ...).
 */
export function consentSourceKind(source: string | null | undefined): ConsentSourceKind {
  const s = (source ?? '').toLowerCase();
  if (!s) return 'other';
  if (s === 'consent_expired') return 'expiry';
  if (s.startsWith('consent_manager')) return 'consent_manager';
  if (s.includes('checkout')) return 'checkout';
  if (s.includes('import') || s.includes('move_in')) return 'import';
  if (s === 'api' || s.startsWith('api_') || s.startsWith('api:')) return 'api';
  if (
    s.includes('keyword') ||
    s.includes('stop') ||
    s.includes('reply') ||
    s.includes('unsubscribe')
  )
    return 'keyword';
  if (s.includes('order')) return 'order';
  if (s.includes('manual') || s === 'admin') return 'manual';
  if (
    s.includes('form') ||
    s.includes('widget') ||
    s.includes('optin') ||
    s.includes('popup') ||
    s.includes('entry') ||
    s.includes('ctwa')
  )
    return 'form';
  return 'other';
}

export type LiveConsentState = 'granted' | 'expired' | 'withdrawn' | 'unknown';

/** The state the send gate acts on: granted consent past its expiry counts as expired. */
export function liveConsentState(
  status: string | null | undefined,
  expiresAt: Date | string | null | undefined,
  now: Date = new Date(),
): LiveConsentState {
  if (status === 'withdrawn') return 'withdrawn';
  if (status !== 'granted') return 'unknown';
  if (expiresAt && new Date(expiresAt).getTime() <= now.getTime()) return 'expired';
  return 'granted';
}

export type ConsentExpirySettings = Partial<Record<ConsentRegisterChannel, number>>;

/**
 * Validates the brand's default marketing-consent expiry per channel. Empty, 0 or missing means
 * no expiry for that channel (the default: no TRAI rule requiring re-consent was confirmed).
 */
export function cleanConsentExpiry(input: Record<string, unknown>): ConsentExpirySettings {
  const out: ConsentExpirySettings = {};
  for (const ch of CONSENT_REGISTER_CHANNELS) {
    const raw = input[ch];
    if (raw === undefined || raw === null || raw === '' || raw === 0 || raw === '0') continue;
    const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isInteger(n) || n < 1 || n > MAX_CONSENT_EXPIRY_DAYS)
      throw new DpdpError(
        'invalid',
        `${CONSENT_CHANNEL_LABELS[ch]}: use whole days from 1 to ${MAX_CONSENT_EXPIRY_DAYS}, or leave it empty for no expiry.`,
      );
    out[ch] = n;
  }
  return out;
}

export interface ConsentRegisterRow {
  occurredAt: Date | string;
  contactId: string;
  phone: string | null;
  email: string | null;
  channel: string;
  purpose: string;
  action: string;
  source: string;
  noticeVersion: string;
  noticeText: string | null;
  expiresAt: Date | string | null;
  actor: string | null;
}

export const CONSENT_REGISTER_COLUMNS = [
  'Time (UTC)',
  'Contact ID',
  'Phone',
  'Email',
  'Channel',
  'Purpose',
  'Action',
  'Source kind',
  'Source',
  'Notice version',
  'Notice text',
  'Expires (UTC)',
  'Recorded by',
] as const;

const iso = (d: Date | string | null) => (d === null ? '' : new Date(d).toISOString());

export function consentRegisterCsvHeader(): string {
  return CONSENT_REGISTER_COLUMNS.map(csvCell).join(',') + '\r\n';
}

/** One register line. Phones and emails arrive already masked when the reader may not see them. */
export function consentRegisterCsvLine(r: ConsentRegisterRow): string {
  const action = r.source === 'consent_expired' ? 'expire' : r.action;
  return (
    [
      iso(r.occurredAt),
      r.contactId,
      r.phone,
      r.email,
      r.channel,
      r.purpose,
      action,
      consentSourceKind(r.source),
      r.source,
      r.noticeVersion,
      r.noticeText,
      iso(r.expiresAt),
      r.actor,
    ]
      .map(csvCell)
      .join(',') + '\r\n'
  );
}

// ---------------------------------------------------------------------------------------------
// Consent Manager artefacts (framework: no Consent Manager API is standardised yet)
// ---------------------------------------------------------------------------------------------

export type CmAlgorithm = 'hmac-sha256' | 'jws-es256' | 'jws-rs256' | 'jws-eddsa';
export const CM_ALGORITHMS: readonly CmAlgorithm[] = [
  'hmac-sha256',
  'jws-es256',
  'jws-rs256',
  'jws-eddsa',
];
export const isCmAlgorithm = (v: unknown): v is CmAlgorithm =>
  typeof v === 'string' && (CM_ALGORITHMS as readonly string[]).includes(v);
/** HMAC requests older or newer than this are refused (replay window). */
export const CM_CLOCK_SKEW_SECONDS = 300;

export type ArtefactPurpose = 'marketing' | 'transactional' | 'service';
const PURPOSE_ALIASES: Record<string, ArtefactPurpose> = {
  marketing: 'marketing',
  promotional: 'marketing',
  promotion: 'marketing',
  offers: 'marketing',
  transactional: 'transactional',
  order_updates: 'transactional',
  service_implicit: 'transactional',
  service: 'service',
  support: 'service',
};

export interface ConsentArtefact {
  artefactId: string;
  status: 'granted' | 'withdrawn';
  principal:
    | { type: 'phone'; value: string; sha256: null }
    | { type: 'email'; value: string; sha256: null }
    | { type: 'phone' | 'email'; value: null; sha256: string };
  purposes: ArtefactPurpose[];
  channels: ConsentRegisterChannel[] | null;
  noticeVersion: string | null;
  issuedAt: Date;
  expiresAt: Date | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Reads one artefact in Nudgely's generic format:
 * { "artefact_id", "status": "granted"|"withdrawn", "principal": { "type": "phone"|"email",
 *   "value"?: "+9198...", "sha256"?: "<hex of the normalised value>" }, "purposes": [...],
 *   "channels"?: [...], "notice_version"?, "issued_at": ISO time, "expires_at"?: ISO time }
 */
export function parseConsentArtefact(input: unknown, now: Date = new Date()): ConsentArtefact {
  const bad = (m: string): never => {
    throw new DpdpError('invalid', m);
  };
  if (!isRecord(input)) bad('The artefact must be a JSON object.');
  const o = input as Record<string, unknown>;
  const artefactId = typeof o.artefact_id === 'string' ? o.artefact_id.trim() : '';
  if (!artefactId || artefactId.length > 200 || [...artefactId].some((ch) => ch.charCodeAt(0) < 32))
    bad('artefact_id is missing or too long.');
  const status = o.status;
  if (status !== 'granted' && status !== 'withdrawn')
    bad('status must be "granted" or "withdrawn".');
  if (!isRecord(o.principal)) bad('principal is missing.');
  const p = o.principal as Record<string, unknown>;
  if (p.type !== 'phone' && p.type !== 'email') bad('principal.type must be "phone" or "email".');
  const type = p.type as 'phone' | 'email';
  let principal: ConsentArtefact['principal'];
  if (typeof p.value === 'string' && p.value.trim()) {
    let v: string | null;
    if (type === 'phone') {
      const ph = normalizePhone(p.value);
      v = ph.ok ? ph.e164 : null;
    } else v = normalizeEmail(p.value);
    if (!v) bad(`principal.value is not a valid ${type}.`);
    principal =
      type === 'phone' ? { type, value: v!, sha256: null } : { type, value: v!, sha256: null };
  } else if (typeof p.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(p.sha256)) {
    principal = { type, value: null, sha256: p.sha256.toLowerCase() };
  } else {
    principal = bad('principal needs a value or a sha256 hash.');
  }
  if (!Array.isArray(o.purposes) || o.purposes.length === 0 || o.purposes.length > 10)
    bad('purposes must list 1 to 10 purposes.');
  const purposes = [
    ...new Set(
      (o.purposes as unknown[]).map((x) => {
        const k = typeof x === 'string' ? PURPOSE_ALIASES[x.trim().toLowerCase()] : undefined;
        return k ?? bad(`Unknown purpose: ${String(x).slice(0, 40)}.`);
      }),
    ),
  ];
  let channels: ConsentRegisterChannel[] | null = null;
  if (o.channels !== undefined && o.channels !== null) {
    if (!Array.isArray(o.channels) || o.channels.length === 0)
      bad('channels must be a non-empty list when given.');
    channels = [
      ...new Set(
        (o.channels as unknown[]).map((c) =>
          isConsentRegisterChannel(c) ? c : bad(`Unknown channel: ${String(c).slice(0, 40)}.`),
        ),
      ),
    ];
  }
  const noticeVersion =
    typeof o.notice_version === 'string' && o.notice_version.trim()
      ? o.notice_version.trim().slice(0, 80)
      : null;
  const issuedAt = new Date(typeof o.issued_at === 'string' ? o.issued_at : NaN);
  if (Number.isNaN(issuedAt.getTime())) bad('issued_at must be an ISO time.');
  if (issuedAt.getTime() > now.getTime() + CM_CLOCK_SKEW_SECONDS * 1000)
    bad('issued_at is in the future.');
  let expiresAt: Date | null = null;
  if (o.expires_at !== undefined && o.expires_at !== null) {
    expiresAt = new Date(typeof o.expires_at === 'string' ? o.expires_at : NaN);
    if (Number.isNaN(expiresAt.getTime()) || expiresAt <= issuedAt)
      bad('expires_at must be an ISO time after issued_at.');
  }
  return {
    artefactId,
    status: status as 'granted' | 'withdrawn',
    principal,
    purposes,
    channels,
    noticeVersion,
    issuedAt,
    expiresAt,
  };
}

// ---------------------------------------------------------------------------------------------
// Data principal rights requests
// ---------------------------------------------------------------------------------------------

export const RIGHTS_KINDS = [
  'access',
  'correction',
  'erasure',
  'grievance',
  'withdraw_consent',
  'nomination',
] as const;
export type RightsKind = (typeof RIGHTS_KINDS)[number];
export const isRightsKind = (v: unknown): v is RightsKind =>
  typeof v === 'string' && (RIGHTS_KINDS as readonly string[]).includes(v);
export const RIGHTS_KIND_LABELS: Record<RightsKind, string> = {
  access: 'See my data',
  correction: 'Correct my data',
  erasure: 'Delete my data',
  grievance: 'Complaint (grievance)',
  withdraw_consent: 'Stop messages (withdraw consent)',
  nomination: 'Nominate someone to act for me',
};

export const RIGHTS_STATUSES = [
  'new',
  'in_progress',
  'waiting_on_customer',
  'completed',
  'rejected',
] as const;
export type RightsStatus = (typeof RIGHTS_STATUSES)[number];
export const RIGHTS_STATUS_LABELS: Record<RightsStatus, string> = {
  new: 'New',
  in_progress: 'In progress',
  waiting_on_customer: 'Waiting on the customer',
  completed: 'Done',
  rejected: 'Rejected',
};

const RIGHTS_MOVES: Record<RightsStatus, RightsStatus[]> = {
  new: ['in_progress', 'waiting_on_customer', 'completed', 'rejected'],
  in_progress: ['waiting_on_customer', 'completed', 'rejected'],
  waiting_on_customer: ['in_progress', 'completed', 'rejected'],
  completed: [],
  rejected: [],
};
export const canMoveRights = (from: RightsStatus, to: RightsStatus) =>
  RIGHTS_MOVES[from].includes(to);

export function rightsDueAt(from: Date, days: number): Date {
  if (!Number.isInteger(days) || days < 1 || days > MAX_RIGHTS_DUE_DAYS)
    throw new DpdpError('invalid', `Due days must be from 1 to ${MAX_RIGHTS_DUE_DAYS}.`);
  return new Date(from.getTime() + days * 86_400_000);
}

export const rightsOpen = (s: RightsStatus) => s !== 'completed' && s !== 'rejected';
export function rightsOverdue(status: RightsStatus, dueAt: Date, now: Date = new Date()): boolean {
  return rightsOpen(status) && dueAt.getTime() < now.getTime();
}
/** Whole days left (negative when overdue). */
export function rightsDaysLeft(dueAt: Date, now: Date = new Date()): number {
  return Math.ceil((dueAt.getTime() - now.getTime()) / 86_400_000);
}

/** Fields a correction request can change on a contact. */
export const CORRECTABLE_FIELDS = ['firstName', 'lastName', 'email', 'city'] as const;
export type CorrectableField = (typeof CORRECTABLE_FIELDS)[number];

// ---------------------------------------------------------------------------------------------
// Breach notices (processor to brand) and templates for the brand
// ---------------------------------------------------------------------------------------------

export interface BreachIncidentFacts {
  ref: string;
  detectedAt: Date | string;
  summary: string;
  actions: string | null;
}

export interface BreachNoticeDraft {
  whatHappened: string;
  dataAffected: string;
  stepsTaken: string;
  contact: string;
}

const istLong = (d: Date | string) =>
  new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'long',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata',
  }).format(new Date(d));
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * A breach notice draft for one brand: what happened, what data, what we did, who to contact.
 * `dataAffected` is per brand (counts or categories for that brand); staff edit before sending.
 */
export function breachNoticeDraft(input: {
  incident: BreachIncidentFacts;
  brandName: string;
  dataAffected: string | null;
  contactEmail: string;
}): BreachNoticeDraft {
  const { incident } = input;
  return {
    whatHappened: clip(
      `On ${istLong(incident.detectedAt)} (India time) Nudgely found a security incident (${incident.ref}) that may affect personal data we process for ${input.brandName}. ${incident.summary.trim()}`,
      4000,
    ),
    dataAffected: clip(
      input.dataAffected?.trim() ||
        `Customer contact details held for ${input.brandName} (such as names, phone numbers and email addresses). We are still confirming the exact records and will update you.`,
      2000,
    ),
    stepsTaken: clip(
      incident.actions?.trim() ||
        'We contained the incident, are investigating the cause, and are reviewing access logs. We will send an update with the root cause and further steps.',
      4000,
    ),
    contact: clip(`Nudgely security team: ${input.contactEmail}`, 400),
  };
}

export interface SentBreachNotice extends BreachNoticeDraft {
  incidentRef: string;
  detectedAt: Date | string;
  sentAt: Date | string;
}

/** Template the brand can adapt to tell its customers (DPDP Rule 7(1)). Draft text; to be reviewed by a lawyer. */
export function breachCustomerTemplate(
  n: SentBreachNotice,
  brand: { name: string; contact: string | null },
): string {
  return [
    `Subject: Important: a security incident that may affect your data`,
    ``,
    `Dear customer,`,
    ``,
    `We are writing to tell you about a security incident at a service provider that ${brand.name} uses to send messages. It was found on ${istLong(n.detectedAt)} (India time).`,
    ``,
    `What happened: ${n.whatHappened}`,
    ``,
    `What data may be affected: ${n.dataAffected}`,
    ``,
    `What has been done: ${n.stepsTaken}`,
    ``,
    `What you can do: be careful with unexpected messages or calls that ask for payments, one-time passwords or personal details. ${brand.name} will never ask for your OTP or password.`,
    ``,
    `Questions: contact ${brand.contact ?? '[your grievance officer name, email and phone]'}.`,
    ``,
    `${brand.name}`,
  ].join('\n');
}

/** Template for the brand's report to the Data Protection Board (DPDP Rule 7(2)). Draft; to be reviewed by a lawyer. */
export function breachBoardTemplate(
  n: SentBreachNotice,
  brand: { name: string; contact: string | null },
): string {
  const due = new Date(new Date(n.sentAt).getTime() + BOARD_REPORT_HOURS * 3_600_000);
  return [
    `Personal data breach report to the Data Protection Board of India`,
    `(Detailed report: within ${BOARD_REPORT_HOURS} hours of becoming aware, under Rule 7(2) of the DPDP Rules 2025. Our processor told us on ${istLong(n.sentAt)}; aim to file before ${istLong(due)}. Check the Board's current filing method.)`,
    ``,
    `1. Data fiduciary: ${brand.name}. Contact: ${brand.contact ?? '[name, email, phone]'}`,
    `2. Data processor involved: Nudgely (incident ${n.incidentRef})`,
    `3. When it happened / was found: found on ${istLong(n.detectedAt)} (India time)`,
    `4. Nature and extent of the breach: ${n.whatHappened}`,
    `5. Personal data affected and approximate number of people: ${n.dataAffected}`,
    `6. Likely consequences for the people affected: [describe]`,
    `7. Measures taken to contain it and reduce harm: ${n.stepsTaken}`,
    `8. Cause, and steps to stop it happening again: [from the processor's follow-up]`,
    `9. Notice to affected people: [date sent, how, and a copy]`,
    ``,
    `Prepared by: [name, role, date]`,
  ].join('\n');
}

// ---------------------------------------------------------------------------------------------
// Emails sent by this pack (worker outbox)
// ---------------------------------------------------------------------------------------------

export type DpdpMailKind =
  'dpa_new_version' | 'subprocessor_notice' | 'breach_notice' | 'rights_verify';

export interface DpdpMail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

const str = (v: unknown) =>
  typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v);

function wrapHtml(
  title: string,
  paragraphs: string[],
  link: { url: string; label: string } | null,
  footer: string,
): string {
  const e = escapeHtmlText;
  return `<!doctype html><html lang="en"><body style="margin:0;background:#f8fafc;font-family:Inter,Arial,sans-serif;color:#0f172a">
<div style="max-width:560px;margin:0 auto;padding:32px 24px">
<p style="color:#4338ca;font-weight:600;font-size:18px;margin:0 0 24px">Nudgely</p>
<div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px">
<h1 style="font-size:20px;line-height:28px;margin:0 0 16px">${e(title)}</h1>
${paragraphs.map((t) => `<p style="margin:0 0 16px;white-space:pre-line">${e(t)}</p>`).join('')}
${link ? `<p style="margin:24px 0"><a href="${e(link.url)}" style="background:#4338ca;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block">${e(link.label)}</a></p>` : ''}
</div><p style="font-size:13px;color:#475569;margin:16px 0 0">${e(footer)}</p></div></body></html>`;
}

/** Builds one email from an outbox row. `base` is the web app's address. */
export function dpdpEmail(
  kind: DpdpMailKind,
  to: string,
  payload: Record<string, unknown>,
  base: string,
): DpdpMail {
  const brand = str(payload.brandName) || 'your brand';
  const slug = str(payload.brandSlug);
  const hello = str(payload.name) ? `Hi ${str(payload.name).split(/\s+/)[0]},` : 'Hi,';
  const owner = `You get this because you are an owner of ${brand} on Nudgely. This is a service notice about how we process data for you.`;
  const privacyUrl = slug ? `${base}/w/${slug}/settings/privacy` : `${base}/workspaces`;
  const when = (v: unknown) => (str(v) ? istLong(str(v)) : '');
  let subject: string;
  let lines: string[];
  let link: { url: string; label: string } | null;
  let footer = owner;
  switch (kind) {
    case 'dpa_new_version':
      subject = `Action needed: new Data Processing Agreement for ${brand}`;
      lines = [
        hello,
        `We have published a new version (${str(payload.version)}) of the Nudgely Data Processing Agreement. It takes effect on ${when(payload.effectiveAt)}.`,
        `What changed: ${str(payload.summary)}`,
        `Please read it and accept it in Settings → Privacy. If you do not agree, reply to this email before it takes effect.`,
      ];
      link = { url: privacyUrl, label: 'Review and accept' };
      break;
    case 'subprocessor_notice': {
      const change = str(payload.change);
      subject = `Notice: ${change === 'removed' ? 'a sub-processor is being removed' : change === 'added' ? 'a new sub-processor' : 'a sub-processor change'} at Nudgely`;
      lines = [
        hello,
        `${str(payload.name)}: ${str(payload.summary)}`,
        `Purpose: ${str(payload.purpose)}. Location: ${str(payload.location)}. Takes effect on ${when(payload.effectiveAt)}.`,
        change === 'removed'
          ? 'No action is needed.'
          : `Under our Data Processing Agreement you can object before that date by replying to this email.`,
      ];
      link = { url: `${base}/legal/sub-processors`, label: 'See the sub-processor list' };
      break;
    }
    case 'breach_notice':
      subject = `Important: security incident ${str(payload.incidentRef)} may affect ${brand}'s data`;
      lines = [
        hello,
        `What happened: ${str(payload.whatHappened)}`,
        `Data affected: ${str(payload.dataAffected)}`,
        `What we have done: ${str(payload.stepsTaken)}`,
        `Contact: ${str(payload.contact)}`,
        `As the data fiduciary you may need to tell your customers and the Data Protection Board (the DPDP Rules 2025 ask for a detailed report to the Board within ${BOARD_REPORT_HOURS} hours). Templates are in Settings → Privacy.`,
      ];
      link = { url: privacyUrl, label: 'Open the notice and templates' };
      footer = `You get this because you are an owner of ${brand} on Nudgely.`;
      break;
    case 'rights_verify':
      subject = `Confirm your privacy request to ${brand}`;
      lines = [
        'Hello,',
        `Someone (we hope you) asked ${brand} to handle a privacy request (${RIGHTS_KIND_LABELS[isRightsKind(payload.kind) ? payload.kind : 'access']}) for this email address.`,
        'Click the button within 24 hours to confirm it is you. If you did not ask, ignore this email and nothing will happen.',
      ];
      link = { url: str(payload.link), label: 'Confirm my request' };
      footer = `${brand} uses Nudgely to send messages. This email was sent at your request.`;
      break;
  }
  const text = [...lines, ...(link ? [`${link.label}: ${link.url}`] : []), footer].join('\n\n');
  return { to, subject, text, html: wrapHtml(subject, lines, link, footer) };
}

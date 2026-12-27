import { SecurityProgramError } from './security-program';
import { withUser, type Pool } from './with-workspace';

/**
 * Audit findings (E10, migration 084): every finding from an audit, pentest, access review,
 * incident or scan, tracked to closure in the platform console. Staff owner and developer levels
 * only; the database functions check the level and write every change to the console audit log.
 */

export const FINDING_SOURCES = [
  'internal_audit',
  'external_audit',
  'pentest',
  'access_review',
  'incident',
  'vulnerability_scan',
  'customer',
  'other',
] as const;
export type FindingSource = (typeof FINDING_SOURCES)[number];

export const FINDING_SOURCE_LABELS: Record<FindingSource, string> = {
  internal_audit: 'Internal audit',
  external_audit: 'External audit (ISO / SOC 2)',
  pentest: 'Penetration test',
  access_review: 'Access review',
  incident: 'Incident',
  vulnerability_scan: 'Vulnerability scan',
  customer: 'Customer or brand',
  other: 'Other',
};

export const FINDING_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

/** Days to fix by default, from the finding's severity (the due date can be changed). */
export const FIX_WITHIN_DAYS: Record<FindingSeverity, number> = { critical: 7, high: 30, medium: 90, low: 180 };

export const FINDING_STATUSES = ['open', 'in_progress', 'risk_accepted', 'resolved', 'verified'] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];

export const FINDING_STATUS_LABELS: Record<FindingStatus, string> = {
  open: 'Open',
  in_progress: 'Being fixed',
  risk_accepted: 'Risk accepted',
  resolved: 'Fixed, to be checked',
  verified: 'Checked and closed',
};

export interface AuditFinding {
  id: string;
  ref: string;
  title: string;
  source: FindingSource;
  sourceRef: string | null;
  control: string | null;
  severity: FindingSeverity;
  status: FindingStatus;
  description: string;
  remediation: string | null;
  riskAcceptance: string | null;
  evidenceUrl: string | null;
  ownerStaff: string | null;
  owner: string | null;
  dueOn: string;
  overdue: boolean;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  reportedBy: string;
  updates?: { at: string; status: FindingStatus | null; note: string; by: string }[];
}

export interface FindingsSummary {
  open: number;
  openHigh: number;
  overdue: number;
  riskAccepted: number;
  awaitingCheck: number;
}

export interface FindingInput {
  title?: unknown;
  source?: unknown;
  sourceRef?: unknown;
  control?: unknown;
  severity?: unknown;
  status?: unknown;
  description?: unknown;
  remediation?: unknown;
  riskAcceptance?: unknown;
  evidenceUrl?: unknown;
  ownerStaff?: unknown;
  dueOn?: unknown;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function text(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

/** Checks and normalises a finding form. Exported for tests. */
export function cleanFinding(input: FindingInput) {
  const title = text(input.title, 200);
  const description = text(input.description, 4000);
  const source = text(input.source, 30) as FindingSource;
  const severity = text(input.severity, 10) as FindingSeverity;
  const status = (text(input.status, 20) || 'open') as FindingStatus;
  if (title.length < 3) throw new SecurityProgramError('invalid', 'Give the finding a short title.');
  if (description.length < 3) throw new SecurityProgramError('invalid', 'Describe what was found.');
  if (!FINDING_SOURCES.includes(source)) throw new SecurityProgramError('invalid', 'Choose where the finding came from.');
  if (!FINDING_SEVERITIES.includes(severity)) throw new SecurityProgramError('invalid', 'Choose a severity.');
  if (!FINDING_STATUSES.includes(status)) throw new SecurityProgramError('invalid', 'Choose a status.');
  const remediation = text(input.remediation, 4000);
  const riskAcceptance = text(input.riskAcceptance, 2000);
  if ((status === 'resolved' || status === 'verified') && remediation.length < 3)
    throw new SecurityProgramError('invalid', 'Write what was done to fix it before marking it fixed.');
  if (status === 'risk_accepted' && riskAcceptance.length < 3)
    throw new SecurityProgramError('invalid', 'Write why the risk is accepted, and who agreed.');
  const evidenceUrl = text(input.evidenceUrl, 500);
  if (evidenceUrl && !/^https:\/\/\S+$/.test(evidenceUrl))
    throw new SecurityProgramError('invalid', 'The evidence link must start with https://');
  const ownerStaff = text(input.ownerStaff, 40);
  if (ownerStaff && !UUID_RE.test(ownerStaff)) throw new SecurityProgramError('invalid', 'Choose an owner from the list.');
  const dueOn = text(input.dueOn, 10);
  if (dueOn && (!DATE_RE.test(dueOn) || Number.isNaN(Date.parse(dueOn))))
    throw new SecurityProgramError('invalid', 'Enter a valid due date.');
  return {
    title,
    source,
    sourceRef: text(input.sourceRef, 100),
    control: text(input.control, 100),
    severity,
    status,
    description,
    remediation,
    riskAcceptance,
    evidenceUrl,
    ownerStaff,
    dueOn: dueOn || null,
  };
}

async function call<T>(pool: Pool, userId: string, sql: string, params: unknown[]): Promise<T> {
  try {
    return await withUser(pool, userId, async (db) => {
      const r = await db.query<{ v: T }>(`select ${sql} as v`, [userId, ...params]);
      return r.rows[0]!.v;
    });
  } catch (err) {
    const { code, message } = err as { code?: string; message?: string };
    if (code === '42501' && message === 'not allowed')
      throw new SecurityProgramError('forbidden', 'You do not have access to that.');
    if (code === 'P0002') throw new SecurityProgramError('not_found', 'Not found.');
    if (code === '22023') throw new SecurityProgramError('invalid', 'Choose an owner from the list.');
    if (code === '23514' || code === '22P02' || code === '22007' || code === '22008')
      throw new SecurityProgramError('invalid', 'Some details are missing or not valid. Check the form and try again.');
    throw err;
  }
}

export function saveFinding(pool: Pool, userId: string, id: string | null, input: FindingInput): Promise<string> {
  if (id !== null && !UUID_RE.test(id)) throw new SecurityProgramError('not_found', 'Not found.');
  return call(pool, userId, 'app.sec_finding_save($1, $2, $3)', [id, JSON.stringify(cleanFinding(input))]);
}

export async function addFindingNote(pool: Pool, userId: string, id: string, note: string): Promise<void> {
  const n = note.trim().slice(0, 4000);
  if (!UUID_RE.test(id)) throw new SecurityProgramError('not_found', 'Not found.');
  if (!n) throw new SecurityProgramError('invalid', 'Write the update first.');
  if (!(await call<boolean>(pool, userId, 'app.sec_finding_note($1, $2, $3)', [id, n])))
    throw new SecurityProgramError('not_found', 'Not found.');
}

export function listFindings(pool: Pool, userId: string): Promise<AuditFinding[]> {
  return call(pool, userId, 'app.sec_findings($1, null)', []);
}

export function getFinding(pool: Pool, userId: string, id: string): Promise<AuditFinding | null> {
  if (!UUID_RE.test(id)) return Promise.resolve(null);
  return call(pool, userId, 'app.sec_findings($1, $2)', [id]);
}

export function findingsSummary(pool: Pool, userId: string): Promise<FindingsSummary> {
  return call(pool, userId, 'app.sec_findings_summary($1)', []);
}

// The findings CSV is one of the evidence exports (exportEvidence(..., 'findings', ...)).

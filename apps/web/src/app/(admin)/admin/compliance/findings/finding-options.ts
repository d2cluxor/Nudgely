import {
  FINDING_SEVERITIES,
  FINDING_SOURCES,
  FINDING_SOURCE_LABELS,
  FINDING_STATUSES,
  FINDING_STATUS_LABELS,
  listStaff,
  type AuditFinding,
} from '@nudgely/db';
import type { FindingDefaults } from '@/components/finding-forms';
import { appPool } from '@/lib/db';

const SEVERITY_LABELS = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
} as const;

export const SOURCE_OPTIONS = FINDING_SOURCES.map((v) => ({
  value: v,
  label: FINDING_SOURCE_LABELS[v],
}));
export const SEVERITY_OPTIONS = FINDING_SEVERITIES.map((v) => ({
  value: v,
  label: SEVERITY_LABELS[v],
}));
export const STATUS_OPTIONS = FINDING_STATUSES.map((v) => ({
  value: v,
  label: FINDING_STATUS_LABELS[v],
}));

/** Staff who can own a finding (owner and developer levels). */
export async function ownerOptions(userId: string) {
  const staff = await listStaff(appPool(), userId);
  return staff
    .filter((s) => s.level === 'owner' || s.level === 'developer')
    .map((s) => ({ value: s.id, label: s.name ? `${s.name} (${s.email})` : s.email }));
}

export function findingDefaults(f: AuditFinding | null): FindingDefaults {
  return {
    title: f?.title ?? '',
    source: f?.source ?? '',
    sourceRef: f?.sourceRef ?? '',
    control: f?.control ?? '',
    severity: f?.severity ?? '',
    status: f?.status ?? 'open',
    description: f?.description ?? '',
    remediation: f?.remediation ?? '',
    riskAcceptance: f?.riskAcceptance ?? '',
    evidenceUrl: f?.evidenceUrl ?? '',
    ownerStaff: f?.ownerStaff ?? '',
    dueOn: f?.dueOn ? String(f.dueOn).slice(0, 10) : '',
  };
}

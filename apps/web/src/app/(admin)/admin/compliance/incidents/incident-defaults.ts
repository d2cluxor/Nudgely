import 'server-only';
import {
  INCIDENT_SEVERITIES,
  INCIDENT_STATUSES,
  SEVERITY_INFO,
  type SecurityIncident,
} from '@nudgely/db';
import type { IncidentDefaults } from '@/components/security-forms';
import { STATUS_LABEL } from '@/components/security-ui';
import { isoToIstLocal } from '@/lib/ist';

export const SEVERITY_OPTIONS = INCIDENT_SEVERITIES.map((s) => ({
  value: s,
  label: `${SEVERITY_INFO[s].label} (${s.toUpperCase()})`,
}));
export const STATUS_OPTIONS = INCIDENT_STATUSES.map((s) => ({ value: s, label: STATUS_LABEL[s] }));

const local = (iso: string | null) => (iso ? isoToIstLocal(new Date(iso)) : '');

/** Form values for an incident (or a blank one detected now). */
export function incidentDefaults(i: SecurityIncident | null): IncidentDefaults {
  if (!i)
    return {
      title: '',
      severity: '',
      status: 'open',
      detectedAt: isoToIstLocal(new Date()),
      summary: '',
      personalData: false,
      certInReportable: false,
      certInReportedAt: '',
      dpdpNotifiedAt: '',
      brandsAffected: '',
      rootCause: '',
      actions: '',
    };
  return {
    title: i.title,
    severity: i.severity,
    status: i.status,
    detectedAt: local(i.detectedAt),
    summary: i.summary,
    personalData: i.personalData,
    certInReportable: i.certInReportable,
    certInReportedAt: local(i.certInReportedAt),
    dpdpNotifiedAt: local(i.dpdpNotifiedAt),
    brandsAffected: i.brandsAffected === null ? '' : String(i.brandsAffected),
    rootCause: i.rootCause ?? '',
    actions: i.actions ?? '',
  };
}

import { INCIDENT_SEVERITIES, SEVERITY_INFO } from '@nudgely/db';
import { Card } from '@/components/admin-ui';
import { SeverityBadge } from '@/components/security-ui';

/** Severity guide and the first-hour checklist, shown beside the incident forms. */
export function IncidentGuide() {
  return (
    <div className="space-y-6">
      <Card title="First hour">
        <ol className="list-decimal space-y-1.5 pl-5 text-sm">
          <li>Contain it: revoke the key, block the account, turn the feature off.</li>
          <li>Record it here with the time it was detected.</li>
          <li>
            Decide if CERT-In must be told. Reportable incidents go to CERT-In within 6 hours of
            noticing them (CERT-In directions of 28 Apr 2022; checked 2 Jan 2027:
            cert-in.org.in/Directions70B.jsp).
          </li>
          <li>
            If personal data is affected, prepare the DPDP notice to the Board and the people
            affected.
          </li>
          <li>Tell the affected brands what happened and what to do.</li>
        </ol>
        <p className="mt-3 text-xs text-fg-subtle">
          Full steps: <code>docs/compliance</code> in the repo (incident response policy).
        </p>
      </Card>
      <Card title="Severity">
        <ul className="space-y-2 text-sm">
          {INCIDENT_SEVERITIES.map((s) => (
            <li key={s} className="flex items-start gap-2">
              <SeverityBadge severity={s} />
              <span className="text-fg-muted">{SEVERITY_INFO[s].description}</span>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

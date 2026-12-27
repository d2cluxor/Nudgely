import type { Metadata } from 'next';
import Link from 'next/link';
import { listIncidents } from '@nudgely/db';
import { saveIncidentAction } from '@/app/security-program-actions';
import { Card, fmtTime } from '@/components/admin-ui';
import { IncidentForm } from '@/components/security-forms';
import { CertInClock, IncidentStatusBadge, SeverityBadge, nowMs } from '@/components/security-ui';
import { appPool } from '@/lib/db';
import { requireStaff } from '@/lib/staff';
import { IncidentGuide } from './guide';
import { SEVERITY_OPTIONS, STATUS_OPTIONS, incidentDefaults } from './incident-defaults';

export const metadata: Metadata = { title: 'Security incidents' };
export const dynamic = 'force-dynamic';

export default async function IncidentsPage() {
  const { user } = await requireStaff(['owner', 'developer']);
  const incidents = await listIncidents(appPool(), user.id);
  const now = nowMs();

  return (
    <div className="space-y-6 p-4 lg:p-8">
      <div className="overflow-x-auto rounded-xl border border-border bg-surface shadow-xs">
        <table className="w-full min-w-[48rem] text-sm" data-testid="incident-list">
          <thead className="border-b border-border bg-surface-2 text-left text-xs uppercase tracking-wide text-fg-muted">
            <tr>
              <th className="px-4 py-2.5 font-medium">Ref</th>
              <th className="px-3 py-2.5 font-medium">Title</th>
              <th className="px-3 py-2.5 font-medium">Severity</th>
              <th className="px-3 py-2.5 font-medium">Status</th>
              <th className="px-3 py-2.5 font-medium">Detected</th>
              <th className="px-3 py-2.5 font-medium">CERT-In</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {incidents.map((i) => (
              <tr key={i.id} data-testid={`incident-row-${i.ref}`}>
                <td className="whitespace-nowrap px-4 py-2 font-mono text-xs">
                  <Link
                    href={`/admin/compliance/incidents/${i.id}`}
                    className="text-primary hover:underline"
                  >
                    {i.ref}
                  </Link>
                </td>
                <td className="px-3 py-2">
                  <Link href={`/admin/compliance/incidents/${i.id}`} className="hover:underline">
                    {i.title}
                  </Link>
                </td>
                <td className="px-3 py-2">
                  <SeverityBadge severity={i.severity} />
                </td>
                <td className="px-3 py-2">
                  <IncidentStatusBadge status={i.status} />
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-fg-muted">
                  {fmtTime(i.detectedAt)}
                </td>
                <td className="whitespace-nowrap px-3 py-2">
                  <CertInClock
                    reportable={i.certInReportable}
                    reportedAt={i.certInReportedAt}
                    dueAt={i.certInDueAt}
                    now={now}
                  />
                </td>
              </tr>
            ))}
            {incidents.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-fg-muted">
                  No incidents recorded. Record near misses too: they count as evidence.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      <div className="grid gap-6 lg:grid-cols-[3fr_2fr]">
        <Card title="Record incident">
          <div data-testid="incident-new">
            <IncidentForm
              action={saveIncidentAction.bind(null, null)}
              defaults={incidentDefaults(null)}
              severities={SEVERITY_OPTIONS}
              statuses={STATUS_OPTIONS}
              isNew
              testId="incident-form"
            />
          </div>
        </Card>
        <IncidentGuide />
      </div>
    </div>
  );
}

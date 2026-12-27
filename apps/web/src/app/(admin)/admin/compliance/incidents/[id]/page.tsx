import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getIncident } from '@nudgely/db';
import { addIncidentNoteAction, saveIncidentAction } from '@/app/security-program-actions';
import { Card, fmtTime } from '@/components/admin-ui';
import { IncidentForm, IncidentNoteForm } from '@/components/security-forms';
import {
  CertInClock,
  IncidentStatusBadge,
  STATUS_LABEL,
  SeverityBadge,
  nowMs,
} from '@/components/security-ui';
import { appPool } from '@/lib/db';
import { requireStaff } from '@/lib/staff';
import { IncidentGuide } from '../guide';
import { SEVERITY_OPTIONS, STATUS_OPTIONS, incidentDefaults } from '../incident-defaults';

export const metadata: Metadata = { title: 'Incident' };
export const dynamic = 'force-dynamic';

export default async function IncidentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { user } = await requireStaff(['owner', 'developer']);
  const i = await getIncident(appPool(), user.id, id);
  if (!i) notFound();
  const updates = i.updates ?? [];

  return (
    <div className="space-y-6 p-4 lg:p-8">
      <div>
        <Link href="/admin/compliance/incidents" className="text-sm text-primary hover:underline">
          ← All incidents
        </Link>
        <h2 className="mt-2 flex flex-wrap items-center gap-2 text-h3 font-semibold">
          <span className="font-mono text-base text-fg-muted">{i.ref}</span>
          {i.title}
        </h2>
        <p className="mt-1 flex flex-wrap items-center gap-2 text-sm text-fg-muted">
          <SeverityBadge severity={i.severity} />
          <IncidentStatusBadge status={i.status} />
          <span>Detected {fmtTime(i.detectedAt)}</span>
          <span>· CERT-In:</span>
          <CertInClock
            reportable={i.certInReportable}
            reportedAt={i.certInReportedAt}
            dueAt={i.certInDueAt}
            now={nowMs()}
          />
          <span>· recorded by {i.reportedBy}</span>
        </p>
      </div>

      <div className="grid gap-6 lg:grid-cols-[3fr_2fr]">
        <div className="space-y-6">
          <Card title="Details">
            <IncidentForm
              action={saveIncidentAction.bind(null, i.id)}
              defaults={incidentDefaults(i)}
              severities={SEVERITY_OPTIONS}
              statuses={STATUS_OPTIONS}
              isNew={false}
              testId="incident-form"
            />
          </Card>
          <Card title="Timeline">
            {updates.length ? (
              <ol
                className="mb-4 space-y-3 border-l border-border pl-4"
                data-testid="incident-timeline"
              >
                {updates.map((u, n) => (
                  <li key={n} className="text-sm">
                    <p className="text-xs text-fg-subtle">
                      {fmtTime(u.at)} · {u.by}
                      {u.status ? ` · ${STATUS_LABEL[u.status]}` : ''}
                    </p>
                    <p className="whitespace-pre-line">{u.note}</p>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="mb-4 text-sm text-fg-muted">No updates yet.</p>
            )}
            <IncidentNoteForm action={addIncidentNoteAction.bind(null, i.id)} />
          </Card>
        </div>
        <IncidentGuide />
      </div>
    </div>
  );
}

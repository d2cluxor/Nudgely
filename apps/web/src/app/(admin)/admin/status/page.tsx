import type { Metadata } from 'next';
import Link from 'next/link';
import {
  INCIDENT_STATUSES,
  INCIDENT_STATUS_LABELS,
  STATUS_COMPONENTS,
  STATUS_COMPONENT_LABELS,
  COMPONENT_STATUS_LABELS,
} from '@nudgely/core';
import { listStatusIncidents, publicStatus } from '@nudgely/db';
import { createIncidentAction, updateIncidentAction } from '@/app/support-actions';
import { Card, PageHead, fmtTime } from '@/components/admin-ui';
import { IncidentForm } from '@/components/support-forms';
import { appPool } from '@/lib/db';
import { requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Status page' };
export const dynamic = 'force-dynamic';

/** F4: what the public /status page shows, and the incidents staff post on it. */
export default async function ConsoleStatusPage() {
  const { user } = await requireStaff(['owner', 'developer', 'support']);
  const [live, incidents] = await Promise.all([
    publicStatus(appPool()),
    listStatusIncidents(appPool(), user.id),
  ]);
  const statuses = INCIDENT_STATUSES.map((s) => ({ value: s, label: INCIDENT_STATUS_LABELS[s] }));
  const components = STATUS_COMPONENTS.map((c) => ({
    value: c,
    label: STATUS_COMPONENT_LABELS[c],
  }));
  const open = incidents.filter((i) => !i.resolvedAt);
  const past = incidents.filter((i) => i.resolvedAt);

  return (
    <>
      <PageHead
        title="Status page"
        subtitle="Brands see this at /status, and a banner in their dashboard while an incident is open."
      >
        <Link href="/status" className="text-sm font-medium text-primary hover:underline">
          Open the public page
        </Link>
      </PageHead>
      <div className="grid gap-6 p-4 lg:grid-cols-2 lg:p-8">
        <Card title="Right now">
          <ul className="space-y-1 text-sm">
            {STATUS_COMPONENTS.map((c) => (
              <li key={c} className="flex justify-between gap-3">
                <span>{STATUS_COMPONENT_LABELS[c]}</span>
                <span
                  className={
                    live.components[c] === 'operational'
                      ? 'text-success'
                      : live.components[c] === 'degraded'
                        ? 'text-warning'
                        : 'text-danger'
                  }
                >
                  {COMPONENT_STATUS_LABELS[live.components[c]]}
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-fg-muted">
            From sending queues, worker heartbeat and webhook backlog, plus open incidents.
          </p>
        </Card>
        <Card title="Post an incident">
          <IncidentForm action={createIncidentAction} statuses={statuses} components={components} />
        </Card>
        {open.map((i) => (
          <Card key={i.id} title={`Open: ${i.title}`}>
            <p className="mb-2 text-sm text-fg-muted">
              {INCIDENT_STATUS_LABELS[i.status]} ·{' '}
              {i.impact === 'outage' ? 'not working' : 'degraded'} ·{' '}
              {i.components.map((c) => STATUS_COMPONENT_LABELS[c]).join(', ')} · since{' '}
              {fmtTime(i.startedAt)}
            </p>
            <ol className="mb-4 space-y-1 text-sm">
              {i.updates.map((u, n) => (
                <li key={n}>
                  <span className="font-medium">{INCIDENT_STATUS_LABELS[u.status]}</span>{' '}
                  <span className="text-fg-muted">({fmtTime(u.at)})</span> — {u.body}
                </li>
              ))}
            </ol>
            <IncidentForm
              action={updateIncidentAction.bind(null, i.id)}
              statuses={statuses}
              components={components}
              update
              defaults={{ status: i.status, impact: i.impact }}
            />
          </Card>
        ))}
        <Card title="Resolved" className="lg:col-span-2">
          {past.length ? (
            <ul className="space-y-1 text-sm">
              {past.map((i) => (
                <li key={i.id}>
                  <span className="font-medium">{i.title}</span>{' '}
                  <span className="text-fg-muted">
                    · {fmtTime(i.startedAt)} to {fmtTime(i.resolvedAt)}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-fg-muted">None yet.</p>
          )}
        </Card>
      </div>
    </>
  );
}

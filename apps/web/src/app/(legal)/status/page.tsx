import type { Metadata } from 'next';
import clsx from 'clsx';
import {
  COMPONENT_STATUS_LABELS,
  INCIDENT_STATUS_LABELS,
  STATUS_COMPONENTS,
  STATUS_COMPONENT_LABELS,
  type ComponentStatus,
} from '@nudgely/core';
import { publicStatus } from '@nudgely/db';
import { appPool } from '@/lib/db';

export const metadata: Metadata = { title: 'Status' };
export const dynamic = 'force-dynamic';

const OVERALL: Record<ComponentStatus, string> = {
  operational: 'Everything is working',
  degraded: 'Some things are slower than usual',
  outage: 'Some things are not working',
};
const DOT: Record<ComponentStatus, string> = {
  operational: 'bg-success',
  degraded: 'bg-warning',
  outage: 'bg-danger',
};
const at = (d: string) =>
  new Date(d).toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Asia/Kolkata',
  });

/** F4 public status page: live checks (sending queues, worker, webhooks) plus incidents staff post. */
export default async function StatusPage() {
  const s = await publicStatus(appPool());
  const open = s.incidents.filter((i) => !i.resolvedAt);
  const past = s.incidents.filter((i) => i.resolvedAt);
  return (
    <>
      <h1>Nudgely status</h1>
      <div
        className={clsx(
          'flex items-center gap-3 rounded-lg border p-4 font-semibold',
          s.overall === 'operational'
            ? 'border-success/40'
            : s.overall === 'degraded'
              ? 'border-warning/40'
              : 'border-danger/40',
        )}
        data-testid="status-overall"
      >
        <span aria-hidden className={clsx('size-3 rounded-full', DOT[s.overall])} />
        {OVERALL[s.overall]}
      </div>

      <ul
        className="divide-y divide-border rounded-lg border border-border !ml-0"
        aria-label="Services"
      >
        {STATUS_COMPONENTS.map((c) => (
          <li
            key={c}
            className="!ml-0 flex !list-none items-center justify-between gap-3 px-4 py-3"
          >
            <span>{STATUS_COMPONENT_LABELS[c]}</span>
            <span className="flex items-center gap-2 text-sm text-fg-muted">
              <span aria-hidden className={clsx('size-2.5 rounded-full', DOT[s.components[c]])} />
              {COMPONENT_STATUS_LABELS[s.components[c]]}
            </span>
          </li>
        ))}
      </ul>
      <p className="text-sm text-fg-muted">Checked {at(s.checkedAt)} IST.</p>

      {open.length ? <h2>Happening now</h2> : null}
      {open.map((i) => (
        <Incident key={i.id} i={i} />
      ))}

      <h2>Past 14 days</h2>
      {past.length ? past.map((i) => <Incident key={i.id} i={i} />) : <p>No incidents.</p>}
    </>
  );
}

function Incident({ i }: { i: Awaited<ReturnType<typeof publicStatus>>['incidents'][number] }) {
  return (
    <section className="rounded-lg border border-border p-4">
      <h3 className="font-semibold">{i.title}</h3>
      <p className="text-sm text-fg-muted">
        {i.components.map((c) => STATUS_COMPONENT_LABELS[c]).join(', ')} · started {at(i.startedAt)}{' '}
        IST
        {i.resolvedAt ? ` · resolved ${at(i.resolvedAt)} IST` : ''}
      </p>
      <ol className="mt-2 space-y-2">
        {i.updates.map((u, n) => (
          <li key={n} className="!ml-0 !list-none text-sm">
            <span className="font-medium">{INCIDENT_STATUS_LABELS[u.status]}</span>{' '}
            <span className="text-fg-muted">({at(u.at)})</span> — {u.body}
          </li>
        ))}
      </ol>
    </section>
  );
}

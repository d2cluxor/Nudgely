import Link from 'next/link';
import { STATUS_COMPONENT_LABELS } from '@nudgely/core';
import { openStatusIncidents } from '@nudgely/db';
import { appPool } from '@/lib/db';

/** F4: while Nudgely has an open incident, every dashboard says so (never breaks the page). */
export async function IncidentBanner() {
  const open = await openStatusIncidents(appPool());
  if (!open.length) return null;
  const i = open[0]!;
  return (
    <div
      role="status"
      data-testid="incident-banner"
      className="border-b border-warning bg-warning-bg px-4 py-2 text-center text-sm text-warning lg:px-6"
    >
      {i.title} ({i.components.map((c) => STATUS_COMPONENT_LABELS[c]).join(', ')}).{' '}
      <Link href="/status" className="font-medium underline underline-offset-2">
        See status
      </Link>
    </div>
  );
}

import clsx from 'clsx';
import type { SlaState, TicketStatus } from '@nudgely/core';

export const when = (d: Date | string) =>
  new Date(d).toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Asia/Kolkata',
  });

const SLA: Record<SlaState, { label: string; cls: string }> = {
  on_track: { label: 'Reply due', cls: 'bg-info-bg text-info' },
  overdue: { label: 'Reply overdue', cls: 'bg-danger-bg text-danger' },
  met: { label: 'Replied on time', cls: 'bg-success-bg text-success' },
  missed: { label: 'Replied late', cls: 'bg-warning-bg text-warning' },
};

/** The first-reply clock: due, overdue, met or missed. */
export function SlaBadge({ sla, due }: { sla: SlaState; due?: Date | string }) {
  const s = SLA[sla];
  return (
    <span className={clsx('rounded-full px-2 py-0.5 text-xs font-medium', s.cls)} data-testid="sla">
      {s.label}
      {due && (sla === 'on_track' || sla === 'overdue') ? ` · ${when(due)}` : ''}
    </span>
  );
}

const STATUS_CLS: Record<TicketStatus, string> = {
  open: 'bg-info-bg text-info',
  waiting_on_brand: 'bg-warning-bg text-warning',
  waiting_on_nudgely: 'bg-surface-2 text-fg',
  resolved: 'bg-success-bg text-success',
};

export function StatusBadge({ status, label }: { status: TicketStatus; label: string }) {
  return (
    <span className={clsx('rounded-full px-2 py-0.5 text-xs font-medium', STATUS_CLS[status])}>
      {label}
    </span>
  );
}

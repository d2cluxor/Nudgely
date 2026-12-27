import clsx from 'clsx';
import { FINDING_STATUS_LABELS, type FindingSeverity, type FindingStatus } from '@nudgely/db';

const pill = 'inline-flex rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap';

const SEVERITY_TONE: Record<FindingSeverity, string> = {
  critical: 'bg-danger text-white',
  high: 'bg-danger-bg text-danger',
  medium: 'bg-warning-bg text-warning',
  low: 'bg-surface-2 text-fg-muted',
};

const STATUS_TONE: Record<FindingStatus, string> = {
  open: 'bg-danger-bg text-danger',
  in_progress: 'bg-warning-bg text-warning',
  risk_accepted: 'bg-surface-2 text-fg-muted',
  resolved: 'bg-primary/10 text-primary',
  verified: 'bg-success-bg text-success',
};

export function FindingSeverityBadge({ severity }: { severity: FindingSeverity }) {
  return (
    <span className={clsx(pill, SEVERITY_TONE[severity])}>
      {severity[0]!.toUpperCase() + severity.slice(1)}
    </span>
  );
}

export function FindingStatusBadge({ status }: { status: FindingStatus }) {
  return <span className={clsx(pill, STATUS_TONE[status])}>{FINDING_STATUS_LABELS[status]}</span>;
}

export function DueDate({ dueOn, overdue }: { dueOn: string; overdue: boolean }) {
  const d = String(dueOn).slice(0, 10);
  return overdue ? (
    <span className="font-medium text-danger">Overdue · {d}</span>
  ) : (
    <span className="text-fg-muted">{d}</span>
  );
}

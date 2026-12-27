import clsx from 'clsx';
import {
  SEVERITY_INFO,
  type AccessDecision,
  type IncidentSeverity,
  type IncidentStatus,
} from '@nudgely/db';

// Small display pieces for the security programme (C11), shared by the console and brand pages.

const pill = 'inline-flex rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap';

const SEVERITY_TONE: Record<IncidentSeverity, string> = {
  sev1: 'bg-danger text-white',
  sev2: 'bg-danger-bg text-danger',
  sev3: 'bg-warning-bg text-warning',
  sev4: 'bg-surface-2 text-fg-muted',
};

export function SeverityBadge({ severity }: { severity: IncidentSeverity }) {
  return (
    <span className={clsx(pill, SEVERITY_TONE[severity])}>{SEVERITY_INFO[severity].label}</span>
  );
}

export const STATUS_LABEL: Record<IncidentStatus, string> = {
  open: 'Open',
  contained: 'Contained',
  resolved: 'Resolved',
  closed: 'Closed',
};

export function IncidentStatusBadge({ status }: { status: IncidentStatus }) {
  return (
    <span
      className={clsx(
        pill,
        status === 'open' && 'bg-danger-bg text-danger',
        status === 'contained' && 'bg-warning-bg text-warning',
        status === 'resolved' && 'bg-success-bg text-success',
        status === 'closed' && 'bg-surface-2 text-fg-muted',
      )}
    >
      {STATUS_LABEL[status]}
    </span>
  );
}

export function TwoStepBadge({ on }: { on: boolean }) {
  return (
    <span className={clsx(pill, on ? 'bg-success-bg text-success' : 'bg-danger-bg text-danger')}>
      Two-step {on ? 'on' : 'off'}
    </span>
  );
}

export function DecisionBadge({
  decision,
  newValue,
}: {
  decision: AccessDecision;
  newValue?: string | null;
}) {
  const label =
    decision === 'keep' ? 'Kept' : decision === 'remove' ? 'Removed' : `Changed to ${newValue}`;
  return (
    <span
      className={clsx(
        pill,
        decision === 'keep' && 'bg-success-bg text-success',
        decision === 'remove' && 'bg-danger-bg text-danger',
        decision === 'change' && 'bg-info-bg text-info',
      )}
    >
      {label}
    </span>
  );
}

/** CERT-In 6-hour clock: time left, overdue, reported, or not needed. */
export function CertInClock({
  reportable,
  reportedAt,
  dueAt,
  now,
}: {
  reportable: boolean;
  reportedAt: string | null;
  dueAt: string | null;
  now: number;
}) {
  if (!reportable) return <span className="text-fg-subtle">Not needed</span>;
  if (reportedAt) return <span className="text-success">Reported</span>;
  if (!dueAt) return <span className="font-medium text-danger">Report now</span>;
  const left = Date.parse(dueAt) - now;
  if (left <= 0) return <span className="font-semibold text-danger">Overdue</span>;
  const h = Math.floor(left / 3_600_000);
  const m = Math.floor((left % 3_600_000) / 60_000);
  return (
    <span className="font-medium text-warning">
      {h}h {m}m left
    </span>
  );
}

/** Request time, read once per page (kept out of render bodies for the purity lint). */
export const nowMs = () => Date.now();

/** "3 days ago" style age in whole days. */
export function daysSince(iso: string, now: number): number {
  return Math.floor((now - Date.parse(iso)) / 86_400_000);
}

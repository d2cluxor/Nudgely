import type { EndpointSummary } from '@nudgely/db';

/** Badge for an endpoint's state. */
export function endpointState(e: Pick<EndpointSummary, 'status' | 'consecutiveFailures'>): {
  label: string;
  tone: string;
} {
  if (e.status === 'paused_auto')
    return { label: 'Paused: failing', tone: 'bg-danger-bg text-danger' };
  if (e.status === 'paused_manual') return { label: 'Paused', tone: 'bg-warning-bg text-warning' };
  if (e.status === 'disabled') return { label: 'Removed', tone: 'bg-surface-2 text-fg-muted' };
  if (e.consecutiveFailures > 0) return { label: 'Failing', tone: 'bg-warning-bg text-warning' };
  return { label: 'Active', tone: 'bg-success-bg text-success' };
}

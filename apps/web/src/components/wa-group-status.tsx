import type { WaGroupView } from '@nudgely/db';

const STATUS: Record<WaGroupView['status'], { label: string; cls: string }> = {
  creating: { label: 'Creating…', cls: 'bg-surface-2 text-fg-muted' },
  active: { label: 'Active', cls: 'bg-success-bg text-success' },
  failed: { label: 'Could not create', cls: 'bg-danger-bg text-danger' },
  deleting: { label: 'Deleting…', cls: 'bg-surface-2 text-fg-muted' },
  deleted: { label: 'Deleted', cls: 'bg-surface-2 text-fg-muted' },
  suspended: { label: 'Suspended by WhatsApp', cls: 'bg-danger-bg text-danger' },
};

export function GroupStatus({ status }: { status: WaGroupView['status'] }) {
  const s = STATUS[status];
  return (
    <span className={`inline-flex rounded-full px-2 text-xs font-medium ${s.cls}`}>{s.label}</span>
  );
}

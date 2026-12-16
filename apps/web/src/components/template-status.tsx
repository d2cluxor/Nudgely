import {
  CircleCheck,
  CircleDashed,
  CircleOff,
  CirclePause,
  CircleX,
  Clock,
  type LucideIcon,
} from 'lucide-react';
import type { TemplateStatus } from '@nudgely/db';

const STYLES: Record<TemplateStatus, { label: string; icon: LucideIcon; className: string }> = {
  draft: { label: 'Draft', icon: CircleDashed, className: 'bg-surface-2 text-fg-muted' },
  submitted: { label: 'In review', icon: Clock, className: 'bg-info-bg text-info' },
  approved: { label: 'Approved', icon: CircleCheck, className: 'bg-success-bg text-success' },
  rejected: { label: 'Rejected', icon: CircleX, className: 'bg-danger-bg text-danger' },
  paused: { label: 'Paused', icon: CirclePause, className: 'bg-warning-bg text-warning' },
  disabled: { label: 'Disabled', icon: CircleOff, className: 'bg-danger-bg text-danger' },
};

export function TemplateStatusBadge({ status }: { status: TemplateStatus }) {
  const s = STYLES[status];
  const Icon = s.icon;
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${s.className}`}
    >
      <Icon aria-hidden className="size-3.5" />
      {s.label}
    </span>
  );
}

import {
  CircleCheck,
  CircleDashed,
  CirclePause,
  CircleX,
  Clock,
  Hourglass,
  Send,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import type { CampaignStatus } from '@nudgely/core/campaigns';

// Icon + word, never colour alone (doc 09 §6).
const STYLES: Record<CampaignStatus, { label: string; icon: LucideIcon; className: string }> = {
  draft: { label: 'Draft', icon: CircleDashed, className: 'bg-surface-2 text-fg-muted' },
  pending_approval: {
    label: 'Waiting for approval',
    icon: Hourglass,
    className: 'bg-warning-bg text-warning',
  },
  scheduled: { label: 'Scheduled', icon: Clock, className: 'bg-info-bg text-info' },
  running: { label: 'Sending', icon: Send, className: 'bg-info-bg text-info' },
  paused: { label: 'Paused', icon: CirclePause, className: 'bg-warning-bg text-warning' },
  completed: { label: 'Sent', icon: CircleCheck, className: 'bg-success-bg text-success' },
  cancelled: { label: 'Cancelled', icon: CircleX, className: 'bg-surface-2 text-fg-muted' },
  failed: { label: 'Failed', icon: TriangleAlert, className: 'bg-danger-bg text-danger' },
};

export function CampaignStatusBadge({ status }: { status: CampaignStatus }) {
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

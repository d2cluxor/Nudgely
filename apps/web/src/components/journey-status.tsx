import {
  Archive,
  CircleCheck,
  CircleDashed,
  CirclePause,
  CircleX,
  Clock,
  LogOut,
  Play,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import type { EnrollmentStatus, JourneyStatus } from '@nudgely/core/journeys';

type Style = { label: string; icon: LucideIcon; className: string };

// Icon + word, never colour alone (doc 09 §6).
const JOURNEY: Record<JourneyStatus, Style> = {
  draft: { label: 'Off', icon: CircleDashed, className: 'bg-surface-2 text-fg-muted' },
  active: { label: 'On', icon: Play, className: 'bg-success-bg text-success' },
  paused: { label: 'Paused', icon: CirclePause, className: 'bg-warning-bg text-warning' },
  archived: { label: 'Archived', icon: Archive, className: 'bg-surface-2 text-fg-muted' },
};

const ENROLLMENT: Record<EnrollmentStatus, Style> = {
  active: { label: 'In progress', icon: Play, className: 'bg-info-bg text-info' },
  waiting: { label: 'Waiting for reply', icon: Clock, className: 'bg-info-bg text-info' },
  completed: { label: 'Finished', icon: CircleCheck, className: 'bg-success-bg text-success' },
  exited: { label: 'Left early', icon: LogOut, className: 'bg-surface-2 text-fg-muted' },
  cancelled: { label: 'Cancelled', icon: CircleX, className: 'bg-surface-2 text-fg-muted' },
  failed: { label: 'Failed', icon: TriangleAlert, className: 'bg-danger-bg text-danger' },
};

function Badge({ s }: { s: Style }) {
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

export function JourneyStatusBadge({ status }: { status: JourneyStatus }) {
  return <Badge s={JOURNEY[status]} />;
}

export function EnrollmentStatusBadge({ status }: { status: EnrollmentStatus }) {
  return <Badge s={ENROLLMENT[status]} />;
}

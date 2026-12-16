import { CircleCheck, CircleHelp, CircleSlash, type LucideIcon } from 'lucide-react';
import type { ConsentState } from '@nudgely/core';

// Colour is never the only signal (doc 09 §6): every badge pairs an icon with a word.
const STYLES: Record<ConsentState, { label: string; icon: LucideIcon; className: string }> = {
  granted: { label: 'Opted in', icon: CircleCheck, className: 'bg-success-bg text-success' },
  withdrawn: { label: 'Opted out', icon: CircleSlash, className: 'bg-danger-bg text-danger' },
  unknown: { label: 'Unknown', icon: CircleHelp, className: 'bg-surface-2 text-fg-muted' },
};

export function ConsentBadge({ state, prefix }: { state: ConsentState; prefix?: string }) {
  const s = STYLES[state];
  const Icon = s.icon;
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${s.className}`}
    >
      <Icon aria-hidden className="size-3.5" />
      {prefix ? <span className="sr-only">{prefix}: </span> : null}
      {s.label}
    </span>
  );
}

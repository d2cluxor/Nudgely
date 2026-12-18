import { Search } from 'lucide-react';
import { HealthPill } from './health-pill';
import { NotificationBell } from './notification-bell';

export function TopBar({ title }: { title: string }) {
  return (
    <header className="sticky top-0 z-10 flex h-14 items-center gap-3 border-b border-border bg-bg px-4 lg:px-6">
      <h1 className="flex-1 truncate text-h4 font-semibold">{title}</h1>
      <button
        type="button"
        className="hidden min-h-9 items-center gap-2 rounded-md border border-border-input px-3 text-sm text-fg-muted md:flex"
        aria-label="Open command palette"
      >
        <Search aria-hidden className="size-4" />
        Search
        <kbd className="font-mono text-xs">⌘K</kbd>
      </button>
      <HealthPill />
      <NotificationBell />
    </header>
  );
}

import { Bell, CheckCircle2, Search } from 'lucide-react';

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
      {/* Health pill (doc 09 §4.1): summarises anything that can block sending. Static until channels exist. */}
      <span className="inline-flex min-h-8 items-center gap-1.5 rounded-full bg-success-bg px-3 text-xs font-medium text-success">
        <CheckCircle2 aria-hidden className="size-4" />
        All systems normal
      </span>
      <button
        type="button"
        className="grid size-10 place-items-center rounded-md text-fg-muted hover:bg-surface-2"
        aria-label="Notifications"
      >
        <Bell aria-hidden className="size-5" />
      </button>
    </header>
  );
}

import { CommandPalette } from './command-palette';
import { HealthPill } from './health-pill';
import { NotificationBell } from './notification-bell';

export function TopBar({ title }: { title: string }) {
  return (
    <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-border bg-bg/85 px-4 backdrop-blur-md lg:px-6">
      <h1 className="flex-1 truncate text-h4 font-semibold">{title}</h1>
      <CommandPalette />
      <HealthPill />
      <NotificationBell />
    </header>
  );
}

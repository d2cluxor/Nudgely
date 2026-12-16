import type { LucideIcon } from 'lucide-react';

export function EmptyState({
  icon: Icon,
  title,
  body,
  note,
}: {
  icon: LucideIcon;
  title: string;
  body: string;
  note?: string;
}) {
  return (
    <div className="mx-auto mt-16 max-w-md rounded-lg border border-border bg-surface p-8 text-center shadow-sm">
      <Icon aria-hidden className="mx-auto size-10 text-primary" />
      <h2 className="mt-4 text-h3 font-semibold">{title}</h2>
      <p className="mt-2 text-fg-muted">{body}</p>
      {note ? <p className="mt-4 text-sm text-fg-subtle">{note}</p> : null}
    </div>
  );
}

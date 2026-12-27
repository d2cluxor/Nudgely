import type { ImportedChatMessage } from '@nudgely/db';

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});

/**
 * Chat history imported from a WhatsApp "Export chat" file (E8). Read-only and clearly marked:
 * these messages were never sent by Nudgely and are not in reports or billing.
 */
export function ImportedHistory({
  slug,
  total,
  messages,
}: {
  slug: string;
  total: number;
  messages: ImportedChatMessage[];
}) {
  if (!total) return null;
  return (
    <section aria-labelledby="imported-title">
      <h2 id="imported-title" className="text-h3 font-semibold">
        Imported chat history{' '}
        <span className="ml-1 rounded bg-surface-2 px-1.5 py-0.5 text-xs font-medium text-fg-muted">
          Imported
        </span>
      </h2>
      <p className="mt-1 text-sm text-fg-muted">
        From a WhatsApp chat export. History only: never sent from Nudgely, not counted in reports
        or billing.
        {total > messages.length
          ? ` Showing the latest ${messages.length.toLocaleString('en-IN')} of ${total.toLocaleString('en-IN')}.`
          : ''}
      </p>
      <details className="mt-2">
        <summary className="cursor-pointer text-sm text-primary">Show messages</summary>
        <ol className="mt-2 max-h-[32rem] space-y-2 overflow-y-auto rounded-md border border-border p-3 text-sm">
          {messages.map((m) => (
            <li
              key={m.id}
              className={
                m.direction === 'system'
                  ? 'text-center text-xs text-fg-subtle'
                  : m.direction === 'out'
                    ? 'ml-8 rounded-md bg-surface-2 p-2'
                    : 'mr-8 rounded-md border border-border p-2'
              }
            >
              {m.direction !== 'system' ? (
                <div className="text-xs text-fg-muted">
                  {m.author ?? (m.direction === 'out' ? 'You' : 'Customer')} ·{' '}
                  {timeFmt.format(m.sentAt)}
                </div>
              ) : null}
              {m.media ? (
                <a href={`/w/${slug}/media/${m.media.id}`} className="text-primary hover:underline">
                  {m.media.filename ?? m.media.kind}
                </a>
              ) : m.mediaLabel ? (
                <div className="italic text-fg-muted">{m.mediaLabel}</div>
              ) : null}
              {m.body ? <p className="whitespace-pre-wrap break-words">{m.body}</p> : null}
            </li>
          ))}
        </ol>
      </details>
    </section>
  );
}

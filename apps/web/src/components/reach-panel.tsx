import { Mail, MessageCircle } from 'lucide-react';
import type { SegmentCounts } from '@nudgely/db';

const fmt = (n: number) => n.toLocaleString('en-IN');

/** Total and per-channel reach with the reason each contact is excluded (FR-SEG-003). */
export function ReachPanel({ counts, busy }: { counts: SegmentCounts | null; busy?: boolean }) {
  const channels = [
    {
      key: 'whatsapp' as const,
      label: 'WhatsApp marketing',
      icon: MessageCircle,
      address: 'no mobile',
    },
    { key: 'email' as const, label: 'Email marketing', icon: Mail, address: 'no email' },
  ];
  return (
    <section
      aria-labelledby="reach-title"
      aria-busy={busy}
      className="rounded-lg border border-border bg-surface p-4"
    >
      <h2 id="reach-title" className="text-sm font-medium text-fg-muted">
        Contacts in this segment
      </h2>
      <p className="text-h2 font-semibold tabular-nums" aria-live="polite">
        {counts ? fmt(counts.total) : '—'}
        {busy ? <span className="ml-2 text-sm font-normal text-fg-subtle">updating…</span> : null}
      </p>
      <div className="mt-3 space-y-3">
        {channels.map((c) => {
          const r = counts?.[c.key];
          return (
            <div key={c.key}>
              <p className="flex items-center gap-1.5 text-sm font-medium">
                <c.icon aria-hidden className="size-4 text-primary" /> {c.label}
              </p>
              <p className="text-lg font-semibold tabular-nums">
                {r ? fmt(r.sendable) : '—'}{' '}
                <span className="text-sm font-normal text-fg-muted">can be messaged</span>
              </p>
              {r && counts && counts.total > r.sendable ? (
                <p className="text-xs text-fg-muted">
                  Not reachable: {fmt(r.notOptedIn)} not opted in · {fmt(r.noAddress)} {c.address} ·{' '}
                  {fmt(r.suppressed)} suppressed
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

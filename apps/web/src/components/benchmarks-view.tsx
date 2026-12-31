import Link from 'next/link';
import {
  METRIC_INFO,
  POSITION_WORDS,
  categoryLabel,
  formatMetric,
  sizeBandLabel,
  type PeerPosition,
} from '@nudgely/core';
import type { BenchmarkView } from '@nudgely/db';

const TONE: Record<PeerPosition, string> = {
  top: 'bg-success-bg',
  above: 'bg-success-bg',
  below: 'bg-warning-bg',
  bottom: 'bg-danger-bg',
};

/** A bar from the 25th to the 75th percentile, a tick at the median, a dot for the brand. */
function Range({ p25, p50, p75, value }: { p25: number; p50: number; p75: number; value: number }) {
  const lo = Math.min(p25, value) * 0.8;
  const hi = Math.max(p75, value) * 1.1 || 1;
  const x = (v: number) => `${Math.max(0, Math.min(100, ((v - lo) / (hi - lo || 1)) * 100))}%`;
  return (
    <div className="relative mt-2 h-3 rounded bg-surface-2" aria-hidden>
      <div
        className="absolute inset-y-0 rounded bg-border"
        style={{ left: x(p25), width: `calc(${x(p75)} - ${x(p25)})` }}
      />
      <div className="absolute inset-y-[-2px] w-0.5 bg-fg-muted" style={{ left: x(p50) }} />
      <div
        className="absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-bg bg-primary"
        style={{ left: x(value) }}
      />
    </div>
  );
}

// H4: "You vs similar brands" on the analytics page.
export function BenchmarksView({ view, slug }: { view: BenchmarkView; slug: string }) {
  const settingsHref = `/w/${slug}/settings/benchmarks`;
  if (view.optedOut)
    return (
      <section
        className="rounded-lg border border-border bg-surface p-5"
        data-testid="benchmarks-optout"
      >
        <h2 className="font-semibold">You vs similar brands</h2>
        <p className="mt-1 text-sm text-fg-muted">
          Your brand does not add its numbers to the anonymous benchmarks, so benchmarks are hidden.{' '}
          <Link href={settingsHref} className="text-primary hover:underline">
            Change this in Settings → Benchmarks
          </Link>
          .
        </p>
      </section>
    );
  const shown = view.lines.filter((l) => l.cohort);
  return (
    <section className="space-y-4" data-testid="benchmarks">
      <div>
        <h2 className="font-semibold">You vs similar brands</h2>
        <p className="mt-1 text-sm text-fg-muted">
          Your last 30 days{view.periodEnd ? ` (to ${view.periodEnd})` : ''} against anonymous
          Indian brands on Nudgely
          {view.settings.category
            ? ` selling ${categoryLabel(view.settings.category).toLowerCase()}`
            : ''}
          {view.sizeBand ? ` with ${sizeBandLabel(view.sizeBand).toLowerCase()}` : ''}. We show the
          middle (median) and the middle half of brands, and only for groups of 10 brands or more.{' '}
          {!view.settings.category ? (
            <Link href={settingsHref} className="text-primary hover:underline">
              Pick your category
            </Link>
          ) : (
            <Link href={settingsHref} className="text-primary hover:underline">
              Settings
            </Link>
          )}
        </p>
      </div>
      {!shown.length ? (
        <p className="rounded-lg border border-border bg-surface p-5 text-sm text-fg-muted">
          Not enough brands to compare with yet, or not enough of your own messages in the last 30
          days. Benchmarks are worked out every night.
        </p>
      ) : null}
      <div className="grid gap-3 md:grid-cols-2">
        {view.lines.map((l) => {
          const info = METRIC_INFO[l.metric];
          return (
            <article
              key={l.metric}
              className="rounded-lg border border-border bg-surface p-4"
              data-testid={`bm-${l.metric}`}
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold">{info.label}</h3>
                  <p className="text-xs text-fg-muted">{info.means}</p>
                </div>
                {l.position ? (
                  <span className={`shrink-0 rounded px-2 py-0.5 text-xs ${TONE[l.position]}`}>
                    {POSITION_WORDS[l.position]}
                  </span>
                ) : null}
              </div>
              <p className="mt-2 text-sm">
                <span className="text-h4 font-bold">
                  {l.value !== null ? formatMetric(l.metric, l.value) : '—'}
                </span>{' '}
                <span className="text-fg-muted">you</span>
                {l.cohort ? (
                  <span className="text-fg-muted">
                    {' '}
                    · similar brands {formatMetric(l.metric, l.cohort.p50)} (middle half{' '}
                    {formatMetric(l.metric, l.cohort.p25)}–{formatMetric(l.metric, l.cohort.p75)},{' '}
                    {l.cohort.brands} brands
                    {l.cohort.category !== 'all' || l.cohort.sizeBand !== 'all'
                      ? `: ${[l.cohort.category !== 'all' ? categoryLabel(l.cohort.category) : null, l.cohort.sizeBand !== 'all' ? sizeBandLabel(l.cohort.sizeBand) : null].filter(Boolean).join(', ')}`
                      : ': all brands'}
                    )
                  </span>
                ) : (
                  <span className="text-fg-muted"> · no group to compare with yet</span>
                )}
              </p>
              {l.value !== null && l.cohort ? (
                <Range p25={l.cohort.p25} p50={l.cohort.p50} p75={l.cohort.p75} value={l.value} />
              ) : null}
              {l.value === null ? (
                <p className="mt-2 text-xs text-fg-muted">
                  Too few of your own messages or orders in 30 days to compare fairly.
                </p>
              ) : null}
              {l.tip ? (
                <p className="mt-3 rounded-md bg-info-bg p-2 text-sm">Try this: {l.tip}</p>
              ) : null}
            </article>
          );
        })}
      </div>
    </section>
  );
}

import type { Metadata } from 'next';
import {
  BENCHMARK_METRICS,
  METRIC_INFO,
  categoryLabel,
  formatMetric,
  sizeBandLabel,
} from '@nudgely/core';
import { staffBenchmarks } from '@nudgely/db';
import { Card, PageHead } from '@/components/admin-ui';
import { appPool } from '@/lib/db';
import { requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Benchmarks' };
export const dynamic = 'force-dynamic';

// H4: the anonymous benchmark groups brands see. Aggregates only (groups of 10+ brands, rounded
// quartiles); no brand's own numbers are readable here. Every staff level.
export default async function BenchmarksConsolePage() {
  const { user } = await requireStaff();
  const b = await staffBenchmarks(appPool(), user.id);
  return (
    <>
      <PageHead
        title="Benchmarks"
        subtitle={`What brands see in “You vs similar brands”${b.periodEnd ? `, for the 30 days to ${b.periodEnd}` : ''}. Only groups of 10 or more contributing brands are kept.`}
      />
      <div className="space-y-6 p-4 lg:p-8">
        {!b.cohorts.length ? (
          <Card title="No groups yet">
            <p className="text-sm text-fg-muted">
              Benchmarks are published every night at 05:10 IST once at least 10 brands contribute.
            </p>
          </Card>
        ) : null}
        {BENCHMARK_METRICS.map((m) => {
          const rows = b.cohorts.filter((c) => c.metric === m);
          if (!rows.length) return null;
          return (
            <Card key={m} title={METRIC_INFO[m].label}>
              <div className="overflow-x-auto">
                <table className="w-full text-sm" data-testid={`console-bm-${m}`}>
                  <thead className="text-left text-fg-muted">
                    <tr>
                      <th className="py-2 pr-3 font-medium">Category</th>
                      <th className="py-2 pr-3 font-medium">Size</th>
                      <th className="py-2 pr-3 font-medium">Brands</th>
                      <th className="py-2 pr-3 font-medium">25th</th>
                      <th className="py-2 pr-3 font-medium">Median</th>
                      <th className="py-2 pr-3 font-medium">75th</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {rows.map((c) => (
                      <tr key={`${c.category}:${c.sizeBand}`}>
                        <td className="py-2 pr-3">{categoryLabel(c.category)}</td>
                        <td className="py-2 pr-3">{sizeBandLabel(c.sizeBand)}</td>
                        <td className="py-2 pr-3">{c.brands}</td>
                        <td className="py-2 pr-3">{formatMetric(m, c.p25)}</td>
                        <td className="py-2 pr-3 font-medium">{formatMetric(m, c.p50)}</td>
                        <td className="py-2 pr-3">{formatMetric(m, c.p75)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          );
        })}
      </div>
    </>
  );
}

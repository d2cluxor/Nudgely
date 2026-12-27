import type { Metadata } from 'next';
import { RETENTION_RULES, retentionRuns } from '@nudgely/db';
import { Card, fmtTime } from '@/components/admin-ui';
import { appPool } from '@/lib/db';
import { requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Data clean-up' };
export const dynamic = 'force-dynamic';

export default async function RetentionPage() {
  const { user } = await requireStaff(['owner', 'developer']);
  const runs = await retentionRuns(appPool(), user.id, 60);

  return (
    <div className="space-y-6 p-4 lg:p-8">
      <p className="max-w-3xl text-fg-muted">
        Every night the worker deletes data we no longer need. Messages, orders and contacts are not
        touched here: they follow each brand’s own settings and erasure requests.
      </p>
      <div className="grid gap-6 xl:grid-cols-[2fr_3fr]">
        <Card title="What is removed, and when">
          <table className="w-full text-sm" data-testid="retention-rules">
            <thead className="text-left text-xs uppercase tracking-wide text-fg-muted">
              <tr>
                <th className="py-2 font-medium">Data</th>
                <th className="py-2 font-medium">Kept for</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {RETENTION_RULES.map((r) => (
                <tr key={r.data}>
                  <td className="py-2 pr-3">{r.data}</td>
                  <td className="py-2 text-fg-muted">{r.keptFor}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
        <Card title="Last runs">
          {runs.length ? (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[36rem] text-sm" data-testid="retention-runs">
                <thead className="text-left text-xs uppercase tracking-wide text-fg-muted">
                  <tr>
                    <th className="py-2 font-medium">Started</th>
                    <th className="py-2 font-medium">Finished</th>
                    <th className="py-2 font-medium">Removed</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {runs.map((r) => {
                    const removed = Object.entries(r.removed ?? {}).filter(([, n]) => n > 0);
                    return (
                      <tr key={r.id} className="align-top">
                        <td className="whitespace-nowrap py-2 pr-3">{fmtTime(r.at)}</td>
                        <td className="whitespace-nowrap py-2 pr-3 text-fg-muted">
                          {r.finishedAt ? fmtTime(r.finishedAt) : r.error ? '—' : 'Running'}
                        </td>
                        <td className="py-2">
                          {r.error ? <p className="mb-1 text-danger">Failed: {r.error}</p> : null}
                          {removed.length ? (
                            <ul className="flex flex-wrap gap-1">
                              {removed.map(([table, n]) => (
                                <li
                                  key={table}
                                  className="rounded-full bg-surface-2 px-2 py-0.5 text-xs"
                                >
                                  <span className="font-mono">{table}</span>{' '}
                                  <span className="tabular-nums">{n.toLocaleString('en-IN')}</span>
                                </li>
                              ))}
                            </ul>
                          ) : r.error ? null : (
                            <span className="text-fg-muted">Nothing to remove</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-sm text-warning">
              No clean-up has run yet. It runs nightly from the worker.
            </p>
          )}
        </Card>
      </div>
    </div>
  );
}

import type { Metadata } from 'next';
import Link from 'next/link';
import { HEALTH_KIND_LABELS } from '@nudgely/core';
import { staffOpenHealthAlerts } from '@nudgely/db';
import { AutoRefresh } from '@/components/auto-refresh';
import { BrandStatus, Card, PageHead, Stat, fmtTime } from '@/components/admin-ui';
import { appPool } from '@/lib/db';
import { requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Brand alerts' };
export const dynamic = 'force-dynamic';

// F3: brands with open health alerts (sending stopped, failures, broken connections, quality,
// blocked templates, safety brake), so support can reach out. Read-only; sales see their brands.
export default async function BrandAlertsPage() {
  const { user } = await requireStaff();
  const brands = await staffOpenHealthAlerts(appPool(), user.id);
  const danger = brands.filter((b) => b.danger > 0).length;
  const braked = brands.filter((b) => b.alerts.some((a) => a.kind === 'safety_brake')).length;
  return (
    <>
      <PageHead
        title="Brand alerts"
        subtitle="Brands with an open health alert right now, most serious first. Brands get these alerts too."
      >
        <AutoRefresh seconds={60} />
      </PageHead>
      <div className="space-y-6 p-4 lg:p-8">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3" data-testid="alert-stats">
          <Stat
            label="Brands with alerts"
            value={brands.length}
            tone={brands.length ? 'warn' : 'good'}
          />
          <Stat label="With a serious alert" value={danger} tone={danger ? 'bad' : undefined} />
          <Stat
            label="Campaigns stopped by the brake"
            value={braked}
            tone={braked ? 'bad' : undefined}
          />
        </div>
        <Card title="Open alerts">
          {brands.length ? (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-fg-muted">
                  <tr>
                    <th className="py-2 pr-3 font-medium">Brand</th>
                    <th className="py-2 pr-3 font-medium">Owner</th>
                    <th className="py-2 pr-3 font-medium">Alerts</th>
                    <th className="py-2 pr-3 font-medium">Open since</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {brands.map((b) => (
                    <tr key={b.workspaceId} className="align-top">
                      <td className="py-2 pr-3">
                        <Link
                          href={`/admin/brands/${b.workspaceId}`}
                          className="font-medium text-primary hover:underline"
                        >
                          {b.name}
                        </Link>
                        <div className="mt-1">
                          <BrandStatus status={b.status} />
                        </div>
                      </td>
                      <td className="py-2 pr-3 break-all">{b.owner ?? '—'}</td>
                      <td className="py-2 pr-3">
                        <ul className="space-y-1">
                          {b.alerts.map((a) => (
                            <li key={a.id}>
                              <span
                                className={`mr-2 inline-block rounded-full px-2 py-0.5 text-xs font-medium ${a.severity === 'danger' ? 'bg-danger-bg text-danger' : 'bg-warning-bg text-warning'}`}
                              >
                                {a.severity === 'danger' ? 'Serious' : 'Warning'}
                              </span>
                              <span title={HEALTH_KIND_LABELS[a.kind]}>{a.title}</span>
                              {a.acknowledged ? (
                                <span className="ml-2 text-xs text-fg-muted">(brand is on it)</span>
                              ) : null}
                            </li>
                          ))}
                        </ul>
                      </td>
                      <td className="py-2 pr-3 whitespace-nowrap text-fg-muted">
                        {fmtTime(b.oldest)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-sm text-fg-muted">No brand has an open alert. All good.</p>
          )}
        </Card>
      </div>
    </>
  );
}

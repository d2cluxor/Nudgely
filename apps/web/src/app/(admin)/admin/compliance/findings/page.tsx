import type { Metadata } from 'next';
import Link from 'next/link';
import { FINDING_SOURCE_LABELS, findingsSummary, listFindings } from '@nudgely/db';
import { saveFindingAction } from '@/app/security-program-actions';
import { Card, Stat } from '@/components/admin-ui';
import { FindingForm } from '@/components/finding-forms';
import { appPool } from '@/lib/db';
import { requireStaff } from '@/lib/staff';
import { FindingGuide } from './guide';
import { DueDate, FindingSeverityBadge, FindingStatusBadge } from './badges';
import {
  SEVERITY_OPTIONS,
  SOURCE_OPTIONS,
  STATUS_OPTIONS,
  findingDefaults,
  ownerOptions,
} from './finding-options';

export const metadata: Metadata = { title: 'Audit findings' };
export const dynamic = 'force-dynamic';

export default async function FindingsPage() {
  const { user } = await requireStaff(['owner', 'developer']);
  const [findings, summary, owners] = await Promise.all([
    listFindings(appPool(), user.id),
    findingsSummary(appPool(), user.id),
    ownerOptions(user.id),
  ]);

  return (
    <div className="space-y-6 p-4 lg:p-8">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" data-testid="finding-summary">
        <Stat label="Open" value={summary.open} />
        <Stat
          label="Open, critical or high"
          value={summary.openHigh}
          tone={summary.openHigh ? 'bad' : 'good'}
        />
        <Stat label="Overdue" value={summary.overdue} tone={summary.overdue ? 'bad' : 'good'} />
        <Stat
          label="Fixed, to be checked"
          value={summary.awaitingCheck}
          tone={summary.awaitingCheck ? 'warn' : undefined}
        />
        <Stat label="Risk accepted" value={summary.riskAccepted} />
      </div>

      <div className="overflow-x-auto rounded-xl border border-border bg-surface shadow-xs">
        <table className="w-full min-w-[52rem] text-sm" data-testid="finding-list">
          <thead className="border-b border-border bg-surface-2 text-left text-xs uppercase tracking-wide text-fg-muted">
            <tr>
              <th className="px-4 py-2.5 font-medium">Ref</th>
              <th className="px-3 py-2.5 font-medium">Title</th>
              <th className="px-3 py-2.5 font-medium">Severity</th>
              <th className="px-3 py-2.5 font-medium">Status</th>
              <th className="px-3 py-2.5 font-medium">Found by</th>
              <th className="px-3 py-2.5 font-medium">Owner</th>
              <th className="px-3 py-2.5 font-medium">Fix by</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {findings.map((f) => (
              <tr key={f.id} data-testid={`finding-row-${f.ref}`}>
                <td className="whitespace-nowrap px-4 py-2 font-mono text-xs">
                  <Link
                    href={`/admin/compliance/findings/${f.id}`}
                    className="text-primary hover:underline"
                  >
                    {f.ref}
                  </Link>
                </td>
                <td className="px-3 py-2">
                  <Link href={`/admin/compliance/findings/${f.id}`} className="hover:underline">
                    {f.title}
                  </Link>
                  {f.control ? (
                    <span className="ml-2 text-xs text-fg-subtle">{f.control}</span>
                  ) : null}
                </td>
                <td className="px-3 py-2">
                  <FindingSeverityBadge severity={f.severity} />
                </td>
                <td className="px-3 py-2">
                  <FindingStatusBadge status={f.status} />
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-fg-muted">
                  {FINDING_SOURCE_LABELS[f.source]}
                </td>
                <td className="px-3 py-2 text-fg-muted">{f.owner ?? '—'}</td>
                <td className="whitespace-nowrap px-3 py-2">
                  <DueDate dueOn={f.dueOn} overdue={f.overdue} />
                </td>
              </tr>
            ))}
            {findings.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-fg-muted">
                  No findings yet. Record every finding from audits, pentests, access reviews and
                  incidents here.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      <div className="grid gap-6 lg:grid-cols-[3fr_2fr]">
        <Card title="Record finding">
          <FindingForm
            action={saveFindingAction.bind(null, null)}
            defaults={findingDefaults(null)}
            sources={SOURCE_OPTIONS}
            severities={SEVERITY_OPTIONS}
            statuses={STATUS_OPTIONS}
            owners={owners}
            isNew
          />
        </Card>
        <FindingGuide />
      </div>
    </div>
  );
}

import type { Metadata } from 'next';
import Link from 'next/link';
import { platformAudit } from '@nudgely/db';
import { PageHead, fmtTime } from '@/components/admin-ui';
import { appPool } from '@/lib/db';
import { requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Audit log' };

export default async function AuditPage() {
  const { user } = await requireStaff(['owner']);
  const log = await platformAudit(appPool(), user.id, 200);
  return (
    <>
      <PageHead
        title="Audit log"
        subtitle="Everything the Nudgely team did in the console. It cannot be edited or deleted."
      />
      <div className="p-4 lg:p-8">
        <div className="overflow-x-auto rounded-xl border border-border bg-surface shadow-xs">
          <table className="w-full min-w-[48rem] text-sm" data-testid="audit-table">
            <thead className="border-b border-border bg-surface-2 text-left text-xs uppercase tracking-wide text-fg-muted">
              <tr>
                <th className="px-4 py-2.5 font-medium">When</th>
                <th className="px-3 py-2.5 font-medium">Who</th>
                <th className="px-3 py-2.5 font-medium">What</th>
                <th className="px-3 py-2.5 font-medium">Brand</th>
                <th className="px-3 py-2.5 font-medium">Reason</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {log.map((l, i) => (
                <tr key={i}>
                  <td className="whitespace-nowrap px-4 py-2 text-fg-muted">{fmtTime(l.at)}</td>
                  <td className="px-3 py-2">{l.by ?? '—'}</td>
                  <td className="px-3 py-2 font-mono text-xs">{l.action}</td>
                  <td className="px-3 py-2">
                    {l.workspace_id && l.brand ? (
                      <Link
                        href={`/admin/brands/${l.workspace_id}`}
                        className="text-primary hover:underline"
                      >
                        {l.brand}
                      </Link>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="px-3 py-2 text-fg-muted">{l.reason}</td>
                </tr>
              ))}
              {log.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-fg-muted">
                    Nothing yet.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}

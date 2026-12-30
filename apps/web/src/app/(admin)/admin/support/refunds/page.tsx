import type { Metadata } from 'next';
import Link from 'next/link';
import { formatPaise } from '@nudgely/core';
import { listWalletRefunds, type RefundStatus } from '@nudgely/db';
import { decideRefundAction, refundLinePaidAction } from '@/app/support-actions';
import { Card, PageHead, fmtTime } from '@/components/admin-ui';
import { RefundDecisionForm, RefundLinePaidForm } from '@/components/support-forms';
import { appPool } from '@/lib/db';
import { can, requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Wallet refunds' };
export const dynamic = 'force-dynamic';

const LABEL: Record<RefundStatus, string> = {
  requested: 'Waiting for approval',
  approved: 'Approved',
  refunding: 'Refunding',
  refunded: 'Refunded',
  rejected: 'Rejected',
  cancelled: 'Withdrawn by brand',
  failed: 'Failed',
};
const STATUSES = Object.keys(LABEL) as RefundStatus[];

/** F4: brands ask for unused wallet balance back; an owner approves and it goes back through the gateway. */
export default async function RefundsPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string }>;
}) {
  const sp = await searchParams;
  const { user, staff } = await requireStaff(['owner', 'developer', 'support']);
  const status = STATUSES.includes(sp.status as RefundStatus) ? (sp.status as RefundStatus) : null;
  const items = await listWalletRefunds(appPool(), user.id, status);
  const approver = can.approveRefunds(staff.level);

  return (
    <>
      <PageHead
        title="Wallet refunds"
        subtitle="Approving debits the wallet and refunds the newest top-ups first through the gateway that took them, with a GST credit note. Payments older than 180 days are paid by bank transfer."
      >
        <Link href="/admin/support" className="text-sm font-medium text-primary hover:underline">
          Support tickets
        </Link>
      </PageHead>
      <div className="space-y-4 p-4 lg:p-8">
        <nav className="flex flex-wrap gap-3 text-sm" aria-label="Filter">
          <Link
            href="/admin/support/refunds"
            className={!status ? 'font-semibold' : 'text-primary hover:underline'}
          >
            All
          </Link>
          {STATUSES.map((s) => (
            <Link
              key={s}
              href={`/admin/support/refunds?status=${s}`}
              className={status === s ? 'font-semibold' : 'text-primary hover:underline'}
            >
              {LABEL[s]}
            </Link>
          ))}
        </nav>
        {!approver ? (
          <p className="text-sm text-fg-muted">
            Only owner-level staff can approve or pay refunds.
          </p>
        ) : null}
        {items.length === 0 ? <p className="text-sm text-fg-muted">No refund requests.</p> : null}
        {items.map((r) => (
          <Card key={r.id} className="space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="font-semibold">
                  {r.brand ? (
                    <Link href={`/admin/brands/${r.brand.id}`} className="hover:underline">
                      {r.brand.name}
                    </Link>
                  ) : (
                    'Unknown brand'
                  )}{' '}
                  · {formatPaise(r.amountMinor)}
                  {r.grossMinor !== null ? ` (${formatPaise(r.grossMinor)} with GST)` : ''}
                </p>
                <p className="text-sm text-fg-muted">
                  Asked {fmtTime(r.requestedAt)}
                  {r.requestedBy ? ` by ${r.requestedBy}` : ''} · wallet balance now{' '}
                  {formatPaise(r.balanceMinor)}
                </p>
                {r.reason ? <p className="mt-1 text-sm">“{r.reason}”</p> : null}
                {r.decidedAt ? (
                  <p className="mt-1 text-sm text-fg-muted">
                    Decided {fmtTime(r.decidedAt)}
                    {r.decidedBy ? ` by ${r.decidedBy}` : ''}
                    {r.decisionNote ? `: ${r.decisionNote}` : ''}
                  </p>
                ) : null}
              </div>
              <span className="rounded-full bg-surface-2 px-2 py-0.5 text-xs font-medium">
                {LABEL[r.status]}
              </span>
            </div>
            {r.lines.length ? (
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-fg-muted">
                  <tr>
                    <th className="py-1 font-medium">Back through</th>
                    <th className="py-1 font-medium">Amount</th>
                    <th className="py-1 font-medium">Status</th>
                    <th className="py-1 font-medium" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {r.lines.map((l) => (
                    <tr key={l.id}>
                      <td className="py-1.5">
                        {l.method === 'gateway' ? l.provider : 'Bank transfer (manual)'}
                      </td>
                      <td className="py-1.5 tabular-nums">
                        {formatPaise(l.grossMinor)}{' '}
                        <span className="text-fg-muted">(GST {formatPaise(l.gstMinor)})</span>
                      </td>
                      <td className="py-1.5">
                        {l.status}
                        {l.providerRefundId ? ` · ${l.providerRefundId}` : ''}
                        {l.lastError ? (
                          <span className="block text-xs text-danger">{l.lastError}</span>
                        ) : null}
                      </td>
                      <td className="py-1.5">
                        {approver && l.method === 'manual' && l.status === 'pending' ? (
                          <RefundLinePaidForm action={refundLinePaidAction.bind(null, l.id)} />
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : null}
            {approver && r.status === 'requested' ? (
              <RefundDecisionForm action={decideRefundAction.bind(null, r.id)} />
            ) : null}
          </Card>
        ))}
      </div>
    </>
  );
}

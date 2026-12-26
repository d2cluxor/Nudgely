import type { Metadata } from 'next';
import Link from 'next/link';
import { Banknote, ShieldAlert } from 'lucide-react';
import { can } from '@nudgely/core';
import { COD_VIEWS, codQueue, type CodRiskFilter, type CodView } from '@nudgely/db';
import { codAction } from '@/app/cod-actions';
import { AddressIssues, RiskBadge, RiskWhy } from '@/components/cod-risk';
import { EmptyState } from '@/components/empty-state';
import { ActionButton } from '@/components/forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'COD orders' };

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const money = (v: string) => `₹${Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

const VIEW_LABEL: Record<CodView, string> = {
  action: 'Needs action',
  waiting: 'Waiting for reply',
  no_reply: 'No reply',
  confirmed: 'Confirmed',
  cancelled: 'Cancelled',
};
const VIEW_HELP: Record<CodView, string> = {
  action:
    'The customer asked to cancel or change the address, or paid online and also asked to cancel. Update the order in Shopify, then confirm (or keep) it or mark it cancelled here.',
  waiting: 'Asked on WhatsApp and waiting for the customer to confirm.',
  no_reply:
    'The customer did not answer the confirmation or the reminder. Call them, or decide here.',
  confirmed: 'Confirmed by the customer on WhatsApp, or by your team.',
  cancelled: 'Marked cancelled here, or cancelled in Shopify.',
};
const RISK_FILTERS: readonly CodRiskFilter[] = ['all', 'high', 'medium', 'low', 'address'];
const RISK_FILTER_LABEL: Record<CodRiskFilter, string> = {
  all: 'All',
  high: 'High risk',
  medium: 'Medium',
  low: 'Low',
  address: 'Address needs a check',
};
const RISK_FILTER_EMPTY: Record<Exclude<CodRiskFilter, 'all'>, string> = {
  high: 'No high-risk orders here.',
  medium: 'No medium-risk orders here.',
  low: 'No low-risk orders here.',
  address: 'No orders here with an address that needs a check.',
};

const STATE_LABEL: Record<string, string> = {
  pending: 'Not asked yet',
  sent: 'Asked',
  reminded: 'Reminded',
  confirmed: 'Customer confirmed',
  cancel_requested: 'Asked to cancel',
  address_change_requested: 'Asked to change address',
  unconfirmed: 'No reply',
  failed: 'Message failed',
  manually_confirmed: 'Confirmed by your team',
};

export default async function CodPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ view?: string; risk?: string }>;
}) {
  const { slug } = await params;
  const sp = await searchParams;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'cod.read'))
    return (
      <>
        <TopBar title="COD orders" />
        <main className="p-4 lg:p-6">
          <p className="text-fg-muted">Your role cannot see COD orders.</p>
        </main>
      </>
    );
  const view = (COD_VIEWS as readonly string[]).includes(sp.view ?? '')
    ? (sp.view as CodView)
    : 'action';
  const risk = (RISK_FILTERS as readonly string[]).includes(sp.risk ?? '')
    ? (sp.risk as CodRiskFilter)
    : 'all';
  const href = (v: CodView, r: CodRiskFilter) =>
    `/w/${slug}/cod?view=${v}${r === 'all' ? '' : `&risk=${r}`}`;
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const { counts, orders } = await codQueue(appPool(), actor, view, 100, risk);
  const canAct = can(membership.role, 'cod.act');
  const open = view === 'action' || view === 'waiting' || view === 'no_reply';

  return (
    <>
      <TopBar title="COD orders" />
      <main className="max-w-6xl space-y-6 p-4 lg:p-6">
        <div className="flex flex-wrap items-start gap-3">
          <p className="flex-1 text-sm text-fg-muted">
            Cash-on-delivery orders from the last 30 days. The{' '}
            <Link href={`/w/${slug}/journeys`} className="text-primary hover:underline">
              COD confirmation journey
            </Link>{' '}
            asks customers on WhatsApp; this page is for what needs a person. Changes here are saved
            in Nudgely; cancel the order in Shopify as well.
          </p>
          <Link
            href={`/w/${slug}/cod/risk`}
            data-testid="cod-risk-link"
            className="inline-flex min-h-9 items-center gap-1 rounded-md border border-border px-3 text-sm font-medium hover:bg-surface-2"
          >
            <ShieldAlert aria-hidden className="size-4" />
            RTO risk and address check
          </Link>
        </div>
        <nav aria-label="COD order views" className="flex flex-wrap gap-2">
          {COD_VIEWS.map((v) => (
            <Link
              key={v}
              href={href(v, risk)}
              aria-current={v === view ? 'page' : undefined}
              className={`inline-flex min-h-9 items-center gap-1 rounded-full px-3 text-sm ${v === view ? 'bg-primary text-primary-fg' : 'border border-border hover:bg-surface-2'}`}
            >
              {VIEW_LABEL[v]}
              <span className="tabular-nums">({counts[v].toLocaleString('en-IN')})</span>
            </Link>
          ))}
        </nav>
        <p className="text-sm">{VIEW_HELP[view]}</p>
        <nav
          aria-label="Filter by RTO risk"
          data-testid="cod-risk-filter"
          className="flex flex-wrap items-center gap-2 text-sm"
        >
          <span className="text-fg-muted">RTO risk:</span>
          {RISK_FILTERS.map((r) => (
            <Link
              key={r}
              href={href(view, r)}
              aria-current={r === risk ? 'page' : undefined}
              className={`inline-flex min-h-8 items-center rounded-md px-2.5 ${r === risk ? 'bg-surface-2 font-medium text-fg' : 'text-fg-muted hover:bg-surface-2'}`}
            >
              {RISK_FILTER_LABEL[r]}
            </Link>
          ))}
        </nav>

        {orders.length === 0 ? (
          <EmptyState
            icon={Banknote}
            title={
              risk !== 'all'
                ? RISK_FILTER_EMPTY[risk]
                : view === 'action'
                  ? 'Nothing needs action'
                  : 'No orders here'
            }
            body={
              risk !== 'all'
                ? 'Choose “All” to see every order in this view.'
                : view === 'action'
                  ? 'Cancel and address-change requests from customers appear here.'
                  : 'Orders move here as customers answer or your team decides.'
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-fg-muted">
                <tr>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Order
                  </th>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Customer
                  </th>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    RTO risk and address
                  </th>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Where it stands
                  </th>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Latest message
                  </th>
                  {canAct && open ? (
                    <th scope="col" className="py-2 font-medium">
                      <span className="sr-only">Actions</span>
                    </th>
                  ) : null}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {orders.map((o) => (
                  <tr key={o.id} className="align-top">
                    <td className="py-2 pr-4">
                      <span className="font-medium">{o.orderNumber ?? 'Order'}</span>
                      <span className="block text-xs text-fg-muted">
                        {money(o.total)} · {timeFmt.format(o.placedAt)}
                      </span>
                    </td>
                    <td className="py-2 pr-4">
                      {o.contactId ? (
                        <Link
                          href={`/w/${slug}/audience/${o.contactId}`}
                          className="text-primary hover:underline"
                        >
                          {o.contactName ?? o.contact ?? 'Contact'}
                        </Link>
                      ) : (
                        (o.contact ?? '—')
                      )}
                      {o.contactName && o.contact ? (
                        <span className="block text-xs text-fg-muted">{o.contact}</span>
                      ) : null}
                    </td>
                    <td className="max-w-64 py-2 pr-4">
                      {o.riskBand ? (
                        <RiskBadge band={o.riskBand} score={o.riskScore} />
                      ) : (
                        <span className="text-xs text-fg-muted">Not scored</span>
                      )}
                      <AddressIssues issues={o.addressIssues} pincode={o.pincode} />
                      <RiskWhy reasons={o.riskReasons} score={o.riskScore} />
                    </td>
                    <td className="py-2 pr-4">
                      {o.paidThenCancel ? (
                        <span className="mb-1 block w-fit rounded-full bg-warning-bg px-2 py-0.5 text-xs font-medium text-warning">
                          Paid online, then asked to cancel
                        </span>
                      ) : null}
                      {o.state ? (STATE_LABEL[o.state] ?? o.state) : 'Not asked'}
                      {o.stateChangedAt ? (
                        <span className="block text-xs text-fg-muted">
                          {timeFmt.format(o.stateChangedAt)}
                        </span>
                      ) : null}
                    </td>
                    <td className="max-w-xs py-2 pr-4 break-words">
                      {o.lastReply ? (
                        <>
                          “{o.lastReply}”
                          {o.lastReplyAt ? (
                            <span className="block text-xs text-fg-muted">
                              {timeFmt.format(o.lastReplyAt)}
                            </span>
                          ) : null}
                        </>
                      ) : (
                        <span className="text-fg-muted">—</span>
                      )}
                    </td>
                    {canAct && open ? (
                      <td className="py-2 whitespace-nowrap">
                        <ActionButton
                          action={codAction.bind(null, slug, o.id, 'confirm')}
                          label={
                            o.paidThenCancel
                              ? `Keep ${o.orderNumber ?? 'the order'}`
                              : `Confirm ${o.orderNumber ?? ''}`.trim()
                          }
                        />
                        <ActionButton
                          action={codAction.bind(null, slug, o.id, 'cancel')}
                          label="Mark cancelled"
                          tone="danger"
                          confirmText={
                            o.paidThenCancel
                              ? `Mark order ${o.orderNumber ?? ''} cancelled? The customer already paid online: cancel it in Shopify and refund them through your payment gateway.`
                              : `Mark order ${o.orderNumber ?? ''} cancelled? Cancel it in Shopify as well.`
                          }
                        />
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </main>
    </>
  );
}

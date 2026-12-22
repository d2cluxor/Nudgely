import type { Metadata } from 'next';
import Link from 'next/link';
import { CreditCard, ShieldCheck } from 'lucide-react';
import { can } from '@nudgely/core';
import { getPaymentGateway, recentPaymentLinks, type PaymentLinkRow } from '@nudgely/db';
import { connectRazorpayAction, disconnectGatewayAction } from '@/app/payment-actions';
import { ConnectRazorpayForm, DisconnectGatewayButton } from '@/components/payment-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Payments' };
export const dynamic = 'force-dynamic';

const money = (n: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: n % 1 ? 2 : 0,
  }).format(n);
const when = (d: Date) =>
  new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata',
  }).format(d);

function linkState(l: PaymentLinkRow): { label: string; tone: string } {
  if (l.status === 'paid') return { label: 'Paid', tone: 'bg-success-bg text-success' };
  if (l.status === 'expired') return { label: 'Expired', tone: 'bg-surface-2 text-fg-muted' };
  if (l.status === 'cancelled')
    return { label: l.lastError ? 'Failed' : 'Closed', tone: 'bg-danger-bg text-danger' };
  if (!l.ready) return { label: 'Creating', tone: 'bg-info-bg text-info' };
  return { label: 'Waiting', tone: 'bg-warning-bg text-warning' };
}

export default async function PaymentsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const [gateway, links] = await Promise.all([
    getPaymentGateway(appPool(), actor),
    recentPaymentLinks(appPool(), actor, 15),
  ]);
  const manage = can(membership.role, 'channels.manage');

  return (
    <>
      <TopBar title="Payments" />
      <main className="max-w-4xl space-y-6 p-4 lg:p-6">
        <p className="text-fg-muted">
          The{' '}
          <Link href={`/w/${slug}/journeys`} className="text-primary underline">
            COD-to-prepaid journey
          </Link>{' '}
          offers cash-on-delivery customers a payment link, with a discount if you set one. Connect
          Razorpay and customers pay on Razorpay into your own account. Until then, links open a
          test page where nothing is charged.
        </p>

        <section
          aria-labelledby="gw-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <div className="mb-4 flex flex-wrap items-start gap-3">
            <span className="grid size-10 place-items-center rounded-full bg-info-bg text-info">
              <CreditCard aria-hidden className="size-5" />
            </span>
            <div className="min-w-0 flex-1">
              <h2 id="gw-title" className="text-h3 font-semibold">
                Razorpay
              </h2>
              {gateway ? (
                <p className="text-sm text-fg-muted">
                  Connected with key{' '}
                  <code className="rounded bg-surface-2 px-1 font-mono">{gateway.keyId}</code> on{' '}
                  {when(gateway.connectedAt)}.
                </p>
              ) : (
                <p className="text-sm text-fg-muted">
                  Not connected: payment links are test links.
                </p>
              )}
            </div>
            {gateway ? (
              <span
                data-testid="gateway-status"
                className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                  gateway.status === 'error'
                    ? 'bg-danger-bg text-danger'
                    : gateway.mode === 'live'
                      ? 'bg-success-bg text-success'
                      : 'bg-warning-bg text-warning'
                }`}
              >
                {gateway.status === 'error'
                  ? 'Needs attention'
                  : gateway.mode === 'live'
                    ? 'Live: real payments'
                    : 'Test mode: no money moves'}
              </span>
            ) : null}
          </div>

          {gateway?.lastError ? (
            <p role="alert" className="mb-4 rounded-md bg-danger-bg p-3 text-sm text-danger">
              {gateway.lastError}
            </p>
          ) : null}

          {manage ? (
            <div className="grid gap-6 md:grid-cols-[1fr_16rem]">
              <ConnectRazorpayForm
                action={connectRazorpayAction.bind(null, slug)}
                replacing={Boolean(gateway)}
              />
              <aside className="space-y-3 text-sm text-fg-muted">
                <p className="font-medium text-fg">Where to find the keys</p>
                <ol className="list-decimal space-y-1 pl-5">
                  <li>Open the Razorpay Dashboard.</li>
                  <li>Go to Account &amp; Settings → API keys.</li>
                  <li>
                    Generate a key in <strong>Test mode</strong> first to try it, then a{' '}
                    <strong>Live mode</strong> key once your account is activated.
                  </li>
                </ol>
                <p className="flex gap-2">
                  <ShieldCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-success" />
                  No webhook to set up: we check each link with Razorpay until it is paid.
                </p>
                {gateway ? (
                  <DisconnectGatewayButton action={disconnectGatewayAction.bind(null, slug)} />
                ) : null}
              </aside>
            </div>
          ) : (
            <p className="text-sm text-fg-muted">
              Only owners and admins can connect a payment gateway.
            </p>
          )}
        </section>

        <section
          aria-labelledby="links-title"
          className="rounded-lg border border-border bg-surface"
        >
          <h2 id="links-title" className="border-b border-border px-5 py-3 text-h3 font-semibold">
            Recent payment links
          </h2>
          {links.length ? (
            <ul className="divide-y divide-border" data-testid="payment-links">
              {links.map((l) => {
                const st = linkState(l);
                return (
                  <li key={l.id} className="flex flex-wrap items-center gap-3 px-5 py-3">
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium">
                        {l.orderNumber ? `Order ${l.orderNumber}` : 'Order'} · {money(l.amount)}
                        {l.discount ? (
                          <span className="font-normal text-fg-muted">
                            {' '}
                            (saved {money(l.discount)})
                          </span>
                        ) : null}
                      </span>
                      <span className="block text-xs text-fg-subtle">
                        {l.provider === 'test'
                          ? 'Test link'
                          : l.testMode
                            ? 'Razorpay test mode'
                            : 'Razorpay'}{' '}
                        · {when(l.paidAt ?? l.createdAt)}
                        {l.status === 'cancelled' && l.lastError ? ` · ${l.lastError}` : ''}
                      </span>
                    </span>
                    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${st.tone}`}>
                      {st.label}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="px-5 py-4 text-fg-muted">
              No payment links yet. They appear here when the COD-to-prepaid journey sends one.
            </p>
          )}
        </section>
      </main>
    </>
  );
}

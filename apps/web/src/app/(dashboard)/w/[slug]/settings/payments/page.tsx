import type { Metadata } from 'next';
import Link from 'next/link';
import { CreditCard, MessageCircleMore, ShieldCheck } from 'lucide-react';
import { can, formatPaise } from '@nudgely/core';
import { GATEWAY_LABEL, type GatewayName } from '@nudgely/core/ports';
import {
  getPaySettings,
  getPaymentGateway,
  listPaymentRequests,
  paymentSummary,
  recentPaymentLinks,
  type PaymentLinkRow,
} from '@nudgely/db';
import { savePaySettingsAction, updateOrderStatusAction } from '@/app/pay-actions';
import { PayRequestList, PaySettingsForm } from '@/components/pay-request';
import { payView } from '@/lib/pay-view';
import {
  connectGatewayAction,
  disconnectGatewayAction,
  refundPaymentAction,
} from '@/app/payment-actions';
import {
  ConnectGatewayForm,
  DisconnectGatewayButton,
  RefundForm,
} from '@/components/payment-forms';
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

const gatewayName = (p: string) => GATEWAY_LABEL[p as GatewayName] ?? p;

const KEY_HELP: Record<GatewayName, string[]> = {
  razorpay: [
    'Open the Razorpay Dashboard.',
    'Go to Account & Settings → API keys.',
    'Generate a Test mode key first to try it, then a Live mode key once your account is activated.',
  ],
  cashfree: [
    'Open the Cashfree Merchant Dashboard (Payment Gateway).',
    'Go to Developers → API keys.',
    'Copy the App ID and Secret key. Use the Sandbox (Test) keys first; their App ID starts with TEST.',
  ],
  payu: [
    'Open the PayU Dashboard.',
    'Go to Developers → API keys (Key and Salt).',
    'Use your test key and salt first and tick “Test keys”, then your live ones.',
  ],
};

function refundState(status: 'pending' | 'processed' | 'failed') {
  if (status === 'processed') return { label: 'Refunded', tone: 'text-success' };
  if (status === 'failed') return { label: 'Refund failed', tone: 'text-danger' };
  return { label: 'Refund pending', tone: 'text-warning' };
}

function linkState(l: PaymentLinkRow): { label: string; tone: string } {
  if (l.status === 'paid' && l.refundablePaise === 0 && l.refundedPaise > 0)
    return { label: 'Refunded', tone: 'bg-surface-2 text-fg-muted' };
  if (l.status === 'paid' && l.refundedPaise > 0)
    return { label: 'Part refunded', tone: 'bg-success-bg text-success' };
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
  const [gateway, links, waPay, requests, summary] = await Promise.all([
    getPaymentGateway(appPool(), actor),
    recentPaymentLinks(appPool(), actor, 15),
    getPaySettings(appPool(), actor),
    listPaymentRequests(appPool(), actor, { limit: 30 }),
    paymentSummary(appPool(), actor),
  ]);
  const manage = can(membership.role, 'channels.manage');
  const canReply = can(membership.role, 'inbox.reply');

  return (
    <>
      <TopBar title="Payments" />
      <main className="max-w-4xl space-y-6 p-4 lg:p-6">
        <section
          aria-labelledby="wapay-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <div className="mb-4 flex flex-wrap items-start gap-3">
            <span className="grid size-10 place-items-center rounded-full bg-success-bg text-success">
              <MessageCircleMore aria-hidden className="size-5" />
            </span>
            <div className="min-w-0 flex-1">
              <h2 id="wapay-title" className="text-h3 font-semibold">
                Pay inside WhatsApp
              </h2>
              <p className="text-sm text-fg-muted">
                From any chat, send an order card with a “Review and pay” button. The customer pays
                by UPI, card or netbanking without leaving WhatsApp, into your own payment gateway.
              </p>
            </div>
            <span
              data-testid="wapay-status"
              className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${waPay.enabled ? 'bg-success-bg text-success' : 'bg-surface-2 text-fg-muted'}`}
            >
              {waPay.enabled ? 'On' : 'Off'}
            </span>
          </div>
          <div className="grid gap-6 md:grid-cols-[1fr_16rem]">
            <PaySettingsForm
              action={savePaySettingsAction.bind(null, slug)}
              initial={waPay}
              canEdit={manage}
            />
            <aside className="space-y-3 text-sm text-fg-muted">
              <p className="font-medium text-fg">Set it up once</p>
              <ol className="list-decimal space-y-1 pl-5">
                <li>
                  In WhatsApp Manager, open <strong>Payment configurations</strong> (India).
                </li>
                <li>
                  Create one and link your Razorpay, PayU, BillDesk or Zaakpay account, or your UPI
                  ID.
                </li>
                <li>Copy its name here and switch this on.</li>
                <li>
                  For chats older than 24 hours, add the{' '}
                  <Link href={`/w/${slug}/templates/library`} className="text-primary underline">
                    “Review and pay” template
                  </Link>{' '}
                  and get it approved.
                </li>
              </ol>
              <p className="flex gap-2">
                <ShieldCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-success" />A payment
                counts only after WhatsApp confirms it was captured for exactly the amount asked.
              </p>
            </aside>
          </div>
        </section>

        <section
          aria-labelledby="wareq-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <div className="mb-3 flex flex-wrap items-baseline gap-x-6 gap-y-1">
            <h2 id="wareq-title" className="text-h3 font-semibold">
              Payment requests in chats
            </h2>
            <p className="text-sm text-fg-muted" data-testid="wapay-summary">
              Collected in 30 days:{' '}
              <strong className="text-fg">{formatPaise(summary.collected30dPaise)}</strong> (
              {summary.paid30d} paid
              {summary.conversion30d !== null
                ? `, ${Math.round(summary.conversion30d * 100)}% of requests`
                : ''}
              ) · Waiting: {summary.pending} ({formatPaise(summary.pendingPaise)})
            </p>
          </div>
          <PayRequestList
            requests={requests.map((r) => payView(r, slug))}
            {...(canReply ? { move: updateOrderStatusAction.bind(null, slug) } : {})}
          />
        </section>

        <p className="text-fg-muted">
          The{' '}
          <Link href={`/w/${slug}/journeys`} className="text-primary underline">
            COD-to-prepaid journey
          </Link>{' '}
          offers cash-on-delivery customers a payment link, with a discount if you set one. Connect
          Razorpay, Cashfree or PayU and customers pay on that gateway, straight into your own
          account: Nudgely never holds the money. Until then, links open a test page where nothing
          is charged.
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
                {gateway ? gatewayName(gateway.provider) : 'Payment gateway'}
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
              <ConnectGatewayForm
                action={connectGatewayAction.bind(null, slug)}
                current={gateway?.provider ?? null}
              />
              <aside className="space-y-3 text-sm text-fg-muted">
                <p className="font-medium text-fg">Where to find the keys</p>
                {(Object.keys(KEY_HELP) as GatewayName[]).map((g) => (
                  <details key={g} open={g === (gateway?.provider ?? 'razorpay')}>
                    <summary className="cursor-pointer text-fg">{gatewayName(g)}</summary>
                    <ol className="mt-1 list-decimal space-y-1 pl-5">
                      {KEY_HELP[g].map((step) => (
                        <li key={step}>{step}</li>
                      ))}
                    </ol>
                  </details>
                ))}
                <p className="flex gap-2">
                  <ShieldCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-success" />
                  One gateway at a time. No webhook to set up: we check each link with the gateway
                  until it is paid.
                </p>
                {gateway ? (
                  <DisconnectGatewayButton
                    action={disconnectGatewayAction.bind(null, slug)}
                    name={gatewayName(gateway.provider)}
                  />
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
                            ? `${gatewayName(l.provider)} test mode`
                            : gatewayName(l.provider)}{' '}
                        · {when(l.paidAt ?? l.createdAt)}
                        {l.status === 'cancelled' && l.lastError ? ` · ${l.lastError}` : ''}
                      </span>
                      {l.refunds.length ? (
                        <ul className="mt-1 space-y-0.5 text-xs" data-testid="payment-refunds">
                          {l.refunds.map((f) => {
                            const rs = refundState(f.status);
                            return (
                              <li key={f.id}>
                                <span className={`font-medium ${rs.tone}`}>{rs.label}</span>{' '}
                                {formatPaise(f.amountPaise)} · {when(f.processedAt ?? f.createdAt)}
                                {f.reason ? ` · ${f.reason}` : ''}
                                {f.lastError ? (
                                  <span className="text-fg-subtle"> · {f.lastError}</span>
                                ) : null}
                              </li>
                            );
                          })}
                        </ul>
                      ) : null}
                    </span>
                    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${st.tone}`}>
                      {st.label}
                    </span>
                    {manage && l.refundablePaise > 0 ? (
                      <RefundForm
                        action={refundPaymentAction.bind(null, slug, l.id)}
                        maxRupees={(l.refundablePaise / 100).toFixed(2)}
                        gatewayName={gatewayName(l.provider)}
                      />
                    ) : null}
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

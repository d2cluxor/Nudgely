import type { Metadata } from 'next';
import Link from 'next/link';
import { CircleAlert, CircleCheck, ShoppingBag, Store } from 'lucide-react';
import { can } from '@nudgely/core';
import {
  HIGH_RISK_ORDER_TAG,
  getCodRiskSettings,
  getStore,
  getStoreSettings,
  listRecentOrders,
  recentSyncProblems,
  shopifySyncStatus,
  storeSyncHealth,
  type OrderSummary,
} from '@nudgely/db';
import {
  connectTestStoreAction,
  disconnectTestStoreAction,
  sendTestEventAction,
  updateCodGatewaysAction,
} from '@/app/store-actions';
import { updateCodRiskSettingsAction } from '@/app/cod-risk-actions';
import { CodRiskSettingsForm } from '@/components/cod-risk-settings-form';
import { ShopifyConnectForm, ShopifyIntro, ShopifyLiveCard } from '@/components/shopify-card';
import { ActionButton } from '@/components/forms';
import { CodGatewaysForm, TestEventForm } from '@/components/store-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { sandboxChannelEnabled } from '@/lib/flags';
import { linkBase } from '@/lib/links';
import { requireMembership } from '@/lib/session';
import { SHOPIFY_ERRORS, shopifyAppConfigured } from '@/lib/shopify';

export const metadata: Metadata = { title: 'Store' };
export const dynamic = 'force-dynamic';

const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const money = (amount: string, currency: string) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency }).format(Number(amount));

const STATUS_LABEL = {
  connecting: 'Connecting',
  active: 'Connected',
  error: 'Needs attention',
  uninstalled: 'Disconnected',
} as const;

const COD_LABEL: Record<string, string> = {
  pending_confirmation: 'Waiting for confirmation',
  confirmed: 'Confirmed',
  cancelled: 'Cancelled',
  converted_to_prepaid: 'Paid online',
  unconfirmed_timeout: 'No reply',
  not_applicable: '',
};

function ago(d: Date | null): string {
  if (!d) return 'Never';
  const s = Math.max(0, Math.round((Date.now() - d.getTime()) / 1000));
  if (s < 60) return 'Just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return timeFmt.format(d);
}

function Stat({ label, value, hint }: { label: string; value: string | number; hint?: string }) {
  return (
    <div className="rounded-md bg-surface-2 p-3">
      <dt className="text-sm text-fg-muted">{label}</dt>
      <dd className="text-h3 font-semibold">{value}</dd>
      {hint ? <dd className="text-xs text-fg-muted">{hint}</dd> : null}
    </div>
  );
}

function payment(o: OrderSummary): string {
  if (o.paymentMethod === 'cod')
    return ['Cash on delivery', COD_LABEL[o.codStatus]].filter(Boolean).join(' · ');
  if (o.paymentMethod === 'prepaid') return 'Paid online';
  return 'Unknown';
}

export default async function StorePage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ connected?: string; shopify_error?: string }>;
}) {
  const { slug } = await params;
  const q = await searchParams;
  const justConnected = q.connected === '1';
  const shopifyError = q.shopify_error
    ? (SHOPIFY_ERRORS[q.shopify_error] ?? SHOPIFY_ERRORS.failed)
    : null;
  const configured = shopifyAppConfigured();
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  if (!can(membership.role, 'stores.read'))
    return (
      <>
        <TopBar title="Store" />
        <main className="p-4 lg:p-6">
          <p className="text-fg-muted">Your role cannot see store settings.</p>
        </main>
      </>
    );
  const pool = appPool();
  const store = await getStore(pool, actor);
  const live = store && !store.uninstalledAt ? store : null;
  const canManage = can(membership.role, 'stores.manage');
  const sandbox = sandboxChannelEnabled();
  const sync = live && !live.test ? await shopifySyncStatus(pool, actor) : null;
  const [health, problems, orders, settings] = store
    ? await Promise.all([
        storeSyncHealth(pool, actor),
        recentSyncProblems(pool, actor, 5),
        listRecentOrders(pool, actor, 10),
        getStoreSettings(pool, actor),
      ])
    : [null, [], [], await getStoreSettings(pool, actor)];
  const codRisk = can(membership.role, 'workspace.settings.read')
    ? await getCodRiskSettings(pool, actor)
    : null;

  return (
    <>
      <TopBar title="Store" />
      <main className="max-w-5xl space-y-6 p-4 lg:p-6">
        <section
          aria-labelledby="conn-title"
          className="overflow-hidden rounded-lg border border-border bg-surface"
        >
          <div className="flex flex-wrap items-center gap-3 bg-gradient-to-r from-[#5e8e3e] to-[#95bf47] px-5 py-4 text-white">
            <span className="grid size-10 place-items-center rounded-full bg-white/20">
              <ShoppingBag aria-hidden className="size-5" />
            </span>
            <div className="flex-1">
              <h2 id="conn-title" className="text-h3 font-semibold">
                Shopify
              </h2>
              <p className="text-sm text-white/85">
                {live && !live.test
                  ? `${live.displayName ?? live.shopDomain} · ${live.shopDomain}`
                  : 'Your orders, customers and products, kept in sync.'}
              </p>
            </div>
            {live ? (
              <span className="rounded-full bg-white/20 px-3 py-1 text-sm font-medium">
                {live.test ? 'Test store' : STATUS_LABEL[live.status]}
              </span>
            ) : null}
          </div>
          <div className="space-y-4 p-5">
            {justConnected && live && !live.test ? (
              <div
                role="status"
                className="flex items-start gap-3 rounded-lg border border-success bg-success-bg p-4"
              >
                <span className="grid size-9 shrink-0 place-items-center rounded-full bg-success text-lg text-white">
                  ✓
                </span>
                <div className="flex-1">
                  <p className="font-semibold">
                    {live.displayName ?? live.shopDomain} is connected 🎉
                  </p>
                  <p className="mt-1 text-sm text-fg-muted">
                    We are importing the last 12 months now. New orders arrive live. Next, turn on
                    COD confirmation so new cash-on-delivery orders get a WhatsApp check.
                  </p>
                </div>
                <Link
                  href={`/w/${slug}/journeys`}
                  className="min-h-9 shrink-0 rounded-md bg-primary px-3 py-2 text-sm font-semibold text-primary-fg hover:bg-primary-hover"
                >
                  Set up journeys
                </Link>
              </div>
            ) : null}
            {shopifyError ? (
              <div
                role="alert"
                className="flex items-start gap-3 rounded-lg border border-danger bg-danger-bg p-4 text-sm"
              >
                <CircleAlert aria-hidden className="mt-0.5 size-5 shrink-0 text-danger" />
                <p>{shopifyError}</p>
              </div>
            ) : null}
            {live && !live.test && sync ? (
              <ShopifyLiveCard
                slug={slug}
                store={live}
                sync={sync}
                canManage={canManage}
                configured={configured}
              />
            ) : live ? (
              <div className="flex flex-wrap items-center gap-3">
                <Store aria-hidden className="size-6 text-fg-muted" />
                <span className="flex-1">
                  <span className="block font-medium">
                    {live.displayName ?? live.shopDomain}
                    <span className="ml-2 rounded-full bg-warning-bg px-2 py-0.5 text-xs font-medium text-warning">
                      Test store
                    </span>
                  </span>
                  <span className="block text-sm text-fg-muted">
                    {live.shopDomain} · {live.currency}
                    {live.installedAt ? ` · connected ${timeFmt.format(live.installedAt)}` : ''}
                  </span>
                </span>
                <span className="inline-flex items-center gap-1 text-sm">
                  <CircleCheck aria-hidden className="size-4 text-success" />
                  {STATUS_LABEL[live.status]}
                </span>
                {canManage ? (
                  <ActionButton
                    action={disconnectTestStoreAction.bind(null, slug)}
                    label="Disconnect test store"
                    tone="danger"
                    confirmText="Disconnect the test store? Its orders and customers stay; new test events stop."
                  />
                ) : null}
              </div>
            ) : null}
            {live?.test && canManage && configured ? (
              <div className="rounded-md border border-dashed border-border p-4">
                <p className="mb-3 text-sm font-medium">
                  Ready for the real thing? Connecting your Shopify store replaces the test store.
                </p>
                <ShopifyConnectForm slug={slug} configured={configured} />
              </div>
            ) : null}
            {!live ? (
              <>
                {store ? (
                  <p className="rounded-md bg-surface-2 p-3 text-sm text-fg-muted">
                    {store.shopDomain} was disconnected
                    {store.uninstalledAt ? ` on ${timeFmt.format(store.uninstalledAt)}` : ''}.
                    Orders and customers already synced are kept.
                  </p>
                ) : null}
                <ShopifyIntro slug={slug} configured={configured} canManage={canManage} />
                {sandbox && canManage ? (
                  <div className="rounded-md bg-surface-2 p-3 text-sm">
                    <p className="mb-2 text-fg-muted">
                      Just trying things out? A test store sends nothing to Shopify. You make up
                      orders and checkouts, and they go through the same sync as real ones.
                    </p>
                    <ActionButton
                      action={connectTestStoreAction.bind(null, slug)}
                      label="Connect test store"
                    />
                  </div>
                ) : null}
              </>
            ) : null}
          </div>
        </section>

        {health ? (
          <section
            aria-labelledby="sync-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="sync-title" className="text-h3 font-semibold">
              Sync health
            </h2>
            <p className="mt-1 text-sm text-fg-muted">
              Last event from Shopify: {ago(health.lastEventAt)}. Events are processed within about
              a minute.
            </p>
            <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Stat
                label="Processed (24 h)"
                value={health.processed24h}
                hint={health.ignored24h ? `${health.ignored24h} not needed` : undefined}
              />
              <Stat
                label="Waiting"
                value={health.backlog}
                hint={health.failed24h ? `${health.failed24h} being retried` : undefined}
              />
              <Stat label="Orders" value={health.orders} />
              <Stat label="Customers" value={health.customers} />
              <Stat label="Products" value={health.products} />
              <Stat label="Open checkouts" value={health.openCheckouts} />
              <Stat
                label="Abandoned checkouts"
                value={health.abandonedCheckouts}
                hint="Quiet for 30 min, no order"
              />
              <Stat
                label="Could not sync"
                value={health.stuck}
                hint={health.stuck ? 'See below' : undefined}
              />
            </dl>
            {problems.length ? (
              <div className="mt-4">
                <h3 className="font-medium">Recent problems</h3>
                <ul className="mt-2 divide-y divide-border text-sm">
                  {problems.map((p) => (
                    <li key={p.id} className="flex flex-wrap items-center gap-2 py-2">
                      <CircleAlert aria-hidden className="size-4 text-warning" />
                      <span className="font-mono text-xs">{p.topic}</span>
                      <span className="text-fg-muted">{timeFmt.format(p.receivedAt)}</span>
                      <span className="flex-1">{p.error ?? 'Unknown error'}</span>
                      <span className="text-fg-muted">
                        {p.willRetry ? `Will retry (attempt ${p.attempts} of 5)` : 'Gave up'}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </section>
        ) : null}

        {live?.test ? (
          <section
            aria-labelledby="pixel-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="pixel-title" className="text-h3 font-semibold">
              Storefront tracking
            </h2>
            <p className="mt-1 text-sm text-fg-muted">
              Browse reminders need to know which products a shopper looked at. The store sends
              product views here. We only use views from shoppers who are logged in or arrived from
              one of your messages, and only when they allowed tracking.
            </p>
            <p className="mt-2 text-sm">
              Address:{' '}
              <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-xs break-all">
                {linkBase()}/storefront/{membership.workspaceId}/events
              </code>
            </p>
          </section>
        ) : null}

        {live?.test && canManage && sandbox ? (
          <section
            aria-labelledby="test-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="test-title" className="text-h3 font-semibold">
              Try it with the test store
            </h2>
            <p className="mt-1 mb-3 text-sm text-fg-muted">
              Pretend something happened in the shop. The event goes through the same steps as a
              real Shopify webhook.
            </p>
            <TestEventForm action={sendTestEventAction.bind(null, slug)} />
          </section>
        ) : null}

        {store ? (
          <section
            aria-labelledby="orders-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="orders-title" className="text-h3 font-semibold">
              Latest orders
            </h2>
            {orders.length === 0 ? (
              <p className="mt-2 text-sm text-fg-muted">No orders yet.</p>
            ) : (
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="text-left text-fg-muted">
                    <tr>
                      <th className="py-2 pr-3 font-medium">Order</th>
                      <th className="py-2 pr-3 font-medium">Placed</th>
                      <th className="py-2 pr-3 font-medium">Customer</th>
                      <th className="py-2 pr-3 text-right font-medium">Total</th>
                      <th className="py-2 pr-3 font-medium">Payment</th>
                      <th className="py-2 font-medium">From campaign</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {orders.map((o) => (
                      <tr key={o.id}>
                        <td className="py-2 pr-3 font-medium">
                          {o.orderNumber ?? '—'}
                          {o.cancelled ? (
                            <span className="ml-2 text-xs text-danger">Cancelled</span>
                          ) : null}
                          {o.test ? (
                            <span className="ml-2 text-xs text-fg-muted">Test order</span>
                          ) : null}
                        </td>
                        <td className="py-2 pr-3">{timeFmt.format(o.placedAt)}</td>
                        <td className="py-2 pr-3">
                          {o.contactId ? (
                            <Link
                              href={`/w/${slug}/audience/${o.contactId}`}
                              className="text-primary hover:underline"
                            >
                              {o.contactName ?? o.contactPhone ?? 'Customer'}
                            </Link>
                          ) : (
                            <span className="text-fg-muted">No contact details</span>
                          )}
                        </td>
                        <td className="py-2 pr-3 text-right tabular-nums">
                          {money(o.total, o.currency)}
                        </td>
                        <td className="py-2 pr-3">{payment(o)}</td>
                        <td className="py-2">
                          {o.attributedCampaign ?? <span className="text-fg-muted">—</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        ) : null}

        <section
          aria-labelledby="cod-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="cod-title" className="text-h3 font-semibold">
            Cash on delivery
          </h2>
          <p className="mt-1 mb-3 text-sm text-fg-muted">
            Orders paid with one of these methods are marked cash on delivery, so COD confirmation
            can run for them.{' '}
            <Link href={`/w/${slug}/cod`} className="text-primary hover:underline">
              See COD orders
            </Link>
          </p>
          <CodGatewaysForm
            action={updateCodGatewaysAction.bind(null, slug)}
            names={settings.codGatewayNames}
            canEdit={canManage}
          />
        </section>

        {codRisk ? (
          <section
            id="cod-risk"
            aria-labelledby="cod-risk-title"
            data-testid="cod-risk-settings"
            className="scroll-mt-4 rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="cod-risk-title" className="text-h3 font-semibold">
              COD risk
            </h2>
            <p className="mt-1 mb-3 text-sm text-fg-muted">
              Each new COD order gets a risk score from your own store&apos;s history: earlier
              returns, cancellations and deliveries, address problems and pincodes where parcels
              often come back. It is a guide, not a guarantee.{' '}
              <Link href={`/w/${slug}/cod/risk`} className="text-primary hover:underline">
                See how the score is doing
              </Link>
            </p>
            <CodRiskSettingsForm
              action={updateCodRiskSettingsAction.bind(null, slug)}
              current={codRisk}
              canEdit={can(membership.role, 'workspace.settings.edit')}
              tag={HIGH_RISK_ORDER_TAG}
            />
          </section>
        ) : null}
      </main>
    </>
  );
}

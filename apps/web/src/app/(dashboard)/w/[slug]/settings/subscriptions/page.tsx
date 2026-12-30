import type { Metadata } from 'next';
import Link from 'next/link';
import {
  SUBSCRIPTION_STATUS_LABEL,
  SUBSCRIPTION_UNITS,
  SUBSCRIPTION_UNIT_LABEL,
  can,
  describeInterval,
  subscribeLink,
} from '@nudgely/core';
import {
  getSubscriptionSetup,
  listProductSubscriptions,
  listSubscriptionPlans,
  planProductOptions,
  recentSubscriptionEvents,
  subscriptionOverview,
} from '@nudgely/db';
import {
  archiveSubscriptionPlanAction,
  rotateSubscriptionSecretAction,
  saveSubscriptionPlanAction,
  saveSubscriptionSettingsAction,
  subscriptionStaffAction,
} from '@/app/review-subscription-actions';
import { ActionButton } from '@/components/forms';
import { StateForm, WebhookSecretButton } from '@/components/review-subscription-forms';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Subscriptions' };

const day = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  timeZone: 'Asia/Kolkata',
});
const when = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  hour: 'numeric',
  minute: '2-digit',
  timeZone: 'Asia/Kolkata',
});
const inr = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const input = 'min-h-11 w-full rounded-md border border-border bg-bg px-3 text-sm';
const GATEWAY_NAME: Record<string, string> = {
  razorpay: 'Razorpay',
  cashfree: 'Cashfree',
  payu: 'PayU',
  sandbox: 'Test (no money moves)',
};

export default async function SubscriptionsSettingsPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const canRead = can(membership.role, 'workspace.settings.read');
  const canEdit = can(membership.role, 'workspace.settings.edit');
  const canSecret = can(membership.role, 'channels.manage');
  const canSee = can(membership.role, 'analytics.read');
  if (!canRead)
    return (
      <>
        <TopBar title="Subscriptions" />
        <main className="max-w-4xl p-4 lg:p-6">
          <p className="rounded-md border border-border bg-surface p-4 text-sm">
            You do not have access to this page.
          </p>
        </main>
      </>
    );
  const [setup, plans, products, overview, subs, events] = await Promise.all([
    getSubscriptionSetup(appPool(), actor),
    listSubscriptionPlans(appPool(), actor),
    canEdit ? planProductOptions(appPool(), actor) : Promise.resolve([]),
    canSee ? subscriptionOverview(appPool(), actor) : Promise.resolve(null),
    canSee ? listProductSubscriptions(appPool(), actor, { limit: 100 }) : Promise.resolve([]),
    recentSubscriptionEvents(appPool(), actor, 10),
  ]);
  const ingressBase =
    (process.env.INGRESS_PUBLIC_URL || process.env.LINK_BASE_URL || '').replace(/\/+$/, '') || null;
  const gw = setup.gateway;
  const gwKey = gw?.supported ? gw.provider : 'sandbox';
  const webhookUrl = ingressBase
    ? `${ingressBase}/webhooks/subscriptions/${gwKey}/${membership.workspaceId}`
    : null;

  return (
    <>
      <TopBar title="Subscriptions" />
      <main className="max-w-4xl space-y-6 p-4 lg:p-6">
        <p className="text-sm text-fg-muted">
          Sell refills on a schedule over WhatsApp. The customer subscribes from a WhatsApp link,
          approves UPI Autopay once in their UPI app, and is charged automatically through{' '}
          <strong>your own</strong> payment gateway. Before every charge they get a WhatsApp message
          to skip, swap, pause or cancel. Each paid charge becomes a Shopify order tagged{' '}
          <span className="font-mono">nudgely-subscription</span>.
        </p>

        <section
          aria-labelledby="subs-gateway"
          className="space-y-3 rounded-lg border border-border bg-bg p-5"
        >
          <h2 id="subs-gateway" className="text-h4 font-semibold">
            Payment gateway
          </h2>
          <p className="text-sm" data-testid="subs-gateway">
            {gw
              ? gw.supported
                ? `${GATEWAY_NAME[gw.provider]} (${gw.mode === 'live' ? 'live' : 'test mode'}). Money goes straight to your ${GATEWAY_NAME[gw.provider]} account.`
                : `${GATEWAY_NAME[gw.provider] ?? gw.provider} does not support UPI Autopay subscriptions here. Connect Razorpay or Cashfree.`
              : 'No gateway connected: subscriptions run in test mode and no money moves.'}{' '}
            <Link className="text-primary underline" href={`/w/${slug}/settings/payments`}>
              Payment settings
            </Link>
          </p>
          {gw?.provider === 'razorpay' ? (
            <div className="space-y-2 text-sm">
              <p className="text-fg-muted">
                In the Razorpay dashboard open Accounts &amp; Settings → Webhooks → Add new webhook,
                paste the URL below, set the secret made here, and tick the subscription.* events
                (authenticated, activated, charged, pending, halted, paused, resumed, cancelled,
                completed).
              </p>
              {webhookUrl ? <p className="break-all font-mono text-xs">{webhookUrl}</p> : null}
              {canSecret ? (
                <WebhookSecretButton
                  action={rotateSubscriptionSecretAction.bind(null, slug)}
                  webhookUrl={webhookUrl}
                  hasSecret={setup.hasWebhookSecret}
                />
              ) : null}
              {setup.hasWebhookSecret ? (
                <p className="text-xs text-fg-muted">Secret in use: {setup.webhookSecretHint}</p>
              ) : null}
            </div>
          ) : gw?.provider === 'cashfree' ? (
            <div className="space-y-1 text-sm text-fg-muted">
              <p>
                In the Cashfree dashboard open Developers → Webhooks, add the URL below for
                Subscription events. Cashfree signs with your client secret, which is already saved.
              </p>
              {webhookUrl ? <p className="break-all font-mono text-xs">{webhookUrl}</p> : null}
            </div>
          ) : null}
          <p className="text-xs text-fg-muted">
            {setup.lastWebhookAt
              ? `Last gateway update ${when.format(setup.lastWebhookAt)}.`
              : 'No gateway updates received yet.'}
            {events.some((e) => e.outcome === 'rejected')
              ? ' Some updates were refused: check the webhook secret.'
              : ''}
          </p>
          <p className="text-xs text-fg-muted">
            UPI limits: a customer who pauses in their UPI app must resume there too, and a mandate
            amount cannot be raised, so a swap to a pricier option asks the customer to approve a
            new mandate.
          </p>
        </section>

        {overview ? (
          <section
            aria-labelledby="subs-overview"
            className="space-y-3 rounded-lg border border-border bg-bg p-5"
          >
            <h2 id="subs-overview" className="text-h4 font-semibold">
              Overview
            </h2>
            <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
              <div>
                <dt className="text-fg-muted">Active</dt>
                <dd className="text-lg font-semibold">{overview.counts.active}</dd>
              </div>
              <div>
                <dt className="text-fg-muted">Paused / payment problem</dt>
                <dd className="text-lg font-semibold">
                  {overview.counts.paused} / {overview.counts.halted}
                </dd>
              </div>
              <div>
                <dt className="text-fg-muted">Revenue, last 30 days</dt>
                <dd className="text-lg font-semibold">{inr(overview.revenue.last30)}</dd>
              </div>
              <div>
                <dt className="text-fg-muted">Revenue, all time</dt>
                <dd className="text-lg font-semibold">{inr(overview.revenue.allTime)}</dd>
              </div>
            </dl>
            {overview.ordersFailed ? (
              <p className="text-sm text-danger">
                {overview.ordersFailed} paid charges could not become Shopify orders. See the list
                below.
              </p>
            ) : null}
            <h3 className="font-semibold">Upcoming charges (30 days)</h3>
            {overview.upcoming.length ? (
              <ul className="divide-y divide-border text-sm" data-testid="subs-upcoming">
                {overview.upcoming.map((u) => (
                  <li
                    key={`${u.subscriptionId}-${u.at.toISOString()}`}
                    className="flex justify-between py-1"
                  >
                    <span>
                      {day.format(u.at)} · {u.planName}
                    </span>
                    <span>{inr(u.amount)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-fg-muted">None.</p>
            )}
          </section>
        ) : null}

        <section
          aria-labelledby="subs-plans"
          className="space-y-4 rounded-lg border border-border bg-bg p-5"
        >
          <h2 id="subs-plans" className="text-h4 font-semibold">
            Plans
          </h2>
          {plans.length ? (
            <ul className="divide-y divide-border text-sm" data-testid="subs-plans">
              {plans.map((p) => (
                <li key={p.id} className="space-y-1 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold">
                      {p.name} <span className="font-mono text-xs text-fg-muted">{p.code}</span>
                      {p.status === 'archived' ? (
                        <span className="ml-2 text-xs text-fg-muted">Archived</span>
                      ) : null}
                    </span>
                    {canEdit && p.status === 'active' ? (
                      <ActionButton
                        action={archiveSubscriptionPlanAction.bind(null, slug, p.id)}
                        label="Archive"
                        tone="danger"
                        confirmText="Archive this plan? Nobody new can subscribe; current subscribers continue."
                      />
                    ) : null}
                  </div>
                  <p className="text-fg-muted">
                    {p.productTitle} · {inr(p.price)}
                    {p.discountPercent ? ` − ${p.discountPercent}%` : ''}{' '}
                    {describeInterval(p.intervalUnit, p.intervalCount)} · mandate up to{' '}
                    {inr(p.mandateMaxAmount)} · {p.liveCount} subscribers
                  </p>
                  {p.status === 'active' && setup.whatsappNumber ? (
                    <p className="break-all text-xs">
                      Subscribe link:{' '}
                      <span className="font-mono">
                        {subscribeLink(setup.whatsappNumber, p.code)}
                      </span>
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-fg-muted">No plans yet.</p>
          )}
          {canEdit ? (
            <details className="rounded-md border border-border p-3">
              <summary className="cursor-pointer text-sm font-medium text-primary">
                Add a plan
              </summary>
              <div className="mt-3">
                <StateForm
                  action={saveSubscriptionPlanAction.bind(null, slug)}
                  submitLabel="Save plan"
                  testId="subs-plan-form"
                >
                  <label className="block text-sm">
                    Name
                    <input
                      className={input}
                      name="name"
                      required
                      maxLength={80}
                      placeholder="Monthly neem soap"
                    />
                  </label>
                  <label className="block text-sm">
                    Code (customers send “SUBSCRIBE CODE”)
                    <input
                      className={input}
                      name="code"
                      required
                      pattern="[A-Za-z0-9]{3,20}"
                      placeholder="SOAP1"
                    />
                  </label>
                  <label className="block text-sm">
                    Product
                    <select className={input} name="productId" required defaultValue="">
                      <option value="" disabled>
                        Choose…
                      </option>
                      {products.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.title}
                        </option>
                      ))}
                    </select>
                  </label>
                  <fieldset className="text-sm">
                    <legend className="font-medium">
                      Starting variant and the ones customers may swap to
                    </legend>
                    <div className="max-h-56 space-y-1 overflow-auto rounded-md border border-border p-2">
                      {products.flatMap((p) =>
                        p.variants.map((v) => (
                          <div key={v.id} className="flex flex-wrap items-center gap-3">
                            <label className="flex items-center gap-1">
                              <input type="radio" name="variantId" value={v.id} /> start
                            </label>
                            <label className="flex items-center gap-1">
                              <input type="checkbox" name="allowedVariantIds" value={v.id} /> swap
                            </label>
                            <span>
                              {p.title} – {v.title}
                              {v.price !== null ? ` (${inr(v.price)})` : ''}
                            </span>
                          </div>
                        )),
                      )}
                    </div>
                  </fieldset>
                  <div className="grid grid-cols-2 gap-3">
                    <label className="block text-sm">
                      Every
                      <input
                        className={input}
                        name="intervalCount"
                        type="number"
                        min={1}
                        max={12}
                        defaultValue={1}
                        required
                      />
                    </label>
                    <label className="block text-sm">
                      Unit
                      <select className={input} name="intervalUnit" defaultValue="month">
                        {SUBSCRIPTION_UNITS.map((u) => (
                          <option key={u} value={u}>
                            {SUBSCRIPTION_UNIT_LABEL[u][1]}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="block text-sm">
                      Price (₹)
                      <input
                        className={input}
                        name="price"
                        type="number"
                        min={1}
                        step="0.01"
                        required
                      />
                    </label>
                    <label className="block text-sm">
                      Subscriber discount (%)
                      <input
                        className={input}
                        name="discountPercent"
                        type="number"
                        min={0}
                        max={90}
                        step="0.5"
                        defaultValue={0}
                      />
                    </label>
                    <label className="col-span-2 block text-sm">
                      Mandate limit (₹): the most one charge can be. Cashfree uses it as the UPI
                      limit, so leave room for swaps; Razorpay mandates are fixed at the plan price.
                      <input
                        className={input}
                        name="mandateMaxAmount"
                        type="number"
                        min={1}
                        step="1"
                        required
                      />
                    </label>
                  </div>
                </StateForm>
              </div>
            </details>
          ) : null}
        </section>

        <section
          aria-labelledby="subs-reminder"
          className="space-y-3 rounded-lg border border-border bg-bg p-5"
        >
          <h2 id="subs-reminder" className="text-h4 font-semibold">
            Pre-debit reminder
          </h2>
          <p className="text-sm text-fg-muted">
            Sent about 48 hours before every charge (always at least 24 hours before). If the chat
            is open it comes with Skip, Swap, Pause and Cancel. For older chats choose an approved
            utility template with quick-reply buttons named Skip, Swap, Pause and Cancel.
          </p>
          {canEdit ? (
            <StateForm action={saveSubscriptionSettingsAction.bind(null, slug)} submitLabel="Save">
              <select
                name="reminderTemplateId"
                defaultValue={setup.reminderTemplateId ?? ''}
                className={input}
                aria-label="Reminder template"
              >
                <option value="">No template (the gateway still sends its own notice)</option>
                {setup.templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </StateForm>
          ) : null}
        </section>

        {canSee ? (
          <section
            aria-labelledby="subs-customers"
            className="space-y-3 rounded-lg border border-border bg-bg p-5"
          >
            <h2 id="subs-customers" className="text-h4 font-semibold">
              Customers
            </h2>
            {subs.length ? (
              <ul className="divide-y divide-border text-sm" data-testid="subs-customers">
                {subs.map((s) => (
                  <li key={s.id} className="space-y-1 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        {s.contactId ? (
                          <Link
                            className="font-semibold text-primary hover:underline"
                            href={`/w/${slug}/audience/${s.contactId}`}
                          >
                            {s.contactName ?? 'Customer'}
                          </Link>
                        ) : (
                          <span className="font-semibold">Customer</span>
                        )}{' '}
                        · {s.planName} · {inr(s.amount)} {s.interval}
                      </span>
                      <span
                        className={
                          s.status === 'active'
                            ? 'text-success'
                            : s.status === 'halted' || s.status === 'failed'
                              ? 'text-danger'
                              : 'text-fg-muted'
                        }
                      >
                        {SUBSCRIPTION_STATUS_LABEL[s.status]}
                        {s.status === 'paused' && s.pauseSource === 'customer'
                          ? ' (in their UPI app)'
                          : ''}
                      </span>
                    </div>
                    <p className="text-xs text-fg-muted">
                      {GATEWAY_NAME[s.provider]} · {s.cycle} charges
                      {s.nextChargeAt ? ` · next ${day.format(s.nextChargeAt)}` : ''}
                      {s.lastCharge
                        ? ` · last ${s.lastCharge.status} ${inr(s.lastCharge.amount)} on ${day.format(s.lastCharge.at)}`
                        : ''}
                      {s.lastCharge?.orderStatus === 'failed' ? ' · Shopify order failed' : ''}
                      {s.pendingAction ? ` · ${s.pendingAction} in progress` : ''}
                    </p>
                    {s.lastError ? <p className="text-xs text-warning">{s.lastError}</p> : null}
                    {canEdit &&
                    ['active', 'paused', 'halted', 'pending_mandate'].includes(s.status) &&
                    !s.pendingAction ? (
                      <div className="flex gap-2">
                        {s.status === 'paused' && s.pauseSource !== 'customer' ? (
                          <ActionButton
                            action={subscriptionStaffAction.bind(null, slug, s.id, 'resume')}
                            label="Resume"
                          />
                        ) : null}
                        <ActionButton
                          action={subscriptionStaffAction.bind(null, slug, s.id, 'cancel')}
                          label="Cancel"
                          tone="danger"
                          confirmText="Cancel this subscription and its UPI mandate? The customer is told on WhatsApp."
                        />
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-fg-muted">No subscribers yet.</p>
            )}
          </section>
        ) : null}
      </main>
    </>
  );
}

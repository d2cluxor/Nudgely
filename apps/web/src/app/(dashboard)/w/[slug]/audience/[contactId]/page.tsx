import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft, Download, TriangleAlert } from 'lucide-react';
import { CHURN_RISK_INFO, can, formatPoints, hourLabel } from '@nudgely/core';
import { REC_STRATEGIES, REC_STRATEGY_LABELS, type RecStrategy } from '@nudgely/core';
import {
  importedChatHistory,
  contactLoyalty,
  contactPrediction,
  contactEngagement,
  contactFormResponses,
  contactTimeline,
  getContact,
  listContactOrders,
  listErasureRequests,
} from '@nudgely/db';
import { previewRecommendations } from '@nudgely/db';
import { changeConsentAction, setBirthdayAction } from '@/app/contact-actions';
import { requestErasureAction } from '@/app/erasure-actions';
import { BirthdayField, ConsentChangeForm } from '@/components/contact-forms';
import { ContactTimeline } from '@/components/contact-timeline';
import { ImportedHistory } from '@/components/imported-history';
import { WaConversation, WaHeader, WaNote } from '@/components/wa-chat';
import { RequestErasureForm } from '@/components/erasure-forms';
import { ConsentBadge } from '@/components/status-badge';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { timeAgo } from '@/lib/notification-style';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Contact' };

const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});
const dayFmt = new Intl.DateTimeFormat('en-IN', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'Asia/Kolkata',
});
/** A YYYY-MM-DD calendar date (India) as a readable date. */
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
/** A predicted date stays put until the customer orders again, so a past one means overdue. */
const formatDay = (d: string) =>
  d < istToday()
    ? `Overdue since ${dayFmt.format(new Date(`${d}T12:00:00+05:30`))}`
    : dayFmt.format(new Date(`${d}T12:00:00+05:30`));
const RISK_BADGE: Record<'low' | 'medium' | 'high', string> = {
  low: 'bg-success-bg text-success',
  medium: 'bg-warning-bg text-warning',
  high: 'bg-danger-bg text-danger',
};

const dateFmt = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});
const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});

const CHANNEL_LABEL: Record<string, string> = {
  whatsapp: 'WhatsApp',
  email: 'Email',
  sms: 'SMS',
  rcs: 'RCS',
};
const PURPOSE_LABEL: Record<string, string> = {
  marketing: 'Marketing',
  transactional: 'Order updates',
  service: 'Replies to the customer',
};
const PURPOSE_HINT: Record<string, string> = {
  marketing: 'Offers, campaigns and journeys like abandoned cart.',
  transactional: 'Order and shipping updates. Allowed for orders unless they opt out.',
  service: 'Opens when the customer messages you. Not set by hand.',
};
const SOURCE_LABEL: Record<string, string> = {
  manual_by_member: 'Recorded by a team member',
  csv_import_declared: 'CSV import (declared)',
  csv_import_opt_out: 'Opted out at the previous provider (import)',
  checkout_checkbox: 'Checkout checkbox',
  inbound_stop: 'Customer replied STOP',
  unsubscribe_link: 'Unsubscribe link',
  shopify_marketing_state: 'Shopify',
  shopify_customer_accepts_marketing: 'Shopify customer settings',
  shopify_checkout_marketing_optin: 'Shopify checkout checkbox',
  order_placed_with_phone: 'Placed an order (order updates notice)',
  inbound_opt_out_keyword: 'Replied with an opt-out keyword',
  inbound_opt_in_keyword: 'Replied with an opt-in keyword',
};
const NOTICES: Record<string, string> = {
  existing:
    'This person was already in your audience, so we updated their contact instead of adding a duplicate.',
  phone_invalid: 'The mobile number did not look valid, so it was not saved as a sendable number.',
  conflict:
    'Some details already belong to another contact and were not moved. Check for a duplicate.',
};

const formDate = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZone: 'Asia/Kolkata',
});

export default async function ContactPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string; contactId: string }>;
  searchParams: Promise<{ notice?: string; before?: string; view?: string; recs?: string }>;
}) {
  const { slug, contactId } = await params;
  const { notice, before, view, recs } = await searchParams;
  const listView = view === 'list' || Boolean(before);
  const { user, membership } = await requireMembership(slug);
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const contact = await getContact(appPool(), actor, contactId);
  if (!contact) notFound();
  const orders = can(membership.role, 'stores.read')
    ? await listContactOrders(appPool(), actor, contactId, 10)
    : [];
  const loyalty = await contactLoyalty(appPool(), actor, contactId);
  const prediction = await contactPrediction(appPool(), actor, contactId);
  const engagement = await contactEngagement(appPool(), actor, contactId);
  const timeline = await contactTimeline(appPool(), actor, contactId, { before, limit: 40 });
  const imported = can(membership.role, 'timeline.read')
    ? await importedChatHistory(appPool(), actor, contactId)
    : { total: 0, messages: [] };
  const formAnswers = can(membership.role, 'contacts.read_pii')
    ? await contactFormResponses(appPool(), actor, contactId)
    : [];
  // G4: what a "Recommend products" step would pick for this person.
  const recStrategy: RecStrategy = (REC_STRATEGIES as readonly string[]).includes(recs ?? '')
    ? (recs as RecStrategy)
    : 'auto';
  const recPreview = can(membership.role, 'contacts.read')
    ? await previewRecommendations(appPool(), actor, contactId, recStrategy, 3)
    : null;
  const canErase = can(membership.role, 'erasure.create');
  const erasures = canErase
    ? await listErasureRequests(appPool(), actor, { contactId: contact.id })
    : [];
  const openErasure = erasures.find((e) => !['completed', 'rejected'].includes(e.status));

  const name = [contact.firstName, contact.lastName].filter(Boolean).join(' ') || 'Unnamed contact';
  const canGrant = can(membership.role, 'consents.opt_in');
  const canWithdraw = can(membership.role, 'consents.opt_out');
  const canExport = can(membership.role, 'contacts.read_pii');
  const canExportAll = can(membership.role, 'contacts.export_pii');
  const notices = (notice ?? '').split(',').filter((n) => n in NOTICES);
  const action = changeConsentAction.bind(null, slug, contact.id);
  const byChannel = ['whatsapp', 'email'].map((ch) => ({
    ch,
    cells: contact.consents.filter((c) => c.channel === ch),
  }));

  return (
    <>
      <TopBar title={name} />
      <main className="max-w-5xl space-y-8 p-4 lg:p-6">
        <Link
          href={`/w/${slug}/audience`}
          className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
        >
          <ArrowLeft aria-hidden className="size-4" /> Audience
        </Link>

        {notices.map((n) => (
          <p
            key={n}
            role="status"
            className="flex gap-2 rounded-md bg-warning-bg p-3 text-sm text-warning"
          >
            <TriangleAlert aria-hidden className="size-4 shrink-0" />
            {NOTICES[n]}
          </p>
        ))}

        <section aria-labelledby="details-title" className="grid gap-4 sm:grid-cols-2">
          <h2 id="details-title" className="sr-only">
            Details
          </h2>
          <dl className="grid grid-cols-[8rem_1fr] gap-y-2 text-sm">
            <dt className="text-fg-muted">Mobile</dt>
            <dd className="font-mono text-xs leading-5">{contact.phone ?? '—'}</dd>
            <dt className="text-fg-muted">Email</dt>
            <dd>{contact.email ?? '—'}</dd>
            <dt className="text-fg-muted">Birthday</dt>
            <dd>
              <BirthdayField
                value={
                  typeof contact.attributes.birthday === 'string'
                    ? contact.attributes.birthday
                    : null
                }
                canEdit={can(membership.role, 'contacts.import')}
                action={setBirthdayAction.bind(null, slug, contact.id)}
              />
            </dd>
            <dt className="text-fg-muted">Tags</dt>
            <dd className="flex flex-wrap gap-1">
              {contact.tags.length
                ? contact.tags.map((t) => (
                    <span key={t} className="rounded-full bg-surface-2 px-2 text-xs leading-5">
                      {t}
                    </span>
                  ))
                : '—'}
            </dd>
          </dl>
          <dl className="grid grid-cols-[8rem_1fr] gap-y-2 text-sm">
            <dt className="text-fg-muted">Orders</dt>
            <dd>{contact.totalOrders}</dd>
            <dt className="text-fg-muted">Spent</dt>
            <dd>₹{Number(contact.totalSpent).toLocaleString('en-IN')}</dd>
            {loyalty ? (
              <>
                <dt className="text-fg-muted">Loyalty</dt>
                <dd data-testid="contact-loyalty">
                  {loyalty.points != null
                    ? `${formatPoints(loyalty.points)} ${loyalty.pointsName ?? 'points'}`
                    : 'Points not known yet'}
                  {loyalty.tier ? (
                    <span className="ml-2 rounded-full bg-surface-2 px-2 text-xs leading-5">
                      {loyalty.tier}
                    </span>
                  ) : null}
                  {loyalty.referralLink ? (
                    <a
                      href={loyalty.referralLink}
                      className="block text-xs text-primary hover:underline"
                      rel="noreferrer noopener"
                      target="_blank"
                    >
                      Referral link{loyalty.referralCode ? ` (${loyalty.referralCode})` : ''}
                    </a>
                  ) : null}
                  <span className="block text-xs text-fg-subtle">
                    From Nector · {dateFmt.format(loyalty.updatedAt)}
                  </span>
                </dd>
              </>
            ) : null}
            <dt className="text-fg-muted">Added</dt>
            <dd>
              {dateFmt.format(contact.createdAt)}
              {contact.source ? <span className="text-fg-muted"> · {contact.source}</span> : null}
            </dd>
          </dl>
        </section>

        {prediction ? (
          <section
            aria-labelledby="predictions-title"
            data-testid="contact-predictions"
            className="rounded-lg border border-border bg-surface p-4"
          >
            <div className="flex flex-wrap items-baseline gap-2">
              <h2 id="predictions-title" className="flex-1 text-h3 font-semibold">
                Predictions
              </h2>
              <span className="text-xs text-fg-subtle">
                Worked out {timeAgo(prediction.predictedAt.toISOString())}
              </span>
            </div>
            <dl className="mt-3 grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-5">
              <div>
                <dt className="text-fg-muted">Predicted value, next 12 months</dt>
                <dd className="mt-1 text-h3 font-semibold tabular-nums">
                  {inr.format(prediction.predictedValue)}
                </dd>
              </div>
              <div className="lg:col-span-2">
                <dt className="text-fg-muted">Churn risk</dt>
                <dd className="mt-1">
                  <span
                    className={`rounded-full px-2 text-xs leading-5 font-medium ${RISK_BADGE[prediction.churnRisk]}`}
                  >
                    {CHURN_RISK_INFO[prediction.churnRisk].label}
                  </span>
                  <span className="mt-1 block text-xs text-fg-muted">
                    {CHURN_RISK_INFO[prediction.churnRisk].hint}
                  </span>
                </dd>
              </div>
              <div>
                <dt className="text-fg-muted">Chance still a customer</dt>
                <dd className="mt-1 font-semibold tabular-nums">
                  {Math.round(prediction.pAlive * 100)}%
                </dd>
              </div>
              <div>
                <dt className="text-fg-muted">Expected orders, next 90 days</dt>
                <dd className="mt-1 font-semibold tabular-nums">
                  {prediction.expectedOrders90d.toLocaleString('en-IN', {
                    maximumFractionDigits: 1,
                  })}
                </dd>
              </div>
              <div className="sm:col-span-2 lg:col-span-5">
                <dt className="text-fg-muted">Next order predicted</dt>
                <dd className="mt-1">
                  {prediction.nextOrderOn ? formatDay(prediction.nextOrderOn) : 'Not expected soon'}
                </dd>
              </div>
            </dl>
          </section>
        ) : null}

        {engagement ? (
          <section
            aria-labelledby="engagement-title"
            data-testid="contact-engagement"
            className="rounded-lg border border-border bg-surface p-4"
          >
            <div className="flex flex-wrap items-baseline gap-2">
              <h2 id="engagement-title" className="flex-1 text-h3 font-semibold">
                Best time and block risk
              </h2>
              {engagement.scoredAt ? (
                <span className="text-xs text-fg-subtle">
                  Worked out {timeAgo(engagement.scoredAt.toISOString())}
                </span>
              ) : null}
            </div>
            <dl className="mt-3 grid gap-4 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-fg-muted">Best time to message (India time)</dt>
                <dd className="mt-1 font-semibold">
                  {hourLabel(engagement.bestHour ?? engagement.brandBestHour)}
                </dd>
                <dd className="text-xs text-fg-muted">
                  {engagement.source === 'contact'
                    ? `From ${engagement.events} reads, taps and replies in the last 90 days.`
                    : 'Not enough history yet, so your store’s best hour is used.'}
                </dd>
              </div>
              <div>
                <dt className="text-fg-muted">Chance they block or opt out</dt>
                {engagement.blockRisk ? (
                  <>
                    <dd className="mt-1">
                      <span
                        className={`rounded-full px-2 text-xs leading-5 font-medium ${RISK_BADGE[engagement.blockRisk.level]}`}
                      >
                        {engagement.blockRisk.label} ·{' '}
                        {Math.round(engagement.blockRisk.score * 100)}%
                      </span>
                      <span className="mt-1 block text-xs text-fg-muted">
                        {engagement.blockRisk.hint}
                      </span>
                    </dd>
                    {engagement.blockRisk.factors.length ? (
                      <dd className="mt-2">
                        <ul className="space-y-0.5 text-xs">
                          {engagement.blockRisk.factors.map((f) => (
                            <li key={f.key}>
                              <span aria-hidden>{f.weight > 0 ? '▲' : '▼'}</span>{' '}
                              <span className="sr-only">
                                {f.weight > 0 ? 'Raises risk:' : 'Lowers risk:'}
                              </span>
                              {f.label}
                            </li>
                          ))}
                        </ul>
                      </dd>
                    ) : null}
                  </>
                ) : (
                  <dd className="mt-1 text-fg-muted">Low (no marketing history yet)</dd>
                )}
              </div>
            </dl>
          </section>
        ) : null}

        <section aria-labelledby="consent-title">
          <div className="flex items-center gap-3">
            <h2 id="consent-title" className="flex-1 text-h3 font-semibold">
              Consent
            </h2>
            {canExport ? (
              <a
                href={`/w/${slug}/audience/${contact.id}/export`}
                className="inline-flex min-h-9 items-center gap-1 rounded-md px-3 text-sm font-medium text-primary hover:bg-surface-2"
              >
                <Download aria-hidden className="size-4" /> Export record
              </a>
            ) : null}
          </div>
          <p className="mt-1 text-sm text-fg-muted">
            We only send marketing to people who opted in. An opt-out always wins and stops sending
            right away.
          </p>
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            {byChannel.map(({ ch, cells }) => (
              <div key={ch} className="rounded-lg border border-border bg-surface p-4">
                <h3 className="font-semibold">{CHANNEL_LABEL[ch]}</h3>
                <ul className="mt-2 divide-y divide-border">
                  {cells.map((c) => {
                    const label = `${CHANNEL_LABEL[ch]} ${PURPOSE_LABEL[c.purpose]!.toLowerCase()}`;
                    return (
                      <li key={c.purpose} className="py-3">
                        <div className="flex items-center gap-2">
                          <span className="flex-1 text-sm font-medium">
                            {PURPOSE_LABEL[c.purpose]}
                          </span>
                          <ConsentBadge state={c.state} prefix={label} />
                        </div>
                        <p className="mt-0.5 text-xs text-fg-muted">
                          {c.since
                            ? `${SOURCE_LABEL[c.source ?? ''] ?? c.source} · ${dateFmt.format(c.since)}`
                            : PURPOSE_HINT[c.purpose]}
                        </p>
                        {c.purpose !== 'service' ? (
                          <ConsentChangeForm
                            action={action}
                            channel={ch}
                            purpose={c.purpose}
                            label={label}
                            canGrant={canGrant}
                            canWithdraw={canWithdraw}
                            current={c.state}
                          />
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        </section>

        {orders.length ? (
          <section aria-labelledby="orders-title">
            <h2 id="orders-title" className="text-h3 font-semibold">
              Orders
            </h2>
            <ul className="mt-3 divide-y divide-border text-sm">
              {orders.map((o) => (
                <li key={o.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                  <span className="font-medium">{o.orderNumber ?? 'Order'}</span>
                  <span className="text-fg-muted">{timeFmt.format(o.placedAt)}</span>
                  <span className="tabular-nums">
                    {new Intl.NumberFormat('en-IN', {
                      style: 'currency',
                      currency: o.currency,
                    }).format(Number(o.total))}
                  </span>
                  <span className="text-fg-muted">
                    {o.paymentMethod === 'cod'
                      ? 'Cash on delivery'
                      : o.paymentMethod === 'prepaid'
                        ? 'Paid online'
                        : ''}
                  </span>
                  {o.cancelled ? <span className="text-danger">Cancelled</span> : null}
                  {o.test ? <span className="text-fg-muted">Test order</span> : null}
                  {o.attributedCampaign ? (
                    <span className="text-fg-muted">After campaign “{o.attributedCampaign}”</span>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {recPreview ? (
          <section aria-labelledby="recs-title" className="space-y-3">
            <h2 id="recs-title" className="text-h3 font-semibold">
              Recommended products
            </h2>
            <form method="get" className="flex flex-wrap items-center gap-2 text-sm">
              <label htmlFor="recs-strategy" className="text-fg-muted">
                Pick by
              </label>
              <select
                id="recs-strategy"
                name="recs"
                defaultValue={recStrategy}
                className="min-h-9 rounded-md border border-border-input bg-bg px-2"
              >
                {REC_STRATEGIES.map((s) => (
                  <option key={s} value={s}>
                    {REC_STRATEGY_LABELS[s]}
                  </option>
                ))}
              </select>
              <button type="submit" className="text-primary hover:underline">
                Show
              </button>
            </form>
            {recPreview.items.length ? (
              <ul className="grid gap-3 sm:grid-cols-3" data-testid="rec-preview">
                {recPreview.items.map((r) => (
                  <li key={r.id} className="rounded-lg border border-border bg-surface p-3 text-sm">
                    {r.imageUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={r.imageUrl}
                        alt=""
                        className="mb-2 aspect-square w-full rounded object-cover"
                      />
                    ) : null}
                    <span className="block font-medium">{r.title}</span>
                    <span className="block text-xs text-fg-muted">
                      {r.price != null ? `₹${r.price.toLocaleString('en-IN')} · ` : ''}
                      {r.source === 'bought_together'
                        ? 'Often bought together'
                        : r.source === 'browsed'
                          ? 'Looked at recently'
                          : r.source === 'top_in_category'
                            ? 'Top in category'
                            : 'Bestseller'}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-fg-muted">
                Nothing to recommend yet (no in-stock products they have not bought).
              </p>
            )}
            <p className="text-xs text-fg-muted">
              {recPreview.pairs
                ? `${recPreview.pairs.toLocaleString('en-IN')} bought-together pairs found in your orders.`
                : 'Bought-together pairs are worked out every night once there are enough orders.'}
            </p>
          </section>
        ) : null}

        {formAnswers.length ? (
          <section aria-labelledby="forms-title">
            <h2 id="forms-title" className="text-h3 font-semibold">
              Form answers
            </h2>
            <ul className="mt-3 grid gap-3 sm:grid-cols-2" data-testid="contact-form-answers">
              {formAnswers.map((r, i) => (
                <li key={i} className="rounded-lg border border-border bg-surface p-4 text-sm">
                  <p className="flex flex-wrap items-baseline justify-between gap-2">
                    <Link
                      href={`/w/${slug}/templates/forms/${r.formId}`}
                      className="font-semibold text-primary underline"
                    >
                      {r.formName}
                    </Link>
                    <span className="text-xs text-fg-muted">{formDate.format(r.submittedAt)}</span>
                  </p>
                  {r.answers.length ? (
                    <dl className="mt-2 space-y-1">
                      {r.answers.map((a) => (
                        <div key={a.key} className="flex gap-2">
                          <dt className="shrink-0 text-fg-muted">{a.label}:</dt>
                          <dd className="break-words">{a.text}</dd>
                        </div>
                      ))}
                    </dl>
                  ) : (
                    <p className="mt-2 text-fg-muted">Answers erased.</p>
                  )}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <section aria-labelledby="activity-title" id="activity">
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex-1">
              <h2 id="activity-title" className="text-h3 font-semibold">
                Activity
              </h2>
              <p className="text-sm text-fg-muted">
                {listView
                  ? 'Messages, replies, journeys and orders, newest first. Times are IST.'
                  : 'The WhatsApp chat as the customer saw it, with journeys and orders in between.'}
              </p>
            </div>
            <div
              role="tablist"
              aria-label="Activity view"
              className="inline-flex rounded-full bg-surface-2 p-1 text-sm"
            >
              <Link
                role="tab"
                aria-selected={!listView}
                href={`/w/${slug}/audience/${contact.id}#activity`}
                className={`rounded-full px-3 py-1 ${!listView ? 'bg-bg font-medium shadow-sm' : 'text-fg-muted'}`}
              >
                Chat
              </Link>
              <Link
                role="tab"
                aria-selected={listView}
                href={`/w/${slug}/audience/${contact.id}?view=list#activity`}
                className={`rounded-full px-3 py-1 ${listView ? 'bg-bg font-medium shadow-sm' : 'text-fg-muted'}`}
              >
                Timeline
              </Link>
            </div>
          </div>
          {listView ? (
            <>
              <ContactTimeline
                items={timeline.items}
                slug={slug}
                olderHref={
                  timeline.nextBefore
                    ? `/w/${slug}/audience/${contact.id}?before=${encodeURIComponent(timeline.nextBefore)}#activity`
                    : null
                }
                newestHref={before ? `/w/${slug}/audience/${contact.id}#activity` : null}
              />
            </>
          ) : (
            <div className="mt-3 overflow-hidden rounded-xl border border-border shadow-sm">
              <WaHeader
                name={name}
                sub={contact.phone ?? undefined}
                right={
                  can(membership.role, 'timeline.read') ? (
                    <Link
                      href={`/w/${slug}/inbox?c=${contact.id}`}
                      className="rounded-full bg-white/15 px-3 py-1.5 text-sm hover:bg-white/25"
                    >
                      Open in inbox
                    </Link>
                  ) : null
                }
              />
              <div className="wa-wall max-h-[560px] overflow-y-auto">
                <WaConversation
                  mediaBase={`/w/${slug}/media`}
                  items={timeline.items}
                  empty={<WaNote>No messages with this customer yet.</WaNote>}
                />
              </div>
              {timeline.nextBefore ? (
                <p className="bg-wa-panel px-4 py-2 text-center text-xs text-wa-meta">
                  Showing the latest 40 events.{' '}
                  <Link
                    href={`/w/${slug}/audience/${contact.id}?view=list#activity`}
                    className="text-primary hover:underline"
                  >
                    See all in the timeline
                  </Link>
                </p>
              ) : null}
            </div>
          )}
        </section>

        <ImportedHistory slug={slug} total={imported.total} messages={imported.messages} />

        <section aria-labelledby="history-title">
          <h2 id="history-title" className="text-h3 font-semibold">
            Consent history
          </h2>
          {contact.history.length === 0 ? (
            <p className="mt-2 text-sm text-fg-muted">No consent recorded yet.</p>
          ) : (
            <ol className="mt-3 divide-y divide-border text-sm">
              {contact.history.map((h, i) => (
                <li key={i} className="py-2">
                  <p>
                    <span className="font-medium">
                      {h.action === 'grant'
                        ? 'Opted in to'
                        : h.action === 'withdraw'
                          ? 'Opted out of'
                          : 'Reconfirmed'}{' '}
                      {CHANNEL_LABEL[h.channel] ?? h.channel}{' '}
                      {PURPOSE_LABEL[h.purpose]?.toLowerCase() ?? h.purpose}
                    </span>
                    <span className="text-fg-muted">
                      {' '}
                      · {SOURCE_LABEL[h.source] ?? h.source} · {h.actor} ·{' '}
                      {timeFmt.format(h.occurredAt)}
                    </span>
                  </p>
                  {h.note ? <p className="mt-0.5 text-fg-muted">“{h.note}”</p> : null}
                </li>
              ))}
            </ol>
          )}
          <p className="mt-2 text-xs text-fg-subtle">History cannot be edited or deleted.</p>
        </section>

        {canExportAll ? (
          <section
            aria-labelledby="access-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="access-title" className="text-h3 font-semibold">
              Copy of their data
            </h2>
            <p className="mt-1 text-sm text-fg-muted">
              When a customer asks what you hold about them. The readable copy covers their details,
              consent history with the notice they were shown, messages sent and received, orders,
              checkouts, journeys and lists, and can be sent to them or printed. Each download is
              recorded in the audit log.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <a
                href={`/w/${slug}/audience/${contact.id}/data`}
                className="inline-flex min-h-11 items-center gap-2 rounded-md border border-border-input px-4 font-medium hover:bg-surface-2"
              >
                <Download aria-hidden className="size-4" /> Readable copy
              </a>
              <a
                href={`/w/${slug}/audience/${contact.id}/data?format=json`}
                className="inline-flex min-h-11 items-center gap-2 rounded-md px-4 font-medium text-primary hover:bg-surface-2"
              >
                <Download aria-hidden className="size-4" /> JSON file
              </a>
            </div>
          </section>
        ) : null}

        {canErase ? (
          <section
            aria-labelledby="erase-title"
            className="rounded-lg border border-border bg-surface p-5"
          >
            <h2 id="erase-title" className="text-h3 font-semibold">
              Erase this contact
            </h2>
            <p className="mt-1 text-sm text-fg-muted">
              When a customer asks you to delete their data. Their name, phone, email, replies and
              message details are removed and they can’t be messaged offers again; order totals and
              consent history stay as anonymous records. An owner or admin approves the request.
            </p>
            <div className="mt-3">
              {openErasure ? (
                <p role="status" className="rounded-md bg-warning-bg p-3 text-sm">
                  Erasure requested{openErasure.requestedBy ? ` by ${openErasure.requestedBy}` : ''}
                  , waiting for approval (due {timeFmt.format(openErasure.dueAt)}).{' '}
                  <Link
                    href={`/w/${slug}/settings/compliance#erasure-title`}
                    className="text-primary hover:underline"
                  >
                    See the request
                  </Link>
                </p>
              ) : (
                <RequestErasureForm action={requestErasureAction.bind(null, slug, contact.id)} />
              )}
            </div>
          </section>
        ) : null}
      </main>
    </>
  );
}

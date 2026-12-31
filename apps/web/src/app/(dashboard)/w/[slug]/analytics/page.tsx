import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can } from '@nudgely/core';
import {
  DELIVERY_GROUPS,
  REPORT_GROUPS,
  REPORT_RANGES,
  adsReport,
  benchmarkView,
  teamInboxReport,
  attributionReport,
  creditedOrders,
  deliveryReport,
  type DeliveryGroup,
  type DeliveryReport,
  type ReasonRow,
  type ReportGroup,
  type ReportRow,
} from '@nudgely/db';
import { AdsReportView } from '@/components/ads-report';
import { BenchmarksView } from '@/components/benchmarks-view';
import { TeamReportView } from '@/components/team-report';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Analytics' };
export const dynamic = 'force-dynamic';

const inr = (n: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: n >= 1000 ? 0 : 2,
  }).format(n);
const num = (n: number) => new Intl.NumberFormat('en-IN').format(n);
const pct = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 1000) / 10}%` : '—');
const timeFmt = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Kolkata',
});
const GROUP_LABEL: Record<ReportGroup, string> = {
  source: 'Campaign or journey',
  template: 'Template',
  channel: 'Channel',
};
const DELIVERY_GROUP_LABEL: Record<DeliveryGroup, string> = {
  template: 'Template',
  source: 'Campaign or journey',
  channel: 'Channel',
  purpose: 'Message type',
};
const tabCls = (on: boolean) =>
  `inline-flex min-h-9 items-center rounded-md px-3 text-sm ${
    on ? 'bg-primary text-primary-fg' : 'border border-border-input hover:bg-surface-2'
  }`;
const KIND_LABEL: Record<ReportRow['kind'], string> = {
  campaign: 'Campaign',
  journey: 'Journey',
  template: 'Template',
  channel: '',
};

function since(minutes: number): string {
  if (minutes < 1) return 'Under a minute';
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h`;
  return `${Math.round(minutes / 1440)} days`;
}

// Doc 09 §12.2 N2 (attribution) with the §12.1 honesty rules: every revenue figure names the
// rule that produced it, and the page says how fresh it is.
export default async function AnalyticsPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ days?: string; group?: string; row?: string; view?: string }>;
}) {
  const { slug } = await params;
  const sp = await searchParams;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'analytics.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const W = `/w/${slug}`;
  if (sp.view === 'delivery') {
    const d = await deliveryReport(appPool(), actor, { days: sp.days, group: sp.group });
    return <DeliveryView report={d} base={`${W}/analytics`} />;
  }
  if (sp.view === 'team') {
    const days = REPORT_RANGES.find((d) => String(d) === sp.days) ?? 30;
    const team = await teamInboxReport(appPool(), actor, { days });
    return (
      <>
        <TopBar title="Analytics" />
        <main className="space-y-6 p-4 lg:p-6">
          <ViewTabs current="team" base={`${W}/analytics`} days={days} />
          <TeamReportView
            report={team}
            slug={slug}
            ranges={REPORT_RANGES}
            rangeHref={(d) => `${W}/analytics?view=team&days=${d}`}
            tabCls={tabCls}
          />
        </main>
      </>
    );
  }
  if (sp.view === 'peers') {
    // H4: "You vs similar brands" (k-anonymous Indian benchmarks).
    const bm = await benchmarkView(appPool(), actor);
    return (
      <>
        <TopBar title="Analytics" />
        <main className="space-y-6 p-4 lg:p-6">
          <ViewTabs current="peers" base={`${W}/analytics`} days={30} />
          <BenchmarksView view={bm} slug={slug} />
        </main>
      </>
    );
  }
  if (sp.view === 'ads') {
    const days = REPORT_RANGES.find((d) => String(d) === sp.days) ?? 30;
    const ads = await adsReport(appPool(), actor, { days });
    return (
      <>
        <TopBar title="Analytics" />
        <main className="space-y-6 p-4 lg:p-6">
          <ViewTabs current="ads" base={`${W}/analytics`} days={days} />
          <AdsReportView
            report={ads}
            slug={slug}
            canManage={can(membership.role, 'channels.manage')}
            ranges={REPORT_RANGES}
            rangeHref={(d) => `${W}/analytics?view=ads&days=${d}`}
            tabCls={tabCls}
          />
        </main>
      </>
    );
  }
  const report = await attributionReport(appPool(), actor, { days: sp.days, group: sp.group });
  const drill = sp.row
    ? await creditedOrders(appPool(), actor, { days: report.days, key: sp.row })
    : null;
  const href = (o: { days?: number; group?: string; row?: string | null }) => {
    const q = new URLSearchParams({
      days: String(o.days ?? report.days),
      group: o.group ?? report.group,
    });
    if (o.row) q.set('row', o.row);
    return `${W}/analytics?${q.toString()}`;
  };
  const rule = `Attributed · last click · ${report.rule.clickWindowDays}-day window · ${
    report.rule.revenueMeasure === 'subtotal' ? 'products after discounts' : 'order total'
  }`;
  const t = report.totals;
  const unattributed =
    report.store.revenue > 0 ? Math.max(0, 1 - t.revenue / report.store.revenue) : null;

  return (
    <>
      <TopBar title="Analytics" />
      <main className="space-y-6 p-4 lg:p-6">
        <ViewTabs current="revenue" base={`${W}/analytics`} days={report.days} />
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
          <nav aria-label="Date range" className="flex gap-2">
            {REPORT_RANGES.map((d) => (
              <Link
                key={d}
                href={href({ days: d })}
                aria-current={d === report.days ? 'page' : undefined}
                className={tabCls(d === report.days)}
              >
                Last {d} days
              </Link>
            ))}
          </nav>
          <p className="text-sm text-fg-muted">
            Live data, as of {timeFmt.format(report.generatedAt)} IST.{' '}
            <Link href={`${W}/settings/attribution`} className="text-primary hover:underline">
              Attribution rules
            </Link>
          </p>
        </div>

        {report.rule.recomputePending ? (
          <p role="status" className="rounded-md bg-warning-bg p-3 text-sm">
            The attribution rules changed recently: {num(report.rule.recomputePending)} orders are
            still being recalculated, so revenue below is not final yet.
          </p>
        ) : null}

        <section aria-labelledby="kpi-title">
          <h2 id="kpi-title" className="sr-only">
            Totals
          </h2>
          <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-lg border border-border bg-surface p-4">
              <dt className="text-sm text-fg-muted">Attributed revenue</dt>
              <dd className="mt-1 text-2xl font-semibold">{inr(t.revenue)}</dd>
              <dd className="mt-1 text-xs text-fg-muted">{rule}</dd>
            </div>
            <div className="rounded-lg border border-border bg-surface p-4">
              <dt className="text-sm text-fg-muted">Attributed orders</dt>
              <dd className="mt-1 text-2xl font-semibold">{num(t.orders)}</dd>
              <dd className="mt-1 text-xs text-fg-muted">
                of {num(report.store.orders)} online orders in this period
              </dd>
            </div>
            <div className="rounded-lg border border-border bg-surface p-4">
              <dt className="text-sm text-fg-muted">Not credited to messages</dt>
              <dd className="mt-1 text-2xl font-semibold">
                {unattributed === null ? '—' : `${Math.round(unattributed * 1000) / 10}%`}
              </dd>
              <dd className="mt-1 text-xs text-fg-muted">
                of store revenue ({inr(report.store.revenue)}); test and cancelled orders left out
              </dd>
            </div>
            <div className="rounded-lg border border-border bg-surface p-4">
              <dt className="text-sm text-fg-muted">Marketing messages sent</dt>
              <dd className="mt-1 text-2xl font-semibold">{num(t.sent)}</dd>
              <dd className="mt-1 text-xs text-fg-muted">
                {num(t.clicked)} clicked ({pct(t.clicked, t.delivered)} of delivered)
              </dd>
            </div>
          </dl>
        </section>

        <section aria-labelledby="table-title" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 id="table-title" className="font-semibold">
              Revenue by {GROUP_LABEL[report.group].toLowerCase()}
            </h2>
            <nav aria-label="Group by" className="flex gap-2">
              {REPORT_GROUPS.map((g) => (
                <Link
                  key={g}
                  href={href({ group: g })}
                  aria-current={g === report.group ? 'page' : undefined}
                  className={tabCls(g === report.group)}
                >
                  {GROUP_LABEL[g]}
                </Link>
              ))}
            </nav>
          </div>
          {report.rows.length ? (
            <div className="overflow-x-auto rounded-lg border border-border bg-surface">
              <table className="w-full text-left text-sm">
                <caption className="sr-only">
                  Marketing messages sent in the last {report.days} days and the orders credited to
                  them. {rule}.
                </caption>
                <thead className="border-b border-border text-fg-muted">
                  <tr>
                    <th scope="col" className="px-4 py-2 font-medium">
                      {GROUP_LABEL[report.group]}
                    </th>
                    {[
                      'Sent',
                      'Delivered',
                      'Clicked',
                      'Orders',
                      'Revenue',
                      'Revenue per message',
                    ].map((h) => (
                      <th key={h} scope="col" className="px-4 py-2 text-right font-medium">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {report.rows.map((r) => (
                    <tr key={r.key} className={sp.row === r.key ? 'bg-surface-2' : undefined}>
                      <th scope="row" className="px-4 py-2 font-normal">
                        {r.orders ? (
                          <Link
                            href={`${href({ row: r.key })}#orders`}
                            className="text-primary hover:underline"
                          >
                            {r.name}
                          </Link>
                        ) : (
                          r.name
                        )}
                        {KIND_LABEL[r.kind] ? (
                          <span className="ml-2 text-xs text-fg-muted">{KIND_LABEL[r.kind]}</span>
                        ) : null}
                      </th>
                      <td className="px-4 py-2 text-right tabular-nums">{num(r.sent)}</td>
                      <td className="px-4 py-2 text-right tabular-nums">{num(r.delivered)}</td>
                      <td className="px-4 py-2 text-right tabular-nums">
                        {num(r.clicked)}
                        <span className="ml-1 text-xs text-fg-muted">
                          {pct(r.clicked, r.delivered)}
                        </span>
                      </td>
                      <td className="px-4 py-2 text-right tabular-nums">{num(r.orders)}</td>
                      <td className="px-4 py-2 text-right tabular-nums">{inr(r.revenue)}</td>
                      <td className="px-4 py-2 text-right tabular-nums">
                        {r.sent ? inr(r.revenue / r.sent) : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="border-t border-border font-medium">
                  <tr>
                    <th scope="row" className="px-4 py-2">
                      Total
                    </th>
                    <td className="px-4 py-2 text-right tabular-nums">{num(t.sent)}</td>
                    <td className="px-4 py-2 text-right tabular-nums">{num(t.delivered)}</td>
                    <td className="px-4 py-2 text-right tabular-nums">{num(t.clicked)}</td>
                    <td className="px-4 py-2 text-right tabular-nums">{num(t.orders)}</td>
                    <td className="px-4 py-2 text-right tabular-nums">{inr(t.revenue)}</td>
                    <td className="px-4 py-2 text-right tabular-nums">
                      {t.sent ? inr(t.revenue / t.sent) : '—'}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          ) : (
            <p className="rounded-lg border border-border bg-surface p-5 text-sm text-fg-muted">
              Reports fill in after your first marketing messages are sent.
            </p>
          )}
          <ul className="list-disc space-y-1 pl-5 text-xs text-fg-muted">
            <li>
              Messages count by when they were sent; orders by when they were placed. An order goes
              to the marketing message the buyer last clicked within the window, so it can belong to
              a message sent just before this period.
            </li>
            <li>
              Order updates, COD confirmations and other non-marketing messages are left out: they
              never get credit. Delivered and read are lower bounds (people can turn read receipts
              off).
            </li>
            <li>Last-click attribution shows what came before an order, not what caused it.</li>
          </ul>
        </section>

        {sp.row ? (
          <section
            id="orders"
            aria-labelledby="orders-title"
            className="space-y-3 rounded-lg border border-border bg-surface p-5"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 id="orders-title" className="font-semibold">
                {drill ? `Orders credited to ${drill.name}` : 'Orders'}
              </h2>
              <Link href={href({})} className="text-sm text-primary hover:underline">
                Close
              </Link>
            </div>
            {drill?.orders.length ? (
              <table className="w-full text-left text-sm">
                <thead className="text-fg-muted">
                  <tr>
                    <th scope="col" className="py-2 pr-4 font-medium">
                      Order
                    </th>
                    <th scope="col" className="py-2 pr-4 font-medium">
                      Buyer
                    </th>
                    <th scope="col" className="py-2 pr-4 font-medium">
                      Clicked
                    </th>
                    <th scope="col" className="py-2 pr-4 font-medium">
                      Matched by
                    </th>
                    <th scope="col" className="py-2 text-right font-medium">
                      Revenue
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {drill.orders.map((o) => (
                    <tr key={o.orderId}>
                      <td className="py-2 pr-4">
                        {o.orderNumber ?? 'Order'}
                        <span className="block text-xs text-fg-muted">
                          {timeFmt.format(o.placedAt)}
                        </span>
                      </td>
                      <td className="py-2 pr-4">
                        {o.contactId ? (
                          <Link
                            href={`${W}/audience/${o.contactId}`}
                            className="text-primary hover:underline"
                          >
                            {o.contact}
                          </Link>
                        ) : (
                          o.contact
                        )}
                      </td>
                      <td className="py-2 pr-4">
                        {o.source}
                        {o.template ? ` · ${o.template}` : ''}
                        <span className="block text-xs text-fg-muted">
                          {since(o.minutesToOrder)} before the order
                        </span>
                      </td>
                      <td className="py-2 pr-4">
                        {o.matchMethod === 'click_token'
                          ? 'Link in the order'
                          : o.matchMethod === 'identity_window'
                            ? "Buyer's last click"
                            : '—'}
                      </td>
                      <td className="py-2 text-right tabular-nums">{inr(o.revenue)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="text-sm text-fg-muted">No credited orders in this period.</p>
            )}
            <p className="text-xs text-fg-muted">
              Newest 100. “Link in the order” means the order's landing page carried the message's
              click code; “Buyer's last click” means the buyer was a known contact whose latest
              click came from this message.
            </p>
          </section>
        ) : null}
      </main>
    </>
  );
}

function ViewTabs({
  current,
  base,
  days,
}: {
  current: 'revenue' | 'delivery' | 'ads' | 'team' | 'peers';
  base: string;
  days: number;
}) {
  const views = [
    { id: 'revenue', label: 'Revenue', href: `${base}?days=${days}` },
    { id: 'delivery', label: 'Delivery and failures', href: `${base}?view=delivery&days=${days}` },
    { id: 'ads', label: 'WhatsApp ads', href: `${base}?view=ads&days=${days}` },
    { id: 'team', label: 'Team inbox', href: `${base}?view=team&days=${days}` },
    { id: 'lift', label: 'Lift (holdout)', href: `${base}/lift` },
    { id: 'peers', label: 'You vs similar brands', href: `${base}?view=peers` },
  ] as const;
  return (
    <nav aria-label="Report" className="flex gap-1 border-b border-border">
      {views.map((v) => (
        <Link
          key={v.id}
          href={v.href}
          aria-current={v.id === current ? 'page' : undefined}
          className={`-mb-px inline-flex min-h-10 items-center border-b-2 px-3 text-sm ${
            v.id === current
              ? 'border-primary font-medium'
              : 'border-transparent text-fg-muted hover:text-fg'
          }`}
        >
          {v.label}
        </Link>
      ))}
    </nav>
  );
}

function ReasonTable({ title, rows, empty }: { title: string; rows: ReasonRow[]; empty: string }) {
  const id = title.toLowerCase().replace(/[^a-z]+/g, '-');
  return (
    <section aria-labelledby={id} className="space-y-3">
      <h2 id={id} className="font-semibold">
        {title}
      </h2>
      {rows.length ? (
        <div className="overflow-x-auto rounded-lg border border-border bg-surface">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-border text-fg-muted">
              <tr>
                <th scope="col" className="px-4 py-2 font-medium">
                  Reason
                </th>
                <th scope="col" className="px-4 py-2 text-right font-medium">
                  Messages
                </th>
                <th scope="col" className="px-4 py-2 font-medium">
                  What to do
                </th>
                <th scope="col" className="px-4 py-2 font-medium">
                  Mostly in
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((r) => (
                <tr key={r.code} className="align-top">
                  <th scope="row" className="px-4 py-2 font-normal">
                    {r.label}
                    <span className="block font-mono text-xs text-fg-muted">{r.code}</span>
                  </th>
                  <td className="px-4 py-2 text-right tabular-nums">{num(r.count)}</td>
                  <td className="max-w-md px-4 py-2 text-fg-muted">{r.fix || '—'}</td>
                  <td className="px-4 py-2 text-fg-muted">
                    {r.top.map((x) => `${x.name} (${num(x.count)})`).join(', ')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="rounded-lg border border-border bg-surface p-5 text-sm text-fg-muted">
          {empty}
        </p>
      )}
    </section>
  );
}

// Doc 09 §12.2 N3: the funnel for every message, then failures and skips with what to do.
function DeliveryView({ report, base }: { report: DeliveryReport; base: string }) {
  const href = (o: { days?: number; group?: string }) =>
    `${base}?${new URLSearchParams({
      view: 'delivery',
      days: String(o.days ?? report.days),
      group: o.group ?? report.group,
    }).toString()}`;
  const t = report.totals;
  const skipped = report.skips.reduce((a, x) => a + x.count, 0);
  const tiles = [
    {
      label: 'Sent',
      value: num(t.sent),
      note: t.pending ? `${num(t.pending)} still sending` : 'Accepted by WhatsApp',
    },
    {
      label: 'Delivered',
      value: pct(t.delivered, t.sent),
      note: `${num(t.delivered)} of ${num(t.sent)} sent`,
    },
    { label: 'Read', value: pct(t.read, t.delivered), note: `${num(t.read)} of delivered` },
    {
      label: 'Clicked',
      value: pct(t.clicked, t.delivered),
      note: `${num(t.clicked)} of delivered`,
    },
    { label: 'Failed', value: num(t.failed), note: 'Did not arrive; see below' },
    { label: 'Not sent', value: num(skipped), note: 'Held back by a rule; see below' },
  ];
  return (
    <>
      <TopBar title="Analytics" />
      <main className="space-y-6 p-4 lg:p-6">
        <ViewTabs current="delivery" base={base} days={report.days} />
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
          <nav aria-label="Date range" className="flex gap-2">
            {REPORT_RANGES.map((d) => (
              <Link
                key={d}
                href={href({ days: d })}
                aria-current={d === report.days ? 'page' : undefined}
                className={tabCls(d === report.days)}
              >
                Last {d} days
              </Link>
            ))}
          </nav>
          <p className="text-sm text-fg-muted">
            Live data, as of {timeFmt.format(report.generatedAt)} IST. All message types.
          </p>
        </div>

        <section aria-labelledby="dkpi-title">
          <h2 id="dkpi-title" className="sr-only">
            Totals
          </h2>
          <dl className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
            {tiles.map((x) => (
              <div key={x.label} className="rounded-lg border border-border bg-surface p-4">
                <dt className="text-sm text-fg-muted">{x.label}</dt>
                <dd className="mt-1 text-2xl font-semibold tabular-nums">{x.value}</dd>
                <dd className="mt-1 text-xs text-fg-muted">{x.note}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section aria-labelledby="funnel-title" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 id="funnel-title" className="font-semibold">
              Delivery by {DELIVERY_GROUP_LABEL[report.group].toLowerCase()}
            </h2>
            <nav aria-label="Group by" className="flex gap-2">
              {DELIVERY_GROUPS.map((g) => (
                <Link
                  key={g}
                  href={href({ group: g })}
                  aria-current={g === report.group ? 'page' : undefined}
                  className={tabCls(g === report.group)}
                >
                  {DELIVERY_GROUP_LABEL[g]}
                </Link>
              ))}
            </nav>
          </div>
          {report.rows.length ? (
            <div className="overflow-x-auto rounded-lg border border-border bg-surface">
              <table className="w-full text-left text-sm">
                <caption className="sr-only">
                  Messages of the last {report.days} days from sent to clicked.
                </caption>
                <thead className="border-b border-border text-fg-muted">
                  <tr>
                    <th scope="col" className="px-4 py-2 font-medium">
                      {DELIVERY_GROUP_LABEL[report.group]}
                    </th>
                    {['Sent', 'Delivered', 'Read', 'Clicked', 'Failed'].map((h) => (
                      <th key={h} scope="col" className="px-4 py-2 text-right font-medium">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {[...report.rows, null].map((r) => {
                    const x = r ?? { key: 'total', name: 'Total', ...t };
                    return (
                      <tr
                        key={x.key}
                        className={r ? undefined : 'border-t border-border font-medium'}
                      >
                        <th scope="row" className={`px-4 py-2 ${r ? 'font-normal' : ''}`}>
                          {x.name}
                        </th>
                        <td className="px-4 py-2 text-right tabular-nums">{num(x.sent)}</td>
                        <td className="px-4 py-2 text-right tabular-nums">
                          {num(x.delivered)}
                          <span className="ml-1 text-xs text-fg-muted">
                            {pct(x.delivered, x.sent)}
                          </span>
                        </td>
                        <td className="px-4 py-2 text-right tabular-nums">
                          {num(x.read)}
                          <span className="ml-1 text-xs text-fg-muted">
                            {pct(x.read, x.delivered)}
                          </span>
                        </td>
                        <td className="px-4 py-2 text-right tabular-nums">
                          {num(x.clicked)}
                          <span className="ml-1 text-xs text-fg-muted">
                            {pct(x.clicked, x.delivered)}
                          </span>
                        </td>
                        <td className="px-4 py-2 text-right tabular-nums">{num(x.failed)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="rounded-lg border border-border bg-surface p-5 text-sm text-fg-muted">
              Nothing sent in this period yet.
            </p>
          )}
          <ul className="list-disc space-y-1 pl-5 text-xs text-fg-muted">
            <li>
              Delivered is a share of sent; read and clicked are shares of delivered. Read is a
              lower bound: people can turn read receipts off.
            </li>
            <li>
              Clicks count only messages with a tracked link, so templates without one show 0.
            </li>
          </ul>
        </section>

        <ReasonTable
          title="Why messages failed"
          rows={report.failures}
          empty="No failed messages in this period."
        />
        <ReasonTable
          title="Why messages were not sent"
          rows={report.skips}
          empty="Nothing was held back in this period."
        />
        <p className="text-xs text-fg-muted">
          Not sent means a rule stopped the message before it went out (consent, opt-outs, the
          message limit, quiet hours and so on), so it cost nothing. Failed means WhatsApp did not
          deliver a message we sent or tried to send.
        </p>
      </main>
    </>
  );
}

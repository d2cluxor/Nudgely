import Link from 'next/link';
import { ExternalLink, Megaphone } from 'lucide-react';
import { AD_ATTRIBUTION_DAYS } from '@nudgely/core';
import type { AdsReport } from '@nudgely/db';
import { setAdConversionsAction } from '@/app/channel-actions';
import { ActionButton } from '@/components/forms';

const inr = (n: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: n >= 1000 ? 0 : 2,
  }).format(n);
const num = (n: number) => new Intl.NumberFormat('en-IN').format(n);
const dateFmt = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' });

/** Analytics → Ads: chats, opt-ins and orders from Click-to-WhatsApp ads (BUILD-PLAN B2). */
export function AdsReportView({
  report,
  slug,
  canManage,
  ranges,
  rangeHref,
  tabCls,
}: {
  report: AdsReport;
  slug: string;
  canManage: boolean;
  ranges: readonly number[];
  rangeHref: (days: number) => string;
  tabCls: (on: boolean) => string;
}) {
  const t = report.totals;
  const tiles = [
    { label: 'Chats from ads', value: num(t.chats), note: 'Conversations started by an ad tap' },
    { label: 'New contacts', value: num(t.newContacts), note: 'First time we heard from them' },
    { label: 'Opted in', value: num(t.optIns), note: 'Agreed to WhatsApp offers' },
    {
      label: 'Orders',
      value: num(t.orders),
      note: `Within ${AD_ATTRIBUTION_DAYS} days of the chat`,
    },
    { label: 'Revenue', value: inr(t.revenue), note: 'Order totals, not cancelled' },
    {
      label: 'Sent to Meta',
      value: num(t.eventsSent),
      note: t.eventsFailed
        ? `${num(t.eventsFailed)} failed`
        : t.eventsPending
          ? `${num(t.eventsPending)} waiting`
          : 'Purchases and opt-ins',
    },
  ];
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <nav aria-label="Date range" className="flex gap-2">
          {ranges.map((d) => (
            <Link
              key={d}
              href={rangeHref(d)}
              aria-current={d === report.days ? 'page' : undefined}
              className={tabCls(d === report.days)}
            >
              Last {d} days
            </Link>
          ))}
        </nav>
        <p className="text-sm text-fg-muted">
          An order or opt-in counts for the latest ad chat in the {AD_ATTRIBUTION_DAYS} days before
          it.
        </p>
      </div>

      <section aria-labelledby="ads-kpi-title">
        <h2 id="ads-kpi-title" className="sr-only">
          Totals
        </h2>
        <dl className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6" data-testid="ads-totals">
          {tiles.map((x) => (
            <div key={x.label} className="rounded-lg border border-border bg-surface p-4">
              <dt className="text-sm text-fg-muted">{x.label}</dt>
              <dd className="mt-1 text-2xl font-semibold tabular-nums">{x.value}</dd>
              <dd className="mt-1 text-xs text-fg-muted">{x.note}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section aria-labelledby="ads-table-title" className="space-y-3">
        <h2 id="ads-table-title" className="font-semibold">
          By ad
        </h2>
        {report.ads.length ? (
          <div className="overflow-x-auto rounded-lg border border-border bg-surface">
            <table className="w-full text-left text-sm" data-testid="ads-table">
              <caption className="sr-only">
                Click-to-WhatsApp ads of the last {report.days} days.
              </caption>
              <thead className="border-b border-border text-fg-muted">
                <tr>
                  <th scope="col" className="px-4 py-2 font-medium">
                    Ad
                  </th>
                  {[
                    'Chats',
                    'New',
                    'Opted in',
                    'Orders',
                    'Revenue',
                    'Per chat',
                    'Sent to Meta',
                  ].map((h) => (
                    <th key={h} scope="col" className="px-4 py-2 text-right font-medium">
                      {h}
                    </th>
                  ))}
                  <th scope="col" className="px-4 py-2 font-medium">
                    Last chat
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {report.ads.map((a) => (
                  <tr key={a.adId}>
                    <td className="px-4 py-2">
                      <div className="flex items-center gap-3">
                        {a.mediaUrl ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={a.mediaUrl}
                            alt=""
                            className="size-10 shrink-0 rounded object-cover"
                            referrerPolicy="no-referrer"
                          />
                        ) : (
                          <span className="flex size-10 shrink-0 items-center justify-center rounded bg-surface-2">
                            <Megaphone aria-hidden className="size-4 text-fg-muted" />
                          </span>
                        )}
                        <div className="min-w-0">
                          <p className="truncate font-medium">{a.headline ?? 'Untitled ad'}</p>
                          <p className="text-xs text-fg-muted">
                            Ad {a.adId}
                            {a.sourceUrl ? (
                              <>
                                {' · '}
                                <a
                                  href={a.sourceUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-0.5 text-primary hover:underline"
                                >
                                  View ad <ExternalLink aria-hidden className="size-3" />
                                </a>
                              </>
                            ) : null}
                          </p>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-2 text-right tabular-nums">{num(a.chats)}</td>
                    <td className="px-4 py-2 text-right tabular-nums">{num(a.newContacts)}</td>
                    <td className="px-4 py-2 text-right tabular-nums">{num(a.optIns)}</td>
                    <td className="px-4 py-2 text-right tabular-nums">{num(a.orders)}</td>
                    <td className="px-4 py-2 text-right font-medium tabular-nums">
                      {a.orders ? inr(a.revenue) : '—'}
                    </td>
                    <td className="px-4 py-2 text-right tabular-nums">
                      {a.chats && a.revenue ? inr(a.revenue / a.chats) : '—'}
                    </td>
                    <td className="px-4 py-2 text-right tabular-nums">{num(a.eventsSent)}</td>
                    <td className="px-4 py-2 text-fg-muted">{dateFmt.format(a.lastClickAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="rounded-lg border border-dashed border-border p-6 text-sm">
            <p className="font-medium">No chats from ads yet.</p>
            <p className="mt-1 text-fg-muted">
              In Meta Ads Manager create an ad with the “Messaging apps” or “WhatsApp” conversion
              location and pick your connected WhatsApp number. Every chat that starts from the ad
              shows up here and in the inbox, with the ad it came from.
            </p>
          </div>
        )}
      </section>

      <section
        aria-labelledby="ads-capi-title"
        className="rounded-lg border border-border bg-surface p-5"
        data-testid="ads-capi"
      >
        <h2 id="ads-capi-title" className="font-semibold">
          Send purchases to Meta
        </h2>
        <p className="mt-1 text-sm text-fg-muted">
          When someone who came from an ad orders or opts in within {AD_ATTRIBUTION_DAYS} days, we
          tell Meta (Conversions API): the event, the order value and Meta’s own click id. No name,
          phone number or email is sent. Meta then shows purchases and revenue next to your ads in
          Ads Manager and can find more people who buy. Status ads have no click id and are not
          sent.
        </p>
        {report.numbers.length ? (
          <ul className="mt-3 divide-y divide-border">
            {report.numbers.map((n) => (
              <li key={n.id} className="flex flex-wrap items-center gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <p className="font-medium">{n.name}</p>
                  {n.lastError ? (
                    <p role="alert" className="text-sm text-danger">
                      {n.lastError}
                    </p>
                  ) : n.enabled && n.datasetId ? (
                    <p className="text-xs text-fg-muted">Meta dataset {n.datasetId}</p>
                  ) : null}
                </div>
                <span
                  data-testid="ads-capi-status"
                  className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                    n.enabled ? 'bg-success-bg text-success' : 'bg-surface-2 text-fg-muted'
                  }`}
                >
                  {n.enabled ? 'On' : 'Off'}
                </span>
                {canManage ? (
                  <ActionButton
                    action={setAdConversionsAction.bind(null, slug, n.id, !n.enabled)}
                    label={n.enabled ? 'Turn off' : 'Turn on'}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-3 text-sm text-fg-muted">
            Connect a WhatsApp number with Connect with Facebook first (Settings → Channels).
          </p>
        )}
      </section>
    </>
  );
}

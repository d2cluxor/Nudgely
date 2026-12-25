import Link from 'next/link';
import type { TeamInboxReport } from '@nudgely/db';

const num = (n: number) => new Intl.NumberFormat('en-IN').format(n);
const mins = (m: number | null) =>
  m === null
    ? '—'
    : m < 1
      ? 'under 1 min'
      : m < 60
        ? `${Math.round(m)} min`
        : m < 1440
          ? `${(m / 60).toFixed(1)} h`
          : `${(m / 1440).toFixed(1)} days`;
const target = (m: number) => (m < 60 ? `${m} minutes` : m === 60 ? '1 hour' : `${m / 60} hours`);

/** Analytics → Team: who answers chats, how fast, and what is waiting now (BUILD-PLAN B3). */
export function TeamReportView({
  report,
  slug,
  ranges,
  rangeHref,
  tabCls,
}: {
  report: TeamInboxReport;
  slug: string;
  ranges: readonly number[];
  rangeHref: (days: number) => string;
  tabCls: (on: boolean) => string;
}) {
  const totalReplies = report.members.reduce((a, m) => a + m.replies, 0);
  const tiles = [
    {
      label: 'Waiting now',
      value: num(report.now.waiting),
      note: 'Customers whose last message has no reply yet',
      href: `/w/${slug}/inbox?filter=waiting`,
    },
    {
      label: 'Overdue',
      value: num(report.now.overdue),
      note: `Waiting longer than ${target(report.targetMinutes)}`,
      href: `/w/${slug}/inbox?filter=overdue`,
      bad: report.now.overdue > 0,
    },
    {
      label: 'Unassigned',
      value: num(report.now.unassigned),
      note: 'Waiting chats nobody owns',
      href: `/w/${slug}/inbox?filter=unassigned`,
    },
    {
      label: 'Replies sent',
      value: num(totalReplies),
      note: `By your team in the last ${report.days} days`,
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
          Reply target: {target(report.targetMinutes)}. Change it under Inbox → Team inbox.
        </p>
      </div>

      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="team-totals">
        {tiles.map((x) => (
          <div key={x.label} className="rounded-lg border border-border bg-surface p-4">
            <dt className="text-sm text-fg-muted">{x.label}</dt>
            <dd
              className={`mt-1 text-2xl font-semibold tabular-nums ${x.bad ? 'text-danger' : ''}`}
            >
              {x.href ? (
                <Link href={x.href} className="hover:underline">
                  {x.value}
                </Link>
              ) : (
                x.value
              )}
            </dd>
            <dd className="mt-1 text-xs text-fg-muted">{x.note}</dd>
          </div>
        ))}
      </dl>

      <section aria-labelledby="team-table-title" className="space-y-3">
        <h2 id="team-table-title" className="font-semibold">
          By teammate
        </h2>
        <div className="overflow-x-auto rounded-lg border border-border bg-surface">
          <table className="w-full text-left text-sm" data-testid="team-table">
            <caption className="sr-only">Inbox work per teammate, last {report.days} days.</caption>
            <thead className="border-b border-border text-fg-muted">
              <tr>
                {[
                  'Teammate',
                  'Open chats',
                  'Replies',
                  'Chats answered',
                  'Closed',
                  'Typical first reply',
                  'Within target',
                ].map((h, i) => (
                  <th
                    key={h}
                    scope="col"
                    className={`px-4 py-2 font-medium ${i ? 'text-right' : ''}`}
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {report.members.map((m) => (
                <tr key={m.userId}>
                  <th scope="row" className="px-4 py-2.5 font-medium">
                    {m.name}
                    <span
                      className={`ml-2 rounded-full px-2 py-0.5 text-xs font-normal ${m.available ? 'bg-success-bg text-success' : 'bg-surface-2 text-fg-muted'}`}
                    >
                      {m.available ? 'Taking chats' : 'Away'}
                    </span>
                  </th>
                  <td className="px-4 py-2.5 text-right tabular-nums">{num(m.openChats)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{num(m.replies)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{num(m.chatsReplied)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{num(m.closed)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">
                    {mins(m.medianFirstReplyMinutes)}
                  </td>
                  <td className="px-4 py-2.5 text-right tabular-nums">
                    {m.withinTarget === null ? (
                      '—'
                    ) : (
                      <span
                        className={
                          m.withinTarget >= 0.8
                            ? 'text-success'
                            : m.withinTarget >= 0.5
                              ? 'text-warning'
                              : 'text-danger'
                        }
                      >
                        {Math.round(m.withinTarget * 100)}%
                      </span>
                    )}
                  </td>
                </tr>
              ))}
              {report.members.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-fg-muted">
                    Nobody in this brand can reply to chats yet. Invite a teammate with the Support
                    role from Settings → Team.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-fg-muted">
          “Typical first reply” is the middle value of the time from a customer’s first unanswered
          message to this person’s reply. Replies sent by the AI assistant or journeys are not
          counted.
        </p>
      </section>
    </>
  );
}

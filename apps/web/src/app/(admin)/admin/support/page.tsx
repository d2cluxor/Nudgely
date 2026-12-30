import type { Metadata } from 'next';
import Link from 'next/link';
import clsx from 'clsx';
import {
  TICKET_CATEGORY_LABELS,
  TICKET_STATUSES,
  TICKET_STATUS_STAFF_LABELS,
  type TicketStatus,
} from '@nudgely/core';
import { supportQueue, type TicketFilter } from '@nudgely/db';
import { PageHead, Stat, fmtTime } from '@/components/admin-ui';
import { appPool } from '@/lib/db';
import { can, requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Support' };
export const dynamic = 'force-dynamic';

type SP = {
  status?: string;
  plan?: string;
  overdue?: string;
  mine?: string;
  unassigned?: string;
  q?: string;
};

/** F4 console: every brand's tickets, with the first-reply clock. */
export default async function SupportQueuePage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const { user, staff } = await requireStaff(['owner', 'developer', 'support']);
  const status = (TICKET_STATUSES as readonly string[]).includes(sp.status ?? '')
    ? (sp.status as TicketStatus)
    : sp.status === 'all'
      ? null
      : 'open_any';
  const filter: TicketFilter = {
    status,
    plan: sp.plan === 'paid' || sp.plan === 'trial' ? sp.plan : null,
    overdue: sp.overdue === '1',
    mine: sp.mine === '1',
    unassigned: sp.unassigned === '1',
    q: sp.q?.trim() || null,
  };
  const { counts, items } = await supportQueue(appPool(), user.id, filter);
  const link = (patch: Partial<SP>) => {
    const p = new URLSearchParams(
      Object.entries({ ...sp, ...patch }).filter(([, v]) => v) as Array<[string, string]>,
    );
    return `/admin/support${p.size ? `?${p}` : ''}`;
  };

  return (
    <>
      <PageHead
        title="Support"
        subtitle="Brand tickets. First reply within 4 business hours on paid plans, 1 business day on trial (Mon–Sat 10:00–19:00 IST)."
      >
        <div className="flex gap-4 text-sm">
          <Link href="/admin/support/refunds" className="font-medium text-primary hover:underline">
            Wallet refunds
          </Link>
          {can.support(staff.level) ? (
            <Link href="/admin/status" className="font-medium text-primary hover:underline">
              Status page
            </Link>
          ) : null}
        </div>
      </PageHead>
      <div className="space-y-6 p-4 lg:p-8">
        <div className="grid gap-3 sm:grid-cols-5">
          <Stat label="Open" value={counts.open} />
          <Stat
            label="Overdue first reply"
            value={counts.overdue}
            tone={counts.overdue ? 'bad' : 'good'}
          />
          <Stat
            label="Waiting on us"
            value={counts.waitingOnUs}
            tone={counts.waitingOnUs ? 'warn' : undefined}
          />
          <Stat label="Unassigned" value={counts.unassigned} />
          <Stat label="Mine" value={counts.mine} />
        </div>

        <form className="flex flex-wrap items-end gap-3 text-sm" action="/admin/support">
          <label className="block">
            Status
            <select
              name="status"
              defaultValue={sp.status ?? ''}
              className="mt-1 block rounded-md border border-border-input bg-bg px-2 py-1.5"
            >
              <option value="">Not resolved</option>
              {TICKET_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {TICKET_STATUS_STAFF_LABELS[s]}
                </option>
              ))}
              <option value="all">All</option>
            </select>
          </label>
          <label className="block">
            Plan
            <select
              name="plan"
              defaultValue={sp.plan ?? ''}
              className="mt-1 block rounded-md border border-border-input bg-bg px-2 py-1.5"
            >
              <option value="">Any</option>
              <option value="paid">Paid</option>
              <option value="trial">Trial</option>
            </select>
          </label>
          <label className="flex items-center gap-1.5">
            <input type="checkbox" name="overdue" value="1" defaultChecked={filter.overdue} />{' '}
            Overdue
          </label>
          <label className="flex items-center gap-1.5">
            <input type="checkbox" name="mine" value="1" defaultChecked={filter.mine} /> Mine
          </label>
          <label className="flex items-center gap-1.5">
            <input type="checkbox" name="unassigned" value="1" defaultChecked={filter.unassigned} />{' '}
            Unassigned
          </label>
          <label className="block">
            Search
            <input
              name="q"
              defaultValue={sp.q}
              placeholder="Subject, brand or #number"
              className="mt-1 block rounded-md border border-border-input bg-bg px-2 py-1.5"
            />
          </label>
          <button
            type="submit"
            className="rounded-md bg-primary px-3 py-1.5 font-medium text-white"
          >
            Filter
          </button>
          <Link
            href={link({
              status: undefined,
              plan: undefined,
              overdue: undefined,
              mine: undefined,
              unassigned: undefined,
              q: undefined,
            })}
            className="text-primary hover:underline"
          >
            Clear
          </Link>
        </form>

        <div className="overflow-x-auto rounded-xl border border-border bg-surface shadow-xs">
          <table className="w-full min-w-[56rem] text-sm" data-testid="support-queue">
            <thead className="border-b border-border bg-surface-2 text-left text-xs uppercase tracking-wide text-fg-muted">
              <tr>
                <th className="px-4 py-2.5 font-medium">Ticket</th>
                <th className="px-3 py-2.5 font-medium">Brand</th>
                <th className="px-3 py-2.5 font-medium">Status</th>
                <th className="px-3 py-2.5 font-medium">First reply</th>
                <th className="px-3 py-2.5 font-medium">Assigned</th>
                <th className="px-3 py-2.5 font-medium">Last message</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {items.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-fg-muted">
                    No tickets match.
                  </td>
                </tr>
              ) : null}
              {items.map((t) => (
                <tr
                  key={t.id}
                  className={clsx(t.overdue && 'bg-danger-bg')}
                  data-overdue={t.overdue || undefined}
                >
                  <td className="px-4 py-2">
                    <Link href={`/admin/support/${t.id}`} className="font-medium hover:underline">
                      #{t.number} {t.subject}
                    </Link>
                    <span className="block text-xs text-fg-muted">
                      {TICKET_CATEGORY_LABELS[t.category]}
                    </span>
                  </td>
                  <td className="px-3 py-2">
                    {t.brand ? (
                      <Link href={`/admin/brands/${t.brand.id}`} className="hover:underline">
                        {t.brand.name}
                      </Link>
                    ) : (
                      '—'
                    )}
                    <span className="block text-xs text-fg-muted">
                      {t.planCode === 'trial' ? 'Trial' : t.planCode}
                    </span>
                  </td>
                  <td className="px-3 py-2">{TICKET_STATUS_STAFF_LABELS[t.status]}</td>
                  <td className={clsx('px-3 py-2', t.overdue && 'font-semibold text-danger')}>
                    {t.firstRepliedAt
                      ? `${new Date(t.firstRepliedAt) <= new Date(t.firstReplyDueAt) ? 'Met' : 'Missed'} · ${fmtTime(t.firstRepliedAt)}`
                      : `${t.overdue ? 'Overdue' : 'Due'} · ${fmtTime(t.firstReplyDueAt)}`}
                  </td>
                  <td className="px-3 py-2">
                    {t.assignedEmail ?? <span className="text-fg-muted">Nobody</span>}
                  </td>
                  <td className="px-3 py-2">
                    {fmtTime(t.lastMessageAt)}
                    <span className="block text-xs text-fg-muted">
                      {t.lastMessageBy === 'brand' ? 'from brand' : 'from us'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}

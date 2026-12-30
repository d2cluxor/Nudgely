import type { Metadata } from 'next';
import Link from 'next/link';
import { listBrands, platformOverview, staffOAuthCounts } from '@nudgely/db';
import { BrandStatus, Card, PageHead, SetupMeter, Stat, fmtDate, inr } from '@/components/admin-ui';
import { appPool } from '@/lib/db';
import { can, requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Overview' };

const TITLES = {
  owner: ['Owner dashboard', 'Every brand on Nudgely, revenue and your team.'],
  developer: ['Developer dashboard', 'Every brand and how the system is running.'],
  sales: ['Sales dashboard', 'The brands assigned to you.'],
  support: ['Support dashboard', 'Every brand, read only.'],
} as const;

export default async function AdminHome() {
  const { user, staff } = await requireStaff();
  const [o, recent, stuck, ai] = await Promise.all([
    platformOverview(appPool(), user.id),
    listBrands(appPool(), user.id, { limit: 8 }),
    listBrands(appPool(), user.id, { filter: 'stuck', limit: 1 }),
    staffOAuthCounts(appPool(), user.id),
  ]);
  const max = Math.max(1, ...o.signups.map((s) => s.n));
  const [title, subtitle] = TITLES[staff.level];

  return (
    <>
      <PageHead title={title} subtitle={subtitle} />
      <div className="space-y-6 p-4 lg:p-8">
        {stuck.total > 0 ? (
          <Link
            href="/admin/brands?filter=stuck"
            data-testid="stuck-banner"
            className="flex min-h-12 items-center justify-between gap-3 rounded-xl border border-warning/30 bg-warning-bg px-4 py-3 text-sm text-warning hover:underline"
          >
            <span>
              <span className="font-semibold">
                {stuck.total.toLocaleString('en-IN')}{' '}
                {stuck.total === 1 ? 'brand is' : 'brands are'} stuck in setup
              </span>{' '}
              (signed up more than three days ago, not sending yet)
            </span>
            <span className="shrink-0 font-medium">Help them →</span>
          </Link>
        ) : null}
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4" data-testid="overview-stats">
          <Stat
            label={staff.level === 'sales' ? 'My brands' : 'Brands'}
            value={o.brands}
            note={`${o.new_7d} new this week`}
          />
          <Stat
            label="On trial"
            value={o.trialing}
            note={`${o.trials_ending_7d} ending in 7 days`}
            tone={o.trials_ending_7d ? 'warn' : undefined}
          />
          <Stat
            label="Paying"
            value={o.paying}
            note={o.past_due ? `${o.past_due} overdue` : undefined}
            tone="good"
          />
          {can.seeRevenue(staff.level) ? (
            <Stat
              label="Monthly revenue (plans)"
              value={inr(o.mrr_inr)}
              note="Active subscriptions, before GST"
            />
          ) : (
            <Stat label="Suspended" value={o.suspended} tone={o.suspended ? 'bad' : undefined} />
          )}
          <Stat
            label="WhatsApp live"
            value={o.whatsapp_live}
            note="Brands with a real number connected"
          />
          <Stat label="Stores connected" value={o.stores_live} />
          <Stat label="Messages sent, 30 days" value={o.messages_30d} />
          <Stat label="Orders, 30 days" value={o.orders_30d} />
          <Stat
            label="AI apps connected"
            value={ai.connections}
            note={`${ai.brands} ${ai.brands === 1 ? 'brand' : 'brands'} · ${ai.used_7d} used this week`}
          />
        </div>

        <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
          <Card title="New brands, last 30 days">
            <div
              className="flex h-36 items-end gap-1"
              role="img"
              aria-label={`${o.new_30d} new brands in the last 30 days`}
            >
              {o.signups.map((s) => (
                <div key={s.day} className="group relative flex-1">
                  <div
                    className="rounded-t bg-primary/80 group-hover:bg-primary"
                    style={{
                      height: `${Math.max(s.n ? 6 : 2, (s.n / max) * 136)}px`,
                      opacity: s.n ? 1 : 0.25,
                    }}
                  />
                  <span className="pointer-events-none absolute bottom-full left-1/2 mb-1 hidden -translate-x-1/2 whitespace-nowrap rounded bg-fg px-1.5 py-0.5 text-xs text-bg group-hover:block">
                    {fmtDate(s.day)}: {s.n}
                  </span>
                </div>
              ))}
            </div>
            <p className="mt-2 text-sm text-fg-muted">
              {o.new_30d} in 30 days · {o.users.toLocaleString('en-IN')} brand users in total
            </p>
          </Card>
          {o.staff ? (
            <Card title="Nudgely team">
              <ul className="space-y-1 text-sm">
                {(['owner', 'developer', 'sales', 'support'] as const).map((l) => (
                  <li key={l} className="flex justify-between capitalize">
                    <span>{l}</span>
                    <span className="tabular-nums">{o.staff?.[l] ?? 0}</span>
                  </li>
                ))}
              </ul>
              <Link
                href="/admin/team"
                className="mt-3 inline-block text-sm font-medium text-primary"
              >
                Manage the team →
              </Link>
            </Card>
          ) : (
            <Card title="Needs attention">
              <ul className="space-y-1 text-sm">
                <li>{o.trials_ending_7d} trials end this week</li>
                <li>{o.past_due} payments overdue</li>
                <li>{o.suspended} suspended</li>
                <li>
                  <Link href="/admin/brands?filter=stuck" className="text-primary hover:underline">
                    {stuck.total} stuck in setup
                  </Link>
                </li>
              </ul>
            </Card>
          )}
        </div>

        <Card title={staff.level === 'sales' ? 'My brands' : 'Newest brands'}>
          {recent.rows.length === 0 ? (
            <p className="text-fg-muted">
              {staff.level === 'sales'
                ? 'No brands are assigned to you yet. The owner assigns them.'
                : 'No brands yet.'}
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {recent.rows.map((b) => (
                <li key={b.id}>
                  <Link
                    href={`/admin/brands/${b.id}`}
                    className="flex min-h-12 items-center gap-3 py-2 hover:bg-surface-2"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{b.name}</span>
                      <span className="block truncate text-xs text-fg-subtle">
                        {b.owner_email} · joined {fmtDate(b.created_at)}
                      </span>
                    </span>
                    <span className="hidden w-44 sm:block">
                      <SetupMeter setup={b.setup} compact />
                    </span>
                    <BrandStatus status={b.status} />
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <Link href="/admin/brands" className="mt-3 inline-block text-sm font-medium text-primary">
            See all →
          </Link>
        </Card>
      </div>
    </>
  );
}

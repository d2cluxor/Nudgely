import type { Metadata } from 'next';
import Link from 'next/link';
import { BRAND_FILTERS, listBrands, type BrandFilter } from '@nudgely/db';
import { BrandStatus, PageHead, SetupMeter, fmtDate } from '@/components/admin-ui';
import { appPool } from '@/lib/db';
import { requireStaff } from '@/lib/staff';

export const metadata: Metadata = { title: 'Brands' };

const FILTER_LABEL: Record<BrandFilter, string> = {
  all: 'All',
  setting_up: 'Setting up',
  stuck: 'Stuck in setup',
  trialing: 'On trial',
  active: 'Paying',
  past_due: 'Overdue',
  suspended: 'Suspended',
  trial_ending: 'Trial ending',
  unassigned: 'No sales person',
};
const PAGE = 50;

export default async function BrandsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const { user, staff } = await requireStaff();
  const sp = await searchParams;
  const q = (sp.q ?? '').slice(0, 100);
  const filter = (BRAND_FILTERS as string[]).includes(sp.filter ?? '')
    ? (sp.filter as BrandFilter)
    : 'all';
  const page = Math.max(1, Number(sp.page) || 1);
  const { total, rows } = await listBrands(appPool(), user.id, {
    search: q,
    filter,
    limit: PAGE,
    offset: (page - 1) * PAGE,
  });
  const href = (o: Record<string, string | number>) => {
    const p = new URLSearchParams({ ...(q ? { q } : {}), ...(filter !== 'all' ? { filter } : {}) });
    for (const [k, v] of Object.entries(o)) p.set(k, String(v));
    return `/admin/brands?${p}`;
  };
  const filters =
    staff.level === 'sales' ? BRAND_FILTERS.filter((f) => f !== 'unassigned') : BRAND_FILTERS;

  return (
    <>
      <PageHead
        title={staff.level === 'sales' ? 'My brands' : 'All brands'}
        subtitle={`${total.toLocaleString('en-IN')} ${total === 1 ? 'brand' : 'brands'}${q ? ` matching “${q}”` : ''}`}
      >
        <form className="flex gap-2" role="search">
          {filter !== 'all' ? <input type="hidden" name="filter" value={filter} /> : null}
          <input
            name="q"
            defaultValue={q}
            placeholder="Brand, address or owner email"
            aria-label="Search brands"
            className="min-h-11 w-72 rounded-md border border-border-input bg-bg px-3 text-sm"
          />
          <button className="min-h-11 rounded-md border border-border-input px-4 text-sm font-medium hover:bg-surface-2">
            Search
          </button>
        </form>
      </PageHead>
      <div className="p-4 lg:p-8">
        {filter === 'stuck' ? (
          <p className="mb-4 text-sm text-fg-muted">
            Brands that signed up more than three days ago and have not finished the guided setup.
            Open one to see the step it is on and help from inside its setup wizard.
          </p>
        ) : null}
        <div className="mb-4 flex flex-wrap gap-2">
          {filters.map((f) => (
            <Link
              key={f}
              href={
                f === 'all'
                  ? `/admin/brands${q ? `?q=${encodeURIComponent(q)}` : ''}`
                  : href({ filter: f, page: 1 })
              }
              aria-current={f === filter ? 'true' : undefined}
              className={`rounded-full border px-3 py-1 text-sm ${f === filter ? 'border-primary bg-primary/10 font-medium text-primary' : 'border-border hover:bg-surface-2'}`}
            >
              {FILTER_LABEL[f]}
            </Link>
          ))}
        </div>
        <div className="overflow-x-auto rounded-xl border border-border bg-surface shadow-xs">
          <table className="w-full min-w-[64rem] text-sm" data-testid="brands-table">
            <thead className="border-b border-border bg-surface-2 text-left text-xs uppercase tracking-wide text-fg-muted">
              <tr>
                <th className="px-4 py-2.5 font-medium">Brand</th>
                <th className="px-3 py-2.5 font-medium">Status</th>
                <th className="px-3 py-2.5 font-medium">Setup</th>
                <th className="px-3 py-2.5 font-medium">WhatsApp</th>
                <th className="px-3 py-2.5 font-medium">Store</th>
                <th className="px-3 py-2.5 text-right font-medium">Contacts</th>
                <th className="px-3 py-2.5 text-right font-medium">Sent 30d</th>
                <th className="px-3 py-2.5 text-right font-medium">Orders 30d</th>
                <th className="px-3 py-2.5 font-medium">Sales</th>
                <th className="px-3 py-2.5 font-medium">Joined</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((b) => (
                <tr key={b.id} className="hover:bg-surface-2">
                  <td className="px-4 py-2.5">
                    <Link
                      href={`/admin/brands/${b.id}`}
                      className="font-medium text-primary hover:underline"
                    >
                      {b.name}
                    </Link>
                    <span className="block text-xs text-fg-subtle">{b.owner_email}</span>
                  </td>
                  <td className="px-3 py-2.5">
                    <BrandStatus status={b.status} />
                    {b.plan ? <span className="block text-xs text-fg-subtle">{b.plan}</span> : null}
                  </td>
                  <td className="px-3 py-2.5">
                    <SetupMeter setup={b.setup} />
                  </td>
                  <td className="px-3 py-2.5">
                    {b.whatsapp === 'active' && !b.whatsapp_sandbox ? (
                      <span className="text-success">Live</span>
                    ) : b.whatsapp === 'error' ? (
                      <span className="text-danger">Error</span>
                    ) : b.whatsapp ? (
                      <span className="text-fg-muted">Sandbox</span>
                    ) : (
                      <span className="text-fg-subtle">—</span>
                    )}
                  </td>
                  <td className="max-w-40 truncate px-3 py-2.5 text-fg-muted">{b.store ?? '—'}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">
                    {b.contacts.toLocaleString('en-IN')}
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums">
                    {b.messages_30d.toLocaleString('en-IN')}
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums">
                    {b.orders_30d.toLocaleString('en-IN')}
                  </td>
                  <td className="px-3 py-2.5 text-fg-muted">{b.assigned.join(', ') || '—'}</td>
                  <td className="whitespace-nowrap px-3 py-2.5 text-fg-muted">
                    {fmtDate(b.created_at)}
                  </td>
                </tr>
              ))}
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={10} className="px-4 py-10 text-center text-fg-muted">
                    {staff.level === 'sales' && !q && filter === 'all'
                      ? 'No brands are assigned to you yet. The owner assigns them.'
                      : filter === 'stuck'
                        ? 'No brand is stuck: every brand older than three days has finished setup.'
                        : 'No brands match.'}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        {total > PAGE ? (
          <nav className="mt-4 flex items-center gap-3 text-sm" aria-label="Pages">
            {page > 1 ? <Link href={href({ page: page - 1 })}>← Previous</Link> : null}
            <span className="text-fg-muted">
              Page {page} of {Math.ceil(total / PAGE)}
            </span>
            {page * PAGE < total ? <Link href={href({ page: page + 1 })}>Next →</Link> : null}
          </nav>
        ) : null}
      </div>
    </>
  );
}

import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can } from '@nudgely/core';
import { DiscountPoolError, getDiscountPool } from '@nudgely/db';
import { setDiscountPoolStatusAction } from '@/app/commerce-offer-actions';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Code pool' };
export const dynamic = 'force-dynamic';

const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
const day = (d: Date | null) =>
  d
    ? d.toLocaleDateString('en-IN', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: 'Asia/Kolkata',
      })
    : '—';

export default async function DiscountPoolPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string; id: string }>;
  searchParams: Promise<{ ok?: string; error?: string }>;
}) {
  const { slug, id } = await params;
  const { ok, error } = await searchParams;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'campaigns.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const p = await getDiscountPool(appPool(), actor, id).catch((e: unknown) => {
    if (e instanceof DiscountPoolError) notFound();
    throw e;
  });
  const edit = can(membership.role, 'campaigns.write');
  const action = setDiscountPoolStatusAction.bind(null, slug, p.id);
  const stat = (k: string, v: string | number) => (
    <div key={k} className="rounded-lg border border-border bg-surface px-4 py-2">
      <dt className="text-xs text-fg-muted">{k}</dt>
      <dd className="text-xl font-semibold">{v}</dd>
    </div>
  );
  return (
    <>
      <TopBar title={p.name} />
      <main className="max-w-5xl space-y-8 p-4 lg:p-6">
        <Link href={`/w/${slug}/settings/offers`} className="text-sm text-primary hover:underline">
          ← Codes, reorders and recommendations
        </Link>
        {error ? (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        ) : ok ? (
          <p role="status" className="text-sm text-success">
            {ok}
          </p>
        ) : null}
        <section className="space-y-3">
          <p className="text-fg-muted">
            {p.description}. Codes look like <code>{p.prefix}-XXXXXXXX</code>.
            {p.sandbox ? ' Test store: codes are made here and do not exist in Shopify.' : ''}
          </p>
          {p.lastError ? <p className="text-sm text-danger">Shopify said: {p.lastError}</p> : null}
          <dl className="flex flex-wrap gap-3 text-sm">
            {stat('Ready to send', p.codes.free.toLocaleString('en-IN'))}
            {stat('Being added', p.codes.pending.toLocaleString('en-IN'))}
            {stat('Sent', p.codes.issued.toLocaleString('en-IN'))}
            {stat('Used', p.codes.redeemed.toLocaleString('en-IN'))}
            {stat('Revenue', inr(p.revenue))}
          </dl>
          {edit && p.status !== 'ended' ? (
            <div className="flex flex-wrap gap-2">
              {p.status === 'paused' ? (
                <form action={action}>
                  <input type="hidden" name="status" value="active" />
                  <button
                    type="submit"
                    className="min-h-10 rounded-md border border-border px-4 text-sm"
                  >
                    Resume
                  </button>
                </form>
              ) : p.status === 'active' ? (
                <form action={action}>
                  <input type="hidden" name="status" value="paused" />
                  <button
                    type="submit"
                    className="min-h-10 rounded-md border border-border px-4 text-sm"
                  >
                    Pause (stop handing out codes)
                  </button>
                </form>
              ) : null}
              <form action={action}>
                <input type="hidden" name="status" value="ended" />
                <button
                  type="submit"
                  className="min-h-10 rounded-md border border-danger/40 px-4 text-sm text-danger"
                >
                  End offer (codes stop working in Shopify)
                </button>
              </form>
            </div>
          ) : null}
        </section>

        <section className="space-y-2">
          <h2 className="text-lg font-semibold">By campaign and journey</h2>
          {p.bySource.length ? (
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-fg-muted">
                <tr>
                  <th className="p-2">Where</th>
                  <th className="p-2 text-right">Sent</th>
                  <th className="p-2 text-right">Used</th>
                  <th className="p-2 text-right">Revenue</th>
                </tr>
              </thead>
              <tbody>
                {p.bySource.map((s) => (
                  <tr key={`${s.sourceType}:${s.sourceId}`} className="border-t border-border">
                    <td className="p-2">
                      {s.name ?? s.sourceType}{' '}
                      <span className="text-xs text-fg-muted">({s.sourceType})</span>
                    </td>
                    <td className="p-2 text-right">{s.issued}</td>
                    <td className="p-2 text-right">{s.redeemed}</td>
                    <td className="p-2 text-right">{inr(s.revenue)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="text-sm text-fg-muted">No codes sent yet.</p>
          )}
        </section>

        <section className="space-y-2">
          <h2 className="text-lg font-semibold">Latest codes</h2>
          {p.recent.length ? (
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-fg-muted">
                <tr>
                  <th className="p-2">Code</th>
                  <th className="p-2">Sent</th>
                  <th className="p-2">Used</th>
                  <th className="p-2">Order</th>
                </tr>
              </thead>
              <tbody>
                {p.recent.map((r) => (
                  <tr key={r.code} className="border-t border-border">
                    <td className="p-2 font-mono">
                      {r.contactId ? (
                        <Link
                          href={`/w/${slug}/audience/${r.contactId}`}
                          className="text-primary hover:underline"
                        >
                          {r.code}
                        </Link>
                      ) : (
                        r.code
                      )}
                    </td>
                    <td className="p-2">{day(r.assignedAt)}</td>
                    <td className="p-2">{day(r.redeemedAt)}</td>
                    <td className="p-2">
                      {r.orderNumber ? `#${r.orderNumber}` : '—'}
                      {r.total != null ? ` · ${inr(r.total)}` : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="text-sm text-fg-muted">Nothing yet.</p>
          )}
        </section>
      </main>
    </>
  );
}

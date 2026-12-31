import type { Metadata } from 'next';
import Link from 'next/link';
import {
  AD_PLACEMENT_LABEL,
  AD_PROMOTION_STATUS_LABEL,
  META_AD_STATE_LABEL,
  can,
  metaAdState,
} from '@nudgely/core';
import { getAdsSetup, listPromotions, promotableCampaigns } from '@nudgely/db';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Ads' };
export const dynamic = 'force-dynamic';

const dateFmt = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' });
const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 1000) / 10}%` : '—');

// Phase H1: promotions (Meta ads made from winning messages), and the winners to promote.
export default async function AdsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { user, membership } = await requireMembership(slug);
  const W = `/w/${slug}`;
  if (!can(membership.role, 'campaigns.read'))
    return (
      <>
        <TopBar title="Ads" />
        <main className="p-4 lg:p-6">
          <p className="text-fg-muted">Your role cannot see ads.</p>
        </main>
      </>
    );
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const [setup, promos, winners] = await Promise.all([
    getAdsSetup(appPool(), actor),
    listPromotions(appPool(), actor),
    promotableCampaigns(appPool(), actor, 30),
  ]);
  const canCreate = can(membership.role, 'campaigns.send') && setup.account?.status === 'connected';

  return (
    <>
      <TopBar title="Ads" />
      <main className="max-w-5xl space-y-6 p-4 lg:p-6">
        <p className="text-sm text-fg-muted">
          Turn a message that worked into a Click-to-WhatsApp ad on Facebook and Instagram, or a
          WhatsApp Status ad. Spend needs an owner’s or admin’s approval.{' '}
          <Link href={`${W}/settings/ads`} className="text-primary hover:underline">
            Ad account and daily cap
          </Link>
        </p>
        {setup.account?.status !== 'connected' ? (
          <p className="rounded-md bg-warning-bg p-3 text-sm text-warning">
            Connect your Meta ad account first in{' '}
            <Link href={`${W}/settings/ads`} className="underline">
              Settings → Ads
            </Link>
            .
          </p>
        ) : null}

        <section
          aria-labelledby="promos-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="promos-title" className="font-semibold">
            Your promotions
          </h2>
          {promos.length ? (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-fg-muted">
                  <tr>
                    <th className="py-2 pr-3 font-medium">Promotion</th>
                    <th className="py-2 pr-3 font-medium">Status</th>
                    <th className="py-2 pr-3 font-medium">Budget</th>
                    <th className="py-2 pr-3 font-medium">Dates</th>
                    <th className="py-2 pr-3 text-right font-medium">Spent</th>
                    <th className="py-2 text-right font-medium">Chats</th>
                  </tr>
                </thead>
                <tbody>
                  {promos.map((p) => (
                    <tr key={p.id} className="border-t border-border">
                      <td className="py-2 pr-3">
                        <Link
                          href={`${W}/ads/${p.id}`}
                          className="font-medium text-primary hover:underline"
                        >
                          {p.name}
                        </Link>
                        <span className="block text-xs text-fg-muted">
                          {AD_PLACEMENT_LABEL[p.placement]}
                          {p.sourceCampaignName ? ` · from ${p.sourceCampaignName}` : ''}
                        </span>
                      </td>
                      <td className="py-2 pr-3">
                        {AD_PROMOTION_STATUS_LABEL[p.status]}
                        {p.metaStatus && ['live', 'paused'].includes(p.status) ? (
                          <span className="block text-xs text-fg-muted">
                            {META_AD_STATE_LABEL[metaAdState(p.metaStatus)]}
                          </span>
                        ) : null}
                      </td>
                      <td className="py-2 pr-3">{rupees(p.dailyBudgetInr)}/day</td>
                      <td className="py-2 pr-3">
                        {dateFmt.format(p.startAt)} – {dateFmt.format(p.endAt)}
                      </td>
                      <td className="py-2 pr-3 text-right">{rupees(p.spendInr)}</td>
                      <td className="py-2 text-right">{p.conversations.toLocaleString('en-IN')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="mt-2 text-sm text-fg-muted">No promotions yet. Pick a winner below.</p>
          )}
        </section>

        <section
          aria-labelledby="winners-title"
          className="rounded-lg border border-border bg-surface p-5"
        >
          <h2 id="winners-title" className="font-semibold">
            Messages to promote
          </h2>
          <p className="mt-1 text-sm text-fg-muted">
            WhatsApp campaigns that have gone out, best sales first. For A/B tests we use the
            winning version. Orders are last-click, within your attribution window.
          </p>
          {winners.length ? (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-fg-muted">
                  <tr>
                    <th className="py-2 pr-3 font-medium">Campaign</th>
                    <th className="py-2 pr-3 text-right font-medium">Sent</th>
                    <th className="py-2 pr-3 text-right font-medium">Read</th>
                    <th className="py-2 pr-3 text-right font-medium">Clicked</th>
                    <th className="py-2 pr-3 text-right font-medium">Orders</th>
                    <th className="py-2 pr-3 text-right font-medium">Sales</th>
                    <th className="py-2" />
                  </tr>
                </thead>
                <tbody>
                  {winners.map((c) => (
                    <tr key={c.id} className="border-t border-border">
                      <td className="py-2 pr-3">
                        <Link
                          href={`${W}/campaigns/${c.id}`}
                          className="font-medium hover:underline"
                        >
                          {c.name}
                        </Link>
                        <span className="block text-xs text-fg-muted">
                          {c.templateName ?? ''}
                          {c.variant ? ` · version ${c.variant.toUpperCase()} won` : ''}
                        </span>
                      </td>
                      <td className="py-2 pr-3 text-right">
                        {c.stats.sent.toLocaleString('en-IN')}
                      </td>
                      <td className="py-2 pr-3 text-right">{pct(c.stats.read, c.stats.sent)}</td>
                      <td className="py-2 pr-3 text-right">{pct(c.stats.clicked, c.stats.sent)}</td>
                      <td className="py-2 pr-3 text-right">
                        {c.stats.orders.toLocaleString('en-IN')}
                      </td>
                      <td className="py-2 pr-3 text-right">{rupees(c.stats.revenue)}</td>
                      <td className="py-2 text-right">
                        {canCreate ? (
                          <Link
                            href={`${W}/ads/new?campaign=${c.id}`}
                            className="font-medium text-primary hover:underline"
                          >
                            Promote
                          </Link>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="mt-2 text-sm text-fg-muted">
              Send a WhatsApp campaign first; its results show here.
            </p>
          )}
        </section>
      </main>
    </>
  );
}

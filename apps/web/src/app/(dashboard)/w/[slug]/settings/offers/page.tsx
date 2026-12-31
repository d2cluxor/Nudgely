import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { can } from '@nudgely/core';
import {
  getReplenishmentSettings,
  listDiscountPools,
  listReplenishmentProducts,
  reorderStats,
  usableDiscountPools,
} from '@nudgely/db';
import {
  createDiscountPoolAction,
  saveReplenishmentAction,
  setProductIntervalAction,
} from '@/app/commerce-offer-actions';
import { TopBar } from '@/components/top-bar';
import { appPool } from '@/lib/db';
import { requireMembership } from '@/lib/session';

export const metadata: Metadata = { title: 'Codes, reorders and recommendations' };
export const dynamic = 'force-dynamic';

const input = 'mt-1 block min-h-10 w-full rounded-md border border-border-input bg-bg px-3 text-sm';
const label = 'block text-sm font-medium';
const button =
  'inline-flex min-h-10 items-center rounded-md bg-primary px-4 text-sm font-semibold text-primary-fg hover:bg-primary-hover';
const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

const STATUS_LABEL: Record<string, string> = {
  creating: 'Being created in Shopify',
  active: 'Active',
  paused: 'Paused',
  ended: 'Ended',
  error: 'Could not be created',
};
const SOURCE_LABEL: Record<string, string> = {
  product: 'you set it',
  learned: 'learned from repeat orders',
  type: 'product type default',
  default: 'store default',
};
const SKIP_LABEL: Record<string, string> = {
  reordered: 'already reordered',
  contact_gone: 'contact deleted',
  product_unavailable: 'product no longer sold',
  out_of_stock: 'out of stock',
  too_late: 'found too late',
  reorder_already_nudged: 'already reminded by “Running low? (predicted)”',
};

export default async function OffersPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ ok?: string; error?: string }>;
}) {
  const { slug } = await params;
  const { ok, error } = await searchParams;
  const { user, membership } = await requireMembership(slug);
  if (!can(membership.role, 'campaigns.read') && !can(membership.role, 'journeys.read')) notFound();
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
  const canPools = can(membership.role, 'campaigns.read');
  const canReorder = can(membership.role, 'journeys.read');
  const [pools, usable, settings, products, stats] = await Promise.all([
    canPools ? listDiscountPools(appPool(), actor) : Promise.resolve([]),
    canPools ? usableDiscountPools(appPool(), actor) : Promise.resolve([]),
    canReorder ? getReplenishmentSettings(appPool(), actor) : Promise.resolve(null),
    canReorder ? listReplenishmentProducts(appPool(), actor, 100) : Promise.resolve([]),
    canReorder ? reorderStats(appPool(), actor) : Promise.resolve(null),
  ]);
  const editPools = can(membership.role, 'campaigns.write');
  const editReorder = can(membership.role, 'journeys.write');

  return (
    <>
      <TopBar title="Codes, reorders and recommendations" />
      <main className="max-w-5xl space-y-10 p-4 lg:p-6">
        <Link href={`/w/${slug}/settings`} className="text-sm text-primary hover:underline">
          ← Settings
        </Link>
        {error ? (
          <p
            role="alert"
            className="rounded-md border border-danger/30 bg-danger/5 p-3 text-sm text-danger"
          >
            {error}
          </p>
        ) : ok ? (
          <p
            role="status"
            className="rounded-md border border-success/30 bg-success/5 p-3 text-sm text-success"
          >
            {ok}
          </p>
        ) : null}

        {canPools ? (
          <section aria-labelledby="pools" className="space-y-4">
            <div className="space-y-1">
              <h2 id="pools" className="text-lg font-semibold">
                Unique discount codes
              </h2>
              <p className="max-w-2xl text-sm text-fg-muted">
                Each customer gets their own code (for example GLOW-7KX3P9QM) that works once, so it
                cannot leak to coupon sites. Use <code>{'{{discount_code}}'}</code> in emails, or
                the &ldquo;Offer: their unique code&rdquo; variable and a copy-code button in
                WhatsApp templates, then choose the pool on the campaign or the journey step. The
                same person always gets the same code. We keep enough codes ready and mark them used
                when an order comes in.
              </p>
            </div>
            {pools.length ? (
              <div className="overflow-x-auto rounded-lg border border-border">
                <table className="w-full text-sm">
                  <thead className="bg-surface text-left text-xs text-fg-muted">
                    <tr>
                      <th className="p-2">Offer</th>
                      <th className="p-2">Status</th>
                      <th className="p-2 text-right">Ready</th>
                      <th className="p-2 text-right">Sent</th>
                      <th className="p-2 text-right">Used</th>
                      <th className="p-2 text-right">Revenue</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pools.map((p) => (
                      <tr key={p.id} className="border-t border-border">
                        <td className="p-2">
                          <Link
                            href={`/w/${slug}/settings/offers/${p.id}`}
                            className="font-medium text-primary hover:underline"
                          >
                            {p.name}
                          </Link>
                          <span className="block text-xs text-fg-muted">
                            {p.description}
                            {p.sandbox ? ' · test codes (not in Shopify)' : ''}
                          </span>
                        </td>
                        <td className="p-2">{STATUS_LABEL[p.status] ?? p.status}</td>
                        <td className="p-2 text-right">{p.codes.free.toLocaleString('en-IN')}</td>
                        <td className="p-2 text-right">{p.codes.issued.toLocaleString('en-IN')}</td>
                        <td className="p-2 text-right">
                          {p.codes.redeemed.toLocaleString('en-IN')}
                        </td>
                        <td className="p-2 text-right">{inr(p.revenue)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="text-sm text-fg-muted">No code pools yet.</p>
            )}

            {editPools ? (
              <details className="rounded-lg border border-border bg-surface p-4">
                <summary className="cursor-pointer font-medium">New code pool</summary>
                <form action={createDiscountPoolAction.bind(null, slug)} className="mt-4 space-y-4">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <label htmlFor="dp-name" className={label}>
                        Name (only you see it)
                      </label>
                      <input
                        id="dp-name"
                        name="name"
                        required
                        maxLength={80}
                        className={input}
                        placeholder="Diwali 15% off"
                      />
                    </div>
                    <div>
                      <label htmlFor="dp-prefix" className={label}>
                        Code starts with (2 to 6 letters)
                      </label>
                      <input
                        id="dp-prefix"
                        name="prefix"
                        required
                        minLength={2}
                        maxLength={6}
                        className={input}
                        placeholder="DIWALI"
                      />
                    </div>
                    <div>
                      <label htmlFor="dp-type" className={label}>
                        Discount
                      </label>
                      <select
                        id="dp-type"
                        name="valueType"
                        className={input}
                        defaultValue="percentage"
                      >
                        <option value="percentage">Percent off</option>
                        <option value="fixed_amount">Rupees off</option>
                      </select>
                    </div>
                    <div>
                      <label htmlFor="dp-value" className={label}>
                        Amount (% or ₹)
                      </label>
                      <input
                        id="dp-value"
                        name="value"
                        type="number"
                        min={1}
                        step="any"
                        required
                        className={input}
                        placeholder="15"
                      />
                    </div>
                    <div>
                      <label htmlFor="dp-min" className={label}>
                        Minimum order in ₹ (optional)
                      </label>
                      <input
                        id="dp-min"
                        name="minSubtotal"
                        type="number"
                        min={1}
                        step="any"
                        className={input}
                      />
                    </div>
                    <div>
                      <label htmlFor="dp-ends" className={label}>
                        Last day (optional)
                      </label>
                      <input id="dp-ends" name="endsAt" type="date" className={input} />
                    </div>
                    <div>
                      <label htmlFor="dp-applies" className={label}>
                        Applies to
                      </label>
                      <select id="dp-applies" name="appliesTo" className={input} defaultValue="all">
                        <option value="all">All products</option>
                        <option value="collections">Some collections</option>
                      </select>
                    </div>
                    <div>
                      <label htmlFor="dp-collections" className={label}>
                        Collection ids (if some collections)
                      </label>
                      <input
                        id="dp-collections"
                        name="collectionIds"
                        className={input}
                        placeholder="123456789, 987654321"
                      />
                    </div>
                    <div>
                      <label htmlFor="dp-size" className={label}>
                        Codes to keep ready
                      </label>
                      <input
                        id="dp-size"
                        name="targetSize"
                        type="number"
                        min={100}
                        max={20000}
                        defaultValue={500}
                        className={input}
                      />
                    </div>
                    <div>
                      <label htmlFor="dp-title" className={label}>
                        Title in Shopify (optional)
                      </label>
                      <input id="dp-title" name="title" maxLength={255} className={input} />
                    </div>
                  </div>
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" name="oncePerCustomer" defaultChecked /> One use per
                    customer
                  </label>
                  <button type="submit" className={button}>
                    Create code pool
                  </button>
                </form>
              </details>
            ) : null}
          </section>
        ) : null}

        {settings && stats ? (
          <section aria-labelledby="reorder" className="space-y-4">
            <div className="space-y-1">
              <h2 id="reorder" className="text-lg font-semibold">
                Reorder reminders
              </h2>
              <p className="max-w-2xl text-sm text-fg-muted">
                For products people buy again (oils, supplements, skincare), we work out when each
                order runs out and start the &ldquo;Time to reorder&rdquo; journey a few days
                before. The message has a one-tap link that opens checkout with the same product and
                quantity in the cart. Install the journey from Journeys → Playbooks. It shares one
                reorder slot with &ldquo;Running low? (predicted)&rdquo;: if both are on, a customer
                gets only the one that triggers first.
              </p>
              <p className="text-sm">
                Waiting: {stats.scheduled.toLocaleString('en-IN')} · Started in the last 30 days:{' '}
                {stats.raised30d.toLocaleString('en-IN')}
                {stats.nextDue ? ` · Next: ${stats.nextDue}` : ''}
                {Object.keys(stats.skipped30d).length
                  ? ` · Skipped: ${Object.entries(stats.skipped30d)
                      .map(([k, n]) => `${n} ${SKIP_LABEL[k] ?? k}`)
                      .join(', ')}`
                  : ''}
              </p>
            </div>
            <form
              action={saveReplenishmentAction.bind(null, slug)}
              className="space-y-4 rounded-lg border border-border bg-surface p-4"
            >
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  name="enabled"
                  defaultChecked={settings.enabled}
                  disabled={!editReorder}
                />{' '}
                Send reorder reminders
              </label>
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="rp-lead" className={label}>
                    Remind this many days before they run out
                  </label>
                  <input
                    id="rp-lead"
                    name="leadDays"
                    type="number"
                    min={0}
                    max={30}
                    defaultValue={settings.leadDays}
                    className={input}
                    disabled={!editReorder}
                  />
                </div>
                <div>
                  <label htmlFor="rp-default" className={label}>
                    Default interval in days (empty: only products with an interval)
                  </label>
                  <input
                    id="rp-default"
                    name="defaultIntervalDays"
                    type="number"
                    min={7}
                    max={365}
                    defaultValue={settings.defaultIntervalDays ?? ''}
                    className={input}
                    disabled={!editReorder}
                  />
                </div>
                <div>
                  <label htmlFor="rp-types" className={label}>
                    Interval per product type (one per line, &ldquo;Hair Oil: 45&rdquo;)
                  </label>
                  <textarea
                    id="rp-types"
                    name="typeIntervals"
                    rows={3}
                    defaultValue={Object.entries(settings.typeIntervals)
                      .map(([k, v]) => `${k}: ${v}`)
                      .join('\n')}
                    className={`${input} py-2`}
                    disabled={!editReorder}
                  />
                </div>
                <div className="space-y-4">
                  <div>
                    <label htmlFor="rp-min" className={label}>
                      Learn an interval after this many repeat purchases
                    </label>
                    <input
                      id="rp-min"
                      name="minPairs"
                      type="number"
                      min={2}
                      max={100}
                      defaultValue={settings.minPairs}
                      className={input}
                      disabled={!editReorder}
                    />
                  </div>
                  <div>
                    <label htmlFor="rp-pool" className={label}>
                      Add a unique code to the reorder link (optional)
                    </label>
                    <select
                      id="rp-pool"
                      name="discountPoolId"
                      defaultValue={settings.discountPoolId ?? ''}
                      className={input}
                      disabled={!editReorder}
                    >
                      <option value="">No code</option>
                      {usable.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} ({p.description})
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>
              {editReorder ? (
                <button type="submit" className={button}>
                  Save
                </button>
              ) : null}
            </form>

            <h3 className="font-semibold">Products</h3>
            {products.length ? (
              <div className="overflow-x-auto rounded-lg border border-border">
                <table className="w-full text-sm">
                  <thead className="bg-surface text-left text-xs text-fg-muted">
                    <tr>
                      <th className="p-2">Product</th>
                      <th className="p-2 text-right">Orders (1 year)</th>
                      <th className="p-2">Reminds after</th>
                      <th className="p-2">Your interval (days)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {products.map((p) => (
                      <tr key={p.productId} className="border-t border-border">
                        <td className="p-2">
                          {p.title}
                          {p.productType ? (
                            <span className="block text-xs text-fg-muted">{p.productType}</span>
                          ) : null}
                        </td>
                        <td className="p-2 text-right">{p.orders}</td>
                        <td className="p-2">
                          {p.effective
                            ? `${p.effective.days} days (${SOURCE_LABEL[p.effective.source]})`
                            : 'No reminder'}
                          {p.learnedDays && p.effective?.source !== 'learned' ? (
                            <span className="block text-xs text-fg-muted">
                              Learned: {p.learnedDays} days from {p.learnedPairs} repeat orders
                            </span>
                          ) : null}
                        </td>
                        <td className="p-2">
                          {editReorder ? (
                            <form
                              action={setProductIntervalAction.bind(null, slug, p.productId)}
                              className="flex gap-2"
                            >
                              <input
                                name="days"
                                type="number"
                                min={7}
                                max={365}
                                defaultValue={p.ownDays ?? ''}
                                aria-label={`Interval for ${p.title}`}
                                className="block min-h-9 w-24 rounded-md border border-border-input bg-bg px-2 text-sm"
                              />
                              <button
                                type="submit"
                                className="text-sm text-primary hover:underline"
                              >
                                Save
                              </button>
                            </form>
                          ) : (
                            (p.ownDays ?? '—')
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="text-sm text-fg-muted">No orders in the last year yet.</p>
            )}
          </section>
        ) : null}

        <section aria-labelledby="recs" className="space-y-2">
          <h2 id="recs" className="text-lg font-semibold">
            Product recommendations
          </h2>
          <p className="max-w-2xl text-sm text-fg-muted">
            Every night we find products that are often bought together. A WhatsApp or email step in
            a journey can add products picked for each person: bought together with what they
            bought, what they looked at on your store, or top sellers in the same category. Out of
            stock products and things they already bought are left out. Use the &ldquo;Recommended
            product&rdquo; variables in WhatsApp templates, a Products block in emails, or send them
            as WhatsApp catalog products. See what a person would get on their contact page.
          </p>
        </section>
      </main>
    </>
  );
}

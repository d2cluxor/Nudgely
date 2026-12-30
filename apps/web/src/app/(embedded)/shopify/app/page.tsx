import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import {
  BarChart3,
  CircleAlert,
  CircleCheck,
  CreditCard,
  ExternalLink,
  Loader2,
  ShoppingBag,
} from 'lucide-react';
import { shopifyClient } from '@nudgely/adapters';
import { isShopDomain, shopifyManagedPricingOptions } from '@nudgely/core';
import {
  confirmShopifyBilling,
  shopifyEmbeddedSummary,
  shopifyShopLink,
  type EmbeddedSummary,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { credentialVault } from '@/lib/keys';
import { appBaseUrl } from '@/lib/shopify';
import { adminAppUrl, apiKey, signShopLink, verifyEmbeddedToken } from '@/lib/shopify-embedded';

export const metadata: Metadata = { title: 'Nudgely for Shopify' };
export const dynamic = 'force-dynamic';

const nf = new Intl.NumberFormat('en-IN');
const inr = (v: number) => `₹${nf.format(Math.round(v))}`;
const day = (d: Date) =>
  new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' }).format(d);

const primary =
  'inline-flex min-h-11 items-center gap-2 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover';
const secondary =
  'inline-flex min-h-11 items-center gap-2 rounded-md border border-border-input bg-bg px-4 font-medium hover:bg-surface-2';

function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-lg border border-border bg-bg p-6">
      <h1 className="text-h3 font-semibold">{title}</h1>
      <div className="mt-2 text-sm text-fg-muted">{children}</div>
    </section>
  );
}

/** Opens a Nudgely page in a new tab: our sign-in cookies do not work inside Shopify's frame. */
function OutLink({
  href,
  children,
  main = false,
}: {
  href: string;
  children: React.ReactNode;
  main?: boolean;
}) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={main ? primary : secondary}>
      {children}
      <ExternalLink aria-hidden className="size-4" />
    </a>
  );
}

function Stat({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="rounded-lg border border-border bg-bg p-4">
      <p className="text-sm text-fg-muted">{label}</p>
      <p className="mt-1 text-h3 font-semibold tabular-nums">{value}</p>
      <p className="text-xs text-fg-muted">{detail}</p>
    </div>
  );
}

function Home({ s, shop }: { s: EmbeddedSummary; shop: string }) {
  const base = `${appBaseUrl()}/w/${encodeURIComponent(s.slug)}`;
  const healthy = s.storeStatus === 'active';
  const planLine =
    s.plan.status === 'trialing' && s.plan.trialEndsAt
      ? `Free trial until ${day(s.plan.trialEndsAt)}`
      : s.plan.periodEnd
        ? `${s.plan.name} plan, paid until ${day(s.plan.periodEnd)}`
        : `${s.plan.name}`;
  return (
    <div className="space-y-5" data-testid="embedded-home">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-sm text-fg-muted">Nudgely brand</p>
          <h1 className="text-h2 font-semibold">{s.name}</h1>
          <p
            className={`mt-1 flex items-center gap-1.5 text-sm ${healthy ? 'text-success' : 'text-warning'}`}
          >
            {healthy ? (
              <CircleCheck aria-hidden className="size-4" />
            ) : (
              <CircleAlert aria-hidden className="size-4" />
            )}
            {healthy
              ? `Connected to ${shop}`
              : 'Shopify access needs fixing. Reconnect from the Store page.'}
          </p>
        </div>
        <OutLink href={base} main>
          Open Nudgely
        </OutLink>
      </header>

      <section aria-labelledby="numbers" className="space-y-2">
        <h2 id="numbers" className="font-semibold">
          Last 30 days
        </h2>
        <div className="grid gap-3 sm:grid-cols-3">
          <Stat
            label="Messages sent"
            value={nf.format(s.stats.messagesSent)}
            detail="WhatsApp, email and SMS"
          />
          <Stat
            label="Revenue from messages"
            value={inr(s.stats.revenue)}
            detail={`${nf.format(s.stats.ordersCredited)} orders credited`}
          />
          <Stat
            label="COD orders confirmed"
            value={nf.format(s.stats.codConfirmed)}
            detail="Confirmed by the shopper or your team"
          />
        </div>
      </section>

      <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-bg p-4">
        <p className="flex items-center gap-2 text-sm">
          <CreditCard aria-hidden className="size-4 text-fg-muted" />
          <span>
            {planLine}
            <span className="text-fg-muted">
              {' '}
              ·{' '}
              {s.billingChannel === 'shopify' ? 'billed on your Shopify bill' : 'billed by Nudgely'}
            </span>
          </span>
        </p>
        <OutLink href={`${base}/settings/billing#shopify-billing`}>Plan and billing</OutLink>
      </section>

      <nav aria-label="Nudgely pages" className="flex flex-wrap gap-2">
        <OutLink href={`${base}/campaigns`}>Campaigns</OutLink>
        <OutLink href={`${base}/journeys`}>Journeys</OutLink>
        <OutLink href={`${base}/analytics`}>
          <BarChart3 aria-hidden className="size-4" /> Analytics
        </OutLink>
        <OutLink href={`${base}/settings/store`}>Store settings</OutLink>
      </nav>
      {s.lastSyncedAt ? (
        <p className="text-xs text-fg-muted">Last checked with Shopify {day(s.lastSyncedAt)}.</p>
      ) : null}
    </div>
  );
}

function Connect({ shop }: { shop: string }) {
  const link = `${appBaseUrl()}/shopify?shop=${encodeURIComponent(shop)}&link=${encodeURIComponent(signShopLink(shop))}`;
  return (
    <section className="rounded-lg border border-border bg-bg p-6" data-testid="embedded-connect">
      <div className="mb-4 grid size-12 place-items-center rounded-full bg-gradient-to-br from-[#95bf47] to-[#5e8e3e] text-white shadow">
        <ShoppingBag aria-hidden className="size-6" />
      </div>
      <h1 className="text-h3 font-semibold">Connect to a Nudgely brand</h1>
      <p className="mt-1 text-sm text-fg-muted">
        {shop} is not linked to a Nudgely brand yet. Sign in to Nudgely, then pick the brand for
        this store or create a new one. Orders, customers and products start syncing right away.
      </p>
      <ol className="mt-4 list-decimal space-y-1 pl-5 text-sm">
        <li>Open Nudgely (a new tab) and sign in or create an account.</li>
        <li>Pick a brand, or create one, and approve the access Shopify asks for.</li>
        <li>Come back here and reload.</li>
      </ol>
      <div className="mt-5 flex flex-wrap gap-2">
        <OutLink href={link} main>
          Connect to a Nudgely brand
        </OutLink>
        <a href={adminAppUrl(shop)} target="_top" className={secondary}>
          I have connected it, reload
        </a>
      </div>
    </section>
  );
}

/**
 * App URL in the Shopify app config: Shopify admin → Apps → Nudgely opens this inside its frame
 * with ?shop=&host=&id_token=. The page shows the brand linked to the shop, the last 30 days'
 * numbers and links that open the full dashboard in a new tab.
 */
export default async function ShopifyEmbeddedPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const str = (k: string) => (typeof sp[k] === 'string' ? (sp[k] as string) : '');
  const shop = str('shop').toLowerCase();
  if (!apiKey())
    return (
      <Notice title="Nudgely for Shopify">
        The Shopify app is not set up on this server yet (SHOPIFY_API_KEY and SHOPIFY_API_SECRET).
      </Notice>
    );
  if (!isShopDomain(shop))
    return (
      <Notice title="Open Nudgely from Shopify">
        This page works inside your Shopify admin. Go to Apps → Nudgely there.
      </Notice>
    );

  const token = str('id_token');
  const v = token ? verifyEmbeddedToken(token, shop) : null;
  if (!v?.ok) {
    const stale = !v || v.reason === 'expired' || v.reason === 'not_yet_valid';
    if (stale && !str('shopify-reload')) {
      // App Bridge reloads `shopify-reload` with a fresh id_token.
      const q = new URLSearchParams({ shop });
      if (str('host')) q.set('host', str('host'));
      q.set('embedded', '1');
      const target = `/shopify/app?${q}`;
      redirect(`${target}&shopify-reload=${encodeURIComponent(target)}`);
    }
    if (stale)
      return (
        <p role="status" className="flex items-center gap-2 p-6 text-sm text-fg-muted">
          <Loader2 aria-hidden className="size-4 animate-spin" /> Loading Nudgely…
        </p>
      );
    return (
      <Notice title="Could not confirm this came from Shopify">
        Reload the app from your Shopify admin (Apps → Nudgely). If it keeps happening, contact
        Nudgely support.
      </Notice>
    );
  }

  // Shopify App Pricing: Shopify opens the app after the merchant picks a plan (the welcome
  // link), and asks apps to check the live plan whenever the app is opened.
  const managed = shopifyManagedPricingOptions(process.env);
  if (managed) {
    const link = await shopifyShopLink(appPool(), shop);
    if (link)
      await confirmShopifyBilling(appPool(), credentialVault(), link.workspaceId, shopifyClient(), {
        managed,
      }).catch(() => 'pending');
  }
  const summary = await shopifyEmbeddedSummary(appPool(), shop);
  return summary ? <Home s={summary} shop={shop} /> : <Connect shop={shop} />;
}

import type { Metadata } from 'next';
import Link from 'next/link';
import { ShoppingBag } from 'lucide-react';
import { can, isShopDomain } from '@nudgely/core';
import { verifyShopifyQueryHmac } from '@nudgely/crypto';
import { listMyWorkspaces } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireUser } from '@/lib/session';
import { readShopLink } from '@/lib/shopify-embedded';

export const metadata: Metadata = { title: 'Connect Shopify' };
export const dynamic = 'force-dynamic';

/**
 * App URL in the Shopify app config: a merchant installing from the Shopify App Store or opening
 * the app from Shopify admin lands here with ?shop=…&hmac=…. We check Shopify's signature, ask
 * them to sign in, then pick the workspace (brand) to connect. The embedded app (/shopify/app)
 * links here with its own short-lived signed `link` instead of Shopify's signature.
 */
export default async function ShopifyEntryPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const raw = await searchParams;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') params.set(k, v);
  const shop = params.get('shop') ?? '';
  const signed =
    isShopDomain(shop) &&
    (readShopLink(params.get('link'), shop) ||
      verifyShopifyQueryHmac(params, process.env.SHOPIFY_API_SECRET ?? '', {
        maxAgeSeconds: 3600,
      }) ||
      verifyShopifyQueryHmac(params, process.env.SHOPIFY_API_SECRET_PREVIOUS ?? '', {
        maxAgeSeconds: 3600,
      }));
  if (!signed)
    return (
      <>
        <h1 className="text-h3 font-semibold">Open Nudgely from Shopify</h1>
        <p className="mt-2 text-sm text-fg-muted">
          This link only works when Shopify opens it. Go to your Shopify admin → Apps → Nudgely, or
          connect from the Store page in Nudgely.
        </p>
        <Link href="/workspaces" className="mt-4 inline-block text-primary hover:underline">
          Go to my workspaces
        </Link>
      </>
    );

  const user = await requireUser(`/shopify?${params.toString()}`);
  const workspaces = (await listMyWorkspaces(appPool(), user.id)).filter((w) =>
    can(w.role, 'stores.manage'),
  );
  return (
    <>
      <div className="mx-auto mb-4 grid size-12 place-items-center rounded-full bg-gradient-to-br from-[#95bf47] to-[#5e8e3e] text-white shadow">
        <ShoppingBag aria-hidden className="size-6" />
      </div>
      <h1 className="text-center text-h3 font-semibold">
        Connect {shop.replace('.myshopify.com', '')}
      </h1>
      <p className="mt-1 text-center text-sm text-fg-muted">
        Choose the workspace for this store. Orders, customers and products start syncing right
        away.
      </p>
      {workspaces.length ? (
        <ul className="mt-5 space-y-2">
          {workspaces.map((w) => (
            <li key={w.workspaceId}>
              <a
                href={`/api/shopify/install?slug=${encodeURIComponent(w.slug)}&shop=${encodeURIComponent(shop)}`}
                className="flex min-h-11 items-center justify-between rounded-md border border-border-input px-3 hover:border-primary hover:bg-surface-2"
              >
                <span className="font-medium">{w.name}</span>
                <span className="text-sm text-primary">Connect →</span>
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-5 rounded-md bg-surface-2 p-3 text-sm">
          You have no workspace where you can connect a store.{' '}
          <Link href="/workspaces" className="text-primary hover:underline">
            Create a workspace
          </Link>{' '}
          and come back here from Shopify.
        </p>
      )}
    </>
  );
}

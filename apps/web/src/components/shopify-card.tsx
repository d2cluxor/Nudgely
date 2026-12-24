import {
  CircleAlert,
  CircleCheck,
  Loader2,
  Package,
  Radio,
  ShoppingBag,
  Sparkles,
  Tag,
  Users,
} from 'lucide-react';
import type { ShopifySyncStatus, StoreInfo } from '@nudgely/db';
import { disconnectShopifyAction, syncShopifyNowAction } from '@/app/store-actions';
import { AutoRefresh } from './auto-refresh';
import { ActionButton } from './forms';

const nf = new Intl.NumberFormat('en-IN');

function minutesUntil(iso: string | null): string {
  if (!iso) return 'soon';
  const m = Math.round((Date.parse(iso) - Date.now()) / 60_000);
  return m <= 0 ? 'within a minute' : `in ${m} min`;
}

function ago(d: Date | null): string {
  if (!d) return 'not yet';
  const s = Math.max(0, Math.round((Date.now() - d.getTime()) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

/** Shop address field + Connect button: a plain GET form to /api/shopify/install. */
export function ShopifyConnectForm({
  slug,
  configured,
  label = 'Connect Shopify',
  shop = '',
  from,
}: {
  slug: string;
  configured: boolean;
  label?: string;
  shop?: string;
  /** 'setup': come back to the setup wizard after Shopify. */
  from?: 'setup';
}) {
  return (
    <form
      action="/api/shopify/install"
      method="get"
      className="flex flex-col gap-2 sm:flex-row sm:items-end"
    >
      <input type="hidden" name="slug" value={slug} />
      {from ? <input type="hidden" name="from" value={from} /> : null}
      <label className="flex-1 text-sm">
        <span className="mb-1 block font-medium">Your Shopify store address</span>
        <span className="flex min-h-11 items-center overflow-hidden rounded-md border border-border-input bg-bg focus-within:ring-2 focus-within:ring-primary">
          <input
            name="shop"
            required
            defaultValue={shop.replace('.myshopify.com', '')}
            placeholder="your-brand"
            autoComplete="off"
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent px-3 py-2 outline-none"
            aria-describedby="shop-hint"
          />
          <span className="border-l border-border bg-surface-2 px-3 py-2 text-fg-muted">
            .myshopify.com
          </span>
        </span>
      </label>
      <button
        type="submit"
        disabled={!configured}
        className="inline-flex min-h-11 items-center justify-center gap-2 rounded-md bg-[#5e8e3e] px-4 font-semibold text-white shadow-sm transition hover:bg-[#4a7230] disabled:cursor-not-allowed disabled:opacity-50"
      >
        <ShoppingBag aria-hidden className="size-4" />
        {label}
      </button>
    </form>
  );
}

const PERKS = [
  {
    icon: Package,
    text: 'Orders, customers and products from the last 12 months, imported in minutes',
  },
  { icon: Radio, text: 'Live updates from Shopify within seconds, with a check every 15 minutes' },
  { icon: Tag, text: 'COD results written back as order tags, so your team sees them in Shopify' },
  { icon: Sparkles, text: 'Product views from your storefront for browse reminders' },
];

export function ShopifyIntro({
  slug,
  configured,
  canManage,
}: {
  slug: string;
  configured: boolean;
  canManage: boolean;
}) {
  return (
    <div className="space-y-4">
      <ul className="grid gap-2 sm:grid-cols-2">
        {PERKS.map((p) => (
          <li key={p.text} className="flex items-start gap-2 rounded-md bg-surface-2 p-3 text-sm">
            <p.icon aria-hidden className="mt-0.5 size-4 shrink-0 text-[#5e8e3e]" />
            {p.text}
          </li>
        ))}
      </ul>
      {canManage ? (
        <>
          <ShopifyConnectForm slug={slug} configured={configured} />
          <p id="shop-hint" className="text-xs text-fg-muted">
            {configured
              ? 'You will approve the access in Shopify, then come straight back here.'
              : 'The Shopify app is not set up on this server yet: add SHOPIFY_API_KEY and SHOPIFY_API_SECRET (see the README).'}
          </p>
        </>
      ) : (
        <p className="text-sm text-fg-muted">Ask an owner or admin to connect the store.</p>
      )}
    </div>
  );
}

const RESOURCES = [
  { key: 'products', label: 'Products', icon: Package },
  { key: 'customers', label: 'Customers', icon: Users },
  { key: 'orders', label: 'Orders', icon: ShoppingBag },
] as const;

export function ShopifyLiveCard({
  slug,
  store,
  sync,
  canManage,
  configured,
}: {
  slug: string;
  store: StoreInfo;
  sync: ShopifySyncStatus;
  canManage: boolean;
  configured: boolean;
}) {
  const importing = sync.phase === 'backfill';
  const current = importing ? RESOURCES.find((r) => !sync.resources[r.key].done)?.key : null;
  const webhookProblems = sync.webhooks?.failed ?? [];
  return (
    <div className="space-y-4">
      {importing ? <AutoRefresh seconds={8} /> : null}
      {store.status === 'error' ? (
        <div
          role="alert"
          className="flex flex-wrap items-start gap-3 rounded-lg border border-danger bg-danger-bg p-4"
        >
          <CircleAlert aria-hidden className="mt-0.5 size-5 text-danger" />
          <div className="flex-1">
            <p className="font-semibold">Shopify stopped accepting our access</p>
            <p className="text-sm text-fg-muted">
              {sync.lastError ?? 'Reconnect the store to resume syncing.'}
            </p>
          </div>
          {canManage ? (
            <ShopifyConnectForm
              slug={slug}
              configured={configured}
              label="Reconnect"
              shop={store.shopDomain}
            />
          ) : null}
        </div>
      ) : null}

      <div className="rounded-lg border border-border p-4">
        <div className="flex flex-wrap items-center gap-2">
          {importing ? (
            <Loader2 aria-hidden className="size-4 animate-spin text-primary" />
          ) : (
            <CircleCheck aria-hidden className="size-4 text-success" />
          )}
          <p className="flex-1 font-medium">
            {importing ? 'Importing your store…' : 'Up to date'}
            <span className="ml-2 text-sm font-normal text-fg-muted">
              {importing
                ? 'This page updates by itself.'
                : `Last check ${ago(sync.lastSyncedAt)} · next ${minutesUntil(sync.nextReconcileAt)}`}
            </span>
          </p>
          {canManage && !importing ? (
            <ActionButton action={syncShopifyNowAction.bind(null, slug)} label="Sync now" />
          ) : null}
        </div>
        <ul className="mt-4 grid gap-3 sm:grid-cols-3">
          {RESOURCES.map((r) => {
            const v = sync.resources[r.key];
            const active = current === r.key;
            return (
              <li
                key={r.key}
                className={`rounded-md border p-3 ${active ? 'border-primary bg-info-bg' : 'border-border bg-surface-2'}`}
              >
                <div className="flex items-center gap-2 text-sm text-fg-muted">
                  <r.icon aria-hidden className="size-4" />
                  {r.label}
                  {v.done ? (
                    <CircleCheck aria-label="done" className="ml-auto size-4 text-success" />
                  ) : null}
                </div>
                <p className="mt-1 text-h3 font-semibold tabular-nums">
                  {nf.format(Math.max(v.stored, 0))}
                </p>
                <p className="text-xs text-fg-muted">
                  {active
                    ? `${nf.format(v.count)} read so far`
                    : v.done
                      ? `${nf.format(v.count)} read from Shopify`
                      : importing
                        ? 'Waiting'
                        : ''}
                </p>
                <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-border" aria-hidden>
                  <div
                    className={`h-full rounded-full ${v.done ? 'w-full bg-success' : active ? 'w-1/2 animate-pulse bg-primary' : 'w-0'}`}
                  />
                </div>
              </li>
            );
          })}
        </ul>
        {sync.lastError && store.status !== 'error' ? (
          <p className="mt-3 flex items-center gap-2 text-sm text-warning">
            <CircleAlert aria-hidden className="size-4" />
            Last attempt failed ({sync.lastError}). It retries within a minute.
          </p>
        ) : null}
      </div>

      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        <div className="rounded-md bg-surface-2 p-3">
          <dt className="text-fg-muted">Live updates (webhooks)</dt>
          <dd className="mt-1 font-medium">
            {sync.webhooks == null
              ? 'Not set up'
              : webhookProblems.length
                ? `${sync.webhooks.created} on, ${webhookProblems.length} failed`
                : 'All on'}
          </dd>
          {webhookProblems.length ? (
            <dd className="mt-1 text-xs text-warning">
              {webhookProblems.slice(0, 2).join(' · ')}. Reconnect to retry.
            </dd>
          ) : null}
        </div>
        <div className="rounded-md bg-surface-2 p-3">
          <dt className="text-fg-muted">Storefront tracking (web pixel)</dt>
          <dd className="mt-1 font-medium">
            {sync.pixel === 'created' || sync.pixel === 'exists' ? 'On' : 'Off'}
          </dd>
          {sync.pixel === 'failed' ? (
            <dd className="mt-1 text-xs text-warning">
              Could not be turned on. Deploy the app extension (README), then reconnect.
            </dd>
          ) : null}
        </div>
      </dl>

      {canManage ? (
        <div className="flex justify-end">
          <ActionButton
            action={disconnectShopifyAction.bind(null, slug)}
            label="Disconnect store"
            tone="danger"
            confirmText={`Disconnect ${store.shopDomain}? Syncing stops and messages that need store data pause. Synced orders and customers stay. To remove the app fully, also uninstall it in Shopify admin.`}
          />
        </div>
      ) : null}
    </div>
  );
}

'use client';

import { useState, useTransition } from 'react';
import { RefreshCw, ShoppingBag } from 'lucide-react';
import {
  findCatalogsAction,
  linkCatalogAction,
  syncCatalogAction,
  unlinkCatalogAction,
} from '@/app/catalog-actions';

export interface CatalogPanelLink {
  catalogId: string | null;
  catalogName: string | null;
  cartEnabled: boolean;
  catalogVisible: boolean;
  syncedAt: string | null;
  syncError: string | null;
  products: number;
}

const btn =
  'inline-flex min-h-11 items-center gap-1.5 rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2 disabled:opacity-60';
const primary =
  'inline-flex min-h-11 items-center gap-1.5 rounded-md bg-primary px-4 text-sm font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-60';

/**
 * Settings → WhatsApp: link a Meta catalog to the number so the inbox can send products and
 * customers can send carts.
 */
export function CatalogPanel({
  slug,
  accountId,
  link,
  canManage,
}: {
  slug: string;
  accountId: string;
  link: CatalogPanelLink;
  canManage: boolean;
}) {
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [editing, setEditing] = useState(!link.catalogId);
  const [catalogs, setCatalogs] = useState<Array<{ id: string; name: string }> | null>(null);
  const [catalogId, setCatalogId] = useState(link.catalogId ?? '');
  const [cart, setCart] = useState(link.cartEnabled);
  const [visible, setVisible] = useState(link.catalogVisible);

  const run = (
    fn: () => Promise<{ ok?: boolean; error?: string; products?: number }>,
    okText: (n?: number) => string,
  ) =>
    start(async () => {
      setMsg(null);
      const r = await fn();
      if (r.error) setMsg({ tone: 'error', text: r.error });
      else {
        setMsg({ tone: 'ok', text: okText(r.products) });
        setEditing(false);
      }
    });

  return (
    <div className="mt-3 rounded-md border border-border p-3" data-testid="catalog-panel">
      <div className="flex flex-wrap items-center gap-2">
        <ShoppingBag aria-hidden className="size-4 text-primary" />
        <p className="flex-1 text-sm font-semibold">Product catalog</p>
        {link.catalogId ? (
          <span className="rounded-full bg-success-bg px-2 py-0.5 text-xs font-semibold text-success">
            {link.products.toLocaleString('en-IN')} products
          </span>
        ) : (
          <span className="rounded-full bg-surface-2 px-2 py-0.5 text-xs font-semibold text-fg-muted">
            Not connected
          </span>
        )}
      </div>
      {link.catalogId ? (
        <p className="mt-1 text-xs text-fg-muted">
          {link.catalogName ? `${link.catalogName} · ` : ''}Catalog {link.catalogId} · Cart{' '}
          {link.cartEnabled ? 'on' : 'off'} · {link.catalogVisible ? 'Shown' : 'Hidden'} on your
          WhatsApp profile ·{' '}
          {link.syncedAt
            ? `Updated ${new Date(link.syncedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}`
            : 'Not synced yet'}
          . Updates every 6 hours.
        </p>
      ) : (
        <p className="mt-1 text-xs text-fg-muted">
          Connect your Meta catalog (Commerce Manager, or the Facebook &amp; Instagram channel in
          Shopify) to send products from the inbox and get carts from customers on WhatsApp.
        </p>
      )}
      {link.syncError ? (
        <p role="alert" className="mt-2 text-xs text-danger">
          {link.syncError}
        </p>
      ) : null}

      {canManage && (editing || !link.catalogId) ? (
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap items-end gap-2">
            <button
              type="button"
              className={btn}
              disabled={pending}
              onClick={() =>
                start(async () => {
                  setMsg(null);
                  const r = await findCatalogsAction(slug, accountId);
                  if (r.error) setMsg({ tone: 'error', text: r.error });
                  else {
                    setCatalogs(r.catalogs ?? []);
                    if (!catalogId && r.catalogs?.[0]) setCatalogId(r.catalogs[0].id);
                  }
                })
              }
            >
              Find my catalogs
            </button>
            {catalogs?.length ? (
              <div>
                <label htmlFor={`cat-pick-${accountId}`} className="block text-xs font-medium">
                  Connected to this WhatsApp account
                </label>
                <select
                  id={`cat-pick-${accountId}`}
                  value={catalogs.some((c) => c.id === catalogId) ? catalogId : ''}
                  onChange={(e) => setCatalogId(e.currentTarget.value)}
                  className="mt-1 min-h-11 rounded-md border border-border-input bg-bg px-3 text-sm"
                >
                  <option value="">Other (type the id)</option>
                  {catalogs.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.id})
                    </option>
                  ))}
                </select>
              </div>
            ) : catalogs ? (
              <span className="text-xs text-fg-muted">
                None connected yet. Type the catalog id and we connect it.
              </span>
            ) : null}
            <div>
              <label htmlFor={`cat-id-${accountId}`} className="block text-xs font-medium">
                Catalog id
              </label>
              <input
                id={`cat-id-${accountId}`}
                inputMode="numeric"
                value={catalogId}
                placeholder="e.g. 1234567890123456"
                onChange={(e) => setCatalogId(e.currentTarget.value.replace(/\D/g, ''))}
                className="mt-1 min-h-11 w-56 rounded-md border border-border-input bg-bg px-3 font-mono text-sm"
              />
            </div>
          </div>
          <label className="flex min-h-11 items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={cart}
              onChange={(e) => setCart(e.currentTarget.checked)}
              className="size-4"
            />
            Let customers add products to a cart and send it
          </label>
          <label className="flex min-h-11 items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={visible}
              onChange={(e) => setVisible(e.currentTarget.checked)}
              className="size-4"
            />
            Show the catalog on our WhatsApp profile
          </label>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={primary}
              disabled={pending || !catalogId}
              onClick={() =>
                run(
                  () =>
                    linkCatalogAction(slug, accountId, {
                      catalogId,
                      cartEnabled: cart,
                      catalogVisible: visible,
                    }),
                  (n) => `Connected. ${(n ?? 0).toLocaleString('en-IN')} products copied.`,
                )
              }
            >
              {pending ? 'Working…' : link.catalogId ? 'Save' : 'Connect catalog'}
            </button>
            {link.catalogId ? (
              <button
                type="button"
                className={btn}
                disabled={pending}
                onClick={() => setEditing(false)}
              >
                Cancel
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {canManage && !editing && link.catalogId ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            className={btn}
            disabled={pending}
            onClick={() =>
              run(
                () => syncCatalogAction(slug, accountId),
                (n) => `Updated: ${(n ?? 0).toLocaleString('en-IN')} products.`,
              )
            }
          >
            <RefreshCw aria-hidden className={`size-4 ${pending ? 'animate-spin' : ''}`} /> Sync now
          </button>
          <button type="button" className={btn} disabled={pending} onClick={() => setEditing(true)}>
            Change
          </button>
          <button
            type="button"
            className={btn + ' text-danger'}
            disabled={pending}
            onClick={() => {
              if (
                confirm(
                  'Disconnect the catalog? The inbox stops offering its products. Nothing changes in Meta.',
                )
              )
                run(
                  () => unlinkCatalogAction(slug, accountId),
                  () => 'Catalog disconnected.',
                );
            }}
          >
            Disconnect
          </button>
        </div>
      ) : null}
      {msg ? (
        <p
          role={msg.tone === 'error' ? 'alert' : 'status'}
          className={`mt-2 text-xs ${msg.tone === 'error' ? 'text-danger' : 'text-success'}`}
        >
          {msg.text}
        </p>
      ) : null}
    </div>
  );
}
